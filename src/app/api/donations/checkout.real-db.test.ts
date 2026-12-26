// @vitest-environment node
import { PrismaPg } from '@prisma/adapter-pg';
import { asc, desc, eq, like, sql } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import * as t from '@/db/schema';
import { COLLECTING_ENTITY_SELECT } from '@/lib/collecting-entity';
import type { Database } from '@/db';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../../tests/support/real-drizzle-db';

/**
 * Taking a Donation and paying again (drizzle-migration 06), against a real
 * Postgres: what is written, what a failure leaves behind, which rows each
 * read may see, and that the helpers volunteer registration still calls with
 * Prisma judge as the Drizzle side does.
 */

describe.skipIf(!TEST_DATABASE_URL)('checkout -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) console.warn('[checkout real db] TEST_DATABASE_URL is not set: SKIPPED, not passing.');

  let real: RealDrizzleDb;
  let db: Database;
  let prisma: PrismaClient;
  let donate: typeof import('./route').POST;
  let retryModule: typeof import('@/lib/donation-retry');
  let fees: typeof import('@/lib/money/platform-fee-config');
  let holds: typeof import('@/lib/money/escrow-hold-config');
  let providers: typeof import('@/lib/payments/active-provider');
  let reconciliation: typeof import('@/lib/money/payment-reconciliation');
  let campaigns: typeof import('@/db/checkout-campaign');
  let limits: typeof import('@/db/transaction-limits');
  let contact: typeof import('@/lib/contact-fields');
  const createCharge = vi.fn();
  const FUTURE = new Date('2099-01-01T00:00:00.000Z');
  /** Set to make the next transaction with a time limit run past it. */
  let timeoutMs: number | null = null;
  let donorId: string | null = null;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    process.env.NEXT_PUBLIC_DONATIONS_ENABLED = 'true';
    process.env.NEXTAUTH_SECRET ??= ['checkout', String(process.pid)].join('-');
    real = await createRealDrizzleDb('checkout');
    db = real.db;
    const { PrismaClient: Client } = await import('@/generated/prisma/client');
    prisma = new Client({
      adapter: new PrismaPg({ connectionString: (real.pool as unknown as { options: { connectionString: string } }).options.connectionString }),
    });
    vi.doMock('@/db', () => ({ db }));
    vi.doMock('@/db/transaction-limits', async () => {
      const actual = await vi.importActual<typeof import('@/db/transaction-limits')>('@/db/transaction-limits');
      const transactionWithin: typeof actual.transactionWithin = (database, limit, run) =>
        actual.transactionWithin(database, { ...limit, timeoutMs: timeoutMs ?? limit.timeoutMs }, run);
      return { ...actual, transactionWithin };
    });
    vi.doMock('@/lib/auth', () => ({ getServerSession: async () => (donorId ? { user: { id: donorId } } : null) }));
    vi.doMock('@/lib/donations', async () => ({
      ...(await vi.importActual<typeof import('@/lib/donations')>('@/lib/donations')),
      donationsEnabled: () => true,
      sandboxInProductionReason: () => null,
    }));
    vi.doMock('@/lib/payments', async () => ({
      ...(await vi.importActual<typeof import('@/lib/payments')>('@/lib/payments')),
      getPaymentProvider: () => ({ name: 'mock', method: 'qris_redirect', createCharge }),
    }));
    ({ POST: donate } = await import('./route'));
    retryModule = await import('@/lib/donation-retry');
    fees = await import('@/lib/money/platform-fee-config');
    holds = await import('@/lib/money/escrow-hold-config');
    providers = await import('@/lib/payments/active-provider');
    reconciliation = await import('@/lib/money/payment-reconciliation');
    campaigns = await import('@/db/checkout-campaign');
    limits = await import('@/db/transaction-limits');
    contact = await import('@/lib/contact-fields');

    const { insertWithContact } = await import('@/db/contact-writes');
    for (const id of ['admin', 'donor']) await insertWithContact(db, 'user', { id, name: id, email: `${id}@example.test` });
    await db.insert(t.partnerOrganisation).values({ id: 'org', name: 'Yayasan Uji', fundraiserId: 'admin', registeredById: 'admin' });
    await db.insert(t.fundraisingPermit).values({
      partnerOrganisationId: 'org',
      number: 'IZIN-1',
      issuer: 'Uji',
      kinds: ['DONATION'],
      validFrom: new Date('2020-01-01T00:00:00Z'),
      validTo: FUTURE,
      recordedById: 'admin',
    });
    const campaign = { description: 'd', story: 's', coverImage: 'https://example.com/c.jpg', targetAmount: 10_000_000, creatorId: 'admin', lifecycleStatus: 'ACTIVE' as const, collectingEntityId: 'org', updatedAt: new Date() };
    await db.insert(t.campaign).values([
      { ...campaign, id: 'c-1', slug: 'c-1', title: 'Satu', category: 'kesehatan' },
      // The decoy every where-condition must leave out: nearly full, its own rules.
      { ...campaign, id: 'c-full', slug: 'c-full', title: 'Penuh', category: 'lain', collectedAmount: 2_000_000_000 },
    ]);
    const rule = { setById: 'admin', setAt: new Date('2026-01-02T00:00:00Z') };
    await db.insert(t.platformFeeRule).values([
      { ...rule, scope: 'CATEGORY', category: 'kesehatan', percentBps: 100, setAt: new Date('2026-01-01T00:00:00Z') },
      { ...rule, scope: 'CATEGORY', category: 'kesehatan', percentBps: 500 },
      { ...rule, scope: 'CATEGORY', category: 'lain', percentBps: 900, setAt: new Date('2026-02-01T00:00:00Z') },
      { ...rule, scope: 'CAMPAIGN', campaignId: 'c-full', percentBps: 800, setAt: new Date('2026-02-01T00:00:00Z') },
      { ...rule, scope: 'KIND', kind: 'WAKAF', percentBps: 700, setAt: new Date('2026-02-01T00:00:00Z') },
    ]);
    await db.insert(t.platformFeeThreshold).values([
      { setById: 'admin', amount: 900_000, setAt: new Date('2026-01-01T00:00:00Z') },
      { setById: 'admin', amount: 10_000, setAt: new Date('2026-01-02T00:00:00Z') },
    ]);
    await db.insert(t.escrowHoldSetting).values([
      { scope: 'CATEGORY', category: 'kesehatan', days: 2, setById: 'admin', setAt: new Date('2026-01-01T00:00:00Z') },
      { id: 'hold-a', scope: 'CATEGORY', category: 'kesehatan', days: 3, setById: 'admin', setAt: new Date('2026-01-02T00:00:00Z') },
      { id: 'hold-b', scope: 'CATEGORY', category: 'kesehatan', days: 4, setById: 'admin', setAt: new Date('2026-01-02T00:00:00Z') },
      { scope: 'CATEGORY', category: 'lain', days: 9, setById: 'admin', setAt: new Date('2026-02-01T00:00:00Z') },
      { scope: 'DEFAULT', days: 11, setById: 'admin', setAt: new Date('2026-03-01T00:00:00Z') },
    ]);
    await db.insert(t.paymentProviderSetting).values([
      { provider: 'mock', methods: ['bank_transfer_va'], setById: 'admin', setAt: new Date('2026-01-01T00:00:00Z') },
      { provider: 'mock', methods: ['qris_redirect'], setById: 'admin', setAt: new Date('2026-01-02T00:00:00Z') },
    ]);
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await real?.drop();
  }, 60_000);

  beforeEach(() => {
    donorId = null;
    createCharge.mockReset();
    createCharge.mockImplementation(async ({ orderId }: { orderId: string }) => ({
      providerOrderId: orderId,
      method: 'qris_redirect',
      redirectUrl: `https://pay.example.test/${orderId}`,
      expiresAt: FUTURE,
    }));
  });

  let address = 0;
  const post = (body: Record<string, unknown> = {}) =>
    donate(
      new NextRequest('http://localhost/api/donations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': `203.0.113.${++address}` },
        body: JSON.stringify({ campaignId: 'c-1', amount: 50_000, paymentMethod: 'qris', guestEmail: 'tamu@example.test', ...body }),
      }),
    );
  const paymentsOf = (donationId: string) =>
    db.select().from(t.payment).where(eq(t.payment.donationId, donationId)).orderBy(asc(t.payment.createdAt));
  const donationRow = async (id: string) => (await db.select().from(t.donation).where(eq(t.donation.id, id)))[0]!;

  it('writes the Donation, its Prayer and its Payment, and answers only what it answered before', async () => {
    const response = await post({ message: 'Semoga lekas pulih', guestName: 'Tamu', guestPhone: '0812' });
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(Object.keys(body)).toEqual(['donationId', 'amount', 'paymentMethod', 'paymentStatus', 'campaignTitle', 'paymentInstructions']);

    const donation = await donationRow(body.donationId);
    expect(donation).toMatchObject({
      amount: 50_000,
      isAnonymous: false,
      paymentMethod: 'qris',
      paymentStatus: 'pending',
      message: 'Semoga lekas pulih',
      campaignId: 'c-1',
      donorId: null,
      guestName: 'Tamu',
      ikrarConfirmed: false,
      trafficSource: null,
      anonymisedAt: null,
    });
    expect(donation.id).toMatch(/^c[0-9a-z]{24}$/);
    expect(Math.abs(donation.createdAt.getTime() - Date.now())).toBeLessThan(60_000);
    expect(contact.readDonationGuestEmail(donation)).toBe('tamu@example.test');
    expect(contact.readDonationGuestPhone(donation)).toBe('0812');
    expect(donation.guestEmailHmac).toBe(contact.lookupDonationGuestEmail('tamu@example.test').OR[0]!.guestEmailHmac);

    const prayers = await db.select().from(t.prayer).where(eq(t.prayer.donationId, donation.id));
    expect(prayers).toMatchObject([{ text: 'Semoga lekas pulih', campaignId: 'c-1', userId: null, hidden: false, amiinCount: 0 }]);

    expect(await paymentsOf(donation.id)).toMatchObject([
      {
        provider: 'mock',
        merchantEntity: 'YAYASAN',
        method: 'qris_redirect',
        providerRef: donation.id,
        amount: 50_000,
        providerFee: 0,
        platformFee: 2_500,
        escrowHoldDays: 4,
        sandbox: false,
        status: 'PENDING',
        expiresAt: FUTURE,
        redirectUrl: `https://pay.example.test/${donation.id}`,
        vaNumber: null,
        rawPayload: null,
        paidAt: null,
        registrationId: null,
      },
    ]);
  });

  it('a signed-in Donor leaves no guest contact columns', async () => {
    donorId = 'donor';
    const { donationId } = await (await post({ guestPhone: '0812', guestName: 'Lain' })).json();
    expect(await donationRow(donationId)).toMatchObject({
      donorId: 'donor',
      guestName: null,
      guestEmailHmac: null,
      guestEmailCiphertext: null,
      guestPhoneCiphertext: null,
    });
  });

  it('a provider failure leaves the Donation failed, with no Payment and no Prayer', async () => {
    createCharge.mockRejectedValue(new Error('provider down'));
    const before = new Set((await db.select({ id: t.donation.id }).from(t.donation)).map((r) => r.id));
    expect((await post({ message: 'doa' })).status).toBe(503);
    const added = (await db.select().from(t.donation)).filter((r) => !before.has(r.id));
    expect(added).toMatchObject([{ paymentStatus: 'failed' }]);
    expect(await paymentsOf(added[0]!.id)).toEqual([]);
    expect(await db.select().from(t.prayer).where(eq(t.prayer.donationId, added[0]!.id))).toEqual([]);
  });

  it('a charge whose Payment cannot be written is recorded for reconciliation and the Donation closed', async () => {
    await db.execute(sql`CREATE FUNCTION refuse_payment() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no room'; END $$`);
    await db.execute(sql`CREATE TRIGGER refuse_payment BEFORE INSERT ON "Payment" FOR EACH ROW EXECUTE FUNCTION refuse_payment()`);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await post()).status).toBe(503);
    } finally {
      await db.execute(sql`DROP TRIGGER refuse_payment ON "Payment"`);
      vi.mocked(console.error).mockRestore();
    }
    const failures = await db.select().from(t.chargeWriteFailure);
    expect(failures).toMatchObject([
      { provider: 'mock', subjectType: 'donation', amount: 50_000, errorMessage: 'error [P0001]: no room', resolvedAt: null },
    ]);
    expect(failures[0]!.providerRef).toBe(failures[0]!.subjectId);
    expect((await donationRow(failures[0]!.subjectId)).paymentStatus).toBe('failed');
  });

  it('refuses when this Campaign is full, judged on its own counter', async () => {
    expect((await post({ campaignId: 'c-full' })).status).toBe(409);
    expect((await post()).status).toBe(201);
  });

  it('closes only its own Donation, failed because no Payment of its own exists, when linking it throws', async () => {
    const other = (await (await post()).json()).donationId as string;
    const { createChargedDonation } = await import('@/lib/money/create-charged-donation');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let own = '';
    await expect(
      createChargedDonation({
        provider: { name: 'mock', method: 'qris_redirect', createCharge } as never,
        campaign: { id: 'c-1', kind: 'DONATION', category: 'kesehatan' },
        method: 'qris_redirect',
        donation: { amount: 20_000, isAnonymous: false, paymentMethod: 'qris' },
        onDonationCreated: async (donation) => {
          own = donation.id;
          throw new Error('link failed');
        },
      }),
    ).rejects.toThrow('link failed');
    vi.mocked(console.error).mockRestore();
    expect((await donationRow(own)).paymentStatus).toBe('failed');
    expect((await donationRow(other)).paymentStatus).toBe('pending');
  });

  async function retryable(payments: Array<{ status: 'FAILED' | 'PENDING' | 'EXPIRED'; createdAt: string; expiresAt?: Date }>) {
    const { donationId } = await (await post()).json();
    await db.delete(t.payment).where(eq(t.payment.donationId, donationId));
    for (const [index, row] of payments.entries()) {
      await db.insert(t.payment).values({
        donationId,
        provider: 'mock',
        method: 'qris_redirect',
        providerRef: `${donationId}-seed${index}`,
        amount: 50_000,
        status: row.status,
        expiresAt: row.expiresAt,
        createdAt: new Date(row.createdAt),
      });
    }
    createCharge.mockClear();
    return donationId as string;
  }
  const retry = (donationId: string, allowed = true, from = `198.51.100.${++address}`) =>
    retryModule.retryDonationPayment({ donationId, clientAddress: from, authorize: async () => allowed });

  it('retries judged on the latest attempt of this Donation only, and expires an overdue one', async () => {
    const past = new Date('2020-01-01T00:00:00Z');
    const paidUp = await retryable([
      { status: 'FAILED', createdAt: '2026-01-01T00:00:00Z' },
      { status: 'PENDING', createdAt: '2026-01-02T00:00:00Z', expiresAt: FUTURE },
    ]);
    const overdue = await retryable([{ status: 'PENDING', createdAt: '2026-01-01T00:00:00Z', expiresAt: past }]);
    expect((await retry(paidUp)).status).toBe(409);
    expect((await retry(overdue, false)).status).toBe(404);
    expect((await retry('tidak-ada')).status).toBe(404);
    expect(createCharge).not.toHaveBeenCalled();

    const result = await retry(overdue);
    expect(result.status).toBe(201);
    expect(Object.keys(result.body)).toEqual(['donationId', 'amount', 'paymentMethod', 'campaignTitle', 'paymentInstructions']);
    expect((await paymentsOf(overdue)).map((p) => p.status)).toEqual(['EXPIRED', 'PENDING']);
    // The other Donation's rows are untouched.
    expect((await paymentsOf(paidUp)).map((p) => p.status)).toEqual(['FAILED', 'PENDING']);
    // Latest by creation, whichever status a row happens to hold.
    const reissued = await retryable([
      { status: 'PENDING', createdAt: '2026-01-01T00:00:00Z', expiresAt: FUTURE },
      { status: 'FAILED', createdAt: '2026-01-02T00:00:00Z' },
    ]);
    expect((await retry(reissued)).status).toBe(201);
  });

  it('keeps the Payment of a retry that fails after the charge', async () => {
    const donationId = await retryable([{ status: 'FAILED', createdAt: '2026-01-01T00:00:00Z' }]);
    createCharge.mockImplementation(async ({ orderId }: { orderId: string }) => {
      // The retry's transaction is past its limit by the time the provider answers.
      await new Promise((resolve) => setTimeout(resolve, 600));
      return { providerOrderId: orderId, method: 'qris_redirect', redirectUrl: `https://pay.example.test/${orderId}`, expiresAt: FUTURE };
    });
    timeoutMs = 300;
    try {
      await expect(retry(donationId)).rejects.toThrow('Transaction already closed');
    } finally {
      timeoutMs = null;
    }
    expect((await paymentsOf(donationId)).map((p) => p.status)).toEqual(['FAILED', 'PENDING']);
  });

  it('a Donation that is gone when it should be marked failed is an error, not a refusal', async () => {
    const { createChargedDonation } = await import('@/lib/money/create-charged-donation');
    createCharge.mockImplementation(async ({ orderId }: { orderId: string }) => {
      await db.delete(t.donation).where(eq(t.donation.id, orderId));
      throw new Error('provider down');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        createChargedDonation({
          provider: { name: 'mock', method: 'qris_redirect', createCharge } as never,
          campaign: { id: 'c-1', kind: 'DONATION', category: 'kesehatan' },
          method: 'qris_redirect',
          donation: { amount: 20_000, isAnonymous: false, paymentMethod: 'qris' },
        }),
      ).rejects.toThrow('is gone and cannot be marked failed');
    } finally {
      vi.mocked(console.error).mockRestore();
    }
  });

  it('lets one address retry 30 times an hour, counted in the database', async () => {
    const statuses = [];
    for (let i = 0; i < 31; i += 1) statuses.push((await retry('tidak-ada', true, '192.0.2.77')).status);
    expect(statuses.filter((s) => s === 404)).toHaveLength(30);
    expect(statuses[30]).toBe(429);
    expect((await retry('tidak-ada', true, '192.0.2.78')).status).toBe(404);
  });

  it('reads the Campaign as the Prisma select read it', async () => {
    const viaPrisma = await prisma.campaign.findUnique({ where: { id: 'c-1' }, select: {
      id: true, lifecycleStatus: true, deadline: true, title: true, isDemo: true, kind: true, category: true, ...COLLECTING_ENTITY_SELECT,
    } });
    const viaDrizzle = await campaigns.checkoutCampaign(db, 'c-1');
    expect(viaDrizzle!.collectingEntity).toMatchObject(viaPrisma!.collectingEntity!);
    expect({ ...viaDrizzle, collectingEntity: null }).toEqual({ ...viaPrisma, collectingEntity: null });
    expect(await campaigns.checkoutCampaign(db, 'tidak-ada')).toBeNull();
  });

  it('resolves fee, hold and provider the same through Prisma and Drizzle', async () => {
    for (const [campaignId, category, expected, days] of [
      ['c-1', 'kesehatan', 500, 4],
      ['c-full', 'lain', 800, 9],
      ['c-none', 'kosong', 0, 11],
    ] as const) {
      const params = { id: campaignId, kind: 'DONATION' as const, category };
      const basis = await fees.resolvePlatformFeeBasisForCampaign(db, params);
      expect(basis).toEqual({ percentBps: expected, thresholdAmount: 10_000 });
      expect(await fees.resolvePlatformFeeBasisForCampaign(prisma, params)).toEqual(basis);
      expect(await holds.resolveEscrowHoldDays(db, { category })).toBe(days);
      expect(await holds.resolveEscrowHoldDays(prisma, { category })).toBe(days);
    }
    expect(await holds.resolveEscrowHoldDays(db)).toBe(11);
    expect(await holds.resolveEscrowHoldDays(prisma)).toBe(11);
    for (const client of [db, prisma]) {
      expect((await providers.resolveActivePaymentProvider(client)).enabledMethods).toEqual(['qris_redirect']);
    }
  });

  it('records the same charge-without-Payment row through Prisma and Drizzle', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const params = { provider: 'mock', subjectType: 'registration' as const, subjectId: 's-1', amount: 75_000, error: new Error('boom') };
    await reconciliation.recordChargeWriteFailure(prisma, { ...params, providerRef: 'pair-prisma' });
    await reconciliation.recordChargeWriteFailure(db, { ...params, providerRef: 'pair-drizzle' });
    vi.mocked(console.error).mockRestore();
    const rows = await db
      .select()
      .from(t.chargeWriteFailure)
      .where(eq(t.chargeWriteFailure.subjectId, 's-1'))
      .orderBy(desc(t.chargeWriteFailure.providerRef));
    const [a, b] = rows.map(({ id, providerRef, createdAt, ...rest }) => {
      expect(id && providerRef).toBeTruthy();
      expect(Math.abs(createdAt.getTime() - Date.now())).toBeLessThan(60_000);
      return rest;
    });
    expect(a).toEqual(b);
  });

  it('a transaction past its timeout gives up its advisory lock and answers an error', async () => {
    const lock = sql`SELECT pg_try_advisory_xact_lock(hashtext('batas')) AS locked`;
    let free: unknown;
    await expect(
      limits.transactionWithin(db, { maxWaitMs: 2_000, timeoutMs: 100 }, async (tx) => {
        await tx.execute(lock);
        await new Promise((resolve) => setTimeout(resolve, 300));
        free = (await db.transaction((other) => other.execute(lock))).rows[0];
      }),
    ).rejects.toThrow('Transaction already closed');
    expect(free).toEqual({ locked: true });
  });

  it('a transaction past its timeout saves nothing, not even what its work writes afterwards', async () => {
    const failure = (subjectId: string) => ({
      subjectType: 'donation', subjectId, provider: 'mock', providerRef: subjectId, amount: 1, errorMessage: 'x',
    });
    let refused: unknown;
    await expect(
      limits.transactionWithin(db, { maxWaitMs: 2_000, timeoutMs: 100 }, async (tx) => {
        await tx.insert(t.chargeWriteFailure).values(failure('batas-sebelum'));
        await new Promise((resolve) => setTimeout(resolve, 300));
        refused = await tx.insert(t.chargeWriteFailure).values(failure('batas-sesudah')).catch((error: unknown) => error);
      }),
    ).rejects.toThrow('Transaction already closed');
    expect(refused).toBeInstanceOf(Error);
    const left = await db.select().from(t.chargeWriteFailure).where(like(t.chargeWriteFailure.subjectId, 'batas-%'));
    expect(left).toEqual([]);
  });

  it('a transaction that cannot start in time never runs', async () => {
    const held = await Promise.all(Array.from({ length: 10 }, () => real.pool.connect()));
    const run = vi.fn(async () => 'ran');
    try {
      await expect(limits.transactionWithin(db, { maxWaitMs: 100, timeoutMs: 1_000 }, run)).rejects.toThrow('Unable to start');
    } finally {
      for (const client of held) client.release();
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(run).not.toHaveBeenCalled();
  });
});
