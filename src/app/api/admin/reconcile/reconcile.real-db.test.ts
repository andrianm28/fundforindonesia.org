// @vitest-environment node
import { Client } from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { eq, sql } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  campaign,
  donation,
  ledgerEntry,
  manualContribution,
  payment,
  payout,
  providerWithdrawal,
  refund,
  volunteerBatch,
  registration,
} from '@/db/schema';
import { appDrizzleOver, createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../../../tests/support/real-drizzle-db';
import { endPool } from '../../../../../tests/support/end-pool';

/**
 * Each check of the reconciliation report on a real Postgres: a healthy world
 * with a neighbour and decoys for every check, then one broken row per case,
 * which must change that check and nothing else. Every literal below was
 * recorded from the Prisma reader over these same rows.
 */

const state = vi.hoisted(() => ({ clients: {} as Record<string, unknown> }));
vi.mock('@/db', () => ({ get db() { return state.clients.db; } }));
vi.mock('@/lib/auth', () => ({ getServerSession: async () => ({ user: { id: 'admin-1', assignments: ['ADMIN'] } }) }));

import { GET } from './route';

const NOW = new Date('2026-12-15T00:00:00.000Z');
const at = (iso: string) => new Date(iso);
/** Matured well past the watchdog window, and matured too recently for it. */
const LONG_AGO = at('2026-10-01T00:00:00Z');
const JUST_NOW = at('2026-12-14T00:00:00Z');

type Leg = Omit<typeof ledgerEntry.$inferInsert, 'transactionId' | 'legIndex'>;
const dr = (account: Leg['account'], amount: number, more: Partial<Leg> = {}): Leg => ({ account, direction: 'DEBIT', amount, ...more });
const cr = (account: Leg['account'], amount: number, more: Partial<Leg> = {}): Leg => ({ account, direction: 'CREDIT', amount, ...more });

describe.skipIf(!TEST_DATABASE_URL)('GET /api/admin/reconcile -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[reconcile] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;
  let seeder: Client;
  let db: NodePgDatabase;
  let app: ReturnType<typeof appDrizzleOver>;
  let healthy: Record<string, unknown>;
  let sequence = 0;

  const post = async (legs: Leg[]) => {
    const transactionId = `t-${++sequence}`;
    await db.insert(ledgerEntry).values(legs.map((leg, legIndex) => ({ ...leg, transactionId, legIndex })));
  };
  const addCampaign = (id: string, collectedAmount: number, more: Partial<typeof campaign.$inferInsert> = {}) =>
    db.insert(campaign).values({
      id, slug: id, title: id, description: 'd', story: 's', coverImage: '/a.jpg', targetAmount: 1_000_000,
      category: 'bencana', creatorId: 'u', lifecycleStatus: 'ACTIVE', collectedAmount, ...more,
    });
  const addPayment = (id: string, over: Partial<typeof payment.$inferInsert>) =>
    db.insert(payment).values({
      id, provider: 'sumopod', method: 'qris', providerRef: id, status: 'PAID', amount: 10_000,
      providerFee: 0, platformFee: 0, createdAt: LONG_AGO, ...over,
    });
  /** A Donation on `campaignId` and its Payment `id`. */
  const gift = async (id: string, campaignId: string, over: Partial<typeof payment.$inferInsert> = {}) => {
    await db.insert(donation).values({ id: `d-${id}`, campaignId, amount: over.amount ?? 10_000, paymentMethod: 'qris' });
    await addPayment(id, { donationId: `d-${id}`, ...over });
  };
  /** A Registration on the one Trip and its Payment `id`. */
  const fee = async (id: string, status: 'CONFIRMED' | 'CANCELLED', over: Partial<typeof payment.$inferInsert> = {}) => {
    await db.insert(registration).values({ id: `reg-${id}`, batchId: 'batch', volunteerId: id, status, holdExpiresAt: NOW });
    await addPayment(id, { registrationId: `reg-${id}`, ...over });
  };
  const addRefund = (id: string, paymentId: string, amount: number, status: 'REQUESTED' | 'APPROVED' | 'PROCESSING' | 'COMPLETED' | 'REJECTED') =>
    db.insert(refund).values({ id, paymentId, amount, status, reason: 'r', requestedById: 'u', createdAt: LONG_AGO });
  const addPayout = (id: string, status: 'PROCESSING' | 'APPROVED' | 'COMPLETED', over: Partial<typeof payout.$inferInsert> = {}) =>
    db.insert(payout).values({ id, campaignId: 'c', amount: 1_000, status, bankAccountId: 'b', description: 'd', requestedById: 'u', ...over });

  async function seed() {
    const tables = ['Campaign', 'Donation', 'Payment', 'Refund', 'LedgerEntry', 'Payout', 'ManualContribution', 'ProviderWithdrawal', 'Registration', 'VolunteerBatch'];
    await db.execute(sql.raw(`TRUNCATE ${tables.map((t) => `"${t}"`).join(', ')} CASCADE`));
    sequence = 0;
    await db.insert(volunteerBatch).values({ id: 'batch', tripId: 'trip', startDate: NOW, endDate: NOW, registrationDeadline: NOW, maxQuota: 9, minQuota: 1 });

    // 100_000 + 50_000 settled, 5_000 recorded by hand, 7_000 of beta Gross on the stored counter.
    await addCampaign('c', 162_000);
    await addCampaign('c-empty', 0);
    await addCampaign('c-demo', 999, { isDemo: true });
    await addCampaign('c-susp', 0, { lifecycleStatus: 'SUSPENDED' });

    // Settled, both fees, released in full.
    await gift('p1', 'c', { amount: 100_000, providerFee: 1_000, platformFee: 2_000, escrowReleaseAt: LONG_AGO, escrowReleasedAt: LONG_AGO });
    await post([
      dr('GATEWAY_CLEARING', 100_000, { provider: 'sumopod', paymentId: 'p1' }),
      cr('ESCROW_HOLD', 97_000, { campaignId: 'c', paymentId: 'p1' }),
      cr('PROVIDER_FEE', 1_000, { provider: 'sumopod', paymentId: 'p1' }),
      cr('PLATFORM_FEE', 2_000, { paymentId: 'p1' }),
    ]);
    await post([dr('ESCROW_HOLD', 97_000, { campaignId: 'c', paymentId: 'p1' }), cr('CAMPAIGN_BALANCE', 97_000, { campaignId: 'c' })]);

    // Released less a Refund that stands; a rejected one was frozen and handed back.
    await gift('p2', 'c', { amount: 50_000, escrowReleaseAt: LONG_AGO, escrowReleasedAt: LONG_AGO });
    await post([dr('GATEWAY_CLEARING', 50_000, { provider: 'sumopod', paymentId: 'p2' }), cr('ESCROW_HOLD', 50_000, { campaignId: 'c', paymentId: 'p2' })]);
    await addRefund('r-done', 'p2', 20_000, 'COMPLETED');
    await post([dr('ESCROW_HOLD', 20_000, { campaignId: 'c', refundId: 'r-done' }), cr('REFUND_CLEARING', 20_000, { refundId: 'r-done' })]);
    // Legs no sum may take: the Refund's fee share handed back, a top-up to the
    // Escrow Hold, and a fee debit that names a Payment.
    await post([dr('PLATFORM_FEE', 250, { refundId: 'r-done' }), cr('REFUND_CLEARING', 250, { refundId: 'r-done' })]);
    await post([dr('REFUND_COST', 150, { refundId: 'r-done' }), cr('ESCROW_HOLD', 150, { campaignId: 'c', refundId: 'r-done' })]);
    await post([dr('PLATFORM_FEE', 125, { paymentId: 'p1' }), cr('REFUND_CLEARING', 125)]);
    // A Manual Contribution reference outside the Campaign Balance.
    await post([dr('REFUND_CLEARING', 75), cr('ESCROW_HOLD', 75, { campaignId: 'c-empty', manualContributionId: 'm-odd', refundId: 'r-odd' })]);
    await post([dr('ESCROW_HOLD', 75, { campaignId: 'c-empty', refundId: 'r-odd' }), cr('REFUND_CLEARING', 75)]);
    await addRefund('r-rejected', 'p2', 10_000, 'REJECTED');
    await post([dr('ESCROW_HOLD', 10_000, { campaignId: 'c', refundId: 'r-rejected' }), cr('REFUND_CLEARING', 10_000, { refundId: 'r-rejected' })]);
    await post([dr('REFUND_CLEARING', 10_000, { refundId: 'r-rejected' }), cr('ESCROW_HOLD', 10_000, { campaignId: 'c', refundId: 'r-rejected' })]);
    await post([dr('ESCROW_HOLD', 30_000, { campaignId: 'c', paymentId: 'p2' }), cr('CAMPAIGN_BALANCE', 30_000, { campaignId: 'c' })]);

    // Manual Contributions: one approved, one reversed.
    await post([dr('MANUAL_INTAKE_CLEARING', 5_000), cr('CAMPAIGN_BALANCE', 5_000, { campaignId: 'c', manualContributionId: 'm1' })]);
    await post([dr('MANUAL_INTAKE_CLEARING', 3_000), cr('CAMPAIGN_BALANCE', 3_000, { campaignId: 'c', manualContributionId: 'm2' })]);
    await post([cr('MANUAL_INTAKE_CLEARING', 3_000), dr('CAMPAIGN_BALANCE', 3_000, { campaignId: 'c', manualContributionId: 'm2' })]);

    // A beta Payment: released with nothing released, its legs not stamped.
    await gift('p-beta', 'c', { amount: 7_000, providerFee: 500, sandbox: true, escrowReleasedAt: LONG_AGO });
    await post([
      dr('GATEWAY_CLEARING', 7_000, { provider: 'sumopod', paymentId: 'p-beta' }),
      cr('ESCROW_HOLD', 6_500, { campaignId: 'c', paymentId: 'p-beta' }),
      cr('PROVIDER_FEE', 500, { provider: 'sumopod', paymentId: 'p-beta' }),
    ]);
    // Stamped test money, far larger than the real balances.
    await post([
      dr('CAMPAIGN_BALANCE', 900_000, { campaignId: 'c', sandbox: true }),
      cr('ESCROW_HOLD', 900_000, { campaignId: 'c', sandbox: true }),
    ]);
    await post([dr('TRIP_BALANCE', 800_000, { volunteerTripId: 'trip', sandbox: true }), cr('ESCROW_HOLD', 800_000, { volunteerTripId: 'trip', sandbox: true })]);
    await post([
      dr('MANUAL_INTAKE_CLEARING', 700_000, { sandbox: true }),
      cr('CAMPAIGN_BALANCE', 700_000, { campaignId: 'c', manualContributionId: 'm-beta', sandbox: true }),
    ]);
    await post([
      dr('GATEWAY_CLEARING', 600_000, { provider: 'sumopod', paymentId: 'p1', sandbox: true }),
      cr('PROVIDER_FEE', 600_000, { provider: 'sumopod', paymentId: 'p1', sandbox: true }),
    ]);
    await post([
      dr('ESCROW_HOLD', 500_000, { campaignId: 'c', paymentId: 'p1', sandbox: true }),
      cr('PLATFORM_FEE', 500_000, { paymentId: 'p1', sandbox: true }),
    ]);
    await post([dr('ESCROW_HOLD', 400_000, { campaignId: 'c', refundId: 'r-done', sandbox: true }), cr('ESCROW_HOLD', 400_000, { campaignId: 'c', sandbox: true })]);

    // A Demo Campaign's money, outside the per-Kind figure.
    await gift('p-demo', 'c-demo', { escrowReleaseAt: JUST_NOW });
    await post([dr('GATEWAY_CLEARING', 10_000, { provider: 'mock', paymentId: 'p-demo', merchantEntity: 'BADAN_USAHA' }), cr('REFUND_CLEARING', 10_000, { merchantEntity: 'BADAN_USAHA' })]);

    // Not yet due, not PAID, and beta: none of them is a stuck hold.
    await gift('p-young', 'c', { escrowReleaseAt: JUST_NOW });
    await gift('p-unpaid', 'c', { status: 'PENDING', escrowReleaseAt: LONG_AGO });
    await gift('p-beta-due', 'c', { sandbox: true, amount: 0, escrowReleaseAt: LONG_AGO });

    // Trip: confirmed, covered by a Refund, already refunded, and beta.
    await post([dr('GATEWAY_CLEARING', 20_000, { provider: 'sumopod' }), cr('ESCROW_HOLD', 20_000, { volunteerTripId: 'trip' })]);
    await fee('f-ok', 'CONFIRMED', { escrowReleaseAt: JUST_NOW });
    await fee('f-covered', 'CANCELLED');
    await addRefund('r-covered', 'f-covered', 10_000, 'APPROVED');
    await fee('f-back', 'CANCELLED', { status: 'REFUNDED' });
    await fee('f-beta', 'CANCELLED', { sandbox: true });

    // Decided work: nothing here waits for anyone.
    await db.insert(manualContribution).values([
      { id: 'm1', campaignId: 'c', amount: 5_000, proofReference: 'x', recordedById: 'u', status: 'APPROVED', createdAt: LONG_AGO },
      { id: 'm2', campaignId: 'c', amount: 3_000, proofReference: 'x', recordedById: 'u', status: 'REJECTED', createdAt: LONG_AGO },
    ]);
    await addPayout('po-done', 'COMPLETED');
    await addPayout('po-ref', 'APPROVED', { providerRef: 'ref' });
    await addPayout('po-beta-1', 'PROCESSING', { sandbox: true });
    await addPayout('po-beta-2', 'APPROVED', { sandbox: true });

    // A sweep the provider agrees with.
    await db.insert(providerWithdrawal).values({
      id: 'w1', provider: 'sumopod', reference: 'W-1', amount: 40_000, destinationName: 'x',
      providerBalanceBefore: 100_000, providerBalanceAfter: 60_000, proofReference: 'x', recordedById: 'u', recordedAt: LONG_AGO,
    });
    await post([
      dr('COLLECTION_ACCOUNT', 40_000, { providerWithdrawalId: 'w1' }),
      cr('GATEWAY_CLEARING', 40_000, { provider: 'sumopod', providerWithdrawalId: 'w1' }),
    ]);
  }

  async function report(): Promise<Record<string, unknown>> {
    const response = await GET(new NextRequest('http://localhost/api/admin/reconcile'));
    expect(response.status).toBe(200);
    return response.json();
  }

  /** The report's keys, the two nested ones opened up. */
  function flat(body: Record<string, unknown>): Record<string, unknown> {
    const { stuckPayouts, providerReconciliation, generatedAt, ...rest } = body;
    expect(generatedAt).toBe(NOW.toISOString());
    return Object.fromEntries([
      ...Object.entries(rest),
      ...Object.entries(stuckPayouts as object).map(([k, v]) => [`stuckPayouts.${k}`, v]),
      ...Object.entries(providerReconciliation as object).map(([k, v]) => [`providers.${k}`, v]),
    ]);
  }

  /** What differs from the healthy world. */
  async function changed(): Promise<Record<string, unknown>> {
    const now = flat(await report());
    return Object.fromEntries(Object.entries(now).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(healthy[key])));
  }

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('reconcile');
    const url = world.pool.options.connectionString!;
    app = appDrizzleOver(url);
    state.clients.db = app.db;
    seeder = new Client({ connectionString: url });
    await seeder.connect();
    // Referential triggers off: the seed holds only the rows the report reads.
    await seeder.query('SET session_replication_role = replica');
    db = drizzle({ client: seeder });
  }, 120_000);

  afterAll(async () => {
    await seeder?.end();
    if (app) await endPool(app.pool);
    await world?.drop();
  });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    await seed();
    healthy = flat(await report());
  });

  it('finds nothing in the healthy world', async () => {
    const { caveat, 'providers.caveat': providerCaveat, ...figures } = healthy;
    expect([typeof caveat, typeof providerCaveat]).toEqual(['string', 'string']);
    expect(figures).toMatchInlineSnapshot(`
      {
        "deferredEscrowWatchdog": [],
        "mismatches": [],
        "negativeBalances": [],
        "orphanedCancelledRegistrationPayments": [],
        "pendingManualContributions": [],
        "pendingRefunds": [],
        "preLedger": [],
        "providers.byEntity": [
          {
            "collectionAccountBalance": 40000,
            "divergence": {
              "providersWithDivergence": [],
              "totalDifference": 0,
            },
            "merchantEntity": "YAYASAN",
            "perProviderIsExact": true,
            "pots": [
              {
                "balance": 135500,
                "credited": 41500,
                "debited": 177000,
                "provider": "sumopod",
              },
            ],
            "providerBalanceTotal": 135500,
            "unattributedBalance": 0,
            "withdrawals": [
              {
                "difference": 0,
                "merchantEntity": "YAYASAN",
                "pot": {
                  "balance": 135500,
                  "credited": 41500,
                  "debited": 177000,
                  "provider": "sumopod",
                },
                "provider": "sumopod",
                "providerMovedBy": 40000,
                "withdrawals": [
                  {
                    "amount": 40000,
                    "collectingEntityId": null,
                    "destinationName": "x",
                    "difference": 0,
                    "merchantEntity": "YAYASAN",
                    "provider": "sumopod",
                    "providerBalanceAfter": 60000,
                    "providerBalanceBefore": 100000,
                    "providerMovedBy": 40000,
                    "recordedAt": "2026-10-01T00:00:00.000Z",
                    "reference": "W-1",
                    "withdrawalId": "w1",
                  },
                ],
                "withdrawn": 40000,
              },
            ],
          },
          {
            "collectionAccountBalance": 0,
            "divergence": {
              "providersWithDivergence": [],
              "totalDifference": 0,
            },
            "merchantEntity": "BADAN_USAHA",
            "perProviderIsExact": true,
            "pots": [
              {
                "balance": 10000,
                "credited": 0,
                "debited": 10000,
                "provider": "mock",
              },
            ],
            "providerBalanceTotal": 10000,
            "unattributedBalance": 0,
            "withdrawals": [],
          },
        ],
        "providers.collectedByKind": [
          {
            "kind": "DONATION",
            "settledGross": 150000,
          },
        ],
        "providers.collectionAccountBalance": 40000,
        "providers.divergence": {
          "providersWithDivergence": [],
          "totalDifference": 0,
        },
        "providers.perProviderIsExact": true,
        "providers.pots": [
          {
            "balance": 10000,
            "credited": 0,
            "debited": 10000,
            "provider": "mock",
          },
          {
            "balance": 135500,
            "credited": 41500,
            "debited": 177000,
            "provider": "sumopod",
          },
        ],
        "providers.providerBalanceTotal": 145500,
        "providers.unattributedBalance": 0,
        "providers.withdrawals": [
          {
            "difference": 0,
            "pot": {
              "balance": 135500,
              "credited": 41500,
              "debited": 177000,
              "provider": "sumopod",
            },
            "provider": "sumopod",
            "providerMovedBy": 40000,
            "withdrawals": [
              {
                "amount": 40000,
                "collectingEntityId": null,
                "destinationName": "x",
                "difference": 0,
                "merchantEntity": "YAYASAN",
                "provider": "sumopod",
                "providerBalanceAfter": 60000,
                "providerBalanceBefore": 100000,
                "providerMovedBy": 40000,
                "recordedAt": "2026-10-01T00:00:00.000Z",
                "reference": "W-1",
                "withdrawalId": "w1",
              },
            ],
            "withdrawn": 40000,
          },
        ],
        "strandedEscrow": [],
        "stuckPayouts.approvedWithoutProviderRef": [],
        "stuckPayouts.processing": [],
        "subjectlessPayments": [],
        "tripDeferredEscrowWatchdog": [],
        "tripNegativeBalances": [],
        "tripStrandedEscrow": [],
        "unbalancedTransactions": [],
      }
    `);
  });

  it('unbalancedTransactions', async () => {
    await post([dr('REFUND_CLEARING', 10)]);
    expect(await changed()).toMatchInlineSnapshot(`
      {
        "unbalancedTransactions": [
          {
            "credits": 0,
            "debits": 10,
            "transactionId": "t-26",
          },
        ],
      }
    `);
  });

  it('negativeBalances: each of the two accounts', async () => {
    await post([dr('CAMPAIGN_BALANCE', 500, { campaignId: 'c-empty' }), cr('REFUND_CLEARING', 500)]);
    await post([dr('ESCROW_HOLD', 600, { campaignId: 'c-susp' }), cr('REFUND_CLEARING', 600)]);
    const { negativeBalances: found, ...rest } = await changed();
    expect(rest).toEqual({});
    // The query promises no order.
    expect((found as Array<{ campaignId: string }>).sort((a, b) => a.campaignId.localeCompare(b.campaignId))).toMatchInlineSnapshot(`
      [
        {
          "account": "CAMPAIGN_BALANCE",
          "balance": -500,
          "campaignId": "c-empty",
        },
        {
          "account": "ESCROW_HOLD",
          "balance": -600,
          "campaignId": "c-susp",
        },
      ]
    `);
  });

  it('tripNegativeBalances: each of the two accounts', async () => {
    await post([dr('TRIP_BALANCE', 500, { volunteerTripId: 'trip-b' }), cr('REFUND_CLEARING', 500)]);
    await post([dr('ESCROW_HOLD', 20_600, { volunteerTripId: 'trip' }), cr('REFUND_CLEARING', 20_600)]);
    const { tripNegativeBalances: found, ...rest } = await changed();
    expect(rest).toEqual({});
    // The query promises no order.
    expect((found as Array<{ volunteerTripId: string }>).sort((a, b) => a.volunteerTripId.localeCompare(b.volunteerTripId))).toMatchInlineSnapshot(`
      [
        {
          "account": "ESCROW_HOLD",
          "balance": -600,
          "volunteerTripId": "trip",
        },
        {
          "account": "TRIP_BALANCE",
          "balance": -500,
          "volunteerTripId": "trip-b",
        },
      ]
    `);
  });

  it("a CREDIT on GATEWAY_CLEARING adds nothing to a Kind's settled gross", async () => {
    await post([cr('GATEWAY_CLEARING', 900, { provider: 'sumopod', paymentId: 'p1' }), dr('REFUND_CLEARING', 900)]);
    // The pots move; the gross collected under each Kind does not.
    const moved = await changed();
    expect(moved).toHaveProperty(['providers.pots']);
    expect(healthy).toHaveProperty(['providers.collectedByKind']);
    expect(moved).not.toHaveProperty(['providers.collectedByKind']);
  });

  it('an ESCROW_HOLD leg with no Campaign and no Trip is nobody\'s negative balance', async () => {
    await post([dr('ESCROW_HOLD', 10_000_000), cr('REFUND_CLEARING', 10_000_000)]);
    expect(await changed()).toEqual({});
  });

  it('mismatches', async () => {
    await db.update(campaign).set({ collectedAmount: 162_001 }).where(eq(campaign.id, 'c'));
    expect(await changed()).toMatchInlineSnapshot(`
      {
        "mismatches": [
          {
            "campaignId": "c",
            "campaignTitle": "c",
            "collectedAmount": 155001,
            "difference": 1,
            "ledgerAmount": 155000,
          },
        ],
      }
    `);
  });

  it('preLedger', async () => {
    await addCampaign('c-old', 500);
    expect(await changed()).toMatchInlineSnapshot(`
      {
        "preLedger": [
          {
            "campaignId": "c-old",
            "campaignTitle": "c-old",
            "collectedAmount": 500,
            "difference": 500,
            "ledgerAmount": 0,
          },
        ],
      }
    `);
  });

  it('strandedEscrow and tripStrandedEscrow', async () => {
    await gift('p-stuck', 'c', { providerFee: 100, platformFee: 200, escrowReleasedAt: LONG_AGO });
    await fee('f-stuck', 'CONFIRMED', { escrowReleasedAt: LONG_AGO });
    expect(await changed()).toMatchInlineSnapshot(`
      {
        "strandedEscrow": [
          {
            "campaignId": "c",
            "creditedNet": 9700,
            "paymentId": "p-stuck",
            "refundedAmount": 0,
            "releasedAmount": 0,
            "residual": 9700,
          },
        ],
        "tripStrandedEscrow": [
          {
            "creditedNet": 10000,
            "paymentId": "f-stuck",
            "refundedAmount": 0,
            "releasedAmount": 0,
            "residual": 10000,
            "volunteerTripId": "trip",
          },
        ],
      }
    `);
  });

  it('deferredEscrowWatchdog, with and without a Suspension, and the Trip one', async () => {
    await gift('p-due', 'c', { escrowReleaseAt: LONG_AGO });
    await addRefund('r-open', 'p-due', 1_000, 'PROCESSING');
    await gift('p-held', 'c-susp', { escrowReleaseAt: LONG_AGO });
    await fee('f-due', 'CONFIRMED', { escrowReleaseAt: LONG_AGO });
    expect(await changed()).toMatchInlineSnapshot(`
      {
        "deferredEscrowWatchdog": [
          {
            "campaignId": "c",
            "escrowReleaseAt": "2026-10-01T00:00:00.000Z",
            "paymentId": "p-due",
            "refunds": [
              {
                "refundId": "r-open",
                "status": "PROCESSING",
              },
            ],
          },
          {
            "campaignId": "c-susp",
            "cause": "SUSPENDED",
            "escrowReleaseAt": "2026-10-01T00:00:00.000Z",
            "paymentId": "p-held",
            "refunds": [],
          },
        ],
        "tripDeferredEscrowWatchdog": [
          {
            "escrowReleaseAt": "2026-10-01T00:00:00.000Z",
            "paymentId": "f-due",
            "refunds": [],
            "volunteerTripId": "trip",
          },
        ],
      }
    `);
  });

  it('subjectlessPayments', async () => {
    await addPayment('p-none', { escrowReleasedAt: LONG_AGO });
    await addPayment('p-none-due', { escrowReleaseAt: LONG_AGO });
    await addPayment('p-none-asked', { status: 'PENDING' });
    await addRefund('r-none', 'p-none-asked', 1_000, 'REQUESTED');
    const { pendingRefunds, ...rest } = await changed();
    expect(pendingRefunds).toBeUndefined();
    expect(rest).toMatchInlineSnapshot(`
      {
        "subjectlessPayments": [
          {
            "context": "strandedEscrow",
            "paymentId": "p-none",
          },
          {
            "context": "deferredEscrowWatchdog",
            "paymentId": "p-none-due",
          },
          {
            "context": "pendingRefunds",
            "paymentId": "p-none-asked",
          },
        ],
      }
    `);
  });

  it('pendingRefunds, of a Campaign and of a Trip, oldest first', async () => {
    await db.insert(refund).values({ id: 'r-new', paymentId: 'p1', amount: 1_000, reason: 'r', requestedById: 'u', createdAt: JUST_NOW, sandbox: true });
    await addRefund('r-trip', 'f-ok', 2_000, 'REQUESTED');
    expect(await changed()).toMatchInlineSnapshot(`
      {
        "pendingRefunds": [
          {
            "amount": 2000,
            "campaignId": null,
            "createdAt": "2026-10-01T00:00:00.000Z",
            "paymentId": "f-ok",
            "reason": "r",
            "refundId": "r-trip",
            "requestedById": "u",
            "sandbox": false,
            "volunteerTripId": "trip",
          },
          {
            "amount": 1000,
            "campaignId": "c",
            "createdAt": "2026-12-14T00:00:00.000Z",
            "paymentId": "p1",
            "reason": "r",
            "refundId": "r-new",
            "requestedById": "u",
            "sandbox": true,
            "volunteerTripId": null,
          },
        ],
      }
    `);
  });

  it('pendingManualContributions, oldest first', async () => {
    await db.insert(manualContribution).values([
      { id: 'm-new', programId: 'program', amount: 2, proofReference: 'x', recordedById: 'u', createdAt: JUST_NOW },
      { id: 'm-old', campaignId: 'c', amount: 1, proofReference: 'x', recordedById: 'u', createdAt: LONG_AGO },
    ]);
    expect(await changed()).toMatchInlineSnapshot(`
      {
        "pendingManualContributions": [
          {
            "amount": 1,
            "campaignId": "c",
            "createdAt": "2026-10-01T00:00:00.000Z",
            "manualContributionId": "m-old",
            "programId": null,
            "proofReference": "x",
            "recordedById": "u",
          },
          {
            "amount": 2,
            "campaignId": null,
            "createdAt": "2026-12-14T00:00:00.000Z",
            "manualContributionId": "m-new",
            "programId": "program",
            "proofReference": "x",
            "recordedById": "u",
          },
        ],
      }
    `);
  });

  it('orphanedCancelledRegistrationPayments, a rejected Refund not covering', async () => {
    await fee('f-orphan', 'CANCELLED');
    await fee('f-orphan-2', 'CANCELLED');
    await addRefund('r-no', 'f-orphan-2', 10_000, 'REJECTED');
    const { orphanedCancelledRegistrationPayments: found, ...rest } = await changed();
    expect(rest).toEqual({});
    expect((found as Array<{ paymentId: string }>).sort((a, b) => a.paymentId.localeCompare(b.paymentId))).toMatchInlineSnapshot(`
      [
        {
          "paymentId": "f-orphan",
          "registrationId": "reg-f-orphan",
          "volunteerTripId": "trip",
        },
        {
          "paymentId": "f-orphan-2",
          "registrationId": "reg-f-orphan-2",
          "volunteerTripId": "trip",
        },
      ]
    `);
  });

  it('stuckPayouts, both kinds', async () => {
    await addPayout('po-processing', 'PROCESSING');
    await addPayout('po-noref', 'APPROVED', { campaignId: null, volunteerTripId: 'trip', approvedAt: LONG_AGO });
    expect(await changed()).toMatchInlineSnapshot(`
      {
        "stuckPayouts.approvedWithoutProviderRef": [
          {
            "amount": 1000,
            "approvedAt": "2026-10-01T00:00:00.000Z",
            "campaignId": null,
            "payoutId": "po-noref",
            "volunteerTripId": "trip",
          },
        ],
        "stuckPayouts.processing": [
          {
            "amount": 1000,
            "approvedAt": null,
            "campaignId": "c",
            "payoutId": "po-processing",
            "providerRef": null,
            "volunteerTripId": null,
          },
        ],
      }
    `);
  });

  it('a sweep the provider disagrees with', async () => {
    await db.update(providerWithdrawal).set({ providerBalanceAfter: 59_000 });
    expect(await changed()).toMatchInlineSnapshot(`
      {
        "providers.byEntity": [
          {
            "collectionAccountBalance": 40000,
            "divergence": {
              "providersWithDivergence": [
                "sumopod",
              ],
              "totalDifference": 1000,
            },
            "merchantEntity": "YAYASAN",
            "perProviderIsExact": true,
            "pots": [
              {
                "balance": 135500,
                "credited": 41500,
                "debited": 177000,
                "provider": "sumopod",
              },
            ],
            "providerBalanceTotal": 135500,
            "unattributedBalance": 0,
            "withdrawals": [
              {
                "difference": 1000,
                "merchantEntity": "YAYASAN",
                "pot": {
                  "balance": 135500,
                  "credited": 41500,
                  "debited": 177000,
                  "provider": "sumopod",
                },
                "provider": "sumopod",
                "providerMovedBy": 41000,
                "withdrawals": [
                  {
                    "amount": 40000,
                    "collectingEntityId": null,
                    "destinationName": "x",
                    "difference": 1000,
                    "merchantEntity": "YAYASAN",
                    "provider": "sumopod",
                    "providerBalanceAfter": 59000,
                    "providerBalanceBefore": 100000,
                    "providerMovedBy": 41000,
                    "recordedAt": "2026-10-01T00:00:00.000Z",
                    "reference": "W-1",
                    "withdrawalId": "w1",
                  },
                ],
                "withdrawn": 40000,
              },
            ],
          },
          {
            "collectionAccountBalance": 0,
            "divergence": {
              "providersWithDivergence": [],
              "totalDifference": 0,
            },
            "merchantEntity": "BADAN_USAHA",
            "perProviderIsExact": true,
            "pots": [
              {
                "balance": 10000,
                "credited": 0,
                "debited": 10000,
                "provider": "mock",
              },
            ],
            "providerBalanceTotal": 10000,
            "unattributedBalance": 0,
            "withdrawals": [],
          },
        ],
        "providers.divergence": {
          "providersWithDivergence": [
            "sumopod",
          ],
          "totalDifference": 1000,
        },
        "providers.withdrawals": [
          {
            "difference": 1000,
            "pot": {
              "balance": 135500,
              "credited": 41500,
              "debited": 177000,
              "provider": "sumopod",
            },
            "provider": "sumopod",
            "providerMovedBy": 41000,
            "withdrawals": [
              {
                "amount": 40000,
                "collectingEntityId": null,
                "destinationName": "x",
                "difference": 1000,
                "merchantEntity": "YAYASAN",
                "provider": "sumopod",
                "providerBalanceAfter": 59000,
                "providerBalanceBefore": 100000,
                "providerMovedBy": 41000,
                "recordedAt": "2026-10-01T00:00:00.000Z",
                "reference": "W-1",
                "withdrawalId": "w1",
              },
            ],
            "withdrawn": 40000,
          },
        ],
      }
    `);
  });

  it('a movement that names no provider', async () => {
    await post([dr('COLLECTION_ACCOUNT', 100, { merchantEntity: 'BADAN_USAHA' }), cr('GATEWAY_CLEARING', 100, { merchantEntity: 'BADAN_USAHA' })]);
    expect(await changed()).toMatchInlineSnapshot(`
      {
        "providers.byEntity": [
          {
            "collectionAccountBalance": 40000,
            "divergence": {
              "providersWithDivergence": [],
              "totalDifference": 0,
            },
            "merchantEntity": "YAYASAN",
            "perProviderIsExact": true,
            "pots": [
              {
                "balance": 135500,
                "credited": 41500,
                "debited": 177000,
                "provider": "sumopod",
              },
            ],
            "providerBalanceTotal": 135500,
            "unattributedBalance": 0,
            "withdrawals": [
              {
                "difference": 0,
                "merchantEntity": "YAYASAN",
                "pot": {
                  "balance": 135500,
                  "credited": 41500,
                  "debited": 177000,
                  "provider": "sumopod",
                },
                "provider": "sumopod",
                "providerMovedBy": 40000,
                "withdrawals": [
                  {
                    "amount": 40000,
                    "collectingEntityId": null,
                    "destinationName": "x",
                    "difference": 0,
                    "merchantEntity": "YAYASAN",
                    "provider": "sumopod",
                    "providerBalanceAfter": 60000,
                    "providerBalanceBefore": 100000,
                    "providerMovedBy": 40000,
                    "recordedAt": "2026-10-01T00:00:00.000Z",
                    "reference": "W-1",
                    "withdrawalId": "w1",
                  },
                ],
                "withdrawn": 40000,
              },
            ],
          },
          {
            "collectionAccountBalance": 100,
            "divergence": {
              "providersWithDivergence": [],
              "totalDifference": 0,
            },
            "merchantEntity": "BADAN_USAHA",
            "perProviderIsExact": false,
            "pots": [
              {
                "balance": 10000,
                "credited": 0,
                "debited": 10000,
                "provider": "mock",
              },
              {
                "balance": -100,
                "credited": 100,
                "debited": 0,
                "provider": null,
              },
            ],
            "providerBalanceTotal": 9900,
            "unattributedBalance": -100,
            "withdrawals": [],
          },
        ],
        "providers.collectionAccountBalance": 40100,
        "providers.perProviderIsExact": false,
        "providers.pots": [
          {
            "balance": 10000,
            "credited": 0,
            "debited": 10000,
            "provider": "mock",
          },
          {
            "balance": 135500,
            "credited": 41500,
            "debited": 177000,
            "provider": "sumopod",
          },
          {
            "balance": -100,
            "credited": 100,
            "debited": 0,
            "provider": null,
          },
        ],
        "providers.providerBalanceTotal": 145400,
        "providers.unattributedBalance": -100,
      }
    `);
  });
});
