// @vitest-environment node
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { campaign, campaignTransfer, donation, ledgerEntry } from '@/db/schema';
import { sealDonationGuestEmail } from '@/lib/contact-fields';
import { createMoneyWorld, type MoneyWorld } from '../../../../../tests/support/money-command-world';
import { TEST_DATABASE_URL } from '../../../../../tests/support/real-drizzle-db';
import { blockedStatements } from '../../../../../tests/support/lock-wait';

/**
 * The Campaign Transfer commands through their routes, on a real Postgres:
 * every row they write, as literals recorded from the Prisma version
 * (drizzle-migration 07). Overlapping transfers are in
 * campaign-transfer-real-db.test.ts.
 */
const { actor, holder, delegate, send } = await vi.hoisted(async () => ({
  /** Who is signed in, per request: two requests at once keep their own Admin. */
  actor: new (await import('node:async_hooks')).AsyncLocalStorage<string>(),
  holder: { db: null as unknown, prisma: null as unknown },
  delegate: (from: () => object) => new Proxy({}, { get: (_target, key) => {
    const value = Reflect.get(from(), key);
    return typeof value === 'function' ? value.bind(from()) : value;
  } }),
  send: vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true),
}));

vi.mock('@/db', () => ({ db: delegate(() => holder.db as object) }));
vi.mock('@/lib/prisma', () => ({ prisma: delegate(() => holder.prisma as object) }));
vi.mock('@/lib/auth', () => ({
  getServerSession: vi.fn(async () => ({ user: { id: actor.getStore(), assignments: ['ADMIN'] } })),
}));
vi.mock('@/lib/mail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/mail')>()),
  sendReportingFailure: send,
}));

import { POST as record } from '../manual-contributions/route';
import { POST as decideContribution } from '../manual-contributions/[id]/decision/route';
import { POST as request } from './route';
import { POST as decide } from './[id]/decision/route';

type Body = Record<string, unknown>;

const post = (url: string, body: unknown) =>
  new NextRequest(`http://x${url}`, { method: 'POST', body: JSON.stringify(body) });

async function requestAs(who: string, body: Body) {
  const response = await actor.run(who, () => request(post('/api/admin/campaign-transfers', body)));
  return { status: response.status, body: await response.json() };
}

async function decideAs(who: string, id: string, body: Body) {
  const response = await actor.run(who, () => decide(post(`/api/admin/campaign-transfers/${id}/decision`, body), {
    params: Promise.resolve({ id }),
  }));
  return { status: response.status, body: await response.json() };
}

