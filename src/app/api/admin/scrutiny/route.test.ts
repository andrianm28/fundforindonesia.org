// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { NextRequest } from 'next/server';
import { sql } from 'drizzle-orm';
import { abuseThreshold, campaignAuditMarker, donationReviewMarker, payout, usageReport } from '@/db/schema';
import { addBankAccount, addCampaign, addCategory, addDonation, addUser } from '../../../../../tests/support/moderation-world';
import {
  createRealDrizzleDb,
  TEST_DATABASE_URL,
  useFieldKeys,
  type RealDrizzleDb,
} from '../../../../../tests/support/real-drizzle-db';

/**
 * The Admin's window on the money thresholds (prd-compliance 38, PRD
 * §"Anti penyalahgunaan"): a Campaign that crossed the audit limit, a single
 * Donation that crossed the single-Donation limit, the Fundraisers already at
 * their Active Campaign limit, and the limits themselves. Nothing here
 * changes anything; it is the list an Admin reads to decide who to ask.
 *
 * ADMIN only, like every other operator route.
 */

const { holder } = vi.hoisted(() => ({ holder: { db: null as unknown as object } }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get: (_t, key) => Reflect.get(holder.db, key) }) }));
vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn() }));

import { GET } from './route';
import { getServerSession } from '@/lib/auth';

const mockSession = getServerSession as unknown as Mock;
const URL = 'http://localhost:3000/api/admin/scrutiny';

function get(): Promise<Response> {
  return GET(new NextRequest(URL), { params: Promise.resolve({}) });
}

