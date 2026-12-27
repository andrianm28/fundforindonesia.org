// @vitest-environment node
import { asc } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { campaign, category, platformFeeRule, platformFeeThreshold, user } from '@/db/schema';
import {
  resolvePlatformFeeBasis,
  resolvePlatformFeeBasisForCampaign,
  setPlatformFeeRule,
  setPlatformFeeThreshold,
  InvalidPlatformFeeRuleError,
} from './platform-fee-config';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';
import { sealUserEmail } from '@/lib/contact-fields';

/**
 * Fee resolution against Campaign/Category/Kind, and the append-only writes
 * an Admin makes (prd-compliance 17), on a real Postgres.
 */

type RuleRow = typeof platformFeeRule.$inferInsert;
type ThresholdRow = typeof platformFeeThreshold.$inferInsert;

let world: RealDrizzleDb;

beforeAll(async () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[platform fee config] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
    return;
  }
  useFieldKeys();
  world = await createRealDrizzleDb('platform_fee');
  await world.db
    .insert(user)
    .values(['admin-1', 'admin-2'].map((id) => ({ id, name: id, ...sealUserEmail(`${id}@example.test`) })));
  await world.db.insert(category).values({ slug: 'kesehatan', name: 'Kesehatan', icon: 'x' });
  await world.db.insert(campaign).values(
    ['campaign-1', 'campaign-2'].map((id) => ({
      id, slug: id, title: id, description: 'd', story: 's', coverImage: '/uploads/a.jpg', targetAmount: 1,
      category: 'kesehatan', creatorId: 'admin-1',
    })),
  );
}, 120_000);

afterAll(async () => {
  await world?.drop();
}, 60_000);

/** Both tables holding exactly `seed`. */
async function makeDb(seed: { rules?: RuleRow[]; thresholds?: ThresholdRow[] } = {}) {
  await world.db.delete(platformFeeRule);
  await world.db.delete(platformFeeThreshold);
  if (seed.rules) await world.db.insert(platformFeeRule).values(seed.rules);
  if (seed.thresholds) await world.db.insert(platformFeeThreshold).values(seed.thresholds);
  return world.db;
}

const rules = () => world.db.select().from(platformFeeRule).orderBy(asc(platformFeeRule.setAt), asc(platformFeeRule.id));