describe.skipIf(!TEST_DATABASE_URL)('Campaign Transfer commands -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[campaign transfers] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: MoneyWorld;

  const zakat = (id: string, over: Record<string, unknown> = {}) => ({
    id, slug: id, title: `Judul ${id}`, description: 'd', story: 's', coverImage: '/uploads/a.jpg',
    targetAmount: 1_000_000, category: 'bencana', creatorId: 'fs', kind: 'ZAKAT' as const,
    lifecycleStatus: 'SUSPENDED' as const, collectedAmount: 900, updatedAt: new Date('2026-01-01T00:00:00Z'), ...over,
  });
  const credit = (id: string, campaignId: string, amount: number, over: Record<string, unknown> = {}) => ({
    id, transactionId: id, legIndex: 0, account: 'CAMPAIGN_BALANCE' as const, direction: 'CREDIT' as const,
    amount, campaignId, ...over,
  });

  /** A Suspended source holding `amount`, and an Active target, under fresh ids. */
  async function pair(tag: string, amount: number, target: Record<string, unknown> = {}) {
    await world.db.insert(campaign).values([
      zakat(`src-${tag}`),
      zakat(`dst-${tag}`, { lifecycleStatus: 'ACTIVE', creatorId: 'ft', ...target }),
    ]);
    if (amount > 0) await world.db.insert(ledgerEntry).values([credit(`seed-${tag}`, `src-${tag}`, amount)]);
    return { sourceId: `src-${tag}`, targetId: `dst-${tag}` };
  }

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    world = await createMoneyWorld('campaign_transfer_rows');
    holder.db = world.db;
    holder.prisma = world.prisma;
    await world.users('fs', 'ft', 'a1', 'a2', 'a3', 'donor1', 'donor2', 'lain');
  }, 120_000);

  beforeEach(() => send.mockClear());
  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    if (TEST_DATABASE_URL) await world.close();
  }, 60_000);

  const transfer = async (id: string) =>
    (await world.rows('SELECT * FROM "CampaignTransfer" WHERE id = $1', [id]))[0];
  const ledger = (id: string) =>
    world
      .rows(`SELECT * FROM "LedgerEntry" WHERE "campaignTransferId" = $1 ORDER BY "legIndex"`, [id])
      .then((rows) => rows.map(({ id, ...rest }) => (expect(typeof id).toBe('string'), rest)));
  const everything = async () => ({
    transfers: await world.rows('SELECT * FROM "CampaignTransfer" ORDER BY id'),
    entries: (await world.pool.query('SELECT count(*)::int AS n FROM "LedgerEntry"')).rows[0].n,
    notes: (await world.pool.query('SELECT count(*)::int AS n FROM "Notification"')).rows[0].n,
  });

  async function requested(ids: { sourceId: string; targetId: string }, label: string) {
    const answer = await requestAs('a1', { ...ids, reason: 'sumber ditangguhkan' });
    expect(answer.status).toBe(201);
    return world.name(answer.body.transfer.id, label);
  }

  const stored = (over: Body) => ({
    id: '<t>', sourceId: 'src-main', targetId: 'dst-main', amount: 750_000, reason: 'sumber ditangguhkan',
    status: 'PENDING', requestedById: 'a1', decidedById: null, decidedAt: null, decisionReason: null,
    createdAt: '<at>', updatedAt: '<at>', ...over,
  });

  it('requests and approves a transfer, row by row, and tells each recipient once', async () => {
    const ids = await pair('main', 750_000);
    // Decoys for the amount and the recipients: beta money, held money, another Campaign.
    await world.db.insert(ledgerEntry).values([
      credit('beta-main', ids.sourceId, 5, { sandbox: true }),
      credit('hold-main', ids.sourceId, 7, { account: 'ESCROW_HOLD' }),
      credit('dst-has', ids.targetId, 11),
    ]);
    const gift = (id: string, over: Record<string, unknown>) => ({
      id, amount: 1, paymentMethod: 'qris', campaignId: ids.sourceId, paymentStatus: 'confirmed', ...over,
    });
    await world.db.insert(donation).values([
      gift('d1', { donorId: 'donor1' }),
      gift('d2', { donorId: 'donor1' }),
      gift('d3', { donorId: 'donor2', paymentStatus: 'pending' }),
      gift('d4', { donorId: 'lain', campaignId: ids.targetId }),
      gift('g1', sealDonationGuestEmail('tamu@example.test')),
      gift('g2', sealDonationGuestEmail('tamu@example.test')),
      gift('g3', {}),
      gift('g4', { paymentStatus: 'pending', ...sealDonationGuestEmail('belum@example.test') }),
      gift('g5', { campaignId: ids.targetId, ...sealDonationGuestEmail('lain@example.test') }),
    ]);

    const answer = await requestAs('a1', { sourceId: ' src-main ', targetId: 'dst-main', reason: ' sumber ditangguhkan ', amount: 1 });
    expect(answer.status).toBe(201);
    const id = world.name(answer.body.transfer.id, '<t>');
    expect(id).toMatch(/^c[a-z0-9]{24}$/);
    expect(world.readable(answer.body.transfer)).toEqual(stored({}));
    expect(await transfer(id)).toEqual(stored({}));
    expect(await ledger(id)).toEqual([]);

    const approved = await decideAs('a2', id, { decision: 'approve' });
    expect(approved.status).toBe(200);
    const row = stored({ status: 'APPROVED', decidedById: 'a2', decidedAt: '<at>' });
    expect(world.readable(approved.body.transfer)).toEqual(row);
    expect(await transfer(id)).toEqual(row);
    const times = (await world.pool.query('SELECT "createdAt", "updatedAt" FROM "CampaignTransfer" WHERE id = $1', [id])).rows[0];
    expect(times.updatedAt.getTime()).toBeGreaterThan(times.createdAt.getTime());

    const leg = (over: Body) => ({
      account: 'CAMPAIGN_BALANCE', direction: 'DEBIT', amount: 750_000, campaignId: 'src-main', volunteerTripId: null,
      programId: null, memo: null, paymentId: null, refundId: null, payoutId: null, manualContributionId: null,
      campaignTransferId: '<t>', providerWithdrawalId: null, provider: null, merchantEntity: 'YAYASAN',
      collectingEntityId: null, actorId: 'a2', sandbox: false, transactionId: 'campaign-transfer-<t>',
      legIndex: 0, createdAt: '<at>', ...over,
    });
    expect(await ledger(id)).toEqual([leg({}), leg({ direction: 'CREDIT', campaignId: 'dst-main', legIndex: 1 })]);

    const donorMessage =
      'Campaign "Judul src-main" yang Anda dukung sedang Suspended. Dana yang terkumpul tidak dikembalikan, ' +
      'melainkan dialihkan ke Campaign "Judul dst-main" dengan Kind yang sama.';
    const ownerMessage = expect.stringMatching(
      /^Rp\s?750\.000 dari Campaign "Judul src-main" dialihkan ke Campaign "Judul dst-main" karena Campaign asal sedang Suspended\.$/,
    );
    const note = (userId: string, title: string, message: unknown) => ({
      type: 'campaign_transfer', title, message, userId, link: '/campaign/dst-main', isRead: false, createdAt: '<at>',
    });
    const notes = await world.rows('SELECT * FROM "Notification" ORDER BY "userId"');
    expect(notes.map(({ id, ...rest }) => (expect(typeof id).toBe('string'), rest))).toEqual([
      note('donor1', 'Dana Anda Dialihkan', donorMessage),
      note('fs', 'Dana Campaign Dialihkan', ownerMessage),
      note('ft', 'Dana Campaign Dialihkan', ownerMessage),
    ]);
    expect(send.mock.calls.map(([mail, context]) => [(mail as { to: string }).to, context])).toEqual([
      ['tamu@example.test', { mail: 'campaign_transfer', campaignTransferId: answer.body.transfer.id }],
    ]);
    // Neither counter moves, and neither Campaign is rewritten.
    expect(
      (await world.pool.query(
        `SELECT "collectedAmount", "updatedAt" = '2026-01-01' AS untouched FROM "Campaign" WHERE id IN ('src-main', 'dst-main')`,
      )).rows,
    ).toEqual([{ collectedAmount: 900, untouched: true }, { collectedAmount: 900, untouched: true }]);
  });

  it('refuses every decision from every wrong status, and the two-person rule, writing nothing', async () => {
    const pending = await requested(await pair('p', 10), '<p>');
    const approved = await requested(await pair('a', 10), '<a>');
    expect((await decideAs('a2', approved, { decision: 'approve' })).status).toBe(200);
    const rejected = await requested(await pair('r', 10), '<r>');
    const answer = await decideAs('a2', rejected, { decision: 'reject', reason: ' keliru ' });
    const row = stored({
      id: '<r>', sourceId: 'src-r', targetId: 'dst-r', amount: 10, status: 'REJECTED', decidedById: 'a2',
      decidedAt: '<at>', decisionReason: 'keliru',
    });
    expect(world.readable(answer.body.transfer)).toEqual(row);
    expect(await transfer(rejected)).toEqual(row);
    const before = await everything();

    const answers: unknown[] = [];
    for (const [from, id] of [['approved', approved], ['rejected', rejected]] as const) {
      for (const decision of ['approve', 'reject']) {
        const refused = await decideAs('a3', id, { decision, reason: 'x' });
        answers.push([from, decision, refused.status, refused.body.code]);
      }
    }
    expect(answers).toEqual([
      ['approved', 'approve', 409, 'CAMPAIGN_TRANSFER_NOT_PENDING'],
      ['approved', 'reject', 409, 'CAMPAIGN_TRANSFER_NOT_PENDING'],
      ['rejected', 'approve', 409, 'CAMPAIGN_TRANSFER_NOT_PENDING'],
      ['rejected', 'reject', 409, 'CAMPAIGN_TRANSFER_NOT_PENDING'],
    ]);
    for (const decision of ['approve', 'reject']) {
      const self = await decideAs('a1', pending, { decision, reason: 'x' });
      expect([self.status, self.body.code]).toEqual([403, 'SELF_APPROVAL']);
      const missing = await decideAs('a2', 'tidak-ada', { decision, reason: 'x' });
      expect([missing.status, missing.body.code]).toEqual([404, 'CAMPAIGN_TRANSFER_NOT_FOUND']);
    }
    for (const owner of ['fs', 'ft']) {
      const refused = await decideAs(owner, pending, { decision: 'approve' });
      expect([refused.status, refused.body.code]).toEqual([403, 'OWN_CAMPAIGN_CONFLICT']);
    }
    expect(await everything()).toEqual(before);
  });

  it('lets one of two Admins at once decide, one way only', async () => {
    for (const [tag, second] of [['two-a', 'approve'], ['two-b', 'reject']] as const) {
      const id = await requested(await pair(tag, 30), `<${tag}>`);
      // The transfer's own row: a rejection takes no Campaign lock.
      const answers = await atOnce('CampaignTransfer', [id], () => [
        decideAs('a2', id, { decision: 'approve' }),
        decideAs('a3', id, { decision: second, reason: 'x' }),
      ]);
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
      const row = await transfer(id);
      expect((await ledger(id)).length).toBe(row!.status === 'APPROVED' ? 2 : 0);
    }
  });

  /** Holds the rows' locks until `count` commands wait on them, so they really do overlap. */
  async function atOnce(table: 'Campaign' | 'CampaignTransfer', ids: string[], commands: () => Array<Promise<{ status: number; body: Body }>>) {
    const client = await world.pool.connect();
    await client.query('BEGIN');
    await client.query(`SELECT id FROM "${table}" WHERE id = ANY($1) FOR UPDATE`, [ids]);
    const running = commands();
    const waiting = await blockedStatements(world.pool, running.length, Promise.race(running));
    await client.query('COMMIT');
    client.release();
    const answers = await Promise.all(running);
    expect(waiting.length).toBe(running.length);
    return answers;
  }

  it('locks in one order, so A to B and B to A at once do not deadlock', async () => {
    const { sourceId, targetId } = await pair('ab', 100);
    await world.db.insert(ledgerEntry).values([credit('seed-ba', targetId, 100)]);
    const id = await requested({ sourceId, targetId }, '<ab>');
    // The way back cannot be requested while its source is Active; it can be left in the queue.
    await world.db.insert(campaignTransfer).values({
      id: 'back', sourceId: targetId, targetId: sourceId, amount: 100, reason: 'x', requestedById: 'a1',
    });

    const answers = await atOnce('Campaign', [sourceId, targetId], () => [
      decideAs('a2', id, { decision: 'approve' }),
      decideAs('a3', 'back', { decision: 'approve' }),
    ]);

    expect(answers.map((answer) => [answer.status, answer.body.code])).toEqual([
      [200, undefined],
      [409, 'CAMPAIGN_TRANSFER_SOURCE_NOT_SUSPENDED'],
    ]);
  });

  it('never overdraws when a transfer and another debit of the source happen at once', async () => {
    const ids = await pair('rev', 0);
    const recorded = await actor.run('a1', () =>
      record(post('/x', { campaignId: ids.sourceId, amount: 60, proofReference: 'b' })),
    );
    const { contribution } = await recorded.json();
    const params = { params: Promise.resolve({ id: contribution.id }) };
    expect((await actor.run('a2', () => decideContribution(post('/x', { decision: 'approve' }), params))).status).toBe(200);
    const id = await requested(ids, '<rev>');

    const reverse = () =>
      actor
        .run('a3', () => decideContribution(post('/x', { decision: 'reverse', reason: 'x' }), params))
        .then(async (response) => ({ status: response.status, body: await response.json() }));
    const [transferred, reversed] = await atOnce('Campaign', [ids.sourceId], () => [decideAs('a2', id, { decision: 'approve' }), reverse()]);

    expect([transferred!.status, reversed!.status].sort()).toEqual([200, 409]);
    const balance = await world.pool.query(
      `SELECT sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END)::int AS n
         FROM "LedgerEntry" WHERE "campaignId" = $1 AND account = 'CAMPAIGN_BALANCE'`,
      [ids.sourceId],
    );
    expect(balance.rows[0].n).toBe(0);
  });

  it('refuses an amount past int4 whole, and takes the largest one', async () => {
    const most = await pair('max', 2_147_483_647);
    const id = await requested(most, '<max>');
    expect((await decideAs('a2', id, { decision: 'approve' })).status).toBe(200);
    expect((await ledger(id)).map((row) => row.amount)).toEqual([2_147_483_647, 2_147_483_647]);

    const over = await pair('over', 2_147_483_647);
    await world.db.insert(ledgerEntry).values([credit('one-more', over.sourceId, 1)]);
    const before = await everything();
    expect((await requestAs('a1', { ...over, reason: 'x' })).status).toBe(500);
    expect(await everything()).toEqual(before);
  });

  it('refuses a request the books or the Campaigns do not allow, writing nothing', async () => {
    const empty = await pair('empty', 0);
    const demo = await pair('demo', 1, { isDemo: true });
    const before = await everything();
    const refusal = async (body: Body) => {
      const answer = await requestAs('a1', { reason: 'x', ...body });
      return [answer.status, answer.body.code];
    };
    expect(await refusal(empty)).toEqual([400, 'INSUFFICIENT_BALANCE']);
    expect(await refusal(demo)).toEqual([409, 'CAMPAIGN_TRANSFER_TARGET_NOT_ELIGIBLE']);
    expect((await refusal({ sourceId: 'tidak-ada', targetId: empty.targetId }))[0]).toBe(400);
    vi.stubEnv('BETA_SANDBOX', 'true');
    expect((await refusal(demo))[0]).toBe(400);
    expect(await everything()).toEqual(before);
  });
});
