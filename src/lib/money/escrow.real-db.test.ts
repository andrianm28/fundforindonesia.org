// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import type { PrismaClient } from '@/generated/prisma/client';
import { createRealDrizzleDb, TEST_DATABASE_URL, appDrizzleOver } from '../../../tests/support/real-drizzle-db';
import { blockedStatements } from '../../../tests/support/lock-wait';
import { endPool } from '../../../tests/support/end-pool';

/**
 * releaseMaturedEscrow against a real Postgres: every column of the rows it
 * writes, what each of its conditions leaves alone (one decoy row per
 * condition), and its races with another sweep and with a Refund. The rows are
 * seeded through Prisma, which createRefund still runs on.
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000;

describe.skipIf(!TEST_DATABASE_URL)('releaseMaturedEscrow -- the rows it writes, against real Postgres', () => {
  if (!TEST_DATABASE_URL) console.warn('[escrow rows] TEST_DATABASE_URL is not set: SKIPPED, not passing.');

  let real: Awaited<ReturnType<typeof createRealDrizzleDb>>;
  let app: ReturnType<typeof appDrizzleOver>;
  let prisma: PrismaClient;
  let escrow: typeof import('@/lib/money/escrow');
  let refunds: typeof import('@/lib/money/refunds');
  let ledger: typeof import('@/lib/money/ledger');

  beforeAll(async () => {
    real = await createRealDrizzleDb('escrow_rows');
    const url = (real.pool as unknown as { options: { connectionString: string } }).options.connectionString;
    const { PrismaClient: Client } = await import('@/generated/prisma/client');
    prisma = new Client({ adapter: new PrismaPg({ connectionString: url }) });
    app = appDrizzleOver(url);
    vi.doMock('@/lib/prisma', () => ({ prisma }));
    vi.doMock('@/db', () => ({ db: app.db, schema: app.schema }));
    escrow = await import('@/lib/money/escrow');
    refunds = await import('@/lib/money/refunds');
    ledger = await import('@/lib/money/ledger');
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await endPool(app?.pool);
    await real?.drop();
  }, 60_000);

  /** Every test starts with no matured Payment left over from another. */
  beforeEach(async () => {
    await real.pool.query(`UPDATE "Payment" SET "escrowReleaseAt" = NULL WHERE "escrowReleasedAt" IS NULL`);
  });

  let counter = 0;
  const next = () => `${++counter}`.padStart(4, '0');

  async function makeUser() {
    const id = `user-${next()}`;
    await prisma.user.create({
      data: { id, name: 'Uji', emailHmac: `${id}-h`, emailHmacKeyId: 'k', emailCiphertext: `${id}-c`, emailKeyId: 'k' },
    });
    return id;
  }

  async function makeCampaign(lifecycleStatus: 'ACTIVE' | 'SUSPENDED' = 'ACTIVE') {
    const id = `campaign-${next()}`;
    await prisma.campaign.create({
      data: {
        id, slug: id, title: id, description: 'd', story: 's', coverImage: 'https://example.com/c.jpg',
        targetAmount: 10_000_000, category: 'test', creatorId: await makeUser(), lifecycleStatus,
      },
    });
    return id;
  }

  async function makeTrip(status: 'ACTIVE' | 'SUSPENDED' = 'ACTIVE') {
    const id = `trip-${next()}`;
    await prisma.volunteerTrip.create({
      data: {
        id, slug: id, title: id, description: 'd', story: 's', coverImage: 'https://example.com/c.jpg',
        destination: 'x', itinerary: 'x', tripFeeAmount: 100_000,
        fundraiserId: await makeUser(), status,
      },
    });
    return id;
  }

  type Seed = Partial<{
    id: string; amount: number; providerFee: number; platformFee: number; status: 'PAID' | 'PENDING' | 'REFUNDED';
    escrowReleaseAt: Date | null; escrowReleasedAt: Date; escrowSweepDeferredAt: Date; sandbox: boolean;
    merchantEntity: 'YAYASAN' | 'BADAN_USAHA';
  }>;

  async function pay(link: { donationId: string } | { registrationId: string }, seed: Seed) {
    const id = seed.id ?? `payment-${next()}`;
    await prisma.payment.create({
      data: {
        ...link, provider: 'mock', method: 'bank_transfer', providerRef: `ref-${id}`, amount: 100_000,
        status: 'PAID', escrowReleaseAt: new Date(Date.now() - MS_PER_DAY), ...seed, id,
      },
    });
    return id;
  }

  async function donation(campaignId: string, seed: Seed = {}) {
    const d = await prisma.donation.create({ data: { amount: seed.amount ?? 100_000, paymentMethod: 'bank_transfer', campaignId } });
    return pay({ donationId: d.id }, seed);
  }

  async function tripFee(tripId: string, seed: Seed = {}) {
    const batch = await prisma.volunteerBatch.create({
      data: {
        tripId, startDate: new Date(Date.now() + 30 * MS_PER_DAY), endDate: new Date(Date.now() + 33 * MS_PER_DAY),
        registrationDeadline: new Date(Date.now() + 25 * MS_PER_DAY), maxQuota: 5, minQuota: 1,
      },
    });
    const registration = await prisma.registration.create({
      data: { volunteerId: await makeUser(), batchId: batch.id, status: 'CONFIRMED', holdExpiresAt: new Date() },
    });
    return pay({ registrationId: registration.id }, seed);
  }

  const paymentRow = async (id: string) =>
    (await real.pool.query('SELECT * FROM "Payment" WHERE id = $1', [id])).rows[0] as Record<string, unknown>;

  /** Every column of the legs under one transactionId, but the generated id and the write stamp. */
  async function legs(transactionId: string) {
    const { rows } = await real.pool.query('SELECT * FROM "LedgerEntry" WHERE "transactionId" = $1 ORDER BY "legIndex"', [transactionId]);
    expect(new Set(rows.map((r) => String(r.createdAt))).size).toBeLessThanOrEqual(1);
    return rows.map(({ id, createdAt, ...rest }) => {
      expect(id).toMatch(/^c[a-z0-9]{20,}$/);
      expect(createdAt).toBeInstanceOf(Date);
      return rest;
    });
  }

  const releaseOf = (paymentId: string) => legs(`escrow-release:${paymentId}`);

  const releaseLegs = (
    paymentId: string,
    amount: number,
    subject: { campaignId: string } | { volunteerTripId: string },
    extra: { sandbox?: boolean; merchantEntity?: string } = {},
  ) =>
    (['DEBIT', 'CREDIT'] as const).map((direction, legIndex) => ({
      account: direction === 'DEBIT' ? 'ESCROW_HOLD' : 'campaignId' in subject ? 'CAMPAIGN_BALANCE' : 'TRIP_BALANCE',
      direction,
      amount,
      campaignId: null,
      volunteerTripId: null,
      ...subject,
      programId: null,
      memo: null,
      paymentId,
      refundId: null,
      payoutId: null,
      manualContributionId: null,
      campaignTransferId: null,
      providerWithdrawalId: null,
      provider: null,
      merchantEntity: extra.merchantEntity ?? 'YAYASAN',
      collectingEntityId: null,
      actorId: null,
      sandbox: extra.sandbox ?? false,
      transactionId: `escrow-release:${paymentId}`,
      legIndex,
    }));

  const request = async (
    subject: { type: 'campaign'; campaignId: string } | { type: 'trip'; tripId: string },
    paymentId: string,
    amount: number,
  ) => {
    const requestedById = await makeUser();
    return prisma.$transaction((tx) => refunds.createRefund(tx, { subject, paymentId, amount, reason: 'salah bayar', requestedById }));
  };

  const setStatus = (id: string, status: 'COMPLETED' | 'REJECTED' | 'FAILED' | 'APPROVED' | 'PROCESSING') =>
    prisma.refund.update({ where: { id }, data: { status } });

  it("writes the release legs and the Payment's two columns, with the Payment's own mode and merchant", async () => {
    const campaignId = await makeCampaign();
    const now = new Date();
    const payment = await donation(campaignId, {
      providerFee: 3_333, platformFee: 1_667, sandbox: true, merchantEntity: 'BADAN_USAHA',
      // Exactly at its release instant, and once deferred.
      escrowReleaseAt: now, escrowSweepDeferredAt: new Date(now.getTime() - MS_PER_DAY),
    });
    const before = await paymentRow(payment);

    expect(await escrow.releaseMaturedEscrow(undefined, now)).toEqual({ releasedCount: 1, consideredCount: 1 });

    const after = await paymentRow(payment);
    expect(after).toEqual({ ...before, escrowReleasedAt: now, escrowSweepDeferredAt: null, updatedAt: expect.any(Date) });
    expect(after.updatedAt).not.toEqual(before.updatedAt);
    expect(await releaseOf(payment)).toEqual(
      releaseLegs(payment, 95_000, { campaignId }, { sandbox: true, merchantEntity: 'BADAN_USAHA' }),
    );
  });

  it('releases to the Trip what its standing Refunds left, mirrored-out Refunds taking nothing', async () => {
    const tripId = await makeTrip();
    const payment = await tripFee(tripId, { providerFee: 3_333 });
    const subject = { type: 'trip', tripId } as const;
    const rejected = await request(subject, payment, 50_000);
    const failed = await request(subject, payment, 10_000);
    const standing = await request(subject, payment, 40_000);
    await setStatus(rejected.id, 'REJECTED');
    await setStatus(failed.id, 'FAILED');
    await setStatus(standing.id, 'COMPLETED');
    const frozen = (await legs(`refund-requested-${standing.id}`)).find((l) => l.account === 'ESCROW_HOLD')!.amount as number;
    // 40_000 less its capped Provider Fee share.
    expect(frozen).toBe(38_668);

    expect(await escrow.releaseMaturedEscrow()).toEqual({ releasedCount: 1, consideredCount: 1 });
    expect(await releaseOf(payment)).toEqual(releaseLegs(payment, 96_667 - 38_668, { volunteerTripId: tripId }));
  });

  it('leaves alone what each condition excludes, and only the subject asked for', async () => {
    const mine = await makeCampaign();
    const other = await makeCampaign();
    const trip = await makeTrip();
    const otherTrip = await makeTrip();
    const excluded = [
      await donation(mine, { status: 'PENDING' }),
      await donation(mine, { status: 'REFUNDED' }),
      await donation(mine, { escrowReleaseAt: null }),
      await donation(mine, { escrowReleaseAt: new Date(Date.now() + MS_PER_DAY) }),
      await donation(mine, { escrowReleasedAt: new Date(Date.now() - MS_PER_DAY) }),
    ];
    const released = await donation(mine);
    const elsewhere = await donation(other);
    const fee = await tripFee(trip);
    const otherFee = await tripFee(otherTrip);
    const untouched = async (ids: string[]) => Promise.all(ids.map(paymentRow));
    const before = await untouched([...excluded, elsewhere, fee, otherFee]);

    expect(await escrow.releaseMaturedEscrow({ type: 'campaign', id: mine })).toEqual({ releasedCount: 1, consideredCount: 1 });
    expect(await untouched([...excluded, elsewhere, fee, otherFee])).toEqual(before);
    expect(await releaseOf(released)).toHaveLength(2);

    expect(await escrow.releaseMaturedEscrow({ type: 'trip', id: trip })).toEqual({ releasedCount: 1, consideredCount: 1 });
    expect((await paymentRow(otherFee)).escrowReleasedAt).toBeNull();
    expect((await paymentRow(elsewhere)).escrowReleasedAt).toBeNull();
    expect(await releaseOf(fee)).toEqual(releaseLegs(fee, 100_000, { volunteerTripId: trip }));
  });

  it('defers a frozen subject and an open Refund, stamping only that column, and releases the rest', async () => {
    const campaignId = await makeCampaign();
    const subject = { type: 'campaign', campaignId } as const;
    const requested = await donation(campaignId);
    await request(subject, requested, 10_000);
    const processing = await donation(campaignId);
    await setStatus((await request(subject, processing, 10_000)).id, 'PROCESSING');
    const suspended = await donation(await makeCampaign('SUSPENDED'));
    // Only a Campaign's Suspension freezes a release; a Trip's does not.
    const suspendedTrip = await tripFee(await makeTrip('SUSPENDED'));
    // A Refund of another Payment holds nothing back here.
    const approved = await donation(campaignId);
    await setStatus((await request(subject, approved, 10_000)).id, 'APPROVED');
    const stuck = [requested, processing, suspended];
    const before = await Promise.all(stuck.map(paymentRow));
    const now = new Date();

    expect(await escrow.releaseMaturedEscrow(undefined, now)).toEqual({ releasedCount: 2, consideredCount: 5 });
    expect(await releaseOf(suspendedTrip)).toHaveLength(2);

    expect(await Promise.all(stuck.map(paymentRow))).toEqual(
      before.map((row) => ({ ...row, escrowSweepDeferredAt: now, updatedAt: expect.any(Date) })),
    );
    expect(await releaseOf(approved)).toEqual(releaseLegs(approved, 90_000, { campaignId }));
  });

  it('reads never-deferred first, then oldest release, then id, up to the scan limit', async () => {
    const campaignId = await makeCampaign();
    const at = new Date(Date.now() - 5 * MS_PER_DAY);
    const older = new Date(at.getTime() - MS_PER_DAY);
    const deferred = await donation(campaignId, { id: 'order-a', escrowReleaseAt: older, escrowSweepDeferredAt: older });
    // Written in the reverse of id order.
    const third = await donation(campaignId, { id: 'order-d', escrowReleaseAt: at });
    const second = await donation(campaignId, { id: 'order-c', escrowReleaseAt: at });
    const first = await donation(campaignId, { id: 'order-z', escrowReleaseAt: older });
    const released = async () => {
      const { rows } = await real.pool.query(
        `SELECT id FROM "Payment" WHERE id LIKE 'order-%' AND "escrowReleasedAt" IS NOT NULL ORDER BY "escrowReleasedAt"`,
      );
      return rows.map((r) => r.id as string);
    };

    expect(await escrow.releaseMaturedEscrow(undefined, new Date(), { scanLimit: 0 })).toEqual({ releasedCount: 0, consideredCount: 0 });
    for (const expected of [[first], [first, second], [first, second, third], [first, second, third, deferred]]) {
      expect(await escrow.releaseMaturedEscrow(undefined, new Date(), { scanLimit: 1 })).toEqual({ releasedCount: 1, consideredCount: 1 });
      expect(await released()).toEqual(expected);
    }
  });

  it('reads the same freeze entries through either client, and refuses the same missing journal', async () => {
    const campaignId = await makeCampaign();
    const payment = await donation(campaignId, { providerFee: 3_333 });
    const subject = { type: 'campaign', campaignId } as const;
    const one = await request(subject, payment, 10_000);
    const two = await request(subject, payment, 20_000);
    // Another Refund's journal stays out.
    await request(subject, payment, 30_000);
    const sorted = (rows: object[]) => rows.map((r) => JSON.stringify(r, Object.keys(r).sort())).sort();
    const { readRefundFreezeEntries } = await import('./refund-standing');

    const viaPrisma = await prisma.$transaction((tx) => readRefundFreezeEntries(tx, [one.id, two.id]));
    const viaDrizzle = await readRefundFreezeEntries(app.db, [one.id, two.id]);

    expect(viaPrisma).toHaveLength(6);
    expect(sorted(viaDrizzle)).toEqual(sorted(viaPrisma));
    for (const client of [prisma, app.db]) {
      await expect(readRefundFreezeEntries(client, [one.id, 'missing'])).rejects.toThrow('missing');
    }
  });

  it('goes on past a Payment whose release fails, leaving it unclaimed', async () => {
    const campaignId = await makeCampaign();
    const broken = await donation(campaignId, { escrowReleaseAt: new Date(Date.now() - 3 * MS_PER_DAY) });
    // A standing Refund with no freeze journal.
    await prisma.refund.create({ data: { paymentId: broken, amount: 1_000, reason: 'x', status: 'COMPLETED', requestedById: await makeUser() } });
    const fine = await donation(campaignId);
    const before = await paymentRow(broken);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await escrow.releaseMaturedEscrow()).toEqual({ releasedCount: 1, consideredCount: 2 });
    expect(await paymentRow(broken)).toEqual(before);
    expect(await releaseOf(fine)).toHaveLength(2);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(broken), expect.any(Error));
    log.mockRestore();
  });

  it('releases once when two sweeps run at once', async () => {
    const campaignId = await makeCampaign();
    const payments = [await donation(campaignId), await donation(campaignId), await donation(campaignId)];

    // The loser stops at its claim; it never reaches the ledger.
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Both sweeps have listed the three Payments once they wait on the Campaign.
    const holder = await real.pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM "Campaign" WHERE id = $1 FOR UPDATE', [campaignId]);
    const sweeps = Promise.all([escrow.releaseMaturedEscrow(), escrow.releaseMaturedEscrow()]);
    const waiting = await blockedStatements(real.pool, 2, sweeps);
    await holder.query('COMMIT');
    holder.release();
    const [a, b] = await sweeps;

    expect(waiting).toHaveLength(2);
    expect(a.releasedCount + b.releasedCount).toBe(3);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
    for (const payment of payments) expect(await releaseOf(payment)).toHaveLength(2);
  });

  it('does not stamp a deferred Payment that was released before the stamp landed', async () => {
    const campaignId = await makeCampaign();
    const payment = await donation(campaignId);
    await request({ type: 'campaign', campaignId }, payment, 10_000);
    const holder = await real.pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM "Payment" WHERE id = $1 FOR UPDATE', [payment]);
    const sweep = escrow.releaseMaturedEscrow();
    expect(await blockedStatements(real.pool, 1, sweep)).toEqual([expect.stringMatching(/^update "Payment"/i)]);
    await holder.query('UPDATE "Payment" SET "escrowReleasedAt" = now() WHERE id = $1', [payment]);
    await holder.query('COMMIT');
    holder.release();

    await sweep;
    expect((await paymentRow(payment)).escrowSweepDeferredAt).toBeNull();
  });

  it('waits for a Refund being requested on the Campaign, then defers for it', async () => {
    const campaignId = await makeCampaign();
    const payment = await donation(campaignId);
    const requestedById = await makeUser();
    let sweep!: ReturnType<typeof escrow.releaseMaturedEscrow>;

    await prisma.$transaction(async (tx) => {
      await refunds.createRefund(tx, {
        subject: { type: 'campaign', campaignId }, paymentId: payment, amount: 40_000, reason: 'x', requestedById,
      });
      sweep = escrow.releaseMaturedEscrow();
      const blocked = await blockedStatements(real.pool, 1, sweep);
      expect(blocked).toEqual([expect.stringMatching(/FROM "Campaign" WHERE id = \$1 FOR UPDATE/)]);
    });

    expect(await sweep).toEqual({ releasedCount: 0, consideredCount: 1 });
    expect((await paymentRow(payment)).escrowReleasedAt).toBeNull();
    expect(await releaseOf(payment)).toEqual([]);
  });

  it('holds the Campaign lock through its release, so a Refund requested meanwhile draws on the balance', async () => {
    const campaignId = await makeCampaign();
    const payment = await donation(campaignId);
    await prisma.$transaction((tx) =>
      ledger.postTransaction(tx, ledger.paymentSettledLegs({ subject: { type: 'campaign', campaignId }, grossAmount: 100_000, providerFee: 0, platformFee: 0 }), {
        merchantEntity: 'YAYASAN', paymentId: payment,
      }),
    );
    const holder = await real.pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM "Payment" WHERE id = $1 FOR UPDATE', [payment]);
    // The sweep takes the Campaign, then stops on the Payment row held here.
    const sweep = escrow.releaseMaturedEscrow();
    expect(await blockedStatements(real.pool, 1, sweep)).toHaveLength(1);
    const refund = request({ type: 'campaign', campaignId }, payment, 40_000);
    expect(await blockedStatements(real.pool, 2, refund)).toHaveLength(2);
    await holder.query('COMMIT');
    holder.release();

    expect(await sweep).toEqual({ releasedCount: 1, consideredCount: 1 });
    const debit = (await legs(`refund-requested-${(await refund).id}`)).find((l) => l.direction === 'DEBIT');
    expect(debit).toMatchObject({ account: 'CAMPAIGN_BALANCE', amount: 40_000 });
  });
});
