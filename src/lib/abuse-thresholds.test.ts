// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { abuseThreshold, payout, usageReport } from '@/db/schema';
import { addBankAccount, addCampaign, addCategory, addUser } from '../../tests/support/moderation-world';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';
import {
  ABUSE_THRESHOLD_DEFAULTS,
  activeCampaignCountsByFundraiserDrizzle,
  fundraisersExemptFromActiveLimitDrizzle,
  InvalidAbuseThresholdError,
  resolveAbuseThresholds,
  resolveAbuseThresholdsDrizzle,
  setAbuseThreshold,
} from './abuse-thresholds';

/**
 * The abuse thresholds an Admin sets (prd-compliance 38, PRD
 * §"Anti penyalahgunaan"). The four numbers the PRD states live in one
 * place, here, and a settled Donation, a Campaign's audit marker and a
 * Fundraiser's fourth Active Campaign all read them from here -- so nobody
 * can end up with two answers to "what is the limit".
 */

type ThresholdRow = { kind: string; value: number; setAt: string };

function makeDb(seed: { rows?: ThresholdRow[] } = {}) {
  const db = {
    abuseThreshold: {
      // The stand-in answers the query it is given, including its order: rows
      // come back newest first, which is what makes "the latest row wins"
      // true for a table that only ever grows.
      findMany: async ({ orderBy }: { orderBy?: { setAt: string } } = {}) => {
        const rows = [...(seed.rows ?? [])];
        if (orderBy?.setAt === "desc") rows.sort((a, b) => b.setAt.localeCompare(a.setAt));
        return rows;
      },
    },
  };
  return { db };
}

describe('resolveAbuseThresholds', () => {
  it('answers the PRD numbers until an Admin has set any of them', async () => {
    const { db } = makeDb();

    expect(await resolveAbuseThresholds(db as never)).toEqual({
      campaignReviewGross: 100_000_000,
      campaignAuditGross: 500_000_000,
      donationReviewAmount: 50_000_000,
      activeCampaignsPerFundraiser: 3,
    });
    expect(ABUSE_THRESHOLD_DEFAULTS.campaignReviewGross).toBe(100_000_000);
  });

  it("takes each Admin's latest row, and leaves the rest of the numbers alone", async () => {
    const { db } = makeDb({
      rows: [
        { kind: 'CAMPAIGN_REVIEW_GROSS', value: 60_000_000, setAt: '2026-09-01T00:00:00Z' },
        { kind: 'CAMPAIGN_REVIEW_GROSS', value: 250_000_000, setAt: '2026-09-20T00:00:00Z' },
        { kind: 'DONATION_REVIEW_AMOUNT', value: 75_000_000, setAt: '2026-09-10T00:00:00Z' },
      ],
    });

    const thresholds = await resolveAbuseThresholds(db as never);

    expect(thresholds.campaignReviewGross).toBe(250_000_000);
    expect(thresholds.donationReviewAmount).toBe(75_000_000);
    // Untouched kinds keep the PRD's number rather than dropping to zero.
    expect(thresholds.campaignAuditGross).toBe(500_000_000);
    expect(thresholds.activeCampaignsPerFundraiser).toBe(3);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('the thresholds and who is at them -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[abuse thresholds] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  const NOW = new Date('2026-09-28T07:00:00Z');
  const FUTURE = new Date('2026-12-31T00:00:00Z');
  const PAST = new Date('2026-09-01T00:00:00Z');
  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('abuse_thresholds');
    for (const id of ['admin-1', 'creator-1', 'creator-2']) await addUser(world.db, id, id);
    await addCategory(world.db);
    await addBankAccount(world.db, 'bank-1', 'creator-1');
  });
  afterAll(async () => {
    await world?.drop();
  });
  beforeEach(async () => {
    await world.db.execute(sql`TRUNCATE "Campaign", "AbuseThreshold", "Payout", "UsageReport" CASCADE`);
  });

  const add = (id: string, over: Record<string, unknown> = {}) =>
    addCampaign(world.db, id, id, { creatorId: 'creator-1', deadline: FUTURE, ...over });
  const counts = (params: { excludeCampaignId?: string; fundraiserId?: string } = {}) =>
    activeCampaignCountsByFundraiserDrizzle(world.db, { now: NOW, ...params });

  it('records the Admin and the time by inserting a row, never by editing one', async () => {
    const set = (value: number, now: Date) =>
      setAbuseThreshold(world.db, { kind: 'CAMPAIGN_AUDIT_GROSS', value, actorId: 'admin-1', now });
    await set(600_000_000, PAST);
    const row = await set(750_000_000, NOW);

    expect(row).toEqual({ id: expect.any(String), kind: 'CAMPAIGN_AUDIT_GROSS', value: 750_000_000, setById: 'admin-1', setAt: NOW });
    expect(await world.db.select().from(abuseThreshold)).toHaveLength(2);
    expect((await resolveAbuseThresholdsDrizzle(world.db)).campaignAuditGross).toBe(750_000_000);
  });

  it('refuses a number that is not a whole rupiah amount above zero, and writes nothing', async () => {
    for (const value of [0, -1, 1.5, Number.NaN, '100000000']) {
      await expect(
        setAbuseThreshold(world.db, { kind: 'DONATION_REVIEW_AMOUNT', value: value as number, actorId: 'admin-1' })
      ).rejects.toBeInstanceOf(InvalidAbuseThresholdError);
    }
    expect(await world.db.select().from(abuseThreshold)).toEqual([]);
  });

  it("counts a Fundraiser's Active Campaigns and nobody else's: not other statuses, lapsed or Demo ones", async () => {
    await add('c1');
    await add('c2', { deadline: null });
    await add('c3', { creatorId: 'creator-2' });
    await add('draft', { lifecycleStatus: 'DRAFT' });
    await add('lapsed', { deadline: PAST });
    await add('demo', { isDemo: true });

    expect(await counts()).toEqual(new Map([['creator-1', 2], ['creator-2', 1]]));
    // The Campaign a caller is about to open does not count itself.
    expect(await counts({ excludeCampaignId: 'c2' })).toEqual(new Map([['creator-1', 1], ['creator-2', 1]]));
    expect(await counts({ fundraiserId: 'creator-2' })).toEqual(new Map([['creator-2', 1]]));
  });

  it.each([
    ['counts', {}, {}, 'creator-1', ['creator-1']],
    ['is a beta one', { sandbox: true }, {}, 'creator-1', []],
    ['is disputed', { disputedAt: PAST }, {}, 'creator-1', []],
    ['is on a Demo Campaign', {}, { isDemo: true }, 'creator-1', []],
    ['is another Fundraiser\'s', {}, {}, 'creator-2', []],
  ])('lifts the limit only on a first Usage Report that %s', async (_label, report, campaignOver, asked, exempt) => {
    await add('c1', campaignOver);
    await world.db.insert(payout).values({
      id: 'payout-1', campaignId: 'c1', bankAccountId: 'bank-1', amount: 1, description: 'd', requestedById: 'creator-1',
    });
    await world.db.insert(usageReport).values({
      payoutId: 'payout-1', narrative: 'n', lineItems: [], beneficiaryCount: 1, submittedById: 'creator-1', ...report,
    });

    expect(await fundraisersExemptFromActiveLimitDrizzle(world.db, [asked])).toEqual(new Set(exempt));
    expect(await fundraisersExemptFromActiveLimitDrizzle(world.db, [])).toEqual(new Set());
  });
});
