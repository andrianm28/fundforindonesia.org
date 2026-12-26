import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// Mock prisma wholesale, matching src/app/api/webhooks/[provider]/route.test.ts
// and the payout tests. The fake tx below runs the real ledger's
// count/createMany (same simulation as src/lib/money/ledger.test.ts), so
// postTransaction is exercised for real -- assertions below check the rows
// actually handed to ledgerEntry.createMany, not merely that some function
// was called.
vi.mock('@/lib/prisma', () => ({
  prisma: {
    payment: { findMany: vi.fn(), updateMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));

vi.mock('@/db', async () => {
  const { prisma } = await import('@/lib/prisma');
  const { escrowDb } = await import('../../../tests/support/escrow-db');
  return { db: escrowDb(prisma) };
});

import { prisma } from '@/lib/prisma';
import { releaseMaturedEscrow, ESCROW_HOLD_DAYS, ESCROW_RELEASE_SWEEP_LIMIT, ESCROW_RELEASE_SWEEP_SCAN_LIMIT } from './escrow';

const mockPaymentFindMany = prisma.payment.findMany as unknown as Mock;
// Ticket 15's end-of-call batch stamp (prisma.payment.updateMany, top-level
// -- distinct from the per-release tx.payment.updateMany claim inside each
// payment's own transaction below).
const mockPaymentUpdateMany = prisma.payment.updateMany as unknown as Mock;
const mockTransaction = prisma.$transaction as unknown as Mock;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

type PaymentRow = {
  id: string;
  amount: number;
  providerFee: number;
  // Payment.platformFee is NOT NULL DEFAULT 0 in the schema, so the database
  // itself never hands back an absent one. Typed to allow it anyway, because
  // `?? 0` is the only thing standing between a nullish one and a stranded
  // Payment -- see the "nullish platformFee" test below.
  platformFee: number | null | undefined;
  // Payment.merchantEntity is NOT NULL DEFAULT YAYASAN (ADR 0027); the release is
  // booked to the Payment's own merchant.
  merchantEntity: 'YAYASAN' | 'BADAN_USAHA';
  status: string;
  escrowReleaseAt: Date | null;
  escrowReleasedAt: Date | null;
  // Ticket 15: null means "never skipped by a permanent guard" -- the
  // default every real Payment starts at, migration 20260930090000 adds no
  // backfill either. Set only by releaseMaturedEscrow itself (frozen/
  // deferred), cleared on release, never touched by a test's own setup.
  escrowSweepDeferredAt: Date | null;
  // Exactly one of these is ever set -- mirrors Payment.donationId/registrationId
  // in the real schema, where the two are mutually exclusive.
  campaignId: string | null;
  tripId: string | null;
};

type LedgerRow = {
  transactionId: string;
  direction: 'DEBIT' | 'CREDIT';
  amount: number;
  account: string;
  campaignId: string | null;
  volunteerTripId?: string | null;
  paymentId?: string | null;
};

// `id` is what ties a Refund to the freeze journal it posted: the sweep reads
// the ledger rows whose transactionId is `refund-requested-<id>`
// (refundFreezeTransactionId, ./ledger.ts).
type RefundRow = { id: string; paymentId: string; amount: number; status: string };

/** What the subject guard reads under its row lock (src/lib/subject-guard.ts). */
const ACTIVE_CAMPAIGN = { creatorId: 'fundraiser-1', isDemo: false, lifecycleStatus: 'ACTIVE', deadline: null };
const ACTIVE_TRIP = { fundraiserId: 'trip-fundraiser-1', status: 'ACTIVE' };

function makePayment(overrides: Partial<PaymentRow> = {}): PaymentRow {
  return {
    id: 'payment-1',
    amount: 100_000,
    providerFee: 0,
    // No Platform Fee unless a test asks for one: what the schema's DEFAULT 0
    // gives every Payment created without a rule in force.
    platformFee: 0,
    merchantEntity: 'YAYASAN',
    status: 'PAID',
    escrowReleaseAt: new Date(Date.now() - MS_PER_DAY), // matured yesterday
    escrowReleasedAt: null,
    escrowSweepDeferredAt: null,
    campaignId: 'campaign-1',
    tripId: null,
    ...overrides,
  };
}

/**
 * A fake "database": a mutable map of Payment rows, a mutable array of
 * LedgerEntry rows, and a fixed list of Refund rows, wired up so
 * `prisma.payment.findMany` applies the exact where-shape releaseMaturedEscrow
 * queries with, and `prisma.$transaction` hands the callback a tx whose
 * $queryRaw/payment.updateMany/refund.findMany/ledgerEntry.* are real enough
 * for postTransaction to run unmocked.
 */
type SubjectRows = {
  /** Campaign rows by id; any Campaign not listed reads as ACTIVE_CAMPAIGN. */
  campaigns?: Record<string, typeof ACTIVE_CAMPAIGN | { creatorId: string; isDemo: boolean; lifecycleStatus: string; deadline: Date | null }>;
  /** Trip rows by id; any Trip not listed reads as ACTIVE_TRIP. */
  trips?: Record<string, { fundraiserId: string; status: string }>;
};

function makeDb(
  payments: PaymentRow[],
  ledgerRows: LedgerRow[] = [],
  refunds: RefundRow[] = [],
  subjectRows: SubjectRows = {},
) {
  const paymentState = new Map(payments.map((p) => [p.id, { ...p }]));
  // Mutable, so a test can commit a Suspension or its lift between sweeps.
  const campaigns = { ...(subjectRows.campaigns ?? {}) };
  const trips = { ...(subjectRows.trips ?? {}) };
  const rows: LedgerRow[] = [...ledgerRows];
  // Every $queryRaw call across every transaction this makeDb's mockTransaction
  // hands out, in order -- so a test can assert which table a given release
  // actually locked (the tagged-template strings array joins back into the
  // literal SQL text).
  const queryRawCalls: TemplateStringsArray[] = [];

  mockPaymentFindMany.mockImplementation(
    async ({ where, take }: { where: Record<string, unknown>; take?: number }) => {
      const now = (where.escrowReleaseAt as { lte: Date }).lte;
      const campaignFilter = (where.donation as { campaignId: string } | undefined)?.campaignId;
      const tripFilter = (where.registration as { batch: { tripId: string } } | undefined)?.batch?.tripId;
      let matches = Array.from(paymentState.values()).filter(
        (p) =>
          p.status === where.status &&
          p.escrowReleaseAt !== null &&
          p.escrowReleaseAt.getTime() <= now.getTime() &&
          p.escrowReleasedAt === null &&
          (!campaignFilter || p.campaignId === campaignFilter) &&
          (!tripFilter || p.tripId === tripFilter),
      );
      // Mirrors releaseMaturedEscrow's own single-query `orderBy: [{
      // escrowSweepDeferredAt: { sort: 'asc', nulls: 'first' } },
      // { escrowReleaseAt: 'asc' }, { id: 'asc' }]` (ticket 15). NOTE: this
      // reimplements that ordering by hand over an in-memory array -- an
      // approximation of Prisma's actual ORDER-BY-NULLS SQL semantics, not a
      // test that exercises Prisma or Postgres themselves. The rotation
      // itself is proved against a real Postgres in
      // src/__tests__/integration/escrow-sweep-rotation.test.ts; this file's
      // job is everything else (guards, fee math, idempotency) that does not
      // need a real database to prove.
      matches = matches.sort((a, b) => {
        const aDeferred = a.escrowSweepDeferredAt?.getTime() ?? null;
        const bDeferred = b.escrowSweepDeferredAt?.getTime() ?? null;
        if (aDeferred !== bDeferred) {
          if (aDeferred === null) return -1;
          if (bDeferred === null) return 1;
          return aDeferred - bDeferred;
        }
        const byMaturity = a.escrowReleaseAt!.getTime() - b.escrowReleaseAt!.getTime();
        if (byMaturity !== 0) return byMaturity;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      return matches.slice(0, take ?? matches.length).map((p) =>
        p.campaignId != null
          ? {
              id: p.id,
              amount: p.amount,
              providerFee: p.providerFee,
              platformFee: p.platformFee,
              merchantEntity: p.merchantEntity,
              donationId: `donation-${p.id}`,
              registrationId: null,
              donation: { campaignId: p.campaignId },
              registration: null,
            }
          : {
              id: p.id,
              amount: p.amount,
              providerFee: p.providerFee,
              platformFee: p.platformFee,
              merchantEntity: p.merchantEntity,
              donationId: null,
              registrationId: `registration-${p.id}`,
              donation: null,
              registration: { batch: { tripId: p.tripId } },
            },
      );
    },
  );

  function makeTx() {
    return {
      $queryRaw: vi.fn((strings: TemplateStringsArray) => {
        queryRawCalls.push(strings);
        return Promise.resolve([{ id: 'locked' }]);
      }),
      // The subject row the guard reads under that lock.
      campaign: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => campaigns[where.id] ?? ACTIVE_CAMPAIGN),
      },
      volunteerTrip: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => trips[where.id] ?? ACTIVE_TRIP),
      },
      payment: {
        updateMany: vi.fn(async ({ where, data }: { where: { id: string; escrowReleasedAt: null }; data: Record<string, unknown> }) => {
          const row = paymentState.get(where.id);
          if (!row || row.escrowReleasedAt !== where.escrowReleasedAt) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        }),
      },
      refund: {
        findMany: vi.fn(async ({ where }: { where: { paymentId: string } }) =>
          refunds
            .filter((r) => r.paymentId === where.paymentId)
            .map((r) => ({ id: r.id, amount: r.amount, status: r.status })),
        ),
      },
      ledgerEntry: {
        // The freeze journals the sweep reads back (escrowTakenByRefunds in
        // ./escrow.ts), selected by transactionId exactly as it asks.
        findMany: vi.fn(async ({ where }: { where: { transactionId: { in: string[] } } }) =>
          rows.filter((r) => where.transactionId.in.includes(r.transactionId)),
        ),
        count: vi.fn(async ({ where }: { where: { transactionId: string } }) =>
          rows.filter((r) => r.transactionId === where.transactionId).length,
        ),
        createMany: vi.fn(async ({ data }: { data: LedgerRow[] }) => {
          rows.push(...data);
          return { count: data.length };
        }),
      },
    };
  }

  mockTransaction.mockImplementation(async (cb: (tx: ReturnType<typeof makeTx>) => unknown) => cb(makeTx()));

  // Ticket 15's end-of-call batch stamp -- see releaseMaturedEscrow's own
  // comment on permanentlySkippedIds for why this is a plain top-level
  // prisma.payment.updateMany rather than something inside a payment's own
  // release transaction.
  mockPaymentUpdateMany.mockImplementation(
    async ({ where, data }: { where: { id: { in: string[] }; escrowReleasedAt: null }; data: Record<string, unknown> }) => {
      let count = 0;
      for (const id of where.id.in) {
        const row = paymentState.get(id);
        if (!row || row.escrowReleasedAt !== where.escrowReleasedAt) continue;
        Object.assign(row, data);
        count++;
      }
      return { count };
    },
  );

  return { paymentState, rows, queryRawCalls, campaigns };
}

const SUSPENDED_CAMPAIGN = { ...ACTIVE_CAMPAIGN, lifecycleStatus: 'SUSPENDED' };

describe('releaseMaturedEscrow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("books the release to the Payment's own merchant entity, never a default (ADR 0027)", async () => {
    const eightDaysAgo = new Date(Date.now() - 8 * MS_PER_DAY);
    const { rows } = makeDb([
      makePayment({ id: 'payment-yayasan', merchantEntity: 'YAYASAN', escrowReleaseAt: eightDaysAgo, campaignId: 'campaign-1' }),
      makePayment({ id: 'payment-badan', merchantEntity: 'BADAN_USAHA', escrowReleaseAt: eightDaysAgo, campaignId: 'campaign-1' }),
    ]);

    await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

    const entityOf = (paymentId: string) =>
      rows.filter((r) => r.transactionId === `escrow-release:${paymentId}`).map((r) => (r as unknown as { merchantEntity: string }).merchantEntity);
    expect(entityOf('payment-yayasan')).toEqual(['YAYASAN', 'YAYASAN']);
    expect(entityOf('payment-badan')).toEqual(['BADAN_USAHA', 'BADAN_USAHA']);
  });

  it('releases a payment whose hold matured (8 days old, 7-day hold)', async () => {
    const eightDaysAgo = new Date(Date.now() - 8 * MS_PER_DAY);
    const { rows } = makeDb([
      makePayment({ id: 'payment-1', amount: 100_000, escrowReleaseAt: eightDaysAgo, campaignId: 'campaign-1' }),
    ]);

    const result = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

    expect(result).toEqual({ releasedCount: 1, consideredCount: 1 });

    const releaseLegs = rows.filter((r) => r.transactionId === 'escrow-release:payment-1');
    expect(releaseLegs).toHaveLength(2);
    const debit = releaseLegs.find((r) => r.direction === 'DEBIT')!;
    const credit = releaseLegs.find((r) => r.direction === 'CREDIT')!;
    expect(debit).toMatchObject({ account: 'ESCROW_HOLD', amount: 100_000, campaignId: 'campaign-1' });
    expect(credit).toMatchObject({ account: 'CAMPAIGN_BALANCE', amount: 100_000, campaignId: 'campaign-1' });
    // Debits equal credits: the ledger's fundamental invariant, checked
    // directly on the rows handed to createMany rather than trusted from
    // postTransaction merely having been called.
    expect(debit.amount).toBe(credit.amount);
  });

  it('does not release a payment whose hold has not matured yet (6 days old, 7-day hold)', async () => {
    const sixDaysAgo = new Date(Date.now() - 6 * MS_PER_DAY);
    const notYetMatured = new Date(sixDaysAgo.getTime() + ESCROW_HOLD_DAYS * MS_PER_DAY); // 1 day from now
    const { rows } = makeDb([makePayment({ id: 'payment-1', escrowReleaseAt: notYetMatured, campaignId: 'campaign-1' })]);

    const result = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

    expect(result).toEqual({ releasedCount: 0, consideredCount: 0 });
    expect(rows.filter((r) => r.transactionId === 'escrow-release:payment-1')).toHaveLength(0);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('never sweeps a payment refused for an amount mismatch (PENDING, escrowReleaseAt null)', async () => {
    const { rows } = makeDb([
      makePayment({ id: 'payment-1', status: 'PENDING', escrowReleaseAt: null, campaignId: 'campaign-1' }),
    ]);

    const result = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

    expect(result).toEqual({ releasedCount: 0, consideredCount: 0 });
    expect(rows).toHaveLength(0);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('never sweeps a payment that has moved to REFUNDED, even if its hold looks matured', async () => {
    // A fully-refunded payment's status moves off PAID -- excluded by the
    // query itself so this never even reaches the per-payment refund lookup.
    const { rows } = makeDb([makePayment({ id: 'payment-1', status: 'REFUNDED', campaignId: 'campaign-1' })]);

    const result = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

    expect(result).toEqual({ releasedCount: 0, consideredCount: 0 });
    expect(rows).toHaveLength(0);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('stamps a fully-refunded payment (refund COMPLETED -- a final outcome) and never reconsiders it', async () => {
    const { rows, paymentState } = makeDb(
      [makePayment({ id: 'payment-1', amount: 50_000, campaignId: 'campaign-1' })],
      // The refund's freeze took the whole 50_000 out of ESCROW_HOLD (this
      // Payment carries no fees), which is what the sweep reads back.
      [{ transactionId: 'refund-requested-refund-1', direction: 'DEBIT', account: 'ESCROW_HOLD', amount: 50_000, campaignId: 'campaign-1' }],
      [{ id: 'refund-1', paymentId: 'payment-1', amount: 50_000, status: 'COMPLETED' }],
    );

    const firstSweep = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

    // Claimed and finished -- escrowReleasedAt is stamped so this payment is
    // not reconsidered by every future sweep -- but nothing was posted,
    // because this payment's own refund already accounts for its full net.
    expect(firstSweep).toEqual({ releasedCount: 1, consideredCount: 1 });
    expect(paymentState.get('payment-1')!.escrowReleasedAt).not.toBeNull();
    expect(rows.filter((r) => r.transactionId === 'escrow-release:payment-1')).toHaveLength(0);

    // A later sweep never reconsiders it: escrowReleasedAt is no longer
    // null, so it drops out of the query's own predicate.
    const secondSweep = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });
    expect(secondSweep).toEqual({ releasedCount: 0, consideredCount: 0 });
  });

  it(
    'defers a payment with an in-flight refund rather than stamping it prematurely, then finishes it ' +
      'once the refund resolves',
    async () => {
      // The stranding bug: if the sweep stamped escrowReleasedAt while a
      // refund was still REQUESTED (treating the undecided amount as
      // refunded, i.e. releasing 0), and that refund later came back
      // REJECTED, the money would sit in ESCROW_HOLD forever with nothing
      // left to ever release it -- escrowReleasedAt is not null, so no
      // future sweep would ever look at this payment again.
      const refunds: RefundRow[] = [{ id: 'refund-1', paymentId: 'payment-1', amount: 100_000, status: 'REQUESTED' }];
      const { rows, paymentState } = makeDb(
        [makePayment({ id: 'payment-1', amount: 100_000, campaignId: 'campaign-1' })],
        [],
        refunds,
      );

      const firstSweep = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

      // Deferred, not finished: no claim, no post. The payment is still
      // eligible for a later sweep.
      expect(firstSweep).toEqual({ releasedCount: 0, consideredCount: 1 });
      expect(paymentState.get('payment-1')!.escrowReleasedAt).toBeNull();
      expect(rows.filter((r) => r.transactionId === 'escrow-release:payment-1')).toHaveLength(0);

      // The refund is later rejected -- the donor keeps nothing back, so the
      // money is genuinely the campaign's.
      refunds[0].status = 'REJECTED';

      const secondSweep = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

      expect(secondSweep).toEqual({ releasedCount: 1, consideredCount: 1 });
      expect(paymentState.get('payment-1')!.escrowReleasedAt).not.toBeNull();
      const releaseLegs = rows.filter((r) => r.transactionId === 'escrow-release:payment-1');
      expect(releaseLegs.find((r) => r.direction === 'CREDIT')).toMatchObject({
        account: 'CAMPAIGN_BALANCE',
        amount: 100_000,
      });
    },
  );

  it('ignores a REJECTED refund -- it never moved money, so it does not reduce the release', async () => {
    const { rows } = makeDb(
      [makePayment({ id: 'payment-1', amount: 50_000, campaignId: 'campaign-1' })],
      [],
      [{ id: 'refund-1', paymentId: 'payment-1', amount: 50_000, status: 'REJECTED' }],
    );

    await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

    const releaseLegs = rows.filter((r) => r.transactionId === 'escrow-release:payment-1');
    expect(releaseLegs.find((r) => r.direction === 'CREDIT')).toMatchObject({ amount: 50_000 });
  });

  it(
    "releases exactly the Payment's own remaining NET after a partial refund made while escrow was still " +
      'held, per the freeze-splits-the-fee design (regression for the fee-stranding bug the prior, ' +
      'settlement-time fee-split design had)',
    async () => {
      // Gross 100_000, Provider Fee 5_000, settled to ESCROW_HOLD net 95_000.
      // A 40_000 partial refund's freeze (refundRequestedLegs, ./ledger.ts)
      // debits ESCROW_HOLD only its own NET share -- 40_000 minus its
      // proportional fee share (providerFeePortionFor(payment, 40_000, []) =
      // ceilMulDiv(5_000, 40_000, 100_000) = 2_000), i.e. 38_000 -- never the
      // full 40_000 Gross. If releaseMaturedEscrow instead subtracted the
      // refund's GROSS amount (the bug this regression test catches), it
      // would try to release 95_000 - 40_000 = 55_000, 2_000 short of the
      // 57_000 actually sitting in ESCROW_HOLD, permanently stranding that
      // 2_000 with no future sweep ever able to reach it (escrowReleasedAt
      // is stamped for good the moment this release posts).
      const { rows } = makeDb(
        [makePayment({ id: 'payment-1', amount: 100_000, providerFee: 5_000, campaignId: 'campaign-1' })],
        [
          { transactionId: 'settle-1', direction: 'CREDIT', account: 'ESCROW_HOLD', amount: 95_000, campaignId: 'campaign-1' },
          { transactionId: 'refund-requested-refund-1', direction: 'DEBIT', account: 'ESCROW_HOLD', amount: 38_000, campaignId: 'campaign-1' },
        ],
        [{ id: 'refund-1', paymentId: 'payment-1', amount: 40_000, status: 'COMPLETED' }],
      );

      const result = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

      expect(result).toEqual({ releasedCount: 1, consideredCount: 1 });
      const releaseLegs = rows.filter((r) => r.transactionId === 'escrow-release:payment-1');
      expect(releaseLegs.find((r) => r.direction === 'DEBIT')).toMatchObject({ account: 'ESCROW_HOLD', amount: 57_000 });
      expect(releaseLegs.find((r) => r.direction === 'CREDIT')).toMatchObject({ account: 'CAMPAIGN_BALANCE', amount: 57_000 });
      // Nothing left stranded: settled 95_000, minus the freeze's 38_000
      // net-share debit, minus this release's 57_000 -- exactly 0.
      const escrowNet = rows
        .filter((r) => r.account === 'ESCROW_HOLD' && r.campaignId === 'campaign-1')
        .reduce((s, r) => s + (r.direction === 'CREDIT' ? r.amount : -r.amount), 0);
      expect(escrowNet).toBe(0);
    },
  );

  it(
    'subtracts a refund\'s Platform Fee share as well as its Provider Fee share, releasing exactly what the ' +
      "refund's freeze left behind in ESCROW_HOLD",
    async () => {
      // Gross 100_000, Provider Fee 5_000, Platform Fee 2_500, so Settlement
      // credited ESCROW_HOLD exactly 92_500. A 50_000 refund made while the
      // hold was still on splits BOTH fees out at freeze time
      // (refundRequestedLegs, ./ledger.ts, netPortion = amount -
      // platformFeePortion - providerFeePortion, called with both portions in
      // createRefund):
      //   platformFeePortion = ceilMulDiv(2_500, 50_000, 100_000) = 1_250
      //   providerFeePortion = ceilMulDiv(5_000, 50_000, 100_000) = 2_500
      //   -> ESCROW_HOLD debited 50_000 - 1_250 - 2_500 = 46_250, leaving
      //      92_500 - 46_250 = 46_250 still held.
      // Subtracting only the Provider Fee's share (as the sweep once did)
      // releases 92_500 - 47_500 = 45_000: 1_250 short of what is really
      // there. Nothing rejects that -- postTransaction never checks a
      // per-account balance -- and escrowReleasedAt is stamped for good the
      // moment the release posts, so those 1_250 sit in ESCROW_HOLD
      // permanently, invisible to every future sweep.
      const { rows } = makeDb(
        [makePayment({ id: 'payment-1', amount: 100_000, providerFee: 5_000, platformFee: 2_500, campaignId: 'campaign-1' })],
        [
          { transactionId: 'settle-1', direction: 'CREDIT', account: 'ESCROW_HOLD', amount: 92_500, campaignId: 'campaign-1' },
          { transactionId: 'refund-requested-refund-1', direction: 'DEBIT', account: 'ESCROW_HOLD', amount: 46_250, campaignId: 'campaign-1' },
          { transactionId: 'refund-requested-refund-1', direction: 'DEBIT', account: 'PLATFORM_FEE', amount: 1_250, campaignId: null },
          { transactionId: 'refund-requested-refund-1', direction: 'DEBIT', account: 'REFUND_COST', amount: 2_500, campaignId: null },
        ],
        [{ id: 'refund-1', paymentId: 'payment-1', amount: 50_000, status: 'COMPLETED' }],
      );

      const result = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

      expect(result).toEqual({ releasedCount: 1, consideredCount: 1 });
      const releaseLegs = rows.filter((r) => r.transactionId === 'escrow-release:payment-1');
      expect(releaseLegs.find((r) => r.direction === 'DEBIT')).toMatchObject({ account: 'ESCROW_HOLD', amount: 46_250 });
      expect(releaseLegs.find((r) => r.direction === 'CREDIT')).toMatchObject({ account: 'CAMPAIGN_BALANCE', amount: 46_250 });
      // Nothing stranded: settled 92_500, minus the freeze's 46_250 net-share
      // debit, minus this release's 46_250 -- exactly 0.
      const escrowNet = rows
        .filter((r) => r.account === 'ESCROW_HOLD' && r.campaignId === 'campaign-1')
        .reduce((s, r) => s + (r.direction === 'CREDIT' ? r.amount : -r.amount), 0);
      expect(escrowNet).toBe(0);
    },
  );

  it(
    "releases exactly what a Refund's freeze left in ESCROW_HOLD when an earlier Refund was rejected after " +
      'that freeze, rather than the figure worked out again from the Refunds still standing (prd-compliance 51)',
    async () => {
      // Gross 100_000, Provider Fee 3_333, Platform Fee 1_667: Net 95_000. Two
      // 50_000 Refunds were open at once.
      //
      // refund-1 was frozen against no earlier Refund, so its shares rounded up
      // whole: Provider Fee ceil(3_333 / 2) = 1_667 and Platform Fee
      // ceil(1_667 / 2) = 834, and it debited ESCROW_HOLD 50_000 - 1_667 - 834 =
      // 47_499. refund-2 was frozen with refund-1 still counted, so the
      // cumulative cap cut its shares to what the Payment had left, 3_333 -
      // 1_667 = 1_666 and 1_667 - 834 = 833, and it debited 50_000 - 1_666 - 833
      // = 47_501.
      //
      // refund-1 is then REJECTED (its freeze mirrored back, the credit below)
      // and refund-2 APPROVED. Worked out again from the Refunds that stand now,
      // refund-2 would be the only one: shares of 1_667 and 834, a debit of
      // 47_499, and a release of 95_000 - 47_499 = 47_501 -- two rupiah more
      // than the 47_499 ESCROW_HOLD actually holds.
      const { rows } = makeDb(
        [makePayment({ id: 'payment-1', amount: 100_000, providerFee: 3_333, platformFee: 1_667, campaignId: 'campaign-1' })],
        [
          { transactionId: 'settle-1', direction: 'CREDIT', account: 'ESCROW_HOLD', amount: 95_000, campaignId: 'campaign-1' },
          { transactionId: 'refund-requested-refund-1', direction: 'DEBIT', account: 'ESCROW_HOLD', amount: 47_499, campaignId: 'campaign-1' },
          { transactionId: 'refund-rejected-refund-1', direction: 'CREDIT', account: 'ESCROW_HOLD', amount: 47_499, campaignId: 'campaign-1' },
          { transactionId: 'refund-requested-refund-2', direction: 'DEBIT', account: 'ESCROW_HOLD', amount: 47_501, campaignId: 'campaign-1' },
        ],
        [
          { id: 'refund-1', paymentId: 'payment-1', amount: 50_000, status: 'REJECTED' },
          { id: 'refund-2', paymentId: 'payment-1', amount: 50_000, status: 'APPROVED' },
        ],
      );

      const result = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

      expect(result).toEqual({ releasedCount: 1, consideredCount: 1 });
      const releaseLegs = rows.filter((r) => r.transactionId === 'escrow-release:payment-1');
      expect(releaseLegs.find((r) => r.direction === 'DEBIT')).toMatchObject({ account: 'ESCROW_HOLD', amount: 47_499 });
      expect(releaseLegs.find((r) => r.direction === 'CREDIT')).toMatchObject({ account: 'CAMPAIGN_BALANCE', amount: 47_499 });
      // Read off the account: settled 95_000, refund-1 in and back out, refund-2's
      // 47_501 taken, and the 47_499 released -- exactly 0, not -2.
      const escrowNet = rows
        .filter((r) => r.account === 'ESCROW_HOLD' && r.campaignId === 'campaign-1')
        .reduce((s, r) => s + (r.direction === 'CREDIT' ? r.amount : -r.amount), 0);
      expect(escrowNet).toBe(0);
    },
  );

  it(
    'reads a Refund that ended FAILED after approval the same way as a rejected one: its freeze was mirrored back, ' +
      'so it took nothing out of ESCROW_HOLD (prd-compliance 51)',
    async () => {
      // The two Refunds of the test above, except refund-1 was approved and then
      // failed: its freeze and its approval are mirrored back (the credit below;
      // an approval posts no ESCROW_HOLD leg), and refund-2 is APPROVED. Counting
      // refund-1's freeze as taken as well would release nothing and strand
      // 47_499 in ESCROW_HOLD; working the shares out again from refund-2 alone
      // would release 47_501 and leave it at -2.
      const { rows } = makeDb(
        [makePayment({ id: 'payment-1', amount: 100_000, providerFee: 3_333, platformFee: 1_667, campaignId: 'campaign-1' })],
        [
          { transactionId: 'settle-1', direction: 'CREDIT', account: 'ESCROW_HOLD', amount: 95_000, campaignId: 'campaign-1' },
          { transactionId: 'refund-requested-refund-1', direction: 'DEBIT', account: 'ESCROW_HOLD', amount: 47_499, campaignId: 'campaign-1' },
          { transactionId: 'refund-failed-refund-1', direction: 'CREDIT', account: 'ESCROW_HOLD', amount: 47_499, campaignId: 'campaign-1' },
          { transactionId: 'refund-requested-refund-2', direction: 'DEBIT', account: 'ESCROW_HOLD', amount: 47_501, campaignId: 'campaign-1' },
        ],
        [
          { id: 'refund-1', paymentId: 'payment-1', amount: 50_000, status: 'FAILED' },
          { id: 'refund-2', paymentId: 'payment-1', amount: 50_000, status: 'APPROVED' },
        ],
      );

      const result = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

      expect(result).toEqual({ releasedCount: 1, consideredCount: 1 });
      const releaseLegs = rows.filter((r) => r.transactionId === 'escrow-release:payment-1');
      expect(releaseLegs.find((r) => r.direction === 'DEBIT')).toMatchObject({ account: 'ESCROW_HOLD', amount: 47_499 });
      expect(releaseLegs.find((r) => r.direction === 'CREDIT')).toMatchObject({ account: 'CAMPAIGN_BALANCE', amount: 47_499 });
      const escrowNet = rows
        .filter((r) => r.account === 'ESCROW_HOLD' && r.campaignId === 'campaign-1')
        .reduce((s, r) => s + (r.direction === 'CREDIT' ? r.amount : -r.amount), 0);
      expect(escrowNet).toBe(0);
    },
  );

  it(
    'refuses to release a Payment whose standing Refund has no freeze journal: nothing claimed, nothing posted, ' +
      'and the failure is logged rather than read as the Refund having taken nothing',
    async () => {
      // createRefund posts the freeze in the same transaction as the Refund, so
      // this should not happen. If it does, counting the Refund as having taken
      // nothing would release the whole 100_000 -- 40_000 of which the Refund
      // already holds back -- and stamp escrowReleasedAt for good.
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const { rows, paymentState } = makeDb(
          [makePayment({ id: 'payment-1', amount: 100_000, campaignId: 'campaign-1' })],
          [{ transactionId: 'settle-1', direction: 'CREDIT', account: 'ESCROW_HOLD', amount: 100_000, campaignId: 'campaign-1' }],
          [{ id: 'refund-1', paymentId: 'payment-1', amount: 40_000, status: 'COMPLETED' }],
        );

        const result = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

        expect(result).toEqual({ releasedCount: 0, consideredCount: 1 });
        expect(paymentState.get('payment-1')!.escrowReleasedAt).toBeNull();
        expect(rows.filter((r) => r.transactionId === 'escrow-release:payment-1')).toHaveLength(0);
        expect(consoleError).toHaveBeenCalledWith(
          expect.stringContaining('payment-1'),
          expect.objectContaining({ message: expect.stringContaining('refund-1') }),
        );
      } finally {
        consoleError.mockRestore();
      }
    },
  );

  it(
    "releases exactly the NET Settlement credited -- Gross minus BOTH fees -- so a Platform Fee already " +
      'recorded as platform revenue never lands in withdrawable Campaign Balance',
    async () => {
      // CONTEXT.md, Net: "Gross dikurangi Provider Fee dan Platform Fee".
      // paymentSettledLegs credits ESCROW_HOLD exactly that -- Gross 100_000,
      // Provider Fee 5_000, Platform Fee 2_500, so 92_500 -- and the release has
      // to move that same 92_500. Releasing `amount - providerFee` instead
      // over-draws ESCROW_HOLD by the Platform Fee (100_000 - 5_000 = 95_000
      // against 92_500 actually held, leaving it at -2_500) AND credits
      // Campaign Balance 2_500 the platform had already booked as PLATFORM_FEE
      // revenue -- money that is then withdrawable by a Payout. Nothing
      // rejects it: postTransaction never checks a per-account balance.
      const { rows } = makeDb(
        [makePayment({ id: 'payment-1', amount: 100_000, providerFee: 5_000, platformFee: 2_500, campaignId: 'campaign-1' })],
        [
          { transactionId: 'settle-1', direction: 'CREDIT', account: 'ESCROW_HOLD', amount: 92_500, campaignId: 'campaign-1' },
          { transactionId: 'settle-1', direction: 'CREDIT', account: 'PLATFORM_FEE', amount: 2_500, campaignId: null },
        ],
      );

      const result = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

      expect(result).toEqual({ releasedCount: 1, consideredCount: 1 });
      const releaseLegs = rows.filter((r) => r.transactionId === 'escrow-release:payment-1');
      expect(releaseLegs.find((r) => r.direction === 'DEBIT')).toMatchObject({ account: 'ESCROW_HOLD', amount: 92_500 });
      expect(releaseLegs.find((r) => r.direction === 'CREDIT')).toMatchObject({ account: 'CAMPAIGN_BALANCE', amount: 92_500 });

      // The whole point, read off the account rather than off the release legs:
      // every rupiah Settlement put in Escrow Hold is out of it and no more,
      // and the Platform Fee is still sitting only in PLATFORM_FEE.
      const escrowNet = rows
        .filter((r) => r.account === 'ESCROW_HOLD' && r.campaignId === 'campaign-1')
        .reduce((s, r) => s + (r.direction === 'CREDIT' ? r.amount : -r.amount), 0);
      expect(escrowNet).toBe(0);
      const withdrawn = rows
        .filter((r) => r.account === 'CAMPAIGN_BALANCE' && r.campaignId === 'campaign-1')
        .reduce((s, r) => s + r.amount, 0);
      expect(withdrawn).toBe(92_500);
    },
  );

  it(
    'releases a Payment carrying no Platform Fee (nullish platformFee) as Gross minus the Provider Fee alone, ' +
      'never releasing nothing at all',
    async () => {
      // The column is NOT NULL DEFAULT 0, so the database never returns a
      // nullish one -- but `?? 0` is what keeps an absent value from being
      // arithmetic rather than money. Left unguarded, `amount - providerFee -
      // undefined` is NaN, and `Math.max(0, NaN) > 0` is false: the sweep
      // would post nothing, still stamp escrowReleasedAt, and strand this
      // Payment's whole net in Escrow Hold with no later sweep able to reach
      // it. (`null` coerces to 0 in arithmetic on its own; `undefined` does
      // not, so that is the case worth pinning.)
      const { rows } = makeDb(
        [
          makePayment({ id: 'payment-undefined', amount: 100_000, providerFee: 5_000, platformFee: undefined, campaignId: 'campaign-1' }),
          makePayment({ id: 'payment-null', amount: 100_000, providerFee: 5_000, platformFee: null, campaignId: 'campaign-1' }),
        ],
        [{ transactionId: 'settle-1', direction: 'CREDIT', account: 'ESCROW_HOLD', amount: 95_000, campaignId: 'campaign-1' }],
      );

      const result = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

      // Both released -- a missing Platform Fee means "none was charged",
      // never "this Payment's money stays held forever".
      expect(result).toEqual({ releasedCount: 2, consideredCount: 2 });
      for (const id of ['payment-undefined', 'payment-null']) {
        const releaseLegs = rows.filter((r) => r.transactionId === `escrow-release:${id}`);
        expect(releaseLegs.find((r) => r.direction === 'DEBIT')).toMatchObject({ account: 'ESCROW_HOLD', amount: 95_000 });
        expect(releaseLegs.find((r) => r.direction === 'CREDIT')).toMatchObject({ account: 'CAMPAIGN_BALANCE', amount: 95_000 });
      }
    },
  );

  it(
    'caps a release at this payment\'s own net minus its own refunds, never at a sibling payment\'s ' +
      'still-held money in the same campaign-level ESCROW_HOLD account',
    async () => {
      // The exact scenario the campaign-wide cap got wrong: payment A is
      // matured and fully refunded (nothing left of its own); payment B is a
      // second, unrelated settlement sharing the same campaign's ESCROW_HOLD
      // account and still has its full 100_000 sitting there. Sweeping A must
      // release 0 -- not "borrow" B's still-held money under A's
      // transactionId, which is what capping against the campaign's overall
      // ESCROW_HOLD balance used to do.
      const { rows } = makeDb(
        [makePayment({ id: 'payment-A', amount: 100_000, campaignId: 'campaign-1' })],
        [
          { transactionId: 'settle-A', direction: 'CREDIT', account: 'ESCROW_HOLD', amount: 100_000, campaignId: 'campaign-1' },
          { transactionId: 'settle-B', direction: 'CREDIT', account: 'ESCROW_HOLD', amount: 100_000, campaignId: 'campaign-1' },
          // A's refund froze all of A's 100_000 out of the shared account.
          { transactionId: 'refund-requested-refund-A', direction: 'DEBIT', account: 'ESCROW_HOLD', amount: 100_000, campaignId: 'campaign-1' },
        ],
        [{ id: 'refund-A', paymentId: 'payment-A', amount: 100_000, status: 'COMPLETED' }],
      );

      const result = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

      // Released as in claimed and finished, with nothing to post. Asserted
      // so this cannot go green by the sweep failing on A instead.
      expect(result).toEqual({ releasedCount: 1, consideredCount: 1 });
      const releaseLegsA = rows.filter((r) => r.transactionId === 'escrow-release:payment-A');
      expect(releaseLegsA).toHaveLength(0);
      // Payment B's own settlement leg is the only thing left in the ledger
      // -- untouched, not partially consumed by A's release.
      expect(rows.filter((r) => r.transactionId === 'settle-B')).toHaveLength(1);
    },
  );

  it('posts one set of entries when two release sweeps race for the same matured payment', async () => {
    const { rows, paymentState } = makeDb([makePayment({ id: 'payment-1', amount: 100_000, campaignId: 'campaign-1' })]);

    // A strict FIFO mutex standing in for a real `SELECT ... FOR UPDATE` on
    // the Campaign row: whichever concurrent call reaches $queryRaw first
    // finishes its whole transaction (claim + post) before the other is
    // allowed to proceed, exactly mirroring how the two-transaction race
    // test for approvePayout is built
    // (src/app/api/campaigns/[slug]/payouts/[id]/approve/route.test.ts).
    let tail: Promise<void> = Promise.resolve();
    function enterLock(): Promise<() => void> {
      let release!: () => void;
      const next = new Promise<void>((resolve) => {
        release = resolve;
      });
      const acquired = tail.then(() => release);
      tail = next;
      return acquired;
    }

    mockTransaction.mockImplementation(async (cb: (tx: unknown) => unknown) => {
      let releaseLock: (() => void) | undefined;
      const tx = {
        $queryRaw: vi.fn(async () => {
          releaseLock = await enterLock();
          return [{ id: 'campaign-1' }];
        }),
        campaign: { findUnique: vi.fn(async () => ACTIVE_CAMPAIGN) },
        payment: {
          updateMany: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
            const row = paymentState.get(where.id);
            if (!row || row.escrowReleasedAt !== null) return { count: 0 };
            Object.assign(row, data);
            return { count: 1 };
          }),
        },
        refund: { findMany: vi.fn(async () => []) },
        ledgerEntry: {
          count: vi.fn(async ({ where }: { where: { transactionId: string } }) =>
            rows.filter((r) => r.transactionId === where.transactionId).length,
          ),
          createMany: vi.fn(async ({ data }: { data: LedgerRow[] }) => {
            rows.push(...data);
            return { count: data.length };
          }),
        },
      };
      try {
        return await cb(tx);
      } finally {
        releaseLock?.();
      }
    });

    const [resultA, resultB] = await Promise.all([
      releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' }),
      releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' }),
    ]);

    // Exactly one of the two sweeps actually released it -- the other found
    // it already claimed and did nothing further.
    expect(resultA.releasedCount + resultB.releasedCount).toBe(1);

    const releaseLegs = rows.filter((r) => r.transactionId === 'escrow-release:payment-1');
    expect(releaseLegs).toHaveLength(2);
    const debits = releaseLegs.filter((r) => r.direction === 'DEBIT').reduce((s, r) => s + r.amount, 0);
    const credits = releaseLegs.filter((r) => r.direction === 'CREDIT').reduce((s, r) => s + r.amount, 0);
    expect(debits).toBe(credits);
    expect(debits).toBe(100_000);
  });
});

