// @vitest-environment node
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { campaign, donation, partnerOrganisation, payment, refund, siteSetting } from '@/db/schema';
import { createMoneyWorld, type MoneyWorld } from '../../../../../../tests/support/money-command-world';
import { TEST_DATABASE_URL } from '../../../../../../tests/support/real-drizzle-db';
import { blockedStatements } from '../../../../../../tests/support/lock-wait';

/**
 * Recording a zakat distribution through its route, on a real Postgres: the
 * row as literals (every column Prisma's create wrote) and that two Admins
 * cannot spend the same remainder. Which money counts as received is
 * read-reports.real-db.test.ts. The Prisma version could not record at all:
 * its $queryRaw refuses the void the advisory lock returns.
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

const INPUT = {
  amount: 300_000, asnaf: 'FAKIR', distributedAt: '2026-11-08', recipientSummary: '  25 keluarga  ', note: ' sembako ',
};

async function record(over: Body = {}) {
  const response = await POST(
    new NextRequest('http://x/api/admin/zakat/distributions', { method: 'POST', body: JSON.stringify({ ...INPUT, ...over }) }),
  );
  return { status: response.status, body: await response.json() };
}

describe.skipIf(!TEST_DATABASE_URL)('Zakat distribution recording -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[zakat distributions] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: MoneyWorld;

  /** The stored switches, naming who receives the zakat. */
  async function recipient(organisationId: string | null) {
    const value = {
      donationsOpen: true, maintenance: { on: false, message: '' },
      zakat: { enabled: true, nisabAmount: 1, recipientOrganisationId: organisationId }, history: [],
    };
    await world.db
      .insert(siteSetting)
      .values({ key: 'operations', value, updatedById: 'a1', updatedAt: new Date() })
      .onConflictDoUpdate({ target: siteSetting.key, set: { value } });
  }

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    world = await createMoneyWorld('zakat_distribution');
    holder.db = world.db;
    holder.prisma = world.prisma;
    await world.users('a1', 'fundraiser', 'fundraiser2');
    await world.db.insert(partnerOrganisation).values(
      [['org', 'fundraiser'], ['lain', 'fundraiser2']].map(([id, fundraiserId]) => ({
        id: id!, name: id!, fundraiserId: fundraiserId!, registeredById: 'a1',
      })),
    );
    await world.db.insert(campaign).values({
      id: 'z', slug: 'z', title: 'Zakat', description: 'd', story: 's', coverImage: '/uploads/a.jpg', targetAmount: 1,
      category: 'bencana', creatorId: 'fundraiser', kind: 'ZAKAT', collectingEntityId: 'org',
    });
    await world.db.insert(donation).values({
      id: 'd', amount: 1_000_000, paymentMethod: 'qris', campaignId: 'z', paymentStatus: 'confirmed',
    });
    await world.db.insert(payment).values({
      id: 'p', donationId: 'd', provider: 'sumopod', method: 'qris', providerRef: 'r', amount: 1_000_000, status: 'PAID',
      updatedAt: new Date(),
    });
  }, 120_000);

  afterAll(async () => {
    if (TEST_DATABASE_URL) await world.close();
  }, 60_000);

  const all = () => world.rows('SELECT * FROM "ZakatDistribution" ORDER BY amount');

  it('refuses while no recipient is configured, then writes exactly one row up to what is left', async () => {
    await recipient(null);
    expect((await record()).status).toBe(409);
    expect(await all()).toEqual([]);

    await recipient('org');
    const answer = await record();
    expect(answer.status).toBe(201);
    const id = world.name(answer.body.distribution.id, '<z>');
    expect(id).toMatch(/^c[a-z0-9]{24}$/);
    const row = {
      id: '<z>', organisationId: 'org', amount: 300_000, asnaf: 'FAKIR', distributedAt: '<at>',
      recipientSummary: '25 keluarga', note: 'sembako', recordedById: 'a1', recordedAt: '<at>',
    };
    expect(world.readable(answer.body.distribution)).toEqual(row);
    expect(answer.body.distribution.distributedAt).toBe('2026-11-07T17:00:00.000Z');
    expect(await all()).toEqual([row]);
    expect((await world.pool.query('SELECT count(*)::int AS n FROM "LedgerEntry"')).rows[0].n).toBe(0);

    const over = await record({ amount: 700_001 });
    expect([over.status, over.body.error]).toEqual([409, expect.stringMatching(/Rp\s?700\.000/)]);
    expect((await record({ amount: 2_147_483_648 })).status).toBe(409);
    expect(await all()).toHaveLength(1);
    expect((await record({ amount: 700_000, note: '  ' })).status).toBe(201);
    expect((await all())[1]).toMatchObject({ amount: 700_000, note: null });
    expect((await record({ amount: 1 })).status).toBe(409);
  });

  it('takes refunds off what was received, never below zero', async () => {
    await world.pool.query('DELETE FROM "ZakatDistribution"');
    const refunded = (id: string, amount: number) =>
      world.db.insert(refund).values({
        id, paymentId: 'p', amount, reason: 'x', requestedById: 'a1', status: 'APPROVED', updatedAt: new Date(),
      });
    await refunded('r1', 800_000);
    expect((await record({ amount: 200_001 })).body.error).toMatch(/Rp\s?200\.000/);
    await refunded('r2', 800_000);
    expect((await record({ amount: 1 })).body.error).toMatch(/Rp\s?0\./);
    await world.pool.query('DELETE FROM "Refund"');
  });

  it('lets only one of two Admins at once spend the same remainder', async () => {
    await world.pool.query('DELETE FROM "ZakatDistribution"');
    const client = await world.pool.connect();
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('zakat-distribution:org'))`);
    const running = [record({ amount: 600_000 }), record({ amount: 600_000 })];
    const waiting = await blockedStatements(world.pool, 2, Promise.race(running));
    await client.query('COMMIT');
    client.release();
    expect(waiting).toHaveLength(2);
    expect((await Promise.all(running)).map((answer) => answer.status).sort()).toEqual([201, 409]);
    expect(await all()).toHaveLength(1);
  });

  it('refuses an amount one record cannot hold, though that much was received', async () => {
    await world.pool.query('DELETE FROM "ZakatDistribution"');
    for (const id of ['big1', 'big2']) {
      await world.db.insert(donation).values({
        id, amount: 2_000_000_000, paymentMethod: 'qris', campaignId: 'z', paymentStatus: 'confirmed',
      });
      await world.db.insert(payment).values({
        id, donationId: id, provider: 'sumopod', method: 'qris', providerRef: id, amount: 2_000_000_000, status: 'PAID',
        updatedAt: new Date(),
      });
    }
    const over = await record({ amount: 2_147_483_648 });
    expect([over.status, over.body.error]).toEqual([400, expect.stringMatching(/Nominal penyaluran/)]);
    expect(await all()).toEqual([]);
    expect((await record({ amount: 2_147_483_647 })).status).toBe(201);
  });
});
