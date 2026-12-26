// @vitest-environment node
import { NextRequest } from 'next/server';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import {
  bankAccount,
  campaign,
  campaignUpdate,
  donation,
  payment,
  payout,
  usageReport,
  user,
  verificationRequest,
} from '@/db/schema';
import { sealBankAccountNumber, sealDonationGuestEmail, sealUserEmail } from '@/lib/contact-fields';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../../tests/support/real-drizzle-db';

/**
 * The public and Fundraiser reads under a Campaign on a real Postgres: which
 * rows each one takes, in which order and page, and exactly which fields of a
 * person leave the API.
 */
const { holder, delegate, session } = vi.hoisted(() => ({
  holder: { world: null as unknown },
  delegate: (from: () => object) => new Proxy({}, { get: (_target, key) => Reflect.get(from(), key) }),
  session: { user: null as { id: string; assignments: string[] } | null },
}));

vi.mock('@/db', () => ({ db: delegate(() => (holder.world as { db: object }).db) }));
vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn(async () => (session.user ? { user: session.user } : null)) }));
vi.mock('@/lib/campaign-update-notify', () => ({ notifyDonorsOfCampaignUpdate: vi.fn() }));

import { GET as getDisbursements } from './[slug]/disbursements/route';
import { GET as getDonations } from './[slug]/donations/route';
import { GET as getTopDonors } from './[slug]/top-donors/route';
import { GET as getTrafficSources } from './[slug]/traffic-sources/route';
import { GET as getUpdates, POST as postUpdate } from './[slug]/updates/route';
import { GET as getOwnCampaigns } from '../user/campaigns/route';
import { GET as getOwnDonations } from '../user/campaigns/[slug]/donations/route';
import { supportedCampaignsForDonor } from '@/lib/donation-summaries';

const at = (day: number) => new Date(Date.UTC(2026, 0, day));