describe('releaseMaturedEscrow -- trip-linked payments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('releases a matured Registration-linked payment into TRIP_BALANCE, locking VolunteerTrip not Campaign', async () => {
    const { rows, queryRawCalls } = makeDb([
      makePayment({ id: 'payment-1', amount: 100_000, campaignId: null, tripId: 'trip-1' }),
    ]);

    const result = await releaseMaturedEscrow({ type: 'trip', id: 'trip-1' });

    expect(result).toEqual({ releasedCount: 1, consideredCount: 1 });

    expect(queryRawCalls).toHaveLength(1);
    const lockQuery = queryRawCalls[0].join('');
    expect(lockQuery).toContain('VolunteerTrip');
    expect(lockQuery).not.toContain('Campaign');

    const releaseLegs = rows.filter((r) => r.transactionId === 'escrow-release:payment-1');
    expect(releaseLegs).toHaveLength(2);
    const debit = releaseLegs.find((r) => r.direction === 'DEBIT')!;
    const credit = releaseLegs.find((r) => r.direction === 'CREDIT')!;
    expect(debit).toMatchObject({ account: 'ESCROW_HOLD', amount: 100_000, volunteerTripId: 'trip-1' });
    expect(credit).toMatchObject({ account: 'TRIP_BALANCE', amount: 100_000, volunteerTripId: 'trip-1' });
    expect(debit.amount).toBe(credit.amount);
  });

  it(
    "releases to TRIP_BALANCE exactly what a Trip Fee Refund's freeze left in ESCROW_HOLD when an earlier Refund was " +
      'rejected after that freeze (prd-compliance 51)',
    async () => {
      // Gross 100_000, Provider Fee 3_333, no Platform Fee (a Trip Fee carries
      // none): Net 96_667. Two 50_000 Refunds were open at once. refund-1 took the
      // rounded-up Provider Fee share, 1_667, and debited 48_333; refund-2, frozen
      // with refund-1 still counted, was capped at the 1_666 the Payment had left
      // and debited 48_334. refund-1 is then REJECTED and refund-2 APPROVED. Worked
      // out again from refund-2 alone, its share would be 1_667 and the release
      // 48_334, one rupiah more than the 48_333 ESCROW_HOLD holds.
      const { rows } = makeDb(
        [makePayment({ id: 'payment-1', amount: 100_000, providerFee: 3_333, platformFee: 0, campaignId: null, tripId: 'trip-1' })],
        [
          { transactionId: 'settle-1', direction: 'CREDIT', account: 'ESCROW_HOLD', amount: 96_667, campaignId: null, volunteerTripId: 'trip-1' },
          { transactionId: 'refund-requested-refund-1', direction: 'DEBIT', account: 'ESCROW_HOLD', amount: 48_333, campaignId: null, volunteerTripId: 'trip-1' },
          { transactionId: 'refund-rejected-refund-1', direction: 'CREDIT', account: 'ESCROW_HOLD', amount: 48_333, campaignId: null, volunteerTripId: 'trip-1' },
          { transactionId: 'refund-requested-refund-2', direction: 'DEBIT', account: 'ESCROW_HOLD', amount: 48_334, campaignId: null, volunteerTripId: 'trip-1' },
        ],
        [
          { id: 'refund-1', paymentId: 'payment-1', amount: 50_000, status: 'REJECTED' },
          { id: 'refund-2', paymentId: 'payment-1', amount: 50_000, status: 'APPROVED' },
        ],
      );

      const result = await releaseMaturedEscrow({ type: 'trip', id: 'trip-1' });

      expect(result).toEqual({ releasedCount: 1, consideredCount: 1 });
      const releaseLegs = rows.filter((r) => r.transactionId === 'escrow-release:payment-1');
      expect(releaseLegs.find((r) => r.direction === 'DEBIT')).toMatchObject({ account: 'ESCROW_HOLD', amount: 48_333, volunteerTripId: 'trip-1' });
      expect(releaseLegs.find((r) => r.direction === 'CREDIT')).toMatchObject({ account: 'TRIP_BALANCE', amount: 48_333, volunteerTripId: 'trip-1' });
      const escrowNet = rows
        .filter((r) => r.account === 'ESCROW_HOLD' && r.volunteerTripId === 'trip-1')
        .reduce((s, r) => s + (r.direction === 'CREDIT' ? r.amount : -r.amount), 0);
      expect(escrowNet).toBe(0);
    },
  );

  it('does not affect a Campaign-linked payment in the same sweep call -- both subjects processed correctly in one pass', async () => {
    const { rows } = makeDb([
      makePayment({ id: 'payment-campaign', amount: 100_000, campaignId: 'campaign-1', tripId: null }),
      makePayment({ id: 'payment-trip', amount: 50_000, campaignId: null, tripId: 'trip-1' }),
    ]);

    const result = await releaseMaturedEscrow();

    expect(result).toEqual({ releasedCount: 2, consideredCount: 2 });

    const campaignLegs = rows.filter((r) => r.transactionId === 'escrow-release:payment-campaign');
    expect(campaignLegs.find((r) => r.direction === 'CREDIT')).toMatchObject({
      account: 'CAMPAIGN_BALANCE',
      amount: 100_000,
      campaignId: 'campaign-1',
    });

    const tripLegs = rows.filter((r) => r.transactionId === 'escrow-release:payment-trip');
    expect(tripLegs.find((r) => r.direction === 'CREDIT')).toMatchObject({
      account: 'TRIP_BALANCE',
      amount: 50_000,
      volunteerTripId: 'trip-1',
    });
  });
});

