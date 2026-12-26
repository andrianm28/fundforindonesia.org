// @vitest-environment node
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { campaign, program } from '@/db/schema';
import { createMoneyWorld, type MoneyWorld } from '../../../../../tests/support/money-command-world';
import { TEST_DATABASE_URL } from '../../../../../tests/support/real-drizzle-db';
import { blockedStatements } from '../../../../../tests/support/lock-wait';

/**
 * The Manual Contribution commands through their routes, on a real Postgres:
 * every row they write, as literals recorded from the Prisma version
 * (drizzle-migration 07), and what two Admins at once may do.
 */
const { actor, holder, delegate } = await vi.hoisted(async () => ({
  /** Who is signed in, per request: two requests at once keep their own Admin. */
  actor: new (await import('node:async_hooks')).AsyncLocalStorage<string>(),
  holder: { db: null as unknown, prisma: null as unknown },
  delegate: (from: () => object) => new Proxy({}, { get: (_target, key) => {
    const value = Reflect.get(from(), key);
    return typeof value === 'function' ? value.bind(from()) : value;
  } }),
}));

vi.mock('@/db', () => ({ db: delegate(() => holder.db as object) }));
vi.mock('@/lib/prisma', () => ({ prisma: delegate(() => holder.prisma as object) }));
vi.mock('@/lib/auth', () => ({
  getServerSession: vi.fn(async () => ({ user: { id: actor.getStore(), assignments: ['ADMIN'] } })),
}));

import { POST as record } from './route';
import { POST as decide } from './[id]/decision/route';

type Body = Record<string, unknown>;

const post = (url: string, body: unknown) =>
  new NextRequest(`http://x${url}`, { method: 'POST', body: JSON.stringify(body) });

async function recordAs(who: string, body: Body) {
  const response = await actor.run(who, () => record(post('/api/admin/manual-contributions', body)));
  return { status: response.status, body: await response.json() };
}

async function decideAs(who: string, id: string, body: Body) {
  const response = await actor.run(who, () => decide(post(`/api/admin/manual-contributions/${id}/decision`, body), {
    params: Promise.resolve({ id }),
  }));
  return { status: response.status, body: await response.json() };
}

