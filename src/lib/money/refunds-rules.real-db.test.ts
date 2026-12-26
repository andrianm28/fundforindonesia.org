// @vitest-environment node
import { and, asc, eq, like } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bankAccount,
  campaign,
  campaignStatusChange,
  campaignTransfer,
  category,
  donation,
  ledgerEntry,
  payment,
  refund,
  registration,
  user,
  volunteerBatch,
  volunteerTrip,
} from '@/db/schema';
import type { RefundStatus } from '@/generated/prisma/client';
import { LateSettlementNotProposableError } from './errors';
import { sealBankAccountNumber, sealRefundDonorAccountNumber, sealUserEmail } from '@/lib/contact-fields';
import { MockMailer } from '@/lib/mail';
import { blockedStatements } from '../../../tests/support/lock-wait';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';

/** The Refund rules that need a real Postgres: races, wrong statuses, persons, stamps and conditions. */
describe.skipIf(!TEST_DATABASE_URL)('Refund rules -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[refunds-rules] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;
  let refunds: typeof import('./refunds');
  let donors: typeof import('./donor-refunds');
  let ledger: typeof import('./ledger');
  let payouts: typeof import('./payouts');
  let transfers: typeof import('./campaign-transfers');
  let escrow: typeof import('./escrow');
  let trips: typeof import('@/lib/volunteer/trip');
  let proposals: typeof import('./campaign-refund-proposals');
  const mailer = new MockMailer();
  const NOW = new Date('2026-11-01T00:00:00Z');
  const text = { description: 'd', story: 's', coverImage: '/uploads/a.jpg' };

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    vi.stubEnv('BETA_SANDBOX', '');
    world = await createRealDrizzleDb('refund_rules');
    vi.doMock('@/db', () => ({ db: world.db }));
    refunds = await import('./refunds');
    donors = await import('./donor-refunds');
    ledger = await import('./ledger');
    payouts = await import('./payouts');
    transfers = await import('./campaign-transfers');
    escrow = await import('./escrow');
    trips = await import('@/lib/volunteer/trip');
    proposals = await import('./campaign-refund-proposals');
  }, 120_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await world?.drop();
  });

  beforeEach(async () => {
    if (!TEST_DATABASE_URL) return;
    vi.stubEnv('BETA_SANDBOX', '');
    const { db, pool } = world;
    await pool.query('TRUNCATE "User", "Category", "Campaign", "VolunteerTrip", "LedgerEntry" CASCADE');
    await db.insert(user).values(
      ['fundraiser', 'other', 'admin1', 'admin2', 'admin3', 'donor', 'donor2', 'vol1', 'vol2', 'vol3', 'vol4', 'vol5'].map((id) => ({
        id, name: `Nama ${id}`, ...sealUserEmail(`${id}@example.test`),
      })),
    );
    await db.insert(category).values({ slug: 'bencana', name: 'Bencana Alam', icon: 'x' });
    await db.insert(campaign).values(
      ['camp', 'camp2', 'camp3'].map((id) => ({
        ...text, id, slug: id, title: id, targetAmount: 10_000_000, category: 'bencana',
        lifecycleStatus: 'ACTIVE' as const, creatorId: id === 'camp' ? 'fundraiser' : 'other',
      })),
    );
  });

  const subject = (campaignId: string) => ({ type: 'campaign' as const, campaignId });

  /** A PAID, settled Donation Payment of 100_000 (fees 5_000 and 2_500), journalled. */
  async function donationPayment(
    id: string,
    options: {
      campaignId?: string;
      donorId?: string | null;
      released?: boolean;
      matured?: boolean;
      sandbox?: boolean;
      provider?: string;
      merchantEntity?: 'YAYASAN' | 'BADAN_USAHA';
      status?: 'PAID' | 'PENDING';
    } = {},
  ) {
    const { campaignId = 'camp', sandbox = false, provider = 'mock', merchantEntity = 'YAYASAN' } = options;
    await world.db.insert(donation).values({
      id: `don-${id}`, amount: 100_000, paymentMethod: 'bank_transfer', campaignId, donorId: options.donorId ?? null,
      paymentStatus: 'confirmed',
    });
    await world.db.insert(payment).values({
      id, donationId: `don-${id}`, provider, merchantEntity, method: 'bank_transfer', providerRef: `ref-${id}`,
      amount: 100_000, providerFee: 5_000, platformFee: 2_500, status: options.status ?? 'PAID', sandbox,
      settledAt: new Date('2026-10-30'),
      escrowReleaseAt: new Date(options.matured ? '2026-10-31' : '2026-12-31'),
      escrowReleasedAt: options.released ? new Date('2026-10-31') : null,
    });
    await world.db.transaction(async (tx) => {
      await ledger.postTransaction(
        tx,
        ledger.paymentSettledLegs({ subject: subject(campaignId), grossAmount: 100_000, providerFee: 5_000, platformFee: 2_500 }),
        { merchantEntity, provider, paymentId: id, sandbox, transactionId: `settled-${id}` },
      );
      if (options.released) {
        await ledger.postTransaction(tx, ledger.escrowReleaseLegs({ subject: subject(campaignId), amount: 92_500 }), {
          merchantEntity, provider, paymentId: id, sandbox, transactionId: `released-${id}`,
        });
      }
    });
  }

  const request = (paymentId: string, amount: number, by = 'admin1', campaignId = 'camp') =>
    refunds.refundTransaction(world.db, (tx) =>
      refunds.createRefund(tx, { subject: subject(campaignId), paymentId, amount, reason: 'salah bayar', requestedById: by }),
    );
  const approve = (refundId: string, approvedById = 'admin2') =>
    refunds.approveRefund(world.db, {
      refundId, approvedById, donorBankCode: 'BCA', donorAccountName: 'Budi', donorAccountNumber: '1234567890', mailer,
    });
  const complete = (refundId: string, completedById = 'admin3') =>
    refunds.completeRefund(world.db, {
      refundId, completedById, proofReference: 'TRX-9', proofNote: 'Lewat BCA', donorAccountNumber: '1234567890', mailer,
    });
  const reject = (refundId: string, rejectedById = 'admin2') =>
    refunds.rejectRefund(world.db, { refundId, rejectedById, reason: 'Ganda' });
  const fail = (refundId: string, failedById = 'admin3') =>
    refunds.failRefund(world.db, { refundId, failedById, reason: 'Ditolak bank', mailer });
  const ACTIONS = { approve, complete, reject, fail };

  const balance = (campaignId = 'camp', sandbox = false) => ledger.campaignBalance(world.db, campaignId, sandbox);
  const held = (campaignId = 'camp') => ledger.escrowBalance(world.db, campaignId);
  const refundRows = () => world.db.select().from(refund).orderBy(asc(refund.createdAt), asc(refund.id));
  const journal = () => world.db.select().from(ledgerEntry).orderBy(asc(ledgerEntry.transactionId), asc(ledgerEntry.legIndex));
  const fulfilled = (results: PromiseSettledResult<unknown>[]) => results.filter((r) => r.status === 'fulfilled').length;

  describe('two requests at once', () => {
    it('never exceed the Payment: of five requests for 60_000 one is written and frozen', async () => {
      await donationPayment('p1');
      const results = await Promise.allSettled(['admin1', 'admin2', 'admin3', 'admin1', 'admin2'].map((by) => request('p1', 60_000, by)));

      expect(fulfilled(results)).toBe(1);
      for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(refunds.RefundExceedsRemainingError);
      expect((await refundRows()).map((r) => r.amount)).toEqual([60_000]);
      expect((await journal()).filter((row) => row.account === 'FROZEN_BALANCE')).toHaveLength(1);
    });
  });

  describe('a Refund against the other movers of the same money', () => {
    async function suspendedWithTransfer() {
      await donationPayment('p1', { released: true });
      // Only zakat, Wakaf and Hibah money is transferred, between Campaigns of one Kind.
      await world.db.update(campaign).set({ kind: 'ZAKAT' });
      await world.db.update(campaign).set({ lifecycleStatus: 'SUSPENDED' }).where(eq(campaign.id, 'camp'));
      return world.db.transaction((tx) =>
        transfers.requestCampaignTransfer(tx, { sourceId: 'camp', targetId: 'camp2', reason: 'Dialihkan', requestedById: 'admin1' }),
      );
    }

    it('against a Campaign Transfer: the money moves or is frozen, never both', async () => {
      for (let round = 0; round < 6; round += 1) {
        await world.pool.query('TRUNCATE "Donation", "Payment", "Refund", "CampaignTransfer", "LedgerEntry" CASCADE');
        const transfer = await suspendedWithTransfer();
        const [moved, frozen] = await Promise.allSettled([
          transfers.approveCampaignTransfer(world.db, { campaignTransferId: transfer.id, decidedById: 'admin2' }, { mailer }),
          request('p1', 100_000, 'admin3'),
        ]);

        expect(fulfilled([moved, frozen])).toBe(1);
        expect(await balance()).toBe(0);
        expect(await balance('camp2')).toBe(moved.status === 'fulfilled' ? 92_500 : 0);
        if (frozen.status === 'rejected') expect(frozen.reason).toBeInstanceOf(refunds.RefundAfterCampaignTransferError);
      }
    });

    it('only an APPROVED transfer out of this Campaign refuses a freeze the balance cannot cover', async () => {
      await donationPayment('p1', { released: true });
      // Drawn down by something that is not a transfer.
      await world.db.insert(ledgerEntry).values({
        account: 'CAMPAIGN_BALANCE', campaignId: 'camp', direction: 'DEBIT', amount: 92_500, legIndex: 0,
        transactionId: 'drawn', createdAt: new Date(),
      });
      const row = { amount: 1, reason: 'x', requestedById: 'admin1', createdAt: new Date(), updatedAt: new Date() };
      await world.db.insert(campaignTransfer).values([
        { ...row, sourceId: 'camp', targetId: 'camp2', status: 'PENDING' },
        { ...row, sourceId: 'camp', targetId: 'camp3', status: 'REJECTED' },
        { ...row, sourceId: 'camp2', targetId: 'camp', status: 'APPROVED' },
      ]);

      await expect(request('p1', 10_000)).resolves.toMatchObject({ status: 'REQUESTED' });
    });

    it('against the escrow sweep: the sweep releases what the Refund left, or nothing while it is open', async () => {
      for (let round = 0; round < 6; round += 1) {
        await world.pool.query('TRUNCATE "Donation", "Payment", "Refund", "LedgerEntry" CASCADE');
        await donationPayment('p1', { matured: true });
        const [swept, frozen] = await Promise.allSettled([
          escrow.releaseMaturedEscrow({ type: 'campaign', id: 'camp' }, NOW),
          request('p1', 40_000),
        ]);

        expect(swept.status).toBe('fulfilled');
        expect(frozen.status).toBe('fulfilled');
        const net = (await journal())
          .filter((row) => row.transactionId.startsWith('refund-requested-') && row.account !== 'FROZEN_BALANCE')
          .filter((row) => row.account === 'ESCROW_HOLD' || row.account === 'CAMPAIGN_BALANCE');
        expect(net.map((row) => row.amount)).toEqual([37_000]);
        // Sweep first: released whole, then frozen from the balance. Refund first: still held.
        const releasedFirst = net[0]!.account === 'CAMPAIGN_BALANCE';
        expect([await held(), await balance()]).toEqual(releasedFirst ? [0, 92_500 - 37_000] : [92_500 - 37_000, 0]);
      }
    });

    it('against a Payout approval: a Payout is never approved on money a Refund froze first', async () => {
      await world.db.insert(bankAccount).values({
        id: 'bank', ownerId: 'fundraiser', bankCode: 'BCA', accountName: 'Budi', verifiedAt: new Date('2026-10-01'),
        ...sealBankAccountNumber('1234567890'),
      });
      for (let round = 0; round < 6; round += 1) {
        await world.pool.query('TRUNCATE "Donation", "Payment", "Refund", "Payout", "LedgerEntry" CASCADE');
        await donationPayment('p1', { released: true });
        const payout = await world.db.transaction((tx) =>
          payouts.requestPayout(tx, {
            subject: subject('camp'), requestedById: 'fundraiser', bankAccountId: 'bank', amount: 92_500, description: 'x',
          }),
        );
        const [approved, frozen] = await Promise.allSettled([
          payouts.approvePayout(world.db, {
            payoutId: payout.id, approvedById: 'admin1', provider: 'Sumopod', providerBalance: 900_000, mailer,
          }),
          request('p1', 100_000, 'admin2'),
        ]);

        expect(frozen.status).toBe('fulfilled');
        const rows = await journal();
        const at = (prefix: string) =>
          rows.find((row) => row.transactionId.startsWith(prefix) && row.account === 'CAMPAIGN_BALANCE')?.createdAt.getTime();
        const payoutAt = rows.find((row) => row.payoutId === payout.id && row.account === 'CAMPAIGN_BALANCE')?.createdAt.getTime();
        if (approved.status === 'fulfilled') {
          expect(payoutAt).toBeLessThanOrEqual(at('refund-requested-')!);
          expect(await balance()).toBe(-92_500);
        } else {
          expect(payoutAt).toBeUndefined();
          expect(await balance()).toBe(0);
        }
      }
    });
  });

  describe('each transition, from every status', () => {
    const FROM: Record<keyof typeof ACTIONS, RefundStatus[]> = {
      approve: ['REQUESTED'],
      complete: ['APPROVED'],
      reject: ['REQUESTED', 'AWAITING_DONOR_DETAILS'],
      fail: ['APPROVED'],
    };
    const STATUSES: RefundStatus[] = [
      'REQUESTED', 'AWAITING_DONOR_DETAILS', 'APPROVED', 'PROCESSING', 'COMPLETED', 'REJECTED', 'FAILED',
    ];
    const wrong = (Object.keys(FROM) as Array<keyof typeof ACTIONS>).flatMap((action) =>
      STATUSES.filter((status) => !FROM[action].includes(status)).map((status) => [action, status] as const),
    );

    it.each(wrong)('%s is refused on a %s Refund and writes nothing', async (action, status) => {
      await donationPayment('p1');
      const made = await request('p1', 40_000);
      await world.db
        .update(refund)
        .set({ status, approvedById: 'admin2', ...sealRefundDonorAccountNumber('1234567890') })
        .where(eq(refund.id, made.id));
      const before = [await refundRows(), await journal()];

      // admin1 requested and admin2 approved: each action is asked by a person it allows.
      const actor = action === 'complete' || action === 'fail' ? 'admin3' : 'admin2';
      await expect(ACTIONS[action](made.id, actor)).rejects.toBeInstanceOf(refunds.InvalidRefundStatusError);
      expect([await refundRows(), await journal()]).toEqual(before);
    });

    /** A REQUESTED (or APPROVED) Refund, beside one on another Payment in the same status that nothing may touch. */
    async function pair(approved: boolean) {
      await donationPayment('p1');
      await donationPayment('p2');
      const made = await request('p1', 40_000);
      const decoy = await request('p2', 40_000);
      if (approved) for (const id of [made.id, decoy.id]) await approve(id);
      const untouched = async () => (await refundRows()).find((r) => r.id === decoy.id);
      return { made, untouched, before: await untouched() };
    }

    it.each([
      ['approve', 'approve', false],
      ['approve', 'reject', false],
      ['reject', 'reject', false],
      ['complete', 'complete', true],
      ['complete', 'fail', true],
      ['fail', 'fail', true],
    ] as const)('two operators at once, %s and %s: one wins, one journal, the other Refund stays', async (one, two, approved) => {
      const { made, untouched, before } = await pair(approved);
      const actors = approved ? ['admin3', 'admin3'] : ['admin2', 'admin3'];
      const journalsBefore = new Set((await journal()).map((row) => row.transactionId)).size;

      const results = await Promise.allSettled([ACTIONS[one](made.id, actors[0]), ACTIONS[two](made.id, actors[1])]);

      expect(fulfilled(results)).toBe(1);
      for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(refunds.InvalidRefundStatusError);
      expect(new Set((await journal()).map((row) => row.transactionId)).size).toBe(journalsBefore + 1);
      expect(await untouched()).toEqual(before);
    });
  });

  describe('the persons', () => {
    it('the requester cannot approve or reject; the requester and the approver cannot complete; the approver cannot fail', async () => {
      await donationPayment('p1');
      const made = await request('p1', 40_000);
      await expect(approve(made.id, 'admin1')).rejects.toBeInstanceOf(refunds.SelfApprovalError);
      await expect(reject(made.id, 'admin1')).rejects.toBeInstanceOf(refunds.RefundResolutionActorError);
      await approve(made.id);
      await expect(complete(made.id, 'admin1')).rejects.toBeInstanceOf(refunds.TwoPersonRuleError);
      await expect(complete(made.id, 'admin2')).rejects.toBeInstanceOf(refunds.TwoPersonRuleError);
      await expect(fail(made.id, 'admin2')).rejects.toBeInstanceOf(refunds.RefundResolutionActorError);
      expect((await refundRows())[0]!.status).toBe('APPROVED');
    });

    it("the Campaign's Fundraiser never acts as Admin on its Refunds", async () => {
      await donationPayment('p1');
      await expect(request('p1', 1_000, 'fundraiser')).rejects.toBeInstanceOf(refunds.OwnSubjectConflictError);
      const made = await request('p1', 40_000);
      await expect(approve(made.id, 'fundraiser')).rejects.toBeInstanceOf(refunds.OwnSubjectConflictError);
      await expect(reject(made.id, 'fundraiser')).rejects.toBeInstanceOf(refunds.OwnSubjectConflictError);
      await approve(made.id);
      await expect(complete(made.id, 'fundraiser')).rejects.toBeInstanceOf(refunds.OwnSubjectConflictError);
      await expect(fail(made.id, 'fundraiser')).rejects.toBeInstanceOf(refunds.OwnSubjectConflictError);
    });
  });

  describe('the stamps', () => {
    it("every journal carries the Payment's provider, merchant entity and sandbox mode", async () => {
      vi.stubEnv('BETA_SANDBOX', 'true');
      await donationPayment('p1', { sandbox: true, provider: 'sumopod', merchantEntity: 'BADAN_USAHA' });
      await donationPayment('p2', { sandbox: true, provider: 'midtrans', merchantEntity: 'BADAN_USAHA' });

      const first = await request('p1', 100_000);
      await approve(first.id);
      await complete(first.id);
      const second = await request('p2', 100_000);
      await approve(second.id);
      await fail(second.id);

      const stamps = (await journal())
        .filter((row) => row.refundId)
        .map((row) => [row.refundId === first.id ? 'sumopod' : 'midtrans', row.provider, row.merchantEntity, row.sandbox]);
      expect(stamps.length).toBeGreaterThan(8);
      for (const [expected, provider, merchantEntity, sandbox] of stamps) {
        expect([provider, merchantEntity, sandbox]).toEqual([expected, 'BADAN_USAHA', true]);
      }
      expect((await refundRows()).map((r) => r.sandbox)).toEqual([true, true]);
    });
  });

  describe("what an approval counts as other undecided Refunds' freezes", () => {
    it("only the same Campaign's, in the same mode, still undecided, and never its own", async () => {
      // Each Payment's money is in the balance; a Payout then drew all of camp's.
      for (const id of ['p1', 'p2', 'p3']) await donationPayment(id, { released: true });
      await donationPayment('elsewhere', { released: true, campaignId: 'camp2' });
      const target = await request('p1', 100_000);
      const approved = await request('p2', 100_000);
      await approve(approved.id);
      const rejected = await request('p3', 100_000);
      await reject(rejected.id);
      await request('elsewhere', 100_000, 'admin1', 'camp2');
      vi.stubEnv('BETA_SANDBOX', 'true');
      await donationPayment('test-money', { released: true, sandbox: true });
      await request('test-money', 100_000);
      vi.stubEnv('BETA_SANDBOX', '');
      const poolBefore = await balance();
      await world.db.insert(ledgerEntry).values({
        account: 'CAMPAIGN_BALANCE', campaignId: 'camp', direction: 'DEBIT', amount: poolBefore + 92_500, legIndex: 0,
        transactionId: 'drawn', createdAt: new Date(),
      });

      await approve(target.id);

      // The pool is 92_500 short, all of it this Refund's: the platform covers exactly that.
      const covered = (await journal()).filter(
        (row) => row.transactionId === `refund-approved-${target.id}` && row.account === 'REFUND_COST',
      );
      expect(covered.map((row) => row.amount)).toEqual([92_500]);
    });
  });

  describe("what a Trip's approval counts as other undecided Refunds' freezes", () => {
    /** A released, journalled Trip Fee Payment of 100_000 (fees 5_000 and 2_500) on its own Trip. */
    async function tripPayment(id: string, tripId: string) {
      await world.db.insert(registration).values({
        id: `reg-${id}`, batchId: `batch-${tripId}`, volunteerId: id === 'p1' ? 'vol1' : 'vol2', status: 'CONFIRMED',
        holdExpiresAt: new Date('2026-11-02'),
      });
      await world.db.insert(payment).values({
        id, registrationId: `reg-${id}`, provider: 'mock', merchantEntity: 'YAYASAN', method: 'qris_redirect',
        providerRef: `ref-${id}`, amount: 100_000, providerFee: 5_000, platformFee: 2_500, status: 'PAID',
        settledAt: new Date('2026-10-30'), escrowReleasedAt: new Date('2026-10-31'),
      });
      const trip = { type: 'trip' as const, tripId };
      const stamp = { merchantEntity: 'YAYASAN' as const, provider: 'mock', paymentId: id, sandbox: false };
      await world.db.transaction(async (tx) => {
        await ledger.postTransaction(
          tx,
          ledger.paymentSettledLegs({ subject: trip, grossAmount: 100_000, providerFee: 5_000, platformFee: 2_500 }),
          { ...stamp, transactionId: `settled-${id}` },
        );
        await ledger.postTransaction(tx, ledger.escrowReleaseLegs({ subject: trip, amount: 92_500 }), {
          ...stamp, transactionId: `released-${id}`,
        });
      });
    }

    it("leaves out another Trip's", async () => {
      for (const id of ['t1', 't2']) {
        await world.db.insert(volunteerTrip).values({
          ...text, id, slug: id, title: id, destination: 'x', itinerary: 'x', tripFeeAmount: 100_000,
          fundraiserId: 'fundraiser', status: 'ACTIVE',
        });
        await world.db.insert(volunteerBatch).values({
          id: `batch-${id}`, tripId: id, startDate: new Date('2026-12-01'), endDate: new Date('2026-12-05'),
          registrationDeadline: new Date('2026-11-20'), maxQuota: 10, minQuota: 5,
        });
      }
      await tripPayment('p1', 't1');
      await tripPayment('elsewhere', 't2');
      const [target] = await Promise.all(
        [['p1', 't1'], ['elsewhere', 't2']].map(([paymentId, tripId]) =>
          refunds.refundTransaction(world.db, (tx) =>
            refunds.createRefund(tx, {
              subject: { type: 'trip', tripId: tripId! }, paymentId: paymentId!, amount: 100_000,
              reason: 'salah bayar', requestedById: 'admin1',
            }),
          ),
        ),
      );
      const poolBefore = await ledger.tripBalance(world.db, 't1', false);
      await world.db.insert(ledgerEntry).values({
        account: 'TRIP_BALANCE', volunteerTripId: 't1', direction: 'DEBIT', amount: poolBefore + 92_500, legIndex: 0,
        transactionId: 'drawn', createdAt: new Date(),
      });

      await approve(target!.id);

      const covered = (await journal()).filter(
        (row) => row.transactionId === `refund-approved-${target!.id}` && row.account === 'REFUND_COST',
      );
      expect(covered.map((row) => row.amount)).toEqual([92_500]);
    });
  });

  describe("a Donor's own request", () => {
    const env = {
      DONOR_REFUND_WINDOW_HOURS: '72',
      DONOR_REFUND_MAX_OPEN_PER_DONOR: '1',
      DONOR_REFUND_MAX_AMOUNT_DONATION: '500000',
    };
    const ask = (donationId: string, donorId = 'donor') =>
      donors.requestDonorRefund(world.db, { donorId, donationId, amount: 10_000, reason: 'Salah', now: NOW, env });

    it("is refused for another Donor's Donation, a guest's and a missing one, writing nothing", async () => {
      await donationPayment('theirs', { donorId: 'donor2' });
      await donationPayment('guest');
      for (const id of ['don-theirs', 'don-guest', 'don-missing']) {
        await expect(ask(id)).rejects.toMatchObject({ reason: 'NOT_OWNER' });
      }
      expect(await refundRows()).toEqual([]);
    });

    it('two at once on two Campaigns never pass the open-request limit', async () => {
      await donationPayment('p1', { donorId: 'donor' });
      await donationPayment('p2', { donorId: 'donor', campaignId: 'camp2' });

      const results = await Promise.allSettled([ask('don-p1'), ask('don-p2')]);

      expect(fulfilled(results)).toBe(1);
      expect(await refundRows()).toHaveLength(1);
    });

    it("counts only this Donor's open requests, only a PAID Payment, only Payouts of this Campaign that drew", async () => {
      await donationPayment('theirs', { donorId: 'donor2' });
      await ask('don-theirs', 'donor2');
      await donationPayment('closed', { donorId: 'donor' });
      await reject((await ask('don-closed')).id);
      await donationPayment('pending', { donorId: 'donor', status: 'PENDING' });
      await expect(ask('don-pending')).rejects.toMatchObject({ code: 'PAYMENT_NOT_PAID' });
      await world.db.insert(bankAccount).values({
        id: 'bank', ownerId: 'other', bankCode: 'BCA', accountName: 'B', ...sealBankAccountNumber('1234567890'),
      });
      await world.pool.query(
        `INSERT INTO "Payout" (id, "campaignId", "requestedById", "bankAccountId", amount, description, status, "updatedAt")
         VALUES ('po2', 'camp2', 'other', 'bank', 1, 'x', 'COMPLETED', now()), ('po1', 'camp', 'other', 'bank', 1, 'x', 'REJECTED', now())`,
      );
      await world.db.insert(donation).values({
        id: 'don-open', amount: 100_000, paymentMethod: 'bank_transfer', campaignId: 'camp', donorId: 'donor',
      });
      // An unpaid try on the same Donation, read first if the status were not asked for.
      const attempt = { donationId: 'don-open', provider: 'mock', method: 'bank_transfer', amount: 100_000 };
      await world.db.insert(payment).values({ ...attempt, id: 'unpaid-try', providerRef: 'ref-unpaid', status: 'PENDING' });
      await world.db.insert(payment).values({
        ...attempt, id: 'open', providerRef: 'ref-open', status: 'PAID', settledAt: new Date('2026-10-30'),
      });

      await expect(ask('don-open')).resolves.toMatchObject({ status: 'REQUESTED', requestedById: 'donor' });
    });
  });

  describe('the closed-Campaign proposals', () => {
    /** 'camp' Suspended on the 29th, before every Payment's settlement on the 30th. */
    async function suspend() {
      await world.db.update(campaign).set({ lifecycleStatus: 'SUSPENDED' }).where(eq(campaign.id, 'camp'));
      await world.db.insert(campaignStatusChange).values({
        campaignId: 'camp', action: 'SUSPENDED', toStatus: 'SUSPENDED', capacity: 'VERIFIER',
        createdAt: new Date('2026-10-29'),
      });
    }

    it('the worklist lists no unpaid, anonymised or Demo Payment, and one click refunds the Payment clicked', async () => {
      await donationPayment('first');
      await donationPayment('clicked');
      // The older of the two, so it heads the list, and of another amount.
      await world.db.update(payment).set({ amount: 90_000, settledAt: new Date('2026-10-29T12:00:00Z') }).where(eq(payment.id, 'first'));
      await donationPayment('unpaid', { status: 'PENDING' });
      await donationPayment('anonymised');
      await world.db.update(donation).set({ anonymisedAt: NOW }).where(eq(donation.id, 'don-anonymised'));
      await donationPayment('demo', { campaignId: 'camp2' });
      await world.db.update(campaign).set({ isDemo: true, lifecycleStatus: 'CANCELLED' }).where(eq(campaign.id, 'camp2'));
      await world.db.insert(campaignStatusChange).values({
        campaignId: 'camp2', action: 'CANCELLED', toStatus: 'CANCELLED', capacity: 'VERIFIER', createdAt: new Date('2026-10-29'),
      });
      await suspend();

      const listed = await proposals.lateSettlementWorklist(world.db, { now: NOW });
      expect(listed.map((row) => row.paymentId).sort()).toEqual(['clicked', 'first']);

      await proposals.proposeLateSettlementRefund(world.db, { paymentId: 'clicked', actorAdminId: 'admin1', now: NOW });
      expect((await refundRows()).map((r) => [r.paymentId, r.amount])).toEqual([['clicked', 100_000]]);
    });

    it('reads the Payment under its lock: an escrow release committed meanwhile is seen by the bulk run', async () => {
      await donationPayment('p1');
      await suspend();
      const holder = await world.pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(`SELECT id FROM "Payment" WHERE id = 'p1' FOR UPDATE`);
        const run = proposals.proposeCampaignRefunds(world.db, { campaignId: 'camp', actorAdminId: 'admin1', now: NOW });
        expect(await blockedStatements(world.pool, 1, run)).toHaveLength(1);
        // Released, with nothing left in the balance to cover it.
        await holder.query(`UPDATE "Payment" SET "escrowReleasedAt" = '2026-10-31' WHERE id = 'p1'`);
        await holder.query('COMMIT');

        expect(await run).toMatchObject({ created: [], skipped: [{ paymentId: 'p1', reason: 'sudahKeluar' }] });
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
    });

    it("shows the bulk run's Admin only this platform's own refusals, never a driver's message", async () => {
      await donationPayment('p1');
      await suspend();
      const failingWith = (error: Error) => ({
        select: world.db.select.bind(world.db),
        transaction: () => Promise.reject(error),
      });
      const messageFor = async (error: Error) =>
        (await proposals.proposeCampaignRefunds(failingWith(error) as never, { campaignId: 'camp', actorAdminId: 'admin1', now: NOW }))
          .gagal.map((row) => row.error);
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

      const refused = Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'), { code: 'ECONNREFUSED' });
      expect(await messageFor(refused)).toEqual(['Gagal tidak terduga.']);
      const own = new LateSettlementNotProposableError();
      expect(await messageFor(own)).toEqual([own.message]);
      logged.mockRestore();
    });

    it('the bulk run takes only PAID Payments, and only this Campaign\'s APPROVED transfers explain missing money', async () => {
      await donationPayment('paid', { released: true });
      await donationPayment('unpaid', { status: 'PENDING' });
      await suspend();
      // Drawn down by something that is not a transfer.
      await world.db.insert(ledgerEntry).values({
        account: 'CAMPAIGN_BALANCE', campaignId: 'camp', direction: 'DEBIT', amount: 92_500, legIndex: 0,
        transactionId: 'drawn', createdAt: new Date(),
      });
      const row = { amount: 1, reason: 'x', requestedById: 'admin1', createdAt: NOW, updatedAt: NOW, decidedAt: NOW };
      await world.db.insert(campaignTransfer).values([
        { ...row, sourceId: 'camp', targetId: 'camp2', status: 'REJECTED' },
        { ...row, sourceId: 'camp2', targetId: 'camp3', status: 'APPROVED' },
      ]);

      const result = await proposals.proposeCampaignRefunds(world.db, { campaignId: 'camp', actorAdminId: 'admin1', now: NOW });

      expect(result).toEqual({
        created: [], alreadyProposed: 0, gagal: [],
        skipped: [{ paymentId: 'paid', amount: 100_000, reason: 'sudahKeluar' }],
        paidOut: { count: 1, amount: 100_000 },
      });
    });
  });

  describe('a cancelled Batch', () => {
    async function seedBatches() {
      const { db } = world;
      await db.insert(volunteerTrip).values({
        ...text, id: 'trip', slug: 'trip', title: 'Trip', destination: 'x', itinerary: 'x', tripFeeAmount: 100_000,
        fundraiserId: 'fundraiser', status: 'ACTIVE',
      });
      await db.insert(volunteerBatch).values(
        ['batch', 'batch2'].map((id) => ({
          id, tripId: 'trip', startDate: new Date('2026-12-01'), endDate: new Date('2026-12-05'),
          registrationDeadline: new Date('2026-11-20'), maxQuota: 10, minQuota: 5,
        })),
      );
      const seats = [
        ['a', 'batch', 'vol1', 'CONFIRMED'],
        ['b', 'batch', 'vol2', 'CONFIRMED'],
        ['held', 'batch', 'vol3', 'HOLD'],
        ['gone', 'batch', 'vol4', 'CANCELLED'],
        ['other', 'batch2', 'vol5', 'CONFIRMED'],
      ] as const;
      for (const [id, batchId, volunteerId, status] of seats) {
        await db.insert(registration).values({ id: `reg-${id}`, batchId, volunteerId, status, holdExpiresAt: new Date('2026-11-02') });
        await db.insert(payment).values({
          id, registrationId: `reg-${id}`, provider: 'mock', method: 'qris_redirect', providerRef: `ref-${id}`,
          amount: 100_000, status: status === 'HOLD' ? 'PENDING' : 'PAID',
        });
      }
    }

    it('refunds each paid Registration of that Batch once, even cancelled twice at once', async () => {
      await seedBatches();
      const cancel = () =>
        trips.cancelBatch(world.db, { tripId: 'trip', batchId: 'batch', actor: { userId: 'fundraiser', assignments: [] }, now: NOW });

      const results = await Promise.allSettled([cancel(), cancel()]);

      expect(fulfilled(results)).toBe(1);
      expect((await refundRows()).map((r) => r.paymentId).sort()).toEqual(['a', 'b']);
      const seats = await world.db.select({ id: registration.id, status: registration.status }).from(registration).orderBy(asc(registration.id));
      expect(seats).toEqual([
        { id: 'reg-a', status: 'CANCELLED' },
        { id: 'reg-b', status: 'CANCELLED' },
        { id: 'reg-gone', status: 'CANCELLED' },
        { id: 'reg-held', status: 'CANCELLED' },
        { id: 'reg-other', status: 'CONFIRMED' },
      ]);
      expect(
        await world.db.select().from(ledgerEntry).where(and(like(ledgerEntry.transactionId, 'refund-requested-%'), eq(ledgerEntry.account, 'FROZEN_BALANCE'))),
      ).toHaveLength(2);
    });
  });
});
