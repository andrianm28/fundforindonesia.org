// @vitest-environment node
import { sql } from 'drizzle-orm';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { ledgerEntry, payment, refund } from '@/db/schema';
import {
  campaignBalance,
  collectionAccountBalance,
  DuplicateLedgerTransactionError,
  escrowBalance,
  findUnbalancedTransactions,
  postTransaction,
  programBalance,
  providerBalances,
  tripBalance,
  tripEscrowBalance,
  type LedgerLeg,
  type PostOptions,
} from './ledger';
import { ledgerConditionWithoutUncountedPayments, ledgerWhereWithoutUncountedPayments } from './counted-payment';
import { createRealDrizzleDb, TEST_DATABASE_URL, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';

/**
 * The ledger against a real Postgres, through both clients: the Settlement
 * posts through Drizzle while Payout, Refund and Escrow code still posts and
 * reads through Prisma, so both sides have to write the same rows and read the
 * same figures.
 */
describe.skipIf(!TEST_DATABASE_URL)('ledger -- Prisma and Drizzle against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[ledger real db] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;
  let prisma: PrismaClient;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    world = await createRealDrizzleDb('ledger');
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: world.pool.options.connectionString }) });
    // The subjects the entries name are not what is under test, so every
    // optional reference can carry a made-up id.
    await world.db.execute(sql`
      DO $$ DECLARE c record; BEGIN
        FOR c IN SELECT conname, conrelid::regclass AS tbl FROM pg_constraint
                 WHERE contype = 'f' AND conrelid IN ('"LedgerEntry"'::regclass, '"Payment"'::regclass, '"Refund"'::regclass)
        LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', c.tbl, c.conname); END LOOP;
      END $$`);
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await world?.drop();
  }, 60_000);

  beforeEach(async () => {
    await world.db.execute(sql`TRUNCATE "LedgerEntry", "Payment", "Refund" CASCADE`);
  });

  const viaPrisma = (legs: LedgerLeg[], options: PostOptions) =>
    prisma.$transaction((tx) => postTransaction(tx, legs, options));
  const viaDrizzle = (legs: LedgerLeg[], options: PostOptions) =>
    world.db.transaction((tx) => postTransaction(tx, legs, options));

  const rowsOf = async (transactionId: string) =>
    (await world.db.select().from(ledgerEntry).orderBy(ledgerEntry.legIndex)).filter(
      (row) => row.transactionId === transactionId,
    );
  const comparable = (rows: Awaited<ReturnType<typeof rowsOf>>) =>
    // Everything but what differs by construction between two postings.
    rows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !['id', 'createdAt', 'transactionId'].includes(key))));

  const settlement: LedgerLeg[] = [
    { account: 'GATEWAY_CLEARING', direction: 'DEBIT', amount: 100_000, memo: 'masuk' },
    { account: 'ESCROW_HOLD', direction: 'CREDIT', amount: 95_000, campaignId: 'camp-1' },
    { account: 'TRIP_BALANCE', direction: 'CREDIT', amount: 2_000, volunteerTripId: 'trip-1' },
    { account: 'PROGRAM_BALANCE', direction: 'CREDIT', amount: 1_000, programId: 'prog-1' },
    { account: 'PROVIDER_FEE', direction: 'CREDIT', amount: 2_000 },
  ];

  it.each<[string, Partial<PostOptions>]>([
    [
      'every option set',
      {
        paymentId: 'pay-1',
        refundId: 'ref-1',
        payoutId: 'po-1',
        manualContributionId: 'mc-1',
        campaignTransferId: 'ct-1',
        providerWithdrawalId: 'pw-1',
        provider: 'sumopod',
        collectingEntityId: 'org-1',
        actorId: 'user-1',
        sandbox: true,
      },
    ],
    ['every option omitted', {}],
  ])('writes the same columns through both clients, %s', async (_name, extra) => {
    const before = Date.now();
    await viaPrisma(settlement, { merchantEntity: 'BADAN_USAHA', transactionId: 'tx-prisma', ...extra });
    await viaDrizzle(settlement, { merchantEntity: 'BADAN_USAHA', transactionId: 'tx-drizzle', ...extra });

    const prismaRows = await rowsOf('tx-prisma');
    const drizzleRows = await rowsOf('tx-drizzle');
    expect(drizzleRows).toHaveLength(settlement.length);
    expect(comparable(drizzleRows)).toEqual(comparable(prismaRows));
    for (const rows of [prismaRows, drizzleRows]) {
      expect(new Set(rows.map((r) => r.createdAt.getTime())).size).toBe(1);
      expect(rows[0]!.createdAt.getTime()).toBeGreaterThanOrEqual(before - 1_000);
      expect(rows[0]!.createdAt.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
      expect(rows.map((r) => r.id)).toEqual([...rows.map((r) => r.id)].sort());
    }
  });

  it.each<[string, typeof viaPrisma, typeof viaPrisma]>([
    ['Drizzle after Drizzle', viaDrizzle, viaDrizzle],
    ['Drizzle after Prisma', viaPrisma, viaDrizzle],
    ['Prisma after Drizzle', viaDrizzle, viaPrisma],
  ])('refuses a second posting of one transactionId, %s', async (_name, first, second) => {
    await first(settlement, { merchantEntity: 'YAYASAN', transactionId: 'once' });
    await expect(second(settlement, { merchantEntity: 'YAYASAN', transactionId: 'once' })).rejects.toBeInstanceOf(
      DuplicateLedgerTransactionError,
    );
    expect(await rowsOf('once')).toHaveLength(settlement.length);
  });

  it('two Drizzle postings of one transactionId at once leave exactly one', async () => {
    const results = await Promise.allSettled(
      [0, 1].map(() => viaDrizzle(settlement, { merchantEntity: 'YAYASAN', transactionId: 'race' })),
    );
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await rowsOf('race')).toHaveLength(settlement.length);
  });

  it('a rolled back Drizzle transaction leaves no entry', async () => {
    await expect(
      world.db.transaction(async (tx) => {
        await postTransaction(tx, settlement, { merchantEntity: 'YAYASAN', transactionId: 'gone' });
        throw new Error('batal');
      }),
    ).rejects.toThrow('batal');
    expect(await rowsOf('gone')).toEqual([]);
  });

  /** Rows that each differ from the one a balance wants in a single filtered column. */
  async function seedBalances() {
    const at = (
      account: LedgerLeg['account'],
      amount: number,
      extra: Partial<typeof ledgerEntry.$inferInsert> = {},
    ): typeof ledgerEntry.$inferInsert => ({
      account,
      amount,
      direction: 'CREDIT',
      transactionId: `seed-${Math.random()}`,
      legIndex: 0,
      merchantEntity: 'YAYASAN',
      sandbox: false,
      ...extra,
    });
    await world.db.insert(ledgerEntry).values([
      at('CAMPAIGN_BALANCE', 1_000, { campaignId: 'camp-1' }),
      at('CAMPAIGN_BALANCE', 300, { campaignId: 'camp-1', direction: 'DEBIT' }),
      at('CAMPAIGN_BALANCE', 7, { campaignId: 'camp-2' }),
      at('CAMPAIGN_BALANCE', 11, { campaignId: 'camp-1', sandbox: true }),
      at('ESCROW_HOLD', 500, { campaignId: 'camp-1' }),
      at('ESCROW_HOLD', 13, { volunteerTripId: 'trip-2' }),
      at('ESCROW_HOLD', 600, { volunteerTripId: 'trip-1' }),
      at('TRIP_BALANCE', 800, { volunteerTripId: 'trip-1' }),
      at('TRIP_BALANCE', 17, { volunteerTripId: 'trip-2' }),
      at('PROGRAM_BALANCE', 900, { programId: 'prog-1' }),
      at('PROGRAM_BALANCE', 19, { programId: 'prog-2' }),
      at('COLLECTION_ACCOUNT', 5_000, { direction: 'DEBIT' }),
      at('COLLECTION_ACCOUNT', 23, { direction: 'DEBIT', merchantEntity: 'BADAN_USAHA' }),
      at('COLLECTION_ACCOUNT', 29, { direction: 'DEBIT', sandbox: true }),
      at('GATEWAY_CLEARING', 2_000_000_000, { direction: 'DEBIT', provider: 'sumopod' }),
      at('GATEWAY_CLEARING', 2_000_000_000, { direction: 'DEBIT', provider: 'sumopod' }),
      at('PROVIDER_FEE', 40, { provider: 'sumopod' }),
      at('GATEWAY_CLEARING', 70, { direction: 'DEBIT', provider: 'mock' }),
      at('GATEWAY_CLEARING', 31, {}),
      at('GATEWAY_CLEARING', 37, { direction: 'DEBIT', provider: 'mock', sandbox: true }),
      at('GATEWAY_CLEARING', 41, { direction: 'DEBIT', provider: 'mock', merchantEntity: 'BADAN_USAHA' }),
      at('PLATFORM_FEE', 43, { provider: 'mock' }),
    ]);
  }

  it('reads every balance the same through both clients, and only its own rows', async () => {
    await seedBalances();
    const reads = async (tx: Parameters<typeof campaignBalance>[0]) => ({
      campaign: await campaignBalance(tx, 'camp-1'),
      campaignSandbox: await campaignBalance(tx, 'camp-1', true),
      escrow: await escrowBalance(tx, 'camp-1'),
      trip: await tripBalance(tx, 'trip-1'),
      tripEscrow: await tripEscrowBalance(tx, 'trip-1'),
      program: await programBalance(tx, 'prog-1'),
      none: await campaignBalance(tx, 'camp-none'),
      collection: await collectionAccountBalance(tx),
      collectionSandbox: await collectionAccountBalance(tx, true),
      collectionYayasan: await collectionAccountBalance(tx, false, 'YAYASAN'),
      providers: await providerBalances(tx),
      providersYayasan: await providerBalances(tx, false, 'YAYASAN'),
      providersSandbox: await providerBalances(tx, true),
    });

    const drizzle = await world.db.transaction((tx) => reads(tx));
    expect(drizzle).toEqual(await prisma.$transaction((tx) => reads(tx)));
    expect(drizzle).toEqual({
      campaign: 700,
      campaignSandbox: 11,
      escrow: 500,
      trip: 800,
      tripEscrow: 600,
      program: 900,
      none: 0,
      collection: 5_023,
      collectionSandbox: 29,
      collectionYayasan: 5_000,
      providers: [
        { provider: 'mock', debited: 111, credited: 0, balance: 111 },
        { provider: 'sumopod', debited: 4_000_000_000, credited: 40, balance: 3_999_999_960 },
        { provider: null, debited: 0, credited: 31, balance: -31 },
      ],
      providersYayasan: [
        { provider: 'mock', debited: 70, credited: 0, balance: 70 },
        { provider: 'sumopod', debited: 4_000_000_000, credited: 40, balance: 3_999_999_960 },
        { provider: null, debited: 0, credited: 31, balance: -31 },
      ],
      providersSandbox: [{ provider: 'mock', debited: 37, credited: 0, balance: 37 }],
    });
  });

  it('finds the same unbalanced transactions through both clients', async () => {
    await viaDrizzle(settlement, { merchantEntity: 'YAYASAN', transactionId: 'balanced' });
    await world.db.insert(ledgerEntry).values([
      { account: 'GATEWAY_CLEARING', direction: 'DEBIT', amount: 10, transactionId: 'broken', legIndex: 0 },
      { account: 'PROVIDER_FEE', direction: 'CREDIT', amount: 4, transactionId: 'broken', legIndex: 1 },
    ]);
    const expected = [{ transactionId: 'broken', debits: 10, credits: 4 }];
    expect(await findUnbalancedTransactions(world.db)).toEqual(expected);
    expect(await findUnbalancedTransactions(prisma)).toEqual(expected);
  });

  it('leaves out the same entries of uncounted Payments through both clients', async () => {
    const charge = (id: string, sandbox: boolean, extra: object = {}) => ({
      id,
      provider: 'mock',
      method: 'qris',
      providerRef: id,
      amount: 1,
      sandbox,
      ...extra,
    });
    const entry = (memo: string, extra: object = {}) => ({
      account: 'CAMPAIGN_BALANCE' as const,
      direction: 'CREDIT' as const,
      amount: 1,
      transactionId: memo,
      legIndex: 0,
      memo,
      ...extra,
    });
    await world.db.insert(ledgerEntry).values([
      entry('no-reference'),
      entry('live-payment', { paymentId: 'live' }),
      entry('sandbox-payment', { paymentId: 'beta' }),
      entry('other-sandbox-payment', { paymentId: 'beta-other' }),
      entry('sandbox-refund', { refundId: 'refund-beta' }),
      entry('live-refund', { refundId: 'refund-live' }),
    ]);

    const kept = async (where?: Parameters<typeof ledgerWhereWithoutUncountedPayments>[1]) => {
      const scope = where ?? {};
      const rows = await prisma.ledgerEntry.findMany({
        where: await ledgerWhereWithoutUncountedPayments(prisma, scope),
        orderBy: { memo: 'asc' },
      });
      return rows.map((r) => r.memo);
    };
    const keptDrizzle = async (scope?: Parameters<typeof ledgerConditionWithoutUncountedPayments>[1]) => {
      const rows = await world.db
        .select()
        .from(ledgerEntry)
        .where(await ledgerConditionWithoutUncountedPayments(world.db, scope))
        .orderBy(ledgerEntry.memo);
      return rows.map((r) => r.memo);
    };

    expect(await keptDrizzle()).toEqual(await kept());
    expect(await keptDrizzle()).toHaveLength(6);

    await world.db.insert(payment).values([charge('live', false), charge('beta', true), charge('beta-other', true)]);
    const reversal = { amount: 1, reason: 'x', requestedById: 'u' };
    await world.db.insert(refund).values([
      { id: 'refund-beta', paymentId: 'beta', ...reversal },
      { id: 'refund-live', paymentId: 'live', ...reversal },
    ]);

    expect(await keptDrizzle()).toEqual(['live-payment', 'live-refund', 'no-reference']);
    expect(await keptDrizzle()).toEqual(await kept());
    const scoped = await keptDrizzle(sql`${payment.id} = 'beta'`);
    expect(scoped).toEqual(await kept({ id: 'beta' }));
    expect(scoped).toEqual(['live-payment', 'live-refund', 'no-reference', 'other-sandbox-payment']);
  });
});