describe('releaseMaturedEscrow -- injected now (ticket 20 scheduled job)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('releases a payment matured under an injected `now`, driven directly rather than through the real clock', async () => {
    // escrowReleaseAt is in the future by the real clock, so this would not
    // release if the sweep still read Date.now() internally -- only passing
    // `now` explicitly makes it matured.
    const injectedNow = new Date(Date.now() + 30 * MS_PER_DAY);
    const { rows } = makeDb([
      makePayment({
        id: 'payment-1',
        amount: 100_000,
        escrowReleaseAt: new Date(Date.now() + 10 * MS_PER_DAY),
        campaignId: 'campaign-1',
      }),
    ]);

    const result = await releaseMaturedEscrow(undefined, injectedNow);

    expect(result).toEqual({ releasedCount: 1, consideredCount: 1 });
    expect(rows.filter((r) => r.transactionId === 'escrow-release:payment-1')).toHaveLength(2);
  });

  it('does not release a payment matured by the real clock when the injected `now` is still before its hold matures', async () => {
    const injectedNow = new Date(Date.now() - 30 * MS_PER_DAY);
    const { rows } = makeDb([
      // Matured "yesterday" by the real clock (makePayment's default), but
      // injectedNow is 30 days in the past -- well before that.
      makePayment({ id: 'payment-1', amount: 100_000, campaignId: 'campaign-1' }),
    ]);

    const result = await releaseMaturedEscrow(undefined, injectedNow);

    expect(result).toEqual({ releasedCount: 0, consideredCount: 0 });
    expect(rows).toHaveLength(0);
  });
});

