// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { campaign, donation, payment, user } from '@/db/schema';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';
import { sealUserEmail } from './contact-fields';
import { incomeSummaryForFundraiser } from './donation-summaries';

/** PKS 3.9 on a real Postgres: only settled, real Donations on the Fundraiser's own Campaigns. */
describe.skipIf(!TEST_DATABASE_URL)('incomeSummaryForFundraiser -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[income summary] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('income_summary');
    const { db } = world;
    await db.insert(user).values(['f1', 'f2'].map((id) => ({ id, name: id, ...sealUserEmail(`${id}@example.test`) })));
    const own = (id: string, slug: string, title: string, creatorId: string, day: number) => ({
      id, slug, title, creatorId, description: 'd', story: 's', coverImage: '', targetAmount: 1, category: 'k',
      createdAt: new Date(Date.UTC(2026, 0, day)),
    });
    await db.insert(campaign).values([
      own('c1', 'sekolah', 'Sekolah', 'f1', 2),
      own('c2', 'sumur', 'Sumur', 'f1', 1),
      own('c3', 'lain', 'Lain', 'f2', 3),
    ]);
    const gifts = [
      ['c1', 'confirmed', 100_000, false],
      ['c1', 'confirmed', 40_000, false],
      ['c1', 'pending', 5_000_000, false],
      ['c2', 'failed', 5_000_000, false],
      ['c3', 'confirmed', 7_000_000, false],
      ['c1', 'confirmed', 3_000_000, true],
    ] as const;
    await db.insert(donation).values(
      gifts.map(([campaignId, paymentStatus, amount], i) => ({ id: `d${i}`, campaignId, paymentStatus, amount, paymentMethod: 'va' })),
    );
    await db.insert(payment).values(
      gifts.map(([, , amount, sandbox], i) => ({
        id: `p${i}`, donationId: `d${i}`, provider: 't', method: 'va', providerRef: `r${i}`, amount, sandbox,
      })),
    );
  }, 120_000);

  afterAll(async () => {
    await world?.drop();
  }, 60_000);

  it('totals settled Donations per Campaign and overall, newest Campaign first', async () => {
    expect(await incomeSummaryForFundraiser(world.db, 'f1')).toEqual({
      total: 140_000,
      perCampaign: [
        { campaignId: 'c1', slug: 'sekolah', title: 'Sekolah', totalAmount: 140_000, donationCount: 2 },
        { campaignId: 'c2', slug: 'sumur', title: 'Sumur', totalAmount: 0, donationCount: 0 },
      ],
    });
  });

  it('is zero for a Fundraiser with no Campaign', async () => {
    expect(await incomeSummaryForFundraiser(world.db, 'nobody')).toEqual({ total: 0, perCampaign: [] });
  });
});
