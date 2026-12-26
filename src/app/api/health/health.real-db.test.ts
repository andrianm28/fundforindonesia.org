// @vitest-environment node
import { PrismaPg } from '@prisma/adapter-pg';
import { NextRequest } from 'next/server';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import { campaign, category, donation, payment, user } from '@/db/schema';
import { sealUserEmail } from '@/lib/contact-fields';
import { appDrizzleOver, createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../../tests/support/real-drizzle-db';
import { endPool } from '../../../../tests/support/end-pool';

/** The two health probes on a real Postgres: what they answer up, down and counting. */
const { holder, delegate } = vi.hoisted(() => ({
  holder: { db: null as unknown, prisma: null as unknown },
  delegate: (from: () => object) => new Proxy({}, { get: (_target, key) => Reflect.get(from(), key) }),
}));

vi.mock('@/db', () => ({ db: delegate(() => holder.db as object) }));
vi.mock('@/lib/prisma', () => ({ prisma: delegate(() => holder.prisma as object) }));
vi.mock('@/lib/rate-limit-guard', () => ({ guardRoute: vi.fn(async () => null) }));

import { GET } from './route';
import { GET as deep } from './deep/route';

const probe = () => deep(new NextRequest('http://localhost/api/health/deep'));
const HOUR = 60 * 60 * 1000;

describe.skipIf(!TEST_DATABASE_URL)('health probes -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[health] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('health_probe');
    holder.db = world.db;
    const { PrismaClient: Client } = await import('@/generated/prisma/client');
    holder.prisma = new Client({ adapter: new PrismaPg({ connectionString: world.pool.options.connectionString }) });
    const { db } = world;
    await db.insert(user).values({ id: 'owner', name: 'Budi', ...sealUserEmail('owner@example.test') });
    await db.insert(category).values({ slug: 'bencana', name: 'Bencana', icon: 'x' });
    await db.insert(campaign).values({
      id: 'c', slug: 'c', title: 't', description: 'd', story: 's', coverImage: '/a.jpg', targetAmount: 1,
      category: 'bencana', creatorId: 'owner',
    });
    await db.insert(donation).values({ id: 'd', amount: 10_000, paymentMethod: 'qris', campaignId: 'c' });
    // Two PENDING past a day; one PENDING still young, and old ones settled or dead.
    await db.insert(payment).values(
      (
        [
          ['PENDING', 25], ['PENDING', 48], ['PENDING', 23], ['PAID', 48], ['EXPIRED', 48], ['FAILED', 48],
        ] as const
      ).map(([status, age], n) => ({
        donationId: 'd', provider: 'mock', merchantEntity: 'YAYASAN' as const, method: 'qris', providerRef: `p-${n}`,
        amount: 10_000, status, createdAt: new Date(Date.now() - age * HOUR),
      })),
    );
  }, 120_000);

  afterAll(async () => {
    await (holder.prisma as PrismaClient | null)?.$disconnect();
    await world?.drop();
  }, 60_000);

  it('answers ok, and counts only PENDING Payments older than a day', async () => {
    const shallow = await GET();
    expect(shallow.status).toBe(200);
    expect(await shallow.json()).toEqual({ ok: true });

    const response = await probe();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, db: true, payments: { pendingOver24h: 2 } });
  });

  it('answers 503 with nothing about the server when the database cannot be reached', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { db, prisma } = { db: holder.db, prisma: holder.prisma };
    const url = 'postgresql://ci:ci@127.0.0.1:1/nowhere';
    const away = appDrizzleOver(url);
    const { PrismaClient: Client } = await import('@/generated/prisma/client');
    const awayPrisma = new Client({ adapter: new PrismaPg({ connectionString: url }) });
    holder.db = away.db;
    holder.prisma = awayPrisma;
    try {
      const shallow = await GET();
      expect(shallow.status).toBe(503);
      expect(await shallow.text()).toBe('{"ok":false}');

      const response = await probe();
      expect(response.status).toBe(503);
      expect(await response.text()).toBe('{"ok":false,"db":false}');
    } finally {
      holder.db = db;
      holder.prisma = prisma;
      await awayPrisma.$disconnect();
      await endPool(away.pool);
      vi.mocked(console.error).mockRestore();
    }
  });

  it('stays 200 with a null count when only the count fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await world.db.execute(sql`ALTER TABLE "Payment" RENAME TO "PaymentAway"`);
    try {
      const response = await probe();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, db: true, payments: { pendingOver24h: null } });
    } finally {
      await world.db.execute(sql`ALTER TABLE "PaymentAway" RENAME TO "Payment"`);
      vi.mocked(console.error).mockRestore();
    }
  });
});