describe.skipIf(!TEST_DATABASE_URL)('Campaign reads -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[campaign reads] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;
  let prisma: PrismaClient;

  const person = (id: string, name: string) => ({ id, name, ...sealUserEmail(`${id}@example.test`) });
  const draftOrActive = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    slug: id,
    title: `Judul ${id}`,
    description: 'd',
    story: 's',
    coverImage: '/uploads/a.jpg',
    targetAmount: 1_000_000,
    category: 'bencana',
    creatorId: 'owner',
    lifecycleStatus: 'ACTIVE' as const,
    createdAt: at(1),
    ...over,
  });
  const gift = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    campaignId: 'c1',
    amount: 100_000,
    paymentMethod: 'va',
    paymentStatus: 'confirmed',
    createdAt: at(2),
    ...over,
  });
  const paid = (donationId: string, over: Record<string, unknown> = {}) => ({
    id: `pay-${donationId}`,
    donationId,
    provider: 'test',
    method: 'va',
    providerRef: `ref-${donationId}`,
    amount: 100_000,
    status: 'PAID' as const,
    ...over,
  });

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('campaign_reads');
    holder.world = world;
    const { PrismaClient: Client } = await import('@/generated/prisma/client');
    prisma = new Client({ adapter: new PrismaPg({ connectionString: world.pool.options.connectionString }) });
    const { db } = world;

    await db.insert(user).values([person('owner', 'Siti'), person('donor', 'Andi'), person('hidden', 'Rahasia')]);
    await db.insert(campaign).values([
      draftOrActive('c1', { collectedAmount: 900_000, createdAt: at(3) }),
      draftOrActive('c2', { lifecycleStatus: 'SUBMITTED', createdAt: at(2) }),
      draftOrActive('other', { creatorId: 'donor' }),
    ]);
    await db.insert(verificationRequest).values([
      { id: 'refused', campaignId: 'c2', checklist: [], isFirst: true, outcome: 'REJECTED' },
      { id: 'waiting', campaignId: 'c2', checklist: [], isFirst: false, outcome: 'PENDING' },
    ]);
    await db.insert(donation).values([
      gift('named', { donorId: 'donor', amount: 300_000, message: 'Semoga', trafficSource: 'wa', createdAt: at(5) }),
      gift('anon', { donorId: 'hidden', isAnonymous: true, amount: 400_000, createdAt: at(4) }),
      gift('guest', {
        guestName: 'Tamu',
        ...sealDonationGuestEmail('tamu@example.test'),
        amount: 300_000,
        trafficSource: 'wa',
        createdAt: at(3),
      }),
      gift('beta', { donorId: 'donor', amount: 5_000_000, trafficSource: 'beta', createdAt: at(6) }),
      gift('pending', { donorId: 'donor', paymentStatus: 'pending', amount: 9_000_000, createdAt: at(7) }),
      gift('unpaid', { guestName: 'Tanpa Bayar', amount: 8_000_000, createdAt: at(1) }),
      // Countable in every way, but given to another Campaign.
      gift('elsewhere', { campaignId: 'other', guestName: 'Donatur Lain', amount: 700_000, trafficSource: 'lain' }),
    ]);
    await db.insert(payment).values([
      paid('named'),
      paid('anon'),
      paid('guest'),
      paid('beta', { sandbox: true, amount: 500_000 }),
      paid('pending'),
      paid('unpaid', { status: 'PENDING' }),
      paid('elsewhere'),
    ]);

    await db.insert(campaignUpdate).values([
      { id: 'u-old', campaignId: 'c1', title: 'Lama', content: 'x', images: null, createdAt: at(1) },
      { id: 'u-new', campaignId: 'c1', title: 'Baru', content: 'y', images: ['/uploads/b.jpg'], createdAt: at(2) },
      { id: 'u-other', campaignId: 'other', title: 'Lain', content: 'z', images: [], createdAt: at(3) },
    ]);

    await db.insert(bankAccount).values({
      id: 'bank',
      ownerId: 'owner',
      bankCode: '014',
      accountName: 'Siti',
      ...sealBankAccountNumber('0'.repeat(10)),
    });
    const money = (id: string, over: Record<string, unknown>) => ({
      id,
      campaignId: 'c1',
      bankAccountId: 'bank',
      requestedById: 'owner',
      amount: 50_000,
      description: id,
      status: 'COMPLETED' as const,
      proofImage: 'catatan internal',
      ...over,
    });
    await db.insert(payout).values([
      money('p-reported', { createdAt: at(1) }),
      money('p-plain', { createdAt: at(2) }),
      money('p-beta', { createdAt: at(3), sandbox: true }),
      money('p-draft', { createdAt: at(4), status: 'DRAFT' }),
    ]);
    await db.insert(usageReport).values({
      id: 'report',
      payoutId: 'p-reported',
      narrative: 'Dipakai',
      lineItems: [{ label: 'Sembako', amount: 50_000 }],
      beneficiaryCount: 3,
      photos: null,
      submittedById: 'owner',
      createdAt: at(5),
    });
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await world?.drop();
  }, 60_000);

  beforeEach(() => {
    session.user = null;
    vi.unstubAllEnvs();
  });

  type Handler = (request: NextRequest, context: { params: Promise<{ slug: string }> }) => Promise<Response>;
  async function call(handler: Handler, slug = 'c1', query = '') {
    const response = await handler(new NextRequest(`http://localhost:3000/api/x${query}`), {
      params: Promise.resolve({ slug }),
    });
    return { status: response.status, body: await response.json() };
  }

  it('lists updates newest first, a page at a time, a NULL image list reading as empty', async () => {
    const first = await call(getUpdates, 'c1', '?limit=1');
    expect(first.body).toEqual({
      updates: [{ id: 'u-new', title: 'Baru', content: 'y', images: ['/uploads/b.jpg'], createdAt: at(2).toISOString() }],
      total: 2,
      page: 1,
      limit: 1,
      totalPages: 2,
    });
    const second = await call(getUpdates, 'c1', '?limit=1&page=2');
    expect(second.body.updates).toEqual([
      { id: 'u-old', title: 'Lama', content: 'x', images: [], createdAt: at(1).toISOString() },
    ]);
  });

  it('treats a page or limit that is no number as the default, never as no limit', async () => {
    for (const handler of [getUpdates, getDonations]) {
      const { status, body } = await call(handler, 'c1', '?limit=abc&page=xyz');
      expect({ status, page: body.page, limit: body.limit }).toEqual({ status: 200, page: 1, limit: 10 });
    }
  });

  it('raises a limit below one to a single row', async () => {
    for (const handler of [getUpdates, getDonations]) {
      expect((await call(handler, 'c1', '?limit=0')).body.limit).toBe(1);
    }
  });

  it('hides an unapproved Campaign from a stranger and opens it for its Fundraiser', async () => {
    expect((await call(getUpdates, 'c2')).status).toBe(404);
    expect((await call(getUpdates, 'tidak-ada')).status).toBe(404);
    session.user = { id: 'owner', assignments: [] };
    expect((await call(getUpdates, 'c2')).status).toBe(200);
  });

  it('publishes an update and answers the stored row', async () => {
    session.user = { id: 'donor', assignments: [] };
    const response = await postUpdate(
      new NextRequest('http://localhost:3000/api/x', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Kabar', content: 'Isi' }),
      }),
      { params: Promise.resolve({ slug: 'other' }) },
    );
    expect(response.status).toBe(201);
    const created = await response.json();
    expect(created).toEqual({
      id: expect.stringMatching(/^c[0-9a-z]{24}$/),
      title: 'Kabar',
      content: 'Isi',
      images: [],
      createdAt: expect.any(String),
    });
    expect(Math.abs(Date.now() - Date.parse(created.createdAt))).toBeLessThan(60_000);
  });

  it('lists real confirmed Donations newest first, an anonymous Donor never named', async () => {
    const { body } = await call(getDonations);
    const row = (id: string, amount: number, donorName: string, message: string | null, day: number) => ({
      id,
      amount,
      donorName,
      message,
      createdAt: at(day).toISOString(),
    });
    expect(body).toEqual({
      donations: [
        row('named', 300_000, 'Andi', 'Semoga', 5),
        row('anon', 400_000, 'Anonim', null, 4),
        row('guest', 300_000, 'Tamu', null, 3),
        row('unpaid', 8_000_000, 'Tanpa Bayar', null, 1),
      ],
      total: 4,
      page: 1,
      limit: 10,
      totalPages: 1,
    });
    expect((await call(getDonations, 'c1', '?limit=3&page=2')).body.donations.map((d: { id: string }) => d.id)).toEqual([
      'unpaid',
    ]);
  });

  it('lists the same Donations to the owning Fundraiser only, without the message', async () => {
    session.user = { id: 'donor', assignments: [] };
    expect((await call(getOwnDonations)).status).toBe(404);
    session.user = { id: 'owner', assignments: [] };
    const { body } = await call(getOwnDonations, 'c1', '?limit=2');
    expect(body).toEqual({
      donations: [
        { id: 'named', amount: 300_000, donorName: 'Andi', createdAt: at(5).toISOString() },
        { id: 'anon', amount: 400_000, donorName: 'Anonim', createdAt: at(4).toISOString() },
      ],
      total: 4,
      page: 1,
      limit: 2,
      totalPages: 2,
    });
  });

  it('ranks top donors among PAID real Donations, the earlier one winning a tie', async () => {
    expect((await call(getTopDonors)).body).toEqual({
      donors: [
        { rank: 1, donorName: 'Anonim', amount: 400_000 },
        { rank: 2, donorName: 'Tamu', amount: 300_000 },
        { rank: 3, donorName: 'Andi', amount: 300_000 },
      ],
    });
  });

  it('counts confirmed real Donations per traffic source, those with none included', async () => {
    session.user = { id: 'owner', assignments: [] };
    const { body } = await call(getTrafficSources);
    expect(body.sources).toHaveLength(2);
    expect(body.sources).toEqual(
      expect.arrayContaining([
        { source: 'wa', count: 2 },
        { source: null, count: 2 },
      ]),
    );
  });

  it('publishes completed real disbursements with only the public fields of a Usage Report', async () => {
    const plain = {
      id: 'p-plain',
      amount: 50_000,
      description: 'p-plain',
      createdAt: at(2).toISOString(),
      sandbox: false,
      usageReport: null,
    };
    const reported = {
      id: 'p-reported',
      amount: 50_000,
      description: 'p-reported',
      createdAt: at(1).toISOString(),
      sandbox: false,
      usageReport: {
        id: 'report',
        narrative: 'Dipakai',
        lineItems: [{ label: 'Sembako', amount: 50_000 }],
        beneficiaryCount: 3,
        photos: [],
        createdAt: at(5).toISOString(),
        disputedAt: null,
        disputedReason: null,
      },
    };
    expect((await call(getDisbursements)).body).toEqual({ disbursements: [plain, reported] });
    vi.stubEnv('BETA_SANDBOX', 'true');
    expect((await call(getDisbursements)).body.disbursements.map((d: { id: string }) => d.id)).toEqual([
      'p-beta',
      'p-plain',
      'p-reported',
    ]);
  });

  it("answers the Fundraiser's own Campaigns, pending request and settled income", async () => {
    session.user = { id: 'owner', assignments: [] };
    const response = await getOwnCampaigns(new NextRequest('http://localhost:3000/api/user/campaigns?page=abc'));
    const body = await response.json();
    const row = (id: string, day: number, over: Record<string, unknown>) => ({
      id,
      slug: id,
      title: `Judul ${id}`,
      coverImage: '/uploads/a.jpg',
      collectedAmount: 0,
      targetAmount: 1_000_000,
      rejectionFinal: false,
      createdAt: at(day).toISOString(),
      lifecycleStatus: 'ACTIVE',
      pendingVerificationRequestId: null,
      ...over,
    });
    expect(body).toEqual({
      // The beta Payment's 500.000 is taken out of the stored counter.
      campaigns: [
        row('c1', 3, { collectedAmount: 400_000 }),
        row('c2', 2, { lifecycleStatus: 'SUBMITTED', pendingVerificationRequestId: 'waiting' }),
      ],
      income: {
        // named + anon + guest + unpaid: confirmed, with a Payment that is not sandbox.
        total: 9_000_000,
        perCampaign: [
          { campaignId: 'c1', slug: 'c1', title: 'Judul c1', totalAmount: 9_000_000, donationCount: 4 },
          { campaignId: 'c2', slug: 'c2', title: 'Judul c2', totalAmount: 0, donationCount: 0 },
        ],
      },
      total: 2,
      page: 1,
      totalPages: 1,
    });
  });

  it('counts a Donation the same way for the Donor as for the Fundraiser', async () => {
    // Andi's own view leaves out the sandbox and the pending Donation, as the income does.
    expect(await supportedCampaignsForDonor((holder.world as { db: never }).db, 'donor')).toEqual([
      { slug: 'c1', title: 'Judul c1', coverImage: '/uploads/a.jpg', totalAmount: 300_000, donationCount: 1 },
    ]);
  });
});