describe('releaseMaturedEscrow -- a Suspended Campaign', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('leaves a Suspended Campaign\'s matured money in Escrow Hold: no ledger legs, not stamped released', async () => {
    const { rows, paymentState } = makeDb(
      [makePayment({ id: 'payment-1', amount: 100_000, campaignId: 'campaign-1' })],
      [],
      [],
      { campaigns: { 'campaign-1': SUSPENDED_CAMPAIGN } },
    );

    const result = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

    expect(result).toEqual({ releasedCount: 0, consideredCount: 1 });
    expect(rows).toEqual([]);
    expect(paymentState.get('payment-1')!.escrowReleasedAt).toBeNull();
  });

  it('releases the held money on the first sweep after the Suspension is lifted', async () => {
    const { rows, campaigns } = makeDb(
      [makePayment({ id: 'payment-1', amount: 100_000, campaignId: 'campaign-1' })],
      [],
      [],
      { campaigns: { 'campaign-1': SUSPENDED_CAMPAIGN } },
    );
    await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

    // The lift commits: the Campaign is back to its prior status.
    campaigns['campaign-1'] = { ...ACTIVE_CAMPAIGN, lifecycleStatus: 'COMPLETED' };
    const result = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

    expect(result).toEqual({ releasedCount: 1, consideredCount: 1 });
    const releaseLegs = rows.filter((r) => r.transactionId === 'escrow-release:payment-1');
    expect(releaseLegs).toEqual([
      expect.objectContaining({ account: 'ESCROW_HOLD', direction: 'DEBIT', amount: 100_000, campaignId: 'campaign-1' }),
      expect.objectContaining({ account: 'CAMPAIGN_BALANCE', direction: 'CREDIT', amount: 100_000, campaignId: 'campaign-1' }),
    ]);
  });

  it('still releases every other subject in the same sweep, including a Trip that is itself SUSPENDED', async () => {
    const { rows } = makeDb(
      [
        makePayment({ id: 'payment-suspended', amount: 100_000, campaignId: 'campaign-1' }),
        makePayment({ id: 'payment-other', amount: 70_000, campaignId: 'campaign-2' }),
        makePayment({ id: 'payment-trip', amount: 50_000, campaignId: null, tripId: 'trip-1' }),
      ],
      [],
      [],
      {
        campaigns: { 'campaign-1': SUSPENDED_CAMPAIGN },
        // A Trip keeps today's rule (ADR 0014): its own status does not hold its escrow.
        trips: { 'trip-1': { ...ACTIVE_TRIP, status: 'SUSPENDED' } },
      },
    );

    const result = await releaseMaturedEscrow();

    expect(result).toEqual({ releasedCount: 2, consideredCount: 3 });
    expect(rows.filter((r) => r.transactionId === 'escrow-release:payment-suspended')).toEqual([]);
    expect(rows.find((r) => r.transactionId === 'escrow-release:payment-other' && r.direction === 'CREDIT')).toMatchObject({
      account: 'CAMPAIGN_BALANCE',
      amount: 70_000,
      campaignId: 'campaign-2',
    });
    expect(rows.find((r) => r.transactionId === 'escrow-release:payment-trip' && r.direction === 'CREDIT')).toMatchObject({
      account: 'TRIP_BALANCE',
      amount: 50_000,
      volunteerTripId: 'trip-1',
    });
  });

  it(
    'reaches a releasable Payment sitting behind a full window of Payments a permanent guard defers, ' +
      'instead of starving on that same window forever (ticket 15 regression)',
    async () => {
      // ESCROW_RELEASE_SWEEP_LIMIT + a margin of permanently-stuck, oldest
      // rows -- comfortably more than the release quota, though still well
      // under ESCROW_RELEASE_SWEEP_SCAN_LIMIT's single read -- all belonging
      // to one SUSPENDED Campaign, so the guard defers every one of them
      // without touching escrowReleaseAt or escrowReleasedAt. Before ticket
      // 15, `take: ESCROW_RELEASE_SWEEP_LIMIT` ordered oldest-first meant
      // these rows WERE the query's entire read -- payment-releasable,
      // maturing after all of them, was never even read.
      const STUCK_COUNT = ESCROW_RELEASE_SWEEP_LIMIT + 5;
      const base = Date.now() - 30 * MS_PER_DAY;
      const stuckPayments = Array.from({ length: STUCK_COUNT }, (_, i) =>
        makePayment({
          id: `stuck-${i}`,
          amount: 10_000,
          escrowReleaseAt: new Date(base + i * 1000),
          campaignId: 'campaign-suspended',
        }),
      );
      const releasable = makePayment({
        id: 'payment-releasable',
        amount: 50_000,
        // Matured strictly after every stuck row, but still safely in the
        // past -- i.e. still eligible, and still genuinely releasable.
        escrowReleaseAt: new Date(base + STUCK_COUNT * 1000),
        campaignId: 'campaign-active',
      });

      const { rows, paymentState } = makeDb(
        [...stuckPayments, releasable],
        [],
        [],
        { campaigns: { 'campaign-suspended': SUSPENDED_CAMPAIGN } },
      );

      const result = await releaseMaturedEscrow();

      // The whole point: the releasable row behind the stuck window is
      // actually released in this same call, not merely eligible for some
      // future one.
      expect(paymentState.get('payment-releasable')!.escrowReleasedAt).not.toBeNull();
      const releaseLegs = rows.filter((r) => r.transactionId === 'escrow-release:payment-releasable');
      expect(releaseLegs).toHaveLength(2);
      expect(releaseLegs.find((r) => r.direction === 'CREDIT')).toMatchObject({
        account: 'CAMPAIGN_BALANCE',
        amount: 50_000,
        campaignId: 'campaign-active',
      });
      expect(result.releasedCount).toBe(1);
      // It looked well past the first ESCROW_RELEASE_SWEEP_LIMIT rows to get
      // there, all within the one read this call issues.
      expect(result.consideredCount).toBeGreaterThan(ESCROW_RELEASE_SWEEP_LIMIT);
      expect(result.consideredCount).toBe(STUCK_COUNT + 1);
      // None of the stuck rows were released or touched.
      for (const stuck of stuckPayments) {
        expect(paymentState.get(stuck.id)!.escrowReleasedAt).toBeNull();
      }
    },
  );
});

