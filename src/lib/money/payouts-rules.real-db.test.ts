// @vitest-environment node
import { PrismaPg } from '@prisma/adapter-pg';
import { and, asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import {
  bankAccount,
  campaign,
  category,
  donation,
  ledgerEntry,
  notification,
  payment,
  payout,
  registration,
  usageReport,
  user,
  volunteerBatch,
  volunteerTrip,
} from '@/db/schema';
import { sealBankAccountNumber, sealUserEmail } from '@/lib/contact-fields';
import { MockMailer } from '@/lib/mail';
import { campaignBalance, tripBalance } from './ledger';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';
import { blockedStatements } from '../../../tests/support/lock-wait';

/**
 * The Payout rules on a real Postgres: what two operators at once can and
 * cannot do, every transition from every wrong status, the two-person rule,
 * the sandbox flag and the Usage Report gate, each with decoy rows.
 */
const STATUSES = ['DRAFT', 'SUBMITTED', 'REVISION_REQUESTED', 'APPROVED', 'PROCESSING', 'COMPLETED', 'REJECTED', 'FAILED'] as const;

describe.skipIf(!TEST_DATABASE_URL)('Payout rules -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[payout rules] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;
  let prisma: PrismaClient;
  let payouts: typeof import('./payouts');
  let refunds: typeof import('./refunds');
  let reports: typeof import('@/lib/usage-reports');
  let notifications: typeof import('@/lib/notifications');
  const mailer = new MockMailer();

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('payout_rules');
    const { PrismaClient: Client } = await import('@/generated/prisma/client');
    prisma = new Client({ adapter: new PrismaPg({ connectionString: world.pool.options.connectionString }) });
    vi.doMock('@/lib/prisma', () => ({ prisma }));
    vi.doMock('@/db', () => ({ db: world.db }));
    payouts = await import('./payouts');
    refunds = await import('./refunds');
    reports = await import('@/lib/usage-reports');
    notifications = await import('@/lib/notifications');
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await world?.drop();
  });

  let serial = 0;
  async function seedEntry(values: Partial<typeof ledgerEntry.$inferInsert>) {
    await world.db.insert(ledgerEntry).values({
      account: 'CAMPAIGN_BALANCE', direction: 'CREDIT', amount: 1_000_000, legIndex: 0,
      transactionId: `seed-${++serial}`, createdAt: new Date(), ...values,
    });
  }

  beforeEach(async () => {
    if (!TEST_DATABASE_URL) return;
    vi.stubEnv('BETA_SANDBOX', '');
    const { db, pool } = world;
    await pool.query('TRUNCATE "User", "Category", "Campaign", "VolunteerTrip", "LedgerEntry" CASCADE');
    await db.insert(user).values(
      ['fundraiser', 'other', 'admin1', 'admin2', 'admin3'].map((id) => ({ id, name: id, ...sealUserEmail(`${id}@example.test`) })),
    );
    await db.insert(category).values({ slug: 'bencana', name: 'Bencana Alam', icon: 'x' });
    const text = { description: 'd', story: 's', coverImage: '/uploads/a.jpg' };
    const row = { ...text, targetAmount: 10_000_000, category: 'bencana', lifecycleStatus: 'ACTIVE' as const, creatorId: 'fundraiser' };
    await db.insert(campaign).values([
      { ...row, id: 'camp', slug: 'camp', title: 'Sumur' },
      { ...row, id: 'camp2', slug: 'camp2', title: 'Lain' },
    ]);
    await db.insert(volunteerTrip).values({
      ...text, id: 'trip', slug: 'trip', title: 'Trip', destination: 'x', itinerary: 'x', tripFeeAmount: 100_000,
      fundraiserId: 'fundraiser', status: 'ACTIVE',
    });
    await db.insert(bankAccount).values({
      id: 'bank', ownerId: 'fundraiser', bankCode: 'BCA', accountName: 'Budi', verifiedAt: new Date('2026-10-01'),
      ...sealBankAccountNumber('1234567890'),
    });
    await seedEntry({ campaignId: 'camp' });
    mailer.sent.length = 0;
  });

  const request = (over: Partial<Parameters<typeof import('./payouts').requestPayout>[1]> = {}) =>
    world.db.transaction((tx) =>
      payouts.requestPayout(tx, {
        subject: { type: 'campaign', campaignId: 'camp' }, requestedById: 'fundraiser', bankAccountId: 'bank',
        amount: 700_000, description: 'd', ...over,
      }),
    );

  const reading = { provider: 'sumopod', providerBalance: 5_000_000, mailer };
  const proof = { proofReference: 'TRX-1', proofNote: 'Lewat BCA', mailer };
  const actions = {
    approve: (payoutId: string, by = 'admin1') => payouts.approvePayout(world.db, { payoutId, approvedById: by, ...reading }),
    check: (payoutId: string, by = 'admin1') =>
      payouts.recordPayoutBalanceShort(world.db, { payoutId, checkedById: by, provider: 'sumopod', providerBalance: 1 }),
    complete: (payoutId: string, by = 'admin2') => payouts.completePayout(world.db, { payoutId, completedById: by, ...proof }),
    reject: (payoutId: string, by = 'admin1') => payouts.rejectPayout(world.db, { payoutId, rejectedById: by, reason: 'r' }),
    fail: (payoutId: string, by = 'admin2') => payouts.failPayout(world.db, { payoutId, failedById: by, reason: 'r' }),
    revision: (payoutId: string, by = 'admin1') =>
      payouts.requestPayoutRevision(world.db, { payoutId, requestedById: by, reason: 'r', mailer }),
    resubmit: (payoutId: string, by = 'fundraiser') => payouts.resubmitPayout(world.db, { payoutId, requestedById: by }),
  };
  const ALLOWED_FROM: Record<keyof typeof actions, readonly string[]> = {
    approve: ['DRAFT'], check: ['DRAFT'], complete: ['APPROVED'], reject: ['DRAFT', 'REVISION_REQUESTED'],
    fail: ['APPROVED'], revision: ['DRAFT'], resubmit: ['REVISION_REQUESTED'],
  };

  async function row(id: string) {
    const [found] = await world.db.select().from(payout).where(eq(payout.id, id));
    return found!;
  }
  const postings = async (payoutId: string) =>
    (
      await world.db
        .select({ transactionId: ledgerEntry.transactionId })
        .from(ledgerEntry)
        .where(eq(ledgerEntry.payoutId, payoutId))
        .orderBy(asc(ledgerEntry.transactionId))
    ).map((entry) => entry.transactionId.replace(payoutId, '*'));
  const balance = (sandbox = false) => campaignBalance(world.db, 'camp', sandbox);

  /** Holds the Campaign (or Trip) row, starts every command, and lets go once all of them are waiting on it. */
  async function atOnce(commands: Array<() => Promise<unknown>>, table: 'Campaign' | 'VolunteerTrip' = 'Campaign') {
    const holder = await world.pool.connect();
    await holder.query('BEGIN');
    await holder.query(`SELECT id FROM "${table}" FOR UPDATE`);
    const all = Promise.allSettled(commands.map((command) => command()));
    const waiting = await blockedStatements(world.pool, commands.length, all);
    await holder.query('COMMIT');
    holder.release();
    expect(waiting).toHaveLength(commands.length);
    return all;
  }
  const outcome = (results: PromiseSettledResult<unknown>[]) =>
    results.map((result) => (result.status === 'fulfilled' ? 'ok' : (result.reason as Error).name)).sort();

  describe('two at once', () => {
    it('two approvals never spend more than the Campaign Balance', async () => {
      // Requests reserve nothing: both are accepted, approval is where the money is spent.
      const [a, b] = await Promise.all([request(), request()]);

      const results = await atOnce([() => actions.approve(a.id), () => actions.approve(b.id, 'admin3')]);

      expect(outcome(results)).toEqual(['InsufficientBalanceError', 'ok']);
      expect(await balance()).toBe(300_000);
      expect([(await row(a.id)).status, (await row(b.id)).status].sort()).toEqual(['APPROVED', 'DRAFT']);
    });

    it('two approvals of a Trip Payout never reach into a Batch that has not completed', async () => {
      const { db } = world;
      await db.insert(volunteerBatch).values(
        (['OPEN', 'COMPLETED'] as const).map((status) => ({
          id: `batch-${status}`, tripId: 'trip', status, startDate: new Date(), endDate: new Date(),
          registrationDeadline: new Date(), maxQuota: 5, minQuota: 1,
        })),
      );
      for (const status of ['OPEN', 'COMPLETED'] as const) {
        await db.insert(registration).values({
          id: `reg-${status}`, volunteerId: 'other', batchId: `batch-${status}`, holdExpiresAt: new Date(),
        });
        await db.insert(payment).values({
          id: `pay-${status}`, registrationId: `reg-${status}`, provider: 'sumopod', method: 'qris',
          providerRef: `ref-${status}`, amount: 500_000, status: 'PAID',
        });
        await seedEntry({ account: 'TRIP_BALANCE', volunteerTripId: 'trip', paymentId: `pay-${status}`, amount: 500_000 });
      }
      const trip = { subject: { type: 'trip', tripId: 'trip' } as const, amount: 400_000 };
      const [a, b] = await Promise.all([request(trip), request(trip)]);
      await expect(request({ ...trip, amount: 500_001 })).rejects.toMatchObject({ name: 'TripPayoutFundsNotCompletedError' });

      const results = await atOnce(
        [() => actions.approve(a.id), () => actions.approve(b.id, 'admin3')],
        'VolunteerTrip',
      );

      expect(outcome(results)).toEqual(['TripPayoutFundsNotCompletedError', 'ok']);
      expect(await tripBalance(db, 'trip')).toBe(600_000);
    });

    it.each([
      ['approve', 'DRAFT', 'APPROVED', ['payout-instructed-*', 'payout-instructed-*']],
      ['complete', 'APPROVED', 'COMPLETED', ['payout-completed-*', 'payout-completed-*', 'payout-instructed-*', 'payout-instructed-*']],
      ['reject', 'DRAFT', 'REJECTED', []],
      ['fail', 'APPROVED', 'FAILED', ['payout-failed-*', 'payout-failed-*', 'payout-instructed-*', 'payout-instructed-*']],
      ['revision', 'DRAFT', 'REVISION_REQUESTED', []],
      ['resubmit', 'REVISION_REQUESTED', 'DRAFT', []],
    ] as const)('%s by two operators: one lands, the other is told', async (action, from, to, expected) => {
      // Small enough that the balance covers it twice: only the status can stop the second.
      const { id } = await request({ amount: 400_000 });
      if (from === 'APPROVED') await actions.approve(id);
      if (from === 'REVISION_REQUESTED') await actions.revision(id);
      const second = action === 'resubmit' ? 'fundraiser' : action === 'complete' || action === 'fail' ? 'admin3' : 'admin2';

      const results = await atOnce([() => actions[action](id), () => actions[action](id, second)]);

      expect(outcome(results)).toEqual(['InvalidPayoutStatusError', 'ok']);
      expect((await row(id)).status).toBe(to);
      expect(await postings(id)).toEqual(expected);
    });

    it('reject against approve: exactly one, and no money moves for a rejected Payout', async () => {
      const { id } = await request();

      const results = await atOnce([() => actions.reject(id, 'admin2'), () => actions.approve(id)]);

      expect(outcome(results)).toEqual(['InvalidPayoutStatusError', 'ok']);
      const after = await row(id);
      expect(await balance()).toBe(after.status === 'APPROVED' ? 300_000 : 1_000_000);
    });

    it('two Usage Reports for one Payout: one row', async () => {
      const { id } = await request();
      await actions.approve(id);
      await actions.complete(id);
      const submit = () =>
        reports.submitUsageReport(world.db, {
          payoutId: id, submittedById: 'fundraiser', narrative: 'n', lineItems: [{ label: 'a', amount: 700_000 }],
          beneficiaryCount: 1, photos: ['https://example.test/a.jpg'],
        });

      const results = await Promise.allSettled([submit(), submit()]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await world.db.select().from(usageReport)).toHaveLength(1);
    });

    it('a Payout approval waits for a Refund request on the same Campaign, then judges what is left', async () => {
      const { db } = world;
      await db.insert(donation).values({
        id: 'don', campaignId: 'camp', amount: 500_000, paymentMethod: 'qris', paymentStatus: 'confirmed', donorId: 'other',
      });
      await db.insert(payment).values({
        id: 'pay', donationId: 'don', provider: 'sumopod', method: 'qris', providerRef: 'ref', amount: 500_000,
        status: 'PAID', escrowReleasedAt: new Date(),
      });
      const { id } = await request();
      const holder = await world.pool.connect();
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM "Campaign" FOR UPDATE');
      const refund = prisma.$transaction((tx) =>
        refunds.createRefund(tx, {
          subject: { type: 'campaign', campaignId: 'camp' }, paymentId: 'pay', amount: 500_000, reason: 'salah transfer',
          requestedById: 'admin1',
        }),
      );
      await blockedStatements(world.pool, 1, refund);
      // Queued behind the Refund.
      const approval = actions.approve(id, 'admin3');
      const settled = Promise.allSettled([refund, approval]);
      const waiting = await blockedStatements(world.pool, 2, settled);
      await holder.query('COMMIT');
      holder.release();

      expect(waiting).toHaveLength(2);
      expect((await settled).map((r) => (r.status === 'fulfilled' ? 'ok' : (r.reason as Error).name))).toEqual([
        'ok',
        'InsufficientBalanceError',
      ]);
      expect(await balance()).toBe(500_000);
      expect((await row(id)).status).toBe('DRAFT');
    });
  });

  describe('every transition, from every wrong status', () => {
    const wrong = (Object.keys(ALLOWED_FROM) as Array<keyof typeof actions>).flatMap((action) =>
      STATUSES.filter((status) => !ALLOWED_FROM[action].includes(status)).map((status) => [action, status] as const),
    );

    it.each(wrong)('%s refuses a %s Payout and writes nothing', async (action, status) => {
      const { id } = await request();
      await world.db.update(payout).set({ status, approvedById: 'admin3' }).where(eq(payout.id, id));
      const before = await row(id);

      await expect(actions[action](id)).rejects.toMatchObject({ name: 'InvalidPayoutStatusError' });

      expect(await row(id)).toEqual(before);
      expect(await postings(id)).toEqual([]);
    });

    it('fail refuses an APPROVED Payout whose instruction journal is missing, whatever other journals say', async () => {
      const { id } = await request();
      await world.db.update(payout).set({ status: 'APPROVED', approvedById: 'admin1' }).where(eq(payout.id, id));
      // Decoys: this Payout under another posting id, and the posting id without this Payout.
      await seedEntry({ payoutId: id, transactionId: 'lain' });
      await seedEntry({ transactionId: `payout-instructed-${id}` });

      await expect(actions.fail(id)).rejects.toMatchObject({ name: 'InvalidPayoutStatusError' });
      expect((await row(id)).status).toBe('APPROVED');
    });

    it.each(Object.keys(ALLOWED_FROM) as Array<keyof typeof actions>)('%s of an unknown Payout is not found', async (action) => {
      await request();
      await expect(actions[action]('nope')).rejects.toMatchObject({ name: 'PayoutNotFoundError' });
    });
  });

  describe('who may act', () => {
    async function inStatus(action: keyof typeof actions, over: Record<string, unknown> = {}) {
      const { id } = await request();
      const status = ALLOWED_FROM[action][0] as (typeof STATUSES)[number];
      await world.db.update(payout).set({ status, approvedById: 'admin1', ...over }).where(eq(payout.id, id));
      return id;
    }

    it('refuses the requester as approver and as the Admin recording a short balance', async () => {
      const id = await inStatus('approve', { requestedById: 'other' });
      for (const action of ['approve', 'check'] as const) {
        await expect(actions[action](id, 'other')).rejects.toMatchObject({ name: 'SelfApprovalError' });
      }
    });

    it('refuses the approver as completer and as the Admin marking it failed, and a Payout nobody approved', async () => {
      const id = await inStatus('complete');
      await expect(actions.complete(id, 'admin1')).rejects.toMatchObject({ name: 'TwoPersonRuleError' });
      await expect(actions.fail(id, 'admin1')).rejects.toMatchObject({ name: 'TwoPersonRuleError' });
      const none = await inStatus('complete', { approvedById: null });
      await expect(actions.complete(none)).rejects.toMatchObject({ name: 'TwoPersonRuleError' });
    });

    it.each(['approve', 'check', 'complete', 'reject', 'fail', 'revision'] as const)(
      "refuses the Campaign's own Fundraiser acting as Admin: %s",
      async (action) => {
        // Requested by somebody else, so only the ownership rule can refuse.
        await world.db.update(bankAccount).set({ ownerId: 'other' }).where(eq(bankAccount.id, 'bank'));
        await world.db.update(campaign).set({ creatorId: 'other' }).where(eq(campaign.id, 'camp'));
        const { id } = await request({ requestedById: 'other' });
        await world.db.update(campaign).set({ creatorId: 'fundraiser' }).where(eq(campaign.id, 'camp'));
        await world.db
          .update(payout)
          .set({ status: ALLOWED_FROM[action][0] as (typeof STATUSES)[number], approvedById: 'admin1' })
          .where(eq(payout.id, id));

        await expect(actions[action](id, 'fundraiser')).rejects.toMatchObject({ name: 'OwnSubjectConflictError' });
        expect(await postings(id)).toEqual([]);
      },
    );

    it('answers "not found" to anyone but the requester who still owns the subject', async () => {
      const id = await inStatus('resubmit');
      await expect(actions.resubmit(id, 'other')).rejects.toMatchObject({ name: 'PayoutNotFoundError' });
      await world.db.update(campaign).set({ creatorId: 'other' }).where(eq(campaign.id, 'camp'));
      await expect(actions.resubmit(id)).rejects.toMatchObject({ name: 'PayoutNotFoundError' });
      expect((await row(id)).status).toBe('REVISION_REQUESTED');
    });
  });

  it('keeps a beta Payout in the sandbox, and only rejects or fails it after go-live', async () => {
    vi.stubEnv('BETA_SANDBOX', 'true');
    await expect(request()).rejects.toMatchObject({ name: 'InsufficientBalanceError' });
    await seedEntry({ campaignId: 'camp', sandbox: true });
    const a = await request({ amount: 100_000 });
    const b = await request({ amount: 100_000 });
    await actions.approve(b.id);
    expect(await balance(true)).toBe(900_000);
    expect(await balance()).toBe(1_000_000);

    vi.stubEnv('BETA_SANDBOX', '');
    await expect(actions.approve(a.id)).rejects.toMatchObject({ name: 'SandboxRowInLiveModeError' });
    await expect(actions.complete(b.id)).rejects.toMatchObject({ name: 'SandboxRowInLiveModeError' });
    await actions.reject(a.id);
    await actions.fail(b.id);

    const legs = await world.db.select().from(ledgerEntry).where(eq(ledgerEntry.payoutId, b.id));
    expect(legs.map((leg) => [leg.sandbox, leg.merchantEntity, leg.provider])).toEqual(Array(4).fill([true, 'YAYASAN', 'sumopod']));
    expect(await balance(true)).toBe(1_000_000);
  });

  describe('Usage Report gate', () => {
    async function completed(id: string, over: Partial<typeof payout.$inferInsert> = {}) {
      await world.db.insert(payout).values({
        id, campaignId: 'camp', bankAccountId: 'bank', amount: 1, description: 'd', status: 'COMPLETED',
        requestedById: 'fundraiser', completedAt: new Date('2026-10-01'), ...over,
      });
    }
    const report = (payoutId: string, disputedAt: Date | null = null) =>
      world.db.insert(usageReport).values({
        payoutId, narrative: 'n', lineItems: [], beneficiaryCount: 1, photos: ['x'], submittedById: 'fundraiser', disputedAt,
      });
    const blocking = () => world.db.transaction((tx) => reports.campaignBlockingUsageReport(tx, 'camp', false));

    it('blocks on the oldest COMPLETED Payout of this Campaign and mode with no report or a disputed one', async () => {
      await completed('decoy-campaign', { campaignId: 'camp2' });
      await completed('decoy-sandbox', { sandbox: true });
      await completed('decoy-status', { status: 'APPROVED' });
      await completed('reported');
      await report('reported');
      expect(await blocking()).toBeNull();
      await expect(request()).resolves.toMatchObject({ status: 'DRAFT' });

      await completed('newer', { completedAt: new Date('2026-10-03') });
      await completed('disputed', { completedAt: new Date('2026-10-02') });
      await report('disputed', new Date());
      expect(await blocking()).toEqual({ id: 'disputed' });
      await expect(request()).rejects.toMatchObject({ blockingPayoutId: 'disputed' });
    });
  });

  it('tells each confirmed, registered Donor of this Campaign once about a Payout', async () => {
    const gift = { campaignId: 'camp', amount: 1, paymentMethod: 'qris', paymentStatus: 'confirmed', donorId: 'other' };
    await world.db.insert(donation).values([
      gift,
      gift,
      { ...gift, donorId: null },
      { ...gift, donorId: 'admin1', paymentStatus: 'pending' },
      { ...gift, donorId: 'admin2', campaignId: 'camp2' },
    ]);

    await notifications.notifyPayout({ campaignId: 'camp', campaignTitle: 'Sumur', amount: 5 });

    expect(await world.db.select({ userId: notification.userId, type: notification.type }).from(notification)).toEqual([
      { userId: 'other', type: 'disbursement' },
    ]);
  });
});
