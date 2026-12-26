// @vitest-environment node
import { renderToStaticMarkup } from 'react-dom/server';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import {
  campaign,
  campaignFlag,
  campaignStatusChange,
  campaignUpdate,
  cancellationRequest,
  category,
  user,
} from '@/db/schema';
import { sealUserEmail } from '@/lib/contact-fields';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../../../tests/support/real-drizzle-db';

/**
 * The statements of the Admin's lifecycle screens and of the Fundraiser's
 * manage screen, on a real Postgres. What each screen offers is pinned by its
 * own page.test.tsx.
 */
const { holder, delegate, session } = vi.hoisted(() => ({
  holder: { world: null as unknown, prisma: null as unknown },
  delegate: (from: () => object) => new Proxy({}, { get: (_target, key) => Reflect.get(from(), key) }),
  session: { user: { id: 'admin', assignments: ['ADMIN'] as string[] } },
}));

vi.mock('@/db', () => ({ db: delegate(() => (holder.world as { db: object }).db) }));
vi.mock('@/lib/prisma', () => ({ prisma: delegate(() => holder.prisma as object) }));
vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn(async () => session) }));
vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  redirect: vi.fn(),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import QueuePage from './page';
import DetailPage from './[slug]/page';
import ManagePage from '../../../akun/kampanye-saya/[slug]/page';

const params = (slug: string) => ({ params: Promise.resolve({ slug }) });

describe.skipIf(!TEST_DATABASE_URL)('lifecycle screens -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[lifecycle pages] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('lifecycle_pages');
    holder.world = world;
    const { PrismaClient: Client } = await import('@/generated/prisma/client');
    holder.prisma = new Client({ adapter: new PrismaPg({ connectionString: world.pool.options.connectionString }) });
    const { db } = world;
    await db.insert(user).values(
      [['owner', 'Budi'], ['verifier', 'Sari'], ['admin', 'Ana']].map(([id, name]) => ({
        id: id!, name: name!, ...sealUserEmail(`${id}@example.test`),
      })),
    );
    await db.insert(category).values({ slug: 'bencana', name: 'Bencana Alam', icon: 'x' });
    const row = (id: string, title: string, over: Record<string, unknown> = {}) => ({
      id, slug: id, title, description: 'd', story: 's', coverImage: '/uploads/a.jpg', targetAmount: 1_000_000,
      category: 'bencana', creatorId: 'owner', lifecycleStatus: 'ACTIVE' as const, ...over,
    });
    await db.insert(campaign).values([
      row('flagged', 'Ditandai'),
      row('resolved', 'Sudah Selesai Ditandai'),
      row('suspended', 'Ditangguhkan', { lifecycleStatus: 'SUSPENDED' }),
      row('draft', 'Masih Draf', { lifecycleStatus: 'DRAFT', galleryImages: null }),
    ]);
    await db.insert(campaignFlag).values([
      { id: 'open', campaignId: 'flagged', verifierId: 'verifier', reason: 'Laporan mencurigakan' },
      { id: 'done', campaignId: 'resolved', verifierId: 'verifier', reason: 'Sudah ditolak', resolution: 'DISMISSED' },
    ]);
    await db.insert(cancellationRequest).values([
      { id: 'cancel', campaignId: 'flagged', requestedById: 'owner', reason: 'Tidak butuh lagi' },
      { id: 'refused', campaignId: 'resolved', requestedById: 'owner', reason: 'Alasan lama', status: 'REJECTED' },
    ]);
    await db.insert(campaignStatusChange).values({
      campaignId: 'suspended', action: 'SUSPENDED', capacity: 'ADMIN', actorId: 'admin', reason: 'Diperiksa',
    });
    await db.insert(campaignUpdate).values({ campaignId: 'flagged', title: 'Kabar', content: 'Isi' });
  }, 120_000);

  afterAll(async () => {
    await (holder.prisma as PrismaClient | null)?.$disconnect();
    await world?.drop();
  }, 60_000);

  it('queues the open Flag, the Suspended Campaign and the pending Cancellation only', async () => {
    const html = renderToStaticMarkup(await QueuePage());
    expect(html).toContain('Ditandai');
    expect(html).toContain('Ditangguhkan');
    expect(html).toContain('Tidak butuh lagi');
    expect(html).not.toContain('Sudah Selesai Ditandai');
    expect(html).not.toContain('Alasan lama');
    expect(html).not.toContain('Masih Draf');
  });

  it('shows the open Flag with its Verifier and the pending request with its Fundraiser', async () => {
    const html = renderToStaticMarkup(await DetailPage(params('flagged')));
    expect(html).toContain('Laporan mencurigakan');
    expect(html).toContain('Sari');
    expect(html).toContain('Tidak butuh lagi');
    expect(html).toContain('Budi');
    await expect(DetailPage(params('tidak-ada'))).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('reads who imposed the Suspension', async () => {
    const html = renderToStaticMarkup(await DetailPage(params('suspended')));
    // The Admin who imposed it may not lift it.
    expect(html).toContain('Admin lain');
  });

  it("reads the Fundraiser's own Campaign with its updates and waiting request", async () => {
    session.user = { id: 'owner', assignments: [] };
    const active = renderToStaticMarkup(await ManagePage(params('flagged')));
    expect(active).toContain('Ditandai');
    expect(active).toContain('Daftar donasi');
    const draft = renderToStaticMarkup(await ManagePage(params('draft')));
    expect(draft).toContain('Masih Draf');
    expect(draft).toContain('Bencana Alam');
  });
});