describe('releaseMaturedEscrow -- escrowSweepDeferredAt rotation across calls (ticket 15 rework)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it(
    'reaches a releasable Payment behind MORE permanently-stuck Payments than any single call\'s read ' +
      'limit, within a bounded number of calls -- proving the persisted rotation, not merely reading ' +
      'more per call, is what prevents starvation',
    async () => {
      // More stuck rows than ESCROW_RELEASE_SWEEP_SCAN_LIMIT itself: no
      // single call's one read can even reach all of them, let alone release
      // past them in one pass. Main (no escrowSweepDeferredAt at all) would
      // starve here forever, the same way it starves at
      // ESCROW_RELEASE_SWEEP_LIMIT -- just at a higher number. What makes
      // this bounded is escrowSweepDeferredAt: every row this call marks
      // frozen rotates behind never-marked rows on the NEXT call's query, so
      // the second call sees the remaining, never-yet-marked stuck rows and
      // the releasable row first, not the same front-of-queue rows again.
      const STUCK_COUNT = ESCROW_RELEASE_SWEEP_SCAN_LIMIT + 50;
      const base = Date.now() - 60 * MS_PER_DAY;
      const stuckPayments = Array.from({ length: STUCK_COUNT }, (_, i) =>
        makePayment({
          id: `stuck-${i}`,
          amount: 10_000,
          escrowReleaseAt: new Date(base + i * 1000),
          campaignId: 'campaign-suspended',
        }),
      );
      const releasable = makePayment({
        id: 'payment-releasable',
        amount: 50_000,
        escrowReleaseAt: new Date(base + STUCK_COUNT * 1000),
        campaignId: 'campaign-active',
      });

      const { rows, paymentState } = makeDb(
        [...stuckPayments, releasable],
        [],
        [],
        { campaigns: { 'campaign-suspended': SUSPENDED_CAMPAIGN } },
      );

      // Call 1: the scan budget is entirely consumed by (a subset of) the
      // stuck backlog -- it cannot even reach the releasable row yet.
      const first = await releaseMaturedEscrow();
      expect(first.releasedCount).toBe(0);
      expect(first.consideredCount).toBe(ESCROW_RELEASE_SWEEP_SCAN_LIMIT);
      expect(paymentState.get('payment-releasable')!.escrowReleasedAt).toBeNull();

      // Call 2: every row call 1 marked now sorts behind the rows it never
      // reached -- the remaining stuck rows and payment-releasable -- so
      // this call's query starts with THOSE, not the same front-of-queue
      // rows call 1 already looked at.
      const second = await releaseMaturedEscrow();
      expect(second.releasedCount).toBe(1);
      expect(paymentState.get('payment-releasable')!.escrowReleasedAt).not.toBeNull();
      const releaseLegs = rows.filter((r) => r.transactionId === 'escrow-release:payment-releasable');
      expect(releaseLegs.find((r) => r.direction === 'CREDIT')).toMatchObject({
        account: 'CAMPAIGN_BALANCE',
        amount: 50_000,
        campaignId: 'campaign-active',
      });

      // A bounded number of calls (2, here), not "eventually, maybe" -- and
      // still not one single stuck row released.
      for (const stuck of stuckPayments) {
        expect(paymentState.get(stuck.id)!.escrowReleasedAt).toBeNull();
      }
    },
  );

  it('leaves a released Payment\'s escrowSweepDeferredAt cleared, even though it was stuck on an earlier call', async () => {
    // A payment that was frozen on one call and becomes releasable on a
    // later one (the Suspension lifts) must not carry a stale
    // escrowSweepDeferredAt afterwards -- see the claim's own comment on
    // why that is cleared, not merely left stamped.
    const { paymentState, campaigns } = makeDb(
      [makePayment({ id: 'payment-1', amount: 100_000, campaignId: 'campaign-1' })],
      [],
      [],
      { campaigns: { 'campaign-1': SUSPENDED_CAMPAIGN } },
    );

    await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });
    expect(paymentState.get('payment-1')!.escrowSweepDeferredAt).not.toBeNull();

    campaigns['campaign-1'] = { ...ACTIVE_CAMPAIGN, lifecycleStatus: 'COMPLETED' };
    const result = await releaseMaturedEscrow({ type: 'campaign', id: 'campaign-1' });

    expect(result).toEqual({ releasedCount: 1, consideredCount: 1 });
    expect(paymentState.get('payment-1')!.escrowReleasedAt).not.toBeNull();
    expect(paymentState.get('payment-1')!.escrowSweepDeferredAt).toBeNull();
  });
});