describe.skipIf(!TEST_DATABASE_URL)('Manual Contribution commands -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[manual contributions] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: MoneyWorld;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    world = await createMoneyWorld('manual_contribution');
    holder.db = world.db;
    holder.prisma = world.prisma;
    await world.users('owner', 'a1', 'a2', 'a3', 'a4');
    const row = (id: string, over: Record<string, unknown> = {}) => ({
      id, slug: id, title: `Judul ${id}`, description: 'd', story: 's', coverImage: '/uploads/a.jpg',
      targetAmount: 1_000_000, category: 'bencana', creatorId: 'owner', lifecycleStatus: 'ACTIVE' as const,
      updatedAt: new Date('2026-01-01T00:00:00Z'), ...over,
    });
    await world.db.insert(campaign).values([
      row('camp', { collectedAmount: 100 }),
      row('other', { collectedAmount: 7 }),
      row('race'),
      row('spent'),
      row('demo', { isDemo: true }),
      row('full', { collectedAmount: 2_147_483_000 }),
      row('own', { creatorId: 'a1' }),
    ]);
    await world.db.insert(program).values(
      ['prog', 'prog-race'].map((id) => ({
        id, slug: id, title: `Program ${id}`, sector: 'EDUCATION' as const, problem: 'p', beneficiaries: 'b',
        location: 'l', activities: 'a', budget: 1, timeline: 't',
      })),
    );
  }, 120_000);

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    if (TEST_DATABASE_URL) await world.close();
  }, 60_000);

  const contribution = async (id: string) =>
    (await world.rows('SELECT * FROM "ManualContribution" WHERE id = $1', [id]))[0];
  const ledger = (id: string) =>
    world.rows(
      `SELECT * FROM "LedgerEntry" WHERE "manualContributionId" = $1 ORDER BY "transactionId", "legIndex"`,
      [id],
    ).then((rows) => rows.map(({ id, createdAt, ...rest }) => (expect([typeof id, createdAt]).toEqual(['string', '<at>']), rest)));
  const collected = async (id: string) =>
    (await world.pool.query('SELECT "collectedAmount" FROM "Campaign" WHERE id = $1', [id])).rows[0].collectedAmount;
  const counts = async () =>
    (await world.pool.query(
      `SELECT (SELECT count(*) FROM "ManualContribution")::int AS contributions,
              (SELECT count(*) FROM "LedgerEntry")::int AS entries`,
    )).rows[0];

  /** Every column of one leg; a test states what differs from a real-money Campaign leg. */
  const leg = (over: Body) => ({
    account: 'CAMPAIGN_BALANCE', direction: 'CREDIT', amount: 250_000, campaignId: 'camp',
    volunteerTripId: null, programId: null, memo: null, paymentId: null, refundId: null, payoutId: null,
    manualContributionId: '<mc>', campaignTransferId: null, providerWithdrawalId: null, provider: null,
    merchantEntity: 'YAYASAN', collectingEntityId: null, actorId: 'a2', sandbox: false,
    transactionId: 'manual-contribution-<mc>', legIndex: 0, ...over,
  });

  const stored = (over: Body) => ({
    id: '<mc>', amount: 250_000, campaignId: 'camp', programId: null, proofReference: 'bukti.pdf', note: null,
    status: 'PENDING', recordedById: 'a1', decidedById: null, decidedAt: null, decisionReason: null,
    reversedById: null, reversedAt: null, createdAt: '<at>', updatedAt: '<at>', ...over,
  });

  async function recorded(body: Body, actor = 'a1', label = '<mc>') {
    const answer = await recordAs(actor, { amount: 250_000, proofReference: 'bukti.pdf', ...body });
    expect(answer.status).toBe(201);
    return world.name(answer.body.contribution.id, label);
  }

  it('records, approves and reverses a Campaign contribution, row by row', async () => {
    const answer = await recordAs('a1', {
      campaignId: ' camp ', amount: 250_000, proofReference: '  bukti.pdf ', note: ' tunai ',
    });
    const id = world.name(answer.body.contribution.id, '<mc>');
    expect(answer.status).toBe(201);
    expect(id).toMatch(/^c[a-z0-9]{24}$/);
    expect(world.readable(answer.body.contribution)).toEqual(stored({ note: 'tunai' }));
    expect(await contribution(id)).toEqual(stored({ note: 'tunai' }));
    expect(await ledger(id)).toEqual([]);
    expect(await collected('camp')).toBe(100);
    const times = async () =>
      (await world.pool.query('SELECT "createdAt", "updatedAt", "decidedAt" FROM "ManualContribution" WHERE id = $1', [id])).rows[0];
    const atRecord = await times();
    expect(atRecord.updatedAt).toEqual(atRecord.createdAt);

    const approved = await decideAs('a2', id, { decision: 'approve' });
    expect(approved.status).toBe(200);
    const approvedRow = stored({ note: 'tunai', status: 'APPROVED', decidedById: 'a2', decidedAt: '<at>' });
    expect(world.readable(approved.body.contribution)).toEqual(approvedRow);
    expect(await contribution(id)).toEqual(approvedRow);
    expect((await times()).updatedAt.getTime()).toBeGreaterThan(atRecord.updatedAt.getTime());
    const booked = [
      leg({ account: 'MANUAL_INTAKE_CLEARING', direction: 'DEBIT', campaignId: null }),
      leg({ legIndex: 1 }),
    ];
    expect(await ledger(id)).toEqual(booked);
    expect(await collected('camp')).toBe(250_100);
    expect((await world.pool.query(`SELECT "updatedAt" > '2026-01-01' AS moved FROM "Campaign" WHERE id = 'camp'`)).rows[0].moved).toBe(true);

    const reversed = await decideAs('a3', id, { decision: 'reverse', reason: ' salah catat ' });
    expect(reversed.status).toBe(200);
    const reversedRow = stored({
      note: 'tunai', status: 'REVERSED', decidedById: 'a2', decidedAt: '<at>', decisionReason: 'salah catat',
      reversedById: 'a3', reversedAt: '<at>',
    });
    expect(world.readable(reversed.body.contribution)).toEqual(reversedRow);
    expect(await contribution(id)).toEqual(reversedRow);
    const back = { transactionId: 'manual-contribution-reversed-<mc>', actorId: 'a3' };
    expect(await ledger(id)).toEqual([
      ...booked,
      leg({ account: 'CAMPAIGN_BALANCE', direction: 'DEBIT', ...back }),
      leg({ account: 'MANUAL_INTAKE_CLEARING', direction: 'CREDIT', campaignId: null, legIndex: 1, ...back }),
    ]);
    expect(await collected('camp')).toBe(100);
    expect(await collected('other')).toBe(7);
  });

  it('books Program money on the Program balance, and rejects with a reason', async () => {
    const id = await recorded({ programId: 'prog' });
    expect(await contribution(id)).toEqual(stored({ campaignId: null, programId: 'prog' }));
    expect((await decideAs('a2', id, { decision: 'approve' })).status).toBe(200);
    expect(await ledger(id)).toEqual([
      leg({ account: 'MANUAL_INTAKE_CLEARING', direction: 'DEBIT', campaignId: null }),
      leg({ account: 'PROGRAM_BALANCE', campaignId: null, programId: 'prog', legIndex: 1 }),
    ]);
    expect((await decideAs('a3', id, { decision: 'reverse', reason: 'x' })).status).toBe(200);
    expect((await ledger(id)).slice(2)).toEqual([
      leg({ account: 'PROGRAM_BALANCE', direction: 'DEBIT', campaignId: null, programId: 'prog', actorId: 'a3', transactionId: 'manual-contribution-reversed-<mc>' }),
      leg({ account: 'MANUAL_INTAKE_CLEARING', campaignId: null, actorId: 'a3', legIndex: 1, transactionId: 'manual-contribution-reversed-<mc>' }),
    ]);

    const second = await recorded({ campaignId: 'camp' }, 'a1', '<mc2>');
    const rejected = await decideAs('a2', second, { decision: 'reject', reason: ' bukti buram ' });
    expect(rejected.status).toBe(200);
    const row = stored({ id: '<mc2>', status: 'REJECTED', decidedById: 'a2', decidedAt: '<at>', decisionReason: 'bukti buram' });
    expect(world.readable(rejected.body.contribution)).toEqual(row);
    expect(await contribution(second)).toEqual(row);
    expect(await ledger(second)).toEqual([]);
    expect(await collected('camp')).toBe(100);
  });

  it('stamps beta money as sandbox, keeps it off the counter, and reverses it in the mode it was booked', async () => {
    vi.stubEnv('BETA_SANDBOX', 'true');
    const id = await recorded({ campaignId: 'camp' });
    await decideAs('a2', id, { decision: 'approve' });
    vi.unstubAllEnvs();
    expect((await ledger(id)).map((row) => row.sandbox)).toEqual([true, true]);
    expect(await collected('camp')).toBe(100);
    expect((await decideAs('a3', id, { decision: 'reverse', reason: 'beta' })).status).toBe(200);
    expect((await ledger(id)).map((row) => row.sandbox)).toEqual([true, true, true, true]);
    expect(await collected('camp')).toBe(100);
  });

  it('refuses every decision from every wrong status, writing nothing', async () => {
    const pending = await recorded({ campaignId: 'camp' }, 'a1', '<p>');
    const approvedId = await recorded({ campaignId: 'camp' }, 'a1', '<a>');
    await decideAs('a2', approvedId, { decision: 'approve' });
    const rejected = await recorded({ campaignId: 'camp' }, 'a1', '<r>');
    await decideAs('a2', rejected, { decision: 'reject', reason: 'x' });
    const reversed = await recorded({ campaignId: 'camp' }, 'a1', '<v>');
    await decideAs('a2', reversed, { decision: 'approve' });
    await decideAs('a3', reversed, { decision: 'reverse', reason: 'x' });
    const before = await counts();
    const snapshot = () => world.rows('SELECT * FROM "ManualContribution" ORDER BY id');
    const rowsBefore = await snapshot();

    const answers: Array<[string, string, number, unknown]> = [];
    for (const [from, id, decision] of [
      ['approved', approvedId, 'approve'], ['rejected', rejected, 'approve'], ['reversed', reversed, 'approve'],
      ['approved', approvedId, 'reject'], ['rejected', rejected, 'reject'], ['reversed', reversed, 'reject'],
      ['pending', pending, 'reverse'], ['rejected', rejected, 'reverse'], ['reversed', reversed, 'reverse'],
    ] as const) {
      const answer = await decideAs('a4', id, { decision, reason: 'x' });
      answers.push([from, decision, answer.status, answer.body.code]);
    }
    expect(answers).toEqual([
      ['approved', 'approve', 409, 'MANUAL_CONTRIBUTION_NOT_PENDING'],
      ['rejected', 'approve', 409, 'MANUAL_CONTRIBUTION_NOT_PENDING'],
      ['reversed', 'approve', 409, 'MANUAL_CONTRIBUTION_NOT_PENDING'],
      ['approved', 'reject', 409, 'MANUAL_CONTRIBUTION_NOT_PENDING'],
      ['rejected', 'reject', 409, 'MANUAL_CONTRIBUTION_NOT_PENDING'],
      ['reversed', 'reject', 409, 'MANUAL_CONTRIBUTION_NOT_PENDING'],
      ['pending', 'reverse', 409, 'MANUAL_CONTRIBUTION_NOT_APPROVED'],
      ['rejected', 'reverse', 409, 'MANUAL_CONTRIBUTION_NOT_APPROVED'],
      ['reversed', 'reverse', 409, 'MANUAL_CONTRIBUTION_NOT_APPROVED'],
    ]);

    // Two people: the recorder may not decide, neither of the pair may reverse.
    for (const [actor, id, decision] of [
      ['a1', pending, 'approve'], ['a1', pending, 'reject'], ['a1', approvedId, 'reverse'], ['a2', approvedId, 'reverse'],
    ] as const) {
      const answer = await decideAs(actor, id, { decision, reason: 'x' });
      expect([answer.status, answer.body.code]).toEqual([403, 'SELF_APPROVAL']);
    }
    for (const decision of ['approve', 'reject', 'reverse']) {
      const answer = await decideAs('a4', 'tidak-ada', { decision, reason: 'x' });
      expect([answer.status, answer.body.code]).toEqual([404, 'MANUAL_CONTRIBUTION_NOT_FOUND']);
    }
    expect(await counts()).toEqual(before);
    expect(await snapshot()).toEqual(rowsBefore);
  });

  it('refuses a bad target, a Demo Campaign, the Fundraiser and an amount past int4, writing nothing', async () => {
    const before = await counts();
    const refusal = async (actor: string, body: Body) => {
      const answer = await recordAs(actor, { amount: 1, proofReference: 'b', ...body });
      return [answer.status, answer.body.code];
    };
    expect(await refusal('a2', { campaignId: 'tidak-ada' })).toEqual([404, 'MANUAL_CONTRIBUTION_NOT_FOUND']);
    expect(await refusal('a2', { programId: 'tidak-ada' })).toEqual([404, 'MANUAL_CONTRIBUTION_NOT_FOUND']);
    expect(await refusal('a2', { campaignId: 'camp', programId: 'prog' })).toEqual([400, 'MANUAL_CONTRIBUTION_TARGET_INVALID']);
    expect(await refusal('a2', { campaignId: 'demo' })).toEqual([403, 'DEMO_CAMPAIGN']);
    expect(await refusal('a1', { campaignId: 'own' })).toEqual([403, 'OWN_CAMPAIGN_CONFLICT']);
    expect(await refusal('a2', { campaignId: 'camp', amount: 2_147_483_648 })).toEqual([400, 'MANUAL_CONTRIBUTION_AMOUNT_INVALID']);
    expect(await counts()).toEqual(before);

    const id = await recorded({ campaignId: 'own' }, 'a2', '<own>');
    const answer = await decideAs('a1', id, { decision: 'approve' });
    expect([answer.status, answer.body.code]).toEqual([403, 'OWN_CAMPAIGN_CONFLICT']);
    expect(await ledger(id)).toEqual([]);
  });

  it('takes the largest int4 amount, and fails whole when the counter would pass it', async () => {
    const id = await recorded({ programId: 'prog', amount: 2_147_483_647 }, 'a1', '<max>');
    expect((await decideAs('a2', id, { decision: 'approve' })).status).toBe(200);
    expect((await ledger(id)).map((row) => row.amount)).toEqual([2_147_483_647, 2_147_483_647]);

    const over = await recorded({ campaignId: 'full', amount: 1_000 }, 'a1', '<over>');
    expect((await decideAs('a2', over, { decision: 'approve' })).status).toBe(500);
    expect(await contribution(over)).toMatchObject({ status: 'PENDING', decidedById: null });
    expect(await ledger(over)).toEqual([]);
    expect(await collected('full')).toBe(2_147_483_000);
  });

  it('refuses a reversal once the balance no longer covers it', async () => {
    const id = await recorded({ campaignId: 'spent' });
    await decideAs('a2', id, { decision: 'approve' });
    await world.pool.query(
      `INSERT INTO "LedgerEntry" (id, "transactionId", "legIndex", account, direction, amount, "campaignId")
       VALUES ('drain', 'drain', 0, 'CAMPAIGN_BALANCE', 'DEBIT', 1, 'spent')`,
    );
    const answer = await decideAs('a3', id, { decision: 'reverse', reason: 'x' });
    expect([answer.status, answer.body.code]).toEqual([409, 'MANUAL_CONTRIBUTION_ALREADY_SPENT']);
    expect(await contribution(id)).toMatchObject({ status: 'APPROVED', reversedById: null });
    expect((await ledger(id)).length).toBe(2);
  });

  /** Holds one row's lock (the subject's, or the contribution's own) until both commands are waiting on it, so they really do overlap. */
  async function atOnce(lock: string, commands: () => Array<Promise<{ status: number; body: Body }>>) {
    const holderClient = await world.pool.connect();
    await holderClient.query('BEGIN');
    await holderClient.query(lock);
    const running = commands();
    const waiting = await blockedStatements(world.pool, 2, Promise.race(running));
    await holderClient.query('COMMIT');
    holderClient.release();
    const answers = await Promise.all(running);
    expect(waiting.length).toBe(2);
    return answers.map((answer) => answer.status).sort();
  }

  it.each([
    ['campaign', `SELECT id FROM "Campaign" WHERE id = 'race' FOR UPDATE`, { campaignId: 'race' }],
    ['program', `SELECT id FROM "Program" WHERE id = 'prog-race' FOR UPDATE`, { programId: 'prog-race' }],
  ])('lets one of two Admins at once decide a %s contribution', async (kind, lock, target) => {
    const first = await recorded(target, 'a1', `<${kind}>`);
    expect(await atOnce(lock, () => [
      decideAs('a2', first, { decision: 'approve' }),
      decideAs('a3', first, { decision: 'approve' }),
    ])).toEqual([200, 409]);
    expect((await ledger(first)).length).toBe(2);

    expect(await atOnce(lock, () => [
      decideAs('a4', first, { decision: 'reverse', reason: 'x' }),
      decideAs('a4', first, { decision: 'reverse', reason: 'y' }),
    ])).toEqual([200, 409]);
    expect((await ledger(first)).length).toBe(4);
    if (kind === 'campaign') expect(await collected('race')).toBe(0);
  });

  it('settles an approval against a rejection at once, one way only', async () => {
    const id = await recorded({ campaignId: 'race' });
    // The contribution's own row: a rejection takes no Campaign lock.
    const answers = await atOnce(`SELECT id FROM "ManualContribution" WHERE id = '${id}' FOR UPDATE`, () => [
      decideAs('a2', id, { decision: 'approve' }),
      decideAs('a3', id, { decision: 'reject', reason: 'x' }),
    ]);
    expect(answers).toEqual([200, 409]);
    const row = await contribution(id);
    expect((await ledger(id)).length).toBe(row!.status === 'APPROVED' ? 2 : 0);
  });
});
