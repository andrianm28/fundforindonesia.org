// @vitest-environment node
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { partnerOrganisation } from '@/db/schema';
import { createMoneyWorld, type MoneyWorld } from '../../../../../tests/support/money-command-world';
import { TEST_DATABASE_URL } from '../../../../../tests/support/real-drizzle-db';

/**
 * Recording a sweep from a Payment Provider through its route, on a real
 * Postgres: the rows it writes, as literals recorded from the Prisma version
 * (drizzle-migration 07). Reading them back is reconcile.real-db.test.ts.
 */
const { holder, delegate } = vi.hoisted(() => ({
  holder: { db: null as unknown, prisma: null as unknown },
  delegate: (from: () => object) => new Proxy({}, { get: (_target, key) => {
    const value = Reflect.get(from(), key);
    return typeof value === 'function' ? value.bind(from()) : value;
  } }),
}));

vi.mock('@/db', () => ({ db: delegate(() => holder.db as object) }));
vi.mock('@/lib/prisma', () => ({ prisma: delegate(() => holder.prisma as object) }));
vi.mock('@/lib/auth', () => ({
  getServerSession: vi.fn(async () => ({ user: { id: 'a1', assignments: ['ADMIN'] } })),
}));

import { POST } from './route';

type Body = Record<string, unknown>;

const BODY = {
  provider: ' SUMOPOD ', reference: ' WD-1 ', amount: 750_000, destinationName: ' Yayasan ',
  providerBalanceBefore: 1_000_000, providerBalanceAfter: 240_000, proofReference: ' bukti.pdf ',
};

async function record(body: Body) {
  const response = await POST(
    new NextRequest('http://x/api/admin/provider-withdrawals', { method: 'POST', body: JSON.stringify(body) }),
  );
  return { status: response.status, body: await response.json() };
}

describe.skipIf(!TEST_DATABASE_URL)('Provider Withdrawal -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[provider withdrawals] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: MoneyWorld;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    world = await createMoneyWorld('provider_withdrawal');
    holder.db = world.db;
    holder.prisma = world.prisma;
    await world.users('a1', 'fundraiser');
    await world.db
      .insert(partnerOrganisation)
      .values({ id: 'partner', name: 'Lembaga', fundraiserId: 'fundraiser', registeredById: 'a1' });
  }, 120_000);

  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    if (TEST_DATABASE_URL) await world.close();
  }, 60_000);

  const ledger = (id: string) =>
    world
      .rows(`SELECT * FROM "LedgerEntry" WHERE "providerWithdrawalId" = $1 ORDER BY "legIndex"`, [id])
      .then((rows) => rows.map(({ id: entry, ...rest }) => (expect(typeof entry).toBe('string'), rest)));
  const counts = async () =>
    (await world.pool.query(
      `SELECT (SELECT count(*) FROM "ProviderWithdrawal")::int AS withdrawals,
              (SELECT count(*) FROM "LedgerEntry")::int AS entries`,
    )).rows[0];

  const stored = (over: Body) => ({
    id: '<w>', provider: 'sumopod', reference: 'WD-1', amount: 750_000, destinationName: 'Yayasan',
    collectingEntityId: null, providerBalanceBefore: 1_000_000, providerBalanceAfter: 240_000,
    proofReference: 'bukti.pdf', recordedById: 'a1', recordedAt: '<at>', merchantEntity: 'YAYASAN', ...over,
  });
  const leg = (over: Body) => ({
    account: 'COLLECTION_ACCOUNT', direction: 'DEBIT', amount: 750_000, campaignId: null, volunteerTripId: null,
    programId: null, memo: null, paymentId: null, refundId: null, payoutId: null, manualContributionId: null,
    campaignTransferId: null, providerWithdrawalId: '<w>', provider: 'sumopod', merchantEntity: 'YAYASAN',
    collectingEntityId: null, actorId: 'a1', sandbox: false, transactionId: 'provider-withdrawal-<w>',
    legIndex: 0, createdAt: '<at>', ...over,
  });

  // No rule today holds a sweep to the Provider Balance on the books: the
  // readings are the Admin's, and a gap is reported by reconciliation.
  it('writes the row and its two legs, even past what the books hold for the provider', async () => {
    const answer = await record(BODY);
    expect(answer.status).toBe(201);
    const id = world.name(answer.body.withdrawal.id, '<w>');
    expect(id).toMatch(/^c[a-z0-9]{24}$/);
    expect(world.readable(answer.body.withdrawal)).toEqual(stored({}));
    expect((await world.rows('SELECT * FROM "ProviderWithdrawal" WHERE id = $1', [id]))[0]).toEqual(stored({}));
    expect(await ledger(id)).toEqual([
      leg({}),
      leg({ account: 'GATEWAY_CLEARING', direction: 'CREDIT', legIndex: 1 }),
    ]);
  });

  it('stamps the merchant and the receiving Collecting Entity', async () => {
    const answer = await record({
      ...BODY, reference: 'WD-2', merchantEntity: 'BADAN_USAHA', collectingEntityId: 'partner', amount: 1,
    });
    const id = world.name(answer.body.withdrawal.id, '<w>');
    const over = { merchantEntity: 'BADAN_USAHA', collectingEntityId: 'partner', amount: 1 };
    expect((await world.rows('SELECT * FROM "ProviderWithdrawal" WHERE id = $1', [id]))[0]).toEqual(
      stored({ ...over, reference: 'WD-2' }),
    );
    expect(await ledger(id)).toEqual([
      leg(over),
      leg({ ...over, account: 'GATEWAY_CLEARING', direction: 'CREDIT', legIndex: 1 }),
    ]);
  });

  it('records one of the same reference, also when two arrive at once', async () => {
    const before = await counts();
    const again = await record({ ...BODY, amount: 5 });
    expect([again.status, again.body.code]).toEqual([409, 'PROVIDER_WITHDRAWAL_DUPLICATE']);
    expect(await counts()).toEqual(before);

    const answers = await Promise.all([record({ ...BODY, reference: 'WD-3' }), record({ ...BODY, reference: 'WD-3' })]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409]);
    expect(await counts()).toEqual({ withdrawals: before.withdrawals + 1, entries: before.entries + 2 });
  });

  it('refuses an unknown Collecting Entity, an amount past int4 and the beta, writing nothing', async () => {
    const before = await counts();
    const refusal = async (over: Body) => {
      const answer = await record({ ...BODY, reference: 'WD-9', ...over });
      return [answer.status, answer.body.code];
    };
    expect(await refusal({ collectingEntityId: 'tidak-ada' })).toEqual([404, 'PROVIDER_WITHDRAWAL_ENTITY_NOT_FOUND']);
    for (const over of [{ amount: 2_147_483_648 }, { providerBalanceBefore: 2_147_483_648 }]) {
      expect(await refusal(over)).toEqual([400, 'PROVIDER_WITHDRAWAL_AMOUNT_INVALID']);
    }
    vi.stubEnv('BETA_SANDBOX', 'true');
    expect((await refusal({}))[0]).toBe(400);
    expect(await counts()).toEqual(before);
    vi.unstubAllEnvs();
    expect((await record({ ...BODY, reference: 'WD-MAX', amount: 2_147_483_647 })).status).toBe(201);
  });
});