describe.skipIf(!TEST_DATABASE_URL)('GET /api/admin/scrutiny -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[scrutiny API] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('scrutiny_api');
    holder.db = world.db;
    for (const id of ['admin-1', 'creator-1', 'creator-2']) await addUser(world.db, id, id);
    await addCategory(world.db);
    await addBankAccount(world.db, 'bank-1', 'creator-1');
  });
  afterAll(async () => {
    await world?.drop();
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    mockSession.mockResolvedValue({ user: { id: 'admin-1', assignments: ['ADMIN'] } });
    await world.db.execute(
      sql`TRUNCATE "Campaign", "Donation", "AbuseThreshold", "CampaignAuditMarker", "DonationReviewMarker", "Payout", "UsageReport" CASCADE`,
    );
  });

  const add = (id: string, title: string, creatorId = 'creator-1') =>
    addCampaign(world.db, id, title, { creatorId, deadline: new Date('2099-12-31T00:00:00Z') });
  const atLimit = async () => {
    for (const id of ['c1', 'c2', 'c3']) await add(id, id);
    await add('c4', 'c4', 'creator-2');
  };

  it('answers the limits in force, so the panel shows what the platform is actually applying', async () => {
    const res = await get();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      thresholds: {
        campaignReviewGross: 100_000_000,
        campaignAuditGross: 500_000_000,
        donationReviewAmount: 50_000_000,
        activeCampaignsPerFundraiser: 3,
      },
      truncatedTo: 100,
      auditMarkers: [],
      donationReviewMarkers: [],
      fundraisersAtActiveLimit: [],
    });
  });

  it('applies the limit an Admin set', async () => {
    await world.db.insert(abuseThreshold).values({ kind: 'ACTIVE_CAMPAIGNS_PER_FUNDRAISER', value: 1, setById: 'admin-1' });
    await atLimit();

    expect((await (await get()).json()).fundraisersAtActiveLimit).toEqual([
      { fundraiserId: 'creator-1', activeCampaigns: 3 },
      { fundraiserId: 'creator-2', activeCampaigns: 1 },
    ]);
  });

  it('lists the Campaigns under an audit marker and the Donations flagged for an Admin, newest first', async () => {
    await add('campaign-1', 'Bantu Korban Banjir');
    await add('campaign-2', 'Sumur Desa');
    await addDonation(world.db, 'donation-1', 'campaign-1');
    await addDonation(world.db, 'donation-2', 'campaign-2');
    const day = (n: number) => new Date(`2026-09-0${n}T05:00:00.000Z`);
    const audit = (id: string, campaignId: string, placedAt: Date) => ({
      id, campaignId, cumulativeGross: 600_000_000, threshold: 500_000_000, placedAt,
    });
    const flag = (id: string, donationId: string, campaignId: string, flaggedAt: Date) => ({
      id, donationId, campaignId, amount: 75_000_000, threshold: 50_000_000, flaggedAt,
    });
    await world.db.insert(campaignAuditMarker).values([audit('audit-1', 'campaign-1', day(1)), audit('audit-2', 'campaign-2', day(2))]);
    await world.db.insert(donationReviewMarker).values([
      flag('marker-1', 'donation-1', 'campaign-1', day(1)),
      flag('marker-2', 'donation-2', 'campaign-2', day(2)),
    ]);

    const body = await (await get()).json();

    const shared = { cumulativeGross: 600_000_000, threshold: 500_000_000 };
    expect(body.auditMarkers).toEqual([
      { id: 'audit-2', campaignId: 'campaign-2', title: 'Sumur Desa', slug: 'campaign-2', ...shared, placedAt: day(2).toISOString() },
      { id: 'audit-1', campaignId: 'campaign-1', title: 'Bantu Korban Banjir', slug: 'campaign-1', ...shared, placedAt: day(1).toISOString() },
    ]);
    const amounts = { amount: 75_000_000, threshold: 50_000_000 };
    expect(body.donationReviewMarkers).toEqual([
      { id: 'marker-2', donationId: 'donation-2', campaignId: 'campaign-2', title: 'Sumur Desa', slug: 'campaign-2', ...amounts, flaggedAt: day(2).toISOString() },
      { id: 'marker-1', donationId: 'donation-1', campaignId: 'campaign-1', title: 'Bantu Korban Banjir', slug: 'campaign-1', ...amounts, flaggedAt: day(1).toISOString() },
    ]);
  });

  it('answers at most 100 markers of each kind, dropping the oldest', async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 8, 1, 0, n));
    for (let n = 0; n <= 100; n += 1) {
      await add(`c-${n}`, `c-${n}`);
      await addDonation(world.db, `d-${n}`, `c-${n}`, {}, []);
    }
    const numbers = Array.from({ length: 101 }, (_, n) => n);
    await world.db.insert(campaignAuditMarker).values(
      numbers.map((n) => ({ campaignId: `c-${n}`, cumulativeGross: 2, threshold: 1, placedAt: at(n) })),
    );
    await world.db.insert(donationReviewMarker).values(
      numbers.map((n) => ({ donationId: `d-${n}`, campaignId: `c-${n}`, amount: 2, threshold: 1, flaggedAt: at(n) })),
    );

    const body = await (await get()).json();

    const newest = numbers.slice(1).reverse().map((n) => `c-${n}`);
    expect(body.auditMarkers.map((m: { campaignId: string }) => m.campaignId)).toEqual(newest);
    expect(body.donationReviewMarkers.map((m: { campaignId: string }) => m.campaignId)).toEqual(newest);
  });

  it('lists the Fundraisers already at their Active Campaign limit, and leaves the ones below it out', async () => {
    await atLimit();

    const body = await (await get()).json();

    expect(body.fundraisersAtActiveLimit).toEqual([{ fundraiserId: 'creator-1', activeCampaigns: 3 }]);
  });

  it('leaves out a Fundraiser whose first Usage Report has lifted the limit', async () => {
    await atLimit();
    await world.db.insert(payout).values({
      id: 'payout-1', campaignId: 'c1', bankAccountId: 'bank-1', amount: 1, description: 'd', requestedById: 'creator-1',
    });
    await world.db.insert(usageReport).values({
      payoutId: 'payout-1', narrative: 'n', lineItems: [], beneficiaryCount: 1, submittedById: 'creator-1',
    });

    const body = await (await get()).json();

    expect(body.fundraisersAtActiveLimit).toEqual([]);
  });

  it('answers 401 with no session, and 404 for anyone who is not an Admin', async () => {
    mockSession.mockResolvedValue(null);
    expect((await get()).status).toBe(401);

    mockSession.mockResolvedValue({ user: { id: 'verifier-1', assignments: ['VERIFIER'] } });
    expect((await get()).status).toBe(404);
  });
});
