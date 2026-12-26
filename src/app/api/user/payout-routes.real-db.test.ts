// @vitest-environment node
import { PrismaPg } from '@prisma/adapter-pg';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  bankAccount,
  campaign,
  category,
  document,
  ledgerEntry,
  notification,
  payout,
  payoutBalanceCheck,
  usageReport,
  user,
  volunteerTrip,
} from '@/db/schema';
import type { PrismaClient } from '@/generated/prisma/client';
import { sealBankAccountNumber, sealUserEmail } from '@/lib/contact-fields';
import { MockMailer } from '@/lib/mail';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../../tests/support/real-drizzle-db';

/**
 * The Payout routes on a real Postgres: a Fundraiser sees and changes only
 * their own, a Payout of another subject is "not found", and no answer or log
 * carries a bank account number.
 */
const NUMBER = '1234567890';

const session = vi.hoisted(() => ({ user: null as null | { id: string; assignments: string[] } }));
vi.mock('@/lib/auth', () => ({ getServerSession: async () => (session.user ? { user: session.user } : null) }));

describe.skipIf(!TEST_DATABASE_URL)('Payout routes -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[payout routes] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;
  let prisma: PrismaClient;
  const logged: unknown[] = [];
  const answers: string[] = [];

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    vi.stubEnv('BETA_SANDBOX', '');
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void logged.push(args));
    }
    world = await createRealDrizzleDb('payout_routes');
    const { PrismaClient: Client } = await import('@/generated/prisma/client');
    prisma = new Client({ adapter: new PrismaPg({ connectionString: world.pool.options.connectionString }) });
    vi.doMock('@/db', () => ({ db: world.db }));
    vi.doMock('@/lib/prisma', () => ({ prisma }));
    const { db } = world;

    await db.insert(user).values(
      ['fundraiser', 'other', 'admin'].map((id) => ({ id, name: id, ...sealUserEmail(`${id}@example.test`) })),
    );
    await db.insert(category).values({ slug: 'bencana', name: 'Bencana Alam', icon: 'x' });
    const text = { description: 'd', story: 's', coverImage: '/uploads/a.jpg' };
    const row = { ...text, targetAmount: 1, category: 'bencana', lifecycleStatus: 'ACTIVE' as const };
    await db.insert(campaign).values([
      { ...row, id: 'camp2', slug: 'camp2', title: 'Lain', creatorId: 'other' },
      { ...row, id: 'camp', slug: 'camp', title: 'Sumur', creatorId: 'fundraiser' },
    ]);
    const trip = { ...text, destination: 'x', itinerary: 'x', tripFeeAmount: 1, status: 'ACTIVE' as const };
    await db.insert(volunteerTrip).values([
      { ...trip, id: 'trip2', slug: 'trip2', title: 'Lain', fundraiserId: 'other' },
      { ...trip, id: 'trip', slug: 'trip', title: 'Trip', fundraiserId: 'fundraiser' },
    ]);
    await db.insert(bankAccount).values(
      [
        { id: 'bank-other', ownerId: 'other', verifiedAt: new Date(), createdAt: new Date('2026-01-01') },
        { id: 'bank-unverified', ownerId: 'fundraiser', verifiedAt: null, createdAt: new Date('2026-01-02') },
        { id: 'bank-b', ownerId: 'fundraiser', verifiedAt: new Date(), createdAt: new Date('2026-01-04') },
        { id: 'bank-a', ownerId: 'fundraiser', verifiedAt: new Date(), createdAt: new Date('2026-01-05') },
      ].map((account) => ({ ...account, bankCode: 'BCA', accountName: 'Budi', ...sealBankAccountNumber(NUMBER) })),
    );
    const base = { bankAccountId: 'bank-b', amount: 10, description: 'd', requestedById: 'fundraiser' };
    await db.insert(payout).values([
      { ...base, id: 'other-campaign', campaignId: 'camp2', requestedById: 'other', createdAt: new Date('2026-10-09') },
      { ...base, id: 'sandbox', campaignId: 'camp', sandbox: true, createdAt: new Date('2026-10-08') },
      { ...base, id: 'old', campaignId: 'camp', status: 'COMPLETED', createdAt: new Date('2026-10-01') },
      { ...base, id: 'new', campaignId: 'camp', status: 'DRAFT', createdAt: new Date('2026-10-02') },
      { ...base, id: 'trip-old', volunteerTripId: 'trip', createdAt: new Date('2026-10-02') },
      { ...base, id: 'trip-payout', volunteerTripId: 'trip', createdAt: new Date('2026-10-03') },
      { ...base, id: 'trip-other', volunteerTripId: 'trip2', requestedById: 'other', createdAt: new Date('2026-10-04') },
      { ...base, id: 'trip-sandbox', volunteerTripId: 'trip', sandbox: true, createdAt: new Date('2026-10-05') },
    ]);
    await db.insert(document).values(
      (
        [
          ['doc-b', 'new', '2026-10-02'],
          ['doc-a', 'new', '2026-10-01'],
          ['doc-other', 'other-campaign', '2026-10-01'],
          ['doc-trip', 'trip-payout', '2026-10-02'],
          ['doc-trip-first', 'trip-payout', '2026-10-01'],
        ] as const
      ).map(([id, payoutId, day]) => ({
        id, payoutId, uploadedById: 'fundraiser', label: id, contentType: 'application/pdf', sizeBytes: 3,
        storagePath: `rahasia-${id}`, uploadedAt: new Date(day),
      })),
    );
    await db.insert(payoutBalanceCheck).values(
      [['new', '2026-10-05'], ['new', '2026-10-06'], ['other-campaign', '2026-10-09']].map(([payoutId, day]) => ({
        payoutId: payoutId!, checkedById: 'admin', provider: 'sumopod', recordedBalance: 1, checkedAt: new Date(day!),
      })),
    );
    await db.insert(usageReport).values({
      id: 'report', payoutId: 'old', narrative: 'n', lineItems: [], beneficiaryCount: 1, photos: ['x'], submittedById: 'fundraiser',
    });
    await db.insert(ledgerEntry).values(
      [
        { account: 'CAMPAIGN_BALANCE' as const, campaignId: 'camp', amount: 500, transactionId: 'a' },
        { account: 'ESCROW_HOLD' as const, campaignId: 'camp', amount: 70, transactionId: 'b' },
        { account: 'TRIP_BALANCE' as const, volunteerTripId: 'trip', amount: 300, transactionId: 'c' },
      ].map((entry) => ({ ...entry, direction: 'CREDIT' as const, legIndex: 0, createdAt: new Date() })),
    );
  }, 120_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await prisma?.$disconnect();
    await world?.drop();
  });

  async function answer(response: Response) {
    const text = await response.text();
    answers.push(text);
    return { status: response.status, body: JSON.parse(text) };
  }
  const as = (id: string, assignments: string[] = []) => (session.user = { id, assignments });
  const get = () => new NextRequest('http://localhost/x');
  const post = (body: unknown) => new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify(body) });
  const params = <T>(value: T) => ({ params: Promise.resolve(value) });

  const doc = (id: string, day: string) => ({
    id, label: id, contentType: 'application/pdf', sizeBytes: 3, uploadedAt: new Date(day).toISOString(),
  });

  it("GET a Campaign's Payouts: this Campaign, this mode, this owner's verified accounts", async () => {
    const { GET } = await import('./campaigns/[slug]/payouts/route');
    as('fundraiser');

    const { status, body } = await answer(await GET(get(), params({ slug: 'camp' })));

    expect(status).toBe(200);
    expect(body).toMatchObject({ escrowHold: 70, campaignBalance: 500, sandbox: false, hasUnverifiedBankAccount: false });
    const shared = { amount: 10, description: 'd', supportingNote: null, revisionReason: null, approvedAt: null, completedAt: null };
    expect(body.payouts).toEqual([
      {
        ...shared, id: 'new', status: 'DRAFT', createdAt: '2026-10-02T00:00:00.000Z',
        documents: [doc('doc-a', '2026-10-01'), doc('doc-b', '2026-10-02')],
        usageReportStatus: null, shortCheckedAt: '2026-10-06T00:00:00.000Z',
      },
      {
        ...shared, id: 'old', status: 'COMPLETED', createdAt: '2026-10-01T00:00:00.000Z', documents: [],
        usageReportStatus: 'submitted', shortCheckedAt: null,
      },
    ]);
    expect(body.bankAccounts).toEqual(['bank-b', 'bank-a'].map((id) => ({ id, bankCode: 'BCA', accountName: 'Budi' })));
  });

  it("GET a Trip's Payouts, scoped the same way", async () => {
    const { GET } = await import('../volunteer-trips/[slug]/payouts/route');
    as('fundraiser');

    const { status, body } = await answer(await GET(get(), params({ slug: 'trip' })));

    expect(status).toBe(200);
    expect(body).toMatchObject({ escrowHold: 0, tripBalance: 300, withdrawable: 300, hasUnverifiedBankAccount: false });
    expect(body.payouts).toEqual([
      {
        id: 'trip-payout', amount: 10, description: 'd', status: 'DRAFT', supportingNote: null, revisionReason: null,
        createdAt: '2026-10-03T00:00:00.000Z', approvedAt: null, completedAt: null,
        documents: [doc('doc-trip-first', '2026-10-01'), doc('doc-trip', '2026-10-02')],
      },
      {
        id: 'trip-old', amount: 10, description: 'd', status: 'DRAFT', supportingNote: null, revisionReason: null,
        createdAt: '2026-10-02T00:00:00.000Z', approvedAt: null, completedAt: null, documents: [],
      },
    ]);
    expect(body.bankAccounts.map((a: { id: string }) => a.id)).toEqual(['bank-b', 'bank-a']);
  });

  it('refuses somebody else both reads, and a resubmission of a Payout they did not request', async () => {
    const campaignRoute = await import('./campaigns/[slug]/payouts/route');
    const tripRoute = await import('../volunteer-trips/[slug]/payouts/route');
    const resubmit = await import('./payouts/[id]/resubmit/route');
    as('other');

    expect((await answer(await campaignRoute.GET(get(), params({ slug: 'camp' })))).status).toBe(403);
    expect((await answer(await tripRoute.GET(get(), params({ slug: 'trip' })))).status).toBe(403);
    expect((await answer(await resubmit.POST(post({}), params({ id: 'new' })))).status).toBe(404);
  });

  it('answers "not found" for a Payout of another Campaign or Trip, on every route that names one', async () => {
    const approve = await import('../campaigns/[slug]/payouts/[id]/approve/route');
    const complete = await import('../campaigns/[slug]/payouts/[id]/complete/route');
    const report = await import('../campaigns/[slug]/payouts/[id]/usage-report/route');
    const tripApprove = await import('../volunteer-trips/[slug]/payouts/[id]/approve/route');
    const tripComplete = await import('../volunteer-trips/[slug]/payouts/[id]/complete/route');
    const proof = { proofReference: 'TRX', proofNote: 'Lewat BCA' };
    const theirs = params({ slug: 'camp', id: 'other-campaign' });
    as('admin', ['ADMIN']);
    for (const response of [
      await approve.POST(post({}), theirs),
      await complete.POST(post(proof), params({ slug: 'camp', id: 'other-campaign' })),
      await report.PATCH(post({ reason: 'x' }), params({ slug: 'camp', id: 'other-campaign' })),
      await tripApprove.POST(post({}), params({ slug: 'trip', id: 'trip-other' })),
      await tripComplete.POST(post(proof), params({ slug: 'trip', id: 'trip-other' })),
    ]) {
      expect(await answer(response)).toEqual({ status: 404, body: { error: 'Payout tidak ditemukan' } });
    }
    as('fundraiser');
    const foreign = await report.POST(post({}), params({ slug: 'camp', id: 'other-campaign' }));
    expect(await answer(foreign)).toEqual({ status: 404, body: { error: 'Payout tidak ditemukan' } });
  });

  it('request to completion over the routes, mailing and notifying about the right Payout only', async () => {
    const request = await import('../campaigns/[slug]/payouts/route');
    const revision = await import('../admin/payouts/[id]/request-revision/route');
    const resubmit = await import('./payouts/[id]/resubmit/route');
    const { emailPayoutStatus } = await import('@/lib/status-emails');
    const mailer = new MockMailer();
    // The Payout gate: the completed one already has its report.
    as('fundraiser');
    const created = await answer(
      await request.POST(post({ bankAccountId: 'bank-b', amount: 100, description: 'Pipa' }), params({ slug: 'camp' })),
    );
    expect(created.status).toBe(201);
    as('admin', ['ADMIN']);
    expect((await answer(await revision.POST(post({ reason: 'Lengkapi' }), params({ id: 'trip-other' })))).status).toBe(200);
    expect(await world.db.select({ userId: notification.userId, link: notification.link }).from(notification)).toEqual([
      { userId: 'other', link: '/akun/volunteer-trip/trip2' },
    ]);
    as('other');
    expect((await answer(await resubmit.POST(post({}), params({ id: 'trip-other' })))).status).toBe(200);
    await emailPayoutStatus(world.db, { payoutId: 'trip-other', event: 'approved' }, mailer);
    await emailPayoutStatus(world.db, { payoutId: created.body.id, event: 'approved' }, mailer);
    expect(mailer.sent.map((mail) => [mail.to, mail.subject])).toEqual([
      ['other@example.test', 'Pencairan dana "Lain" disetujui'],
      ['fundraiser@example.test', 'Pencairan dana "Sumur" disetujui'],
    ]);
    answers.push(JSON.stringify(mailer.sent));
  });

  it('put no bank account number, ciphertext or document path in any answer or log', () => {
    expect(answers.length).toBeGreaterThan(10);
    const everything = answers.join('') + JSON.stringify(logged);
    expect(everything).not.toContain(NUMBER);
    expect(everything).not.toMatch(/ciphertext|accountNumber|storagePath|rahasia-/i);
  });
});
