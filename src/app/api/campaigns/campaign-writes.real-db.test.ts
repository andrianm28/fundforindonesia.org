// @vitest-environment node
import { sql } from 'drizzle-orm';
import { PrismaPg } from '@prisma/adapter-pg';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import { category, user } from '@/db/schema';
import { sealUserEmail } from '@/lib/contact-fields';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../../tests/support/real-drizzle-db';

/**
 * Creating and editing a Campaign on a real Postgres: the statements the two
 * routes build are accepted by the schema and answer the columns the client
 * reads. What each route refuses is pinned by its own route.test.ts.
 */
const { holder, delegate } = vi.hoisted(() => ({
  holder: { world: null as unknown, prisma: null as unknown },
  delegate: (from: () => object) => new Proxy({}, { get: (_target, key) => Reflect.get(from(), key) }),
}));

vi.mock('@/db', () => ({ db: delegate(() => (holder.world as { db: object }).db) }));
vi.mock('@/lib/prisma', () => ({ prisma: delegate(() => holder.prisma as object) }));
vi.mock('@/lib/auth', () => ({
  getServerSession: vi.fn(async () => ({ user: { id: 'creator-1', assignments: [] } })),
}));

import { POST } from './route';
import { PATCH } from './[slug]/route';

const BODY = {
  title: 'Sumur Desa', description: 'Air bersih', story: 'Cerita', coverImage: 'https://example.com/a.jpg',
  targetAmount: 1_000_000, category: 'bencana', kind: 'DONATION',
  deadline: new Date(Date.now() + 90 * 86_400_000).toISOString(),
};

const request = (method: string, body: unknown) =>
  new NextRequest('http://localhost:3000/api/campaigns', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

describe.skipIf(!TEST_DATABASE_URL)('Campaign creation and edit -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[campaign writes] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('campaign_writes');
    holder.world = world;
    const { PrismaClient: Client } = await import('@/generated/prisma/client');
    holder.prisma = new Client({ adapter: new PrismaPg({ connectionString: world.pool.options.connectionString }) });
    await world.db.insert(user).values({ id: 'another', name: 'Orang Lain', ...sealUserEmail('lain@example.test') });
    await world.db.insert(user).values({ id: 'creator-1', name: 'Siti', ...sealUserEmail('siti@example.test') });
    await world.db.insert(category).values({ slug: 'bencana', name: 'Bencana', icon: 'x' });
  }, 120_000);

  afterAll(async () => {
    await (holder.prisma as PrismaClient | null)?.$disconnect();
    await world?.drop();
  }, 60_000);

  it('creates a Draft, edits it, and leaves updatedAt alone for an edit that names nothing', async () => {
    const created = await POST(request('POST', BODY));
    expect(created.status).toBe(201);
    const campaign = await created.json();
    expect(campaign).toMatchObject({
      lifecycleStatus: 'DRAFT', galleryImages: [], collectedAmount: 0, isDemo: false,
    });
    // The Fundraiser's name, and no other column of theirs.
    expect(campaign.creator).toEqual({ name: 'Siti' });
    expect(campaign.updatedAt).toBe(campaign.createdAt);

    const params = { params: Promise.resolve({ slug: campaign.slug }) };
    await world.db.execute(sql`UPDATE "Campaign" SET "updatedAt" = '2020-01-01'`);
    const nothing = await PATCH(request('PATCH', { status: 'active' }), params);
    expect((await nothing.json()).campaign.updatedAt).toBe('2020-01-01T00:00:00.000Z');

    const edited = await PATCH(request('PATCH', { title: 'Sumur Baru', deadline: BODY.deadline }), params);
    expect(edited.status).toBe(200);
    const body = await edited.json();
    expect(body.campaign).toMatchObject({ title: 'Sumur Baru' });
    expect(body.campaign.creator).toEqual({ id: 'creator-1', name: 'Siti', avatar: null });
    expect(body.campaign.updatedAt).not.toBe('2020-01-01T00:00:00.000Z');
  });

  it('waits for a submission holding the Campaign row, then refuses the edit it can no longer make', async () => {
    const campaign = await (await POST(request('POST', BODY))).json();
    const submission = await world.pool.connect();
    try {
      await submission.query('BEGIN');
      await submission.query('SELECT id FROM "Campaign" WHERE id = $1 FOR UPDATE', [campaign.id]);
      let settled = false;
      const edit = PATCH(request('PATCH', { title: 'Terlambat' }), {
        params: Promise.resolve({ slug: campaign.slug }),
      }).finally(() => {
        settled = true;
      });
      await vi.waitFor(async () => {
        const waiting = await world.pool.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        expect(waiting.rowCount).toBe(1);
      }, 10_000);
      expect(settled).toBe(false);
      await submission.query(`UPDATE "Campaign" SET "lifecycleStatus" = 'SUBMITTED' WHERE id = $1`, [campaign.id]);
      await submission.query('COMMIT');
      const refused = await edit;
      expect(refused.status).toBe(409);
      expect((await refused.json()).code).toBe('CAMPAIGN_NOT_EDITABLE');
    } finally {
      // Destroyed, not pooled: a failed expectation must not leave the row locked.
      submission.release(true);
    }
    const { rows } = await world.pool.query('SELECT title FROM "Campaign" WHERE id = $1', [campaign.id]);
    expect(rows[0].title).toBe(BODY.title);
  });
});
