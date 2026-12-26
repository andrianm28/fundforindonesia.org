// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { NextRequest } from 'next/server';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as relations from '@/db/relations';
import * as schema from '@/db/schema';
import type { PrismaClient } from '@/generated/prisma/client';
import { endPool } from '../../../tests/support/end-pool';

/**
 * Which Prayers a visitor sees and can answer with an Aamiin, read through the
 * two public routes against a REAL Postgres: the rule is a relation filter
 * (Donation, Payment, Campaign), which a mocked client would only echo back.
 * Same setup as failed-notification-queue-real-db.test.ts.
 */

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const MIGRATIONS_DIR = 'prisma/migrations';

function databaseUrlFor(database: string): string {
  const [base] = DATABASE_URL!.split('?');
  return `${base.substring(0, base.lastIndexOf('/') + 1)}${database}`;
}

vi.mock('@/lib/auth', () => ({ getServerSession: async () => null }));
vi.mock('@/lib/rate-limit', () => ({
  consumeRateLimit: async () => ({ allowed: true, count: 1, retryAfterSeconds: 60 }),
}));

describe.skipIf(!DATABASE_URL)('the public Prayer rule -- against real Postgres', () => {
  if (!DATABASE_URL) {
    console.warn('[public prayer rule] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  const databaseName = `public_prayer_rule_${process.pid}`;
  let prisma: PrismaClient;
  let pool: Pool;
  let feed: typeof import('@/app/api/prayers/route');
  let amiin: typeof import('@/app/api/prayers/[id]/amiin/route');

  async function prayer(
    id: string,
    opts: {
      paymentStatus?: string;
      sandbox?: boolean;
      lifecycleStatus?: 'ACTIVE' | 'EXPIRED' | 'COMPLETED' | 'SUSPENDED' | 'CANCELLED';
      hidden?: boolean;
    } = {},
  ) {
    const { paymentStatus = 'confirmed', sandbox = false, lifecycleStatus = 'ACTIVE', hidden = false } = opts;
    await prisma.campaign.create({
      data: {
        id: `c-${id}`,
        slug: `c-${id}`,
        title: `Campaign ${id}`,
        description: 'x',
        story: 'x',
        category: 'kemanusiaan',
        targetAmount: 1_000_000,
        coverImage: '/x.jpg',
        creatorId: 'creator',
        lifecycleStatus,
      },
    });
    await prisma.donation.create({
      data: {
        id: `d-${id}`,
        amount: 10_000,
        paymentMethod: 'QRIS',
        paymentStatus,
        campaignId: `c-${id}`,
        payments: {
          create: {
            provider: 'mock',
            providerRef: `ref-${id}`,
            method: 'QRIS',
            amount: 10_000,
            status: paymentStatus === 'confirmed' ? 'PAID' : 'PENDING',
            sandbox,
          },
        },
      },
    });
    await prisma.prayer.create({
      data: { id, text: `Doa ${id}`, donationId: `d-${id}`, campaignId: `c-${id}`, hidden },
    });
  }

  beforeAll(async () => {
    if (!DATABASE_URL) return;
    const admin = new Client({ connectionString: DATABASE_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    await admin.end();

    const url = databaseUrlFor(databaseName);
    const migrator = new Client({ connectionString: url });
    await migrator.connect();
    try {
      const dirs = readdirSync(MIGRATIONS_DIR)
        .filter((d) => !d.startsWith('migration_lock'))
        .sort();
      for (const dir of dirs) await migrator.query(readFileSync(join(MIGRATIONS_DIR, dir, 'migration.sql'), 'utf8'));
    } finally {
      await migrator.end();
    }

    const { PrismaClient: RealPrismaClient } = await import('@/generated/prisma/client');
    prisma = new RealPrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    // The feed reads through Drizzle, Aamiin still through Prisma: one rule, two forms.
    pool = new Pool({ connectionString: url });
    const db = drizzle({ client: pool, schema: { ...schema, ...relations } });
    vi.doMock('@/lib/prisma', () => ({ prisma }));
    vi.doMock('@/db', () => ({ db }));
    vi.stubEnv('NEXTAUTH_SECRET', ['test', 'signing', 'key'].join('-'));
    feed = await import('@/app/api/prayers/route');
    amiin = await import('@/app/api/prayers/[id]/amiin/route');

    await prisma.user.create({
      data: {
        id: 'creator',
        name: 'Creator',
        emailHmac: 'creator-hmac',
        emailHmacKeyId: 'k',
        emailCiphertext: 'c',
        emailKeyId: 'k',
      },
    });
    await prayer('paid');
    await prayer('expired', { lifecycleStatus: 'EXPIRED' });
    await prayer('completed', { lifecycleStatus: 'COMPLETED' });
    await prayer('unpaid', { paymentStatus: 'pending' });
    await prayer('failed', { paymentStatus: 'failed' });
    await prayer('sandbox', { sandbox: true });
    await prayer('suspended', { lifecycleStatus: 'SUSPENDED' });
    await prayer('cancelled', { lifecycleStatus: 'CANCELLED' });
    await prayer('hidden', { hidden: true });
  }, 120_000);

  afterAll(async () => {
    if (!DATABASE_URL) return;
    vi.unstubAllEnvs();
    await prisma?.$disconnect();
    await endPool(pool);
    const admin = new Client({ connectionString: DATABASE_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.end();
  }, 60_000);

  const get = async (query = '') => {
    const res = await feed.GET(new NextRequest(`http://localhost:3000/api/prayers${query}`));
    const body = (await res.json()) as { prayers: Array<{ id: string }>; total: number };
    return { ids: body.prayers.map((p) => p.id).sort(), total: body.total };
  };
  const give = (id: string) =>
    amiin.POST(new NextRequest(`http://localhost:3000/api/prayers/${id}/amiin`, { method: 'POST' }), {
      params: Promise.resolve({ id }),
    });

  it('the platform feed lists only Prayers of a settled, real Donation on a Campaign the public may see', async () => {
    expect(await get()).toEqual({ ids: ['completed', 'expired', 'paid'], total: 3 });
  });

  it.each(['unpaid', 'failed', 'sandbox', 'hidden'])(
    "a Campaign's own feed leaves out the %s Prayer too",
    async (id) => {
      expect(await get(`?campaignSlug=c-${id}`)).toEqual({ ids: [], total: 0 });
    },
  );

  it("a Suspended Campaign's own page, which stays open, keeps its Prayers", async () => {
    expect((await get('?campaignSlug=c-suspended')).ids).toEqual(['suspended']);
  });

  it('the Prayer appears once its Donation settles', async () => {
    await prayer('later', { paymentStatus: 'pending' });
    expect((await get('?campaignSlug=c-later')).ids).toEqual([]);
    await prisma.donation.update({ where: { id: 'd-later' }, data: { paymentStatus: 'confirmed' } });
    expect((await get('?campaignSlug=c-later')).ids).toEqual(['later']);
  });

  it('an Aamiin is counted on a public Prayer and answered 404 on any other', async () => {
    const ok = await give('paid');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ id: 'paid', amiinCount: 1 });

    for (const id of ['unpaid', 'sandbox', 'hidden']) {
      expect((await give(id)).status, id).toBe(404);
      expect((await prisma.prayer.findUniqueOrThrow({ where: { id } })).amiinCount, id).toBe(0);
    }
  });
});