describe.skipIf(!TEST_DATABASE_URL)('resolvePlatformFeeBasis', () => {
  it('reads 0 percentBps and 0 threshold when nothing has been configured', async () => {
    const db = await makeDb();

    const basis = await resolvePlatformFeeBasis(db, {
      kind: 'DONATION' as never,
      category: 'kesehatan',
      campaignId: 'campaign-1',
    });

    expect(basis).toEqual({ percentBps: 0, thresholdAmount: 0 });
  });

  it('falls back to the Kind default when no Category or Campaign override exists', async () => {
    const db = await makeDb({
      rules: [
        { id: 'r1', scope: 'KIND', kind: 'DONATION', category: null, campaignId: null, percentBps: 250, setById: 'admin-1', setAt: new Date('2026-01-01') },
      ],
    });

    const basis = await resolvePlatformFeeBasis(db, {
      kind: 'DONATION' as never,
      category: 'kesehatan',
      campaignId: 'campaign-1',
    });

    expect(basis.percentBps).toBe(250);
  });

  it('prefers the Category override over the Kind default', async () => {
    const db = await makeDb({
      rules: [
        { id: 'r1', scope: 'KIND', kind: 'DONATION', category: null, campaignId: null, percentBps: 250, setById: 'admin-1', setAt: new Date('2026-01-01') },
        { id: 'r2', scope: 'CATEGORY', kind: null, category: 'kesehatan', campaignId: null, percentBps: 300, setById: 'admin-1', setAt: new Date('2026-01-02') },
      ],
    });

    const basis = await resolvePlatformFeeBasis(db, {
      kind: 'DONATION' as never,
      category: 'kesehatan',
      campaignId: 'campaign-1',
    });

    expect(basis.percentBps).toBe(300);
  });

  it('prefers the Campaign override over both Category and Kind', async () => {
    const db = await makeDb({
      rules: [
        { id: 'r1', scope: 'KIND', kind: 'DONATION', category: null, campaignId: null, percentBps: 250, setById: 'admin-1', setAt: new Date('2026-01-01') },
        { id: 'r2', scope: 'CATEGORY', kind: null, category: 'kesehatan', campaignId: null, percentBps: 300, setById: 'admin-1', setAt: new Date('2026-01-02') },
        { id: 'r3', scope: 'CAMPAIGN', kind: null, category: null, campaignId: 'campaign-1', percentBps: 0, setById: 'admin-1', setAt: new Date('2026-01-03') },
      ],
    });

    const basis = await resolvePlatformFeeBasis(db, {
      kind: 'DONATION' as never,
      category: 'kesehatan',
      campaignId: 'campaign-1',
    });

    expect(basis.percentBps).toBe(0);
  });

  it('uses the LATEST rule for a scope+key, ignoring superseded ones', async () => {
    const db = await makeDb({
      rules: [
        { id: 'r1', scope: 'KIND', kind: 'DONATION', category: null, campaignId: null, percentBps: 250, setById: 'admin-1', setAt: new Date('2026-01-01') },
        { id: 'r2', scope: 'KIND', kind: 'DONATION', category: null, campaignId: null, percentBps: 400, setById: 'admin-2', setAt: new Date('2026-02-01') },
      ],
    });

    const basis = await resolvePlatformFeeBasis(db, {
      kind: 'DONATION' as never,
      category: 'kesehatan',
      campaignId: 'campaign-1',
    });

    expect(basis.percentBps).toBe(400);
  });

  // ticket 03 (prd-compliance 17, ADR 0013): hibah's default is 0 because
  // nothing has set a rule for it, exactly the same "no match resolves to
  // 0" path zakat and wakaf already fall through -- not a hibah-specific
  // case in the code.
  it('resolves 0 percentBps for a hibah Campaign with no rule set, matching zakat/wakaf', async () => {
    const db = await makeDb();

    const basis = await resolvePlatformFeeBasis(db, {
      kind: 'HIBAH' as never,
      category: 'kesehatan',
      campaignId: 'campaign-1',
    });

    expect(basis.percentBps).toBe(0);
  });

  it('reads the latest threshold', async () => {
    const db = await makeDb({
      thresholds: [
        { id: 't1', amount: 20_000, setById: 'admin-1', setAt: new Date('2026-01-01') },
        { id: 't2', amount: 50_000, setById: 'admin-2', setAt: new Date('2026-02-01') },
      ],
    });

    const basis = await resolvePlatformFeeBasis(db, {
      kind: 'DONATION' as never,
      category: 'kesehatan',
      campaignId: 'campaign-1',
    });

    expect(basis.thresholdAmount).toBe(50_000);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('which row a lookup may read', () => {
  const rule = (id: string, percentBps: number, over: Partial<RuleRow>): RuleRow => ({
    id, scope: 'KIND', percentBps, setById: 'admin-1', setAt: new Date('2026-01-01'), ...over,
  });
  const ask = { kind: 'DONATION', category: 'kesehatan', campaignId: 'campaign-1' } as const;
  const newer = new Date('2026-05-01');

  it.each([
    ['CAMPAIGN', { campaignId: 'campaign-1' }, { campaignId: 'campaign-2' }],
    ['CATEGORY', { category: 'kesehatan' }, { category: 'pendidikan' }],
    ['KIND', { kind: 'DONATION' as const }, { kind: 'WAKAF' as const }],
  ] as const)('a %s rule of that scope and key only, however new the others are', async (scope, key, otherKey) => {
    const otherScope = scope === 'KIND' ? 'CATEGORY' : 'KIND';
    const db = await makeDb({
      rules: [
        rule('mine', 100, { scope, ...key }),
        rule('other-key', 200, { scope, ...otherKey, setAt: newer }),
        rule('other-scope', 300, { scope: otherScope, ...key, setAt: newer }),
      ],
    });

    expect((await resolvePlatformFeeBasis(db, ask)).percentBps).toBe(100);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('resolvePlatformFeeBasisForCampaign', () => {
  it('resolves the same as resolvePlatformFeeBasis, from a Campaign row', async () => {
    const db = await makeDb({
      rules: [
        { id: 'r1', scope: 'KIND', kind: 'DONATION', category: null, campaignId: null, percentBps: 250, setById: 'admin-1', setAt: new Date('2026-01-01') },
      ],
    });

    const basis = await resolvePlatformFeeBasisForCampaign(db, {
      id: 'campaign-1',
      kind: 'DONATION' as never,
      category: 'kesehatan',
    });

    expect(basis.percentBps).toBe(250);
  });

  // ticket 03: the exact function a hibah Campaign's own page calls
  // (src/app/api/campaigns/[slug]/route.ts, src/app/campaign/[slug]/page.tsx)
  // resolves 0 for it with no rule set, matching zakat/wakaf.
  it('resolves 0 percentBps for a hibah Campaign with no rule set', async () => {
    const db = await makeDb();

    const basis = await resolvePlatformFeeBasisForCampaign(db, {
      id: 'campaign-1',
      kind: 'HIBAH' as never,
      category: 'kesehatan',
    });

    expect(basis.percentBps).toBe(0);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('setPlatformFeeRule', () => {
  it('records who and when by inserting a new row, never mutating an old one', async () => {
    const db = await makeDb();

    await setPlatformFeeRule(db, { scope: 'KIND', kind: 'DONATION' as never, percentBps: 250, actorId: 'admin-1' });
    await setPlatformFeeRule(db, { scope: 'KIND', kind: 'DONATION' as never, percentBps: 400, actorId: 'admin-2' });

    const stored = await rules();
    expect(stored).toHaveLength(2);
    expect(stored[0]).toMatchObject({ percentBps: 250, setById: 'admin-1' });
    expect(stored[1]).toMatchObject({ percentBps: 400, setById: 'admin-2' });
  });

  it('sets a KIND rule for hibah the same way as any other Kind, effective only afterwards', async () => {
    const db = await makeDb();

    const before = await resolvePlatformFeeBasis(db, {
      kind: 'HIBAH' as never,
      category: 'kesehatan',
      campaignId: 'campaign-1',
    });
    expect(before.percentBps).toBe(0);

    await setPlatformFeeRule(db, { scope: 'KIND', kind: 'HIBAH' as never, percentBps: 150, actorId: 'admin-1' });

    const after = await resolvePlatformFeeBasis(db, {
      kind: 'HIBAH' as never,
      category: 'kesehatan',
      campaignId: 'campaign-1',
    });
    expect(after.percentBps).toBe(150);
  });

  it('refuses scope KIND with no kind', async () => {
    const db = await makeDb();
    await expect(
      setPlatformFeeRule(db, { scope: 'KIND', percentBps: 250, actorId: 'admin-1' }),
    ).rejects.toThrow(InvalidPlatformFeeRuleError);
  });

  it('refuses scope CATEGORY with no category', async () => {
    const db = await makeDb();
    await expect(
      setPlatformFeeRule(db, { scope: 'CATEGORY', percentBps: 250, actorId: 'admin-1' }),
    ).rejects.toThrow(InvalidPlatformFeeRuleError);
  });

  it('refuses scope CAMPAIGN with no campaignId', async () => {
    const db = await makeDb();
    await expect(
      setPlatformFeeRule(db, { scope: 'CAMPAIGN', percentBps: 250, actorId: 'admin-1' }),
    ).rejects.toThrow(InvalidPlatformFeeRuleError);
  });

  it('refuses a percentBps above 100% (10_000 bps)', async () => {
    const db = await makeDb();
    await expect(
      setPlatformFeeRule(db, { scope: 'KIND', kind: 'DONATION' as never, percentBps: 10_001, actorId: 'admin-1' }),
    ).rejects.toThrow(InvalidPlatformFeeRuleError);
  });

  it('refuses a negative percentBps', async () => {
    const db = await makeDb();
    await expect(
      setPlatformFeeRule(db, { scope: 'KIND', kind: 'DONATION' as never, percentBps: -1, actorId: 'admin-1' }),
    ).rejects.toThrow(InvalidPlatformFeeRuleError);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('setPlatformFeeThreshold', () => {
  it('records who and when by inserting a new row', async () => {
    const db = await makeDb();

    await setPlatformFeeThreshold(db, { amount: 50_000, actorId: 'admin-1' });

    const stored = await db.select().from(platformFeeThreshold);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ amount: 50_000, setById: 'admin-1' });
  });

  it('refuses a negative amount', async () => {
    const db = await makeDb();
    await expect(
      setPlatformFeeThreshold(db, { amount: -1, actorId: 'admin-1' }),
    ).rejects.toThrow(InvalidPlatformFeeRuleError);
  });

  it('refuses a non-integer amount', async () => {
    const db = await makeDb();
    await expect(
      setPlatformFeeThreshold(db, { amount: 50_000.5, actorId: 'admin-1' }),
    ).rejects.toThrow(InvalidPlatformFeeRuleError);
  });
});