describe('releaseMaturedEscrow -- warnings (ticket 15)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('warns the ordinary-backlog message when the release quota fills with genuine releases', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const base = Date.now() - 30 * MS_PER_DAY;
    const payments = Array.from({ length: ESCROW_RELEASE_SWEEP_LIMIT }, (_, i) =>
      makePayment({ id: `payment-${i}`, amount: 1_000, escrowReleaseAt: new Date(base + i * 1000), campaignId: 'campaign-1' }),
    );
    makeDb(payments);

    const result = await releaseMaturedEscrow();

    expect(result).toEqual({ releasedCount: ESCROW_RELEASE_SWEEP_LIMIT, consideredCount: ESCROW_RELEASE_SWEEP_LIMIT });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain(`hit the release limit of ${ESCROW_RELEASE_SWEEP_LIMIT}`);
    expect(warnSpy.mock.calls[0][0]).toContain('more matured holds remain');
    warnSpy.mockRestore();
  });

  it(
    'warns the stuck-backlog message -- naming how many were permanently skipped, and that the sweep is ' +
      'not reaching the rest -- when the scan bound stops the call before the release quota fills',
    async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      // Comfortably more permanently-stuck rows than the scan bound, and
      // nothing releasable within reach of it -- every row this call can
      // possibly look at is frozen, so releasedCount stays 0 the entire
      // call and the scan bound, not the release quota, is what stops it.
      const STUCK_COUNT = ESCROW_RELEASE_SWEEP_SCAN_LIMIT + 10;
      const base = Date.now() - 60 * MS_PER_DAY;
      const stuckPayments = Array.from({ length: STUCK_COUNT }, (_, i) =>
        makePayment({ id: `stuck-${i}`, amount: 1_000, escrowReleaseAt: new Date(base + i * 1000), campaignId: 'campaign-suspended' }),
      );
      makeDb(stuckPayments, [], [], { campaigns: { 'campaign-suspended': SUSPENDED_CAMPAIGN } });

      const result = await releaseMaturedEscrow();

      expect(result).toEqual({ releasedCount: 0, consideredCount: ESCROW_RELEASE_SWEEP_SCAN_LIMIT });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const message = warnSpy.mock.calls[0][0] as string;
      expect(message).toContain(`read ${ESCROW_RELEASE_SWEEP_SCAN_LIMIT} matured holds`);
      expect(message).toContain(`${ESCROW_RELEASE_SWEEP_SCAN_LIMIT} were deferred by a permanent guard`);
      expect(message).toContain('The sweep is not reaching the rest of the backlog');
      expect(message).toContain('deferredEscrowWatchdog');
      warnSpy.mockRestore();
    },
  );

  it('warns neither message when the sweep simply runs out of matured rows before either bound', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    makeDb([makePayment({ id: 'payment-1', campaignId: 'campaign-1' })]);

    const result = await releaseMaturedEscrow();

    expect(result).toEqual({ releasedCount: 1, consideredCount: 1 });
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
