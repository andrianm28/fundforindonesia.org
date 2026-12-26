// @vitest-environment node
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { campaign, campaignTransfer } from '@/db/schema';
import { createMoneyWorld, type MoneyWorld } from '../../../../tests/support/money-command-world';
import { TEST_DATABASE_URL } from '../../../../tests/support/real-drizzle-db';

/** The Admin screen for Campaign Transfers, on a real Postgres. */
const { holder, delegate, session } = vi.hoisted(() => ({
  holder: { db: null as unknown, prisma: null as unknown },
  delegate: (from: () => object) => new Proxy({}, { get: (_target, key) => {
    const value = Reflect.get(from(), key);
    return typeof value === 'function' ? value.bind(from()) : value;
  } }),
  session: { user: { id: 'a2', assignments: ['ADMIN'] as string[] } },
}));

vi.mock('@/db', () => ({ db: delegate(() => holder.db as object) }));
vi.mock('@/lib/prisma', () => ({ prisma: delegate(() => holder.prisma as object) }));
vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn(async () => session) }));
vi.mock('@/components/admin/AdminCampaignTransferDecisionForm', () => ({
  AdminCampaignTransferDecisionForm: (p: { transferId: string; actorId: string; requestedById: string }) => (
    <div>
      form {p.transferId} actor {p.actorId} requester {p.requestedById}
    </div>
  ),
}));

import Page from './page';

const render = async () => renderToStaticMarkup(await Page()).replace(/<!-- -->/g, '').replace(/\u00a0/g, ' ');
const rowWith = (page: string, text: string) => page.split('<tr').find((row) => row.includes(text))!;

describe.skipIf(!TEST_DATABASE_URL)('Campaign Transfer screen -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[campaign transfer page] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: MoneyWorld;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    world = await createMoneyWorld('campaign_transfer_page');
    holder.db = world.db;
    holder.prisma = world.prisma;
    await world.users('owner', 'a1', 'a2');
  }, 120_000);

  afterAll(async () => {
    if (TEST_DATABASE_URL) await world.close();
  }, 60_000);

  it('shows the empty states', async () => {
    const page = await render();
    expect(page).toContain('Tidak ada transfer yang menunggu keputusan');
    expect(page).toContain('Belum ada transfer yang diputuskan');
  });

  it('queues PENDING oldest first and lists the latest 20 decisions, newest first', async () => {
    await world.db.insert(campaign).values(
      [['src', 'Wakaf Sumur A'], ['dst', 'Wakaf Sumur B']].map(([id, title]) => ({
        id: id!, slug: id!, title: title!, description: 'd', story: 's', coverImage: '/uploads/a.jpg', targetAmount: 1,
        category: 'bencana', creatorId: 'owner', kind: 'WAKAF' as const,
      })),
    );
    const day = (n: number) => new Date(Date.UTC(2026, 8, n));
    const row = (id: string, over: Record<string, unknown>) => ({
      id, sourceId: 'src', targetId: 'dst', amount: 1_500_000, reason: `alasan ${id}`, requestedById: 'a1', ...over,
    });
    await world.db.insert(campaignTransfer).values([
      row('p-late', { createdAt: day(9) }),
      row('p-early', { createdAt: day(2) }),
      ...Array.from({ length: 21 }, (_, i) =>
        row(`d-${i + 1}`, {
          status: i % 2 ? 'APPROVED' : 'REJECTED', decidedById: 'a2', decidedAt: day(i + 1),
          decisionReason: `putusan-${i + 1};`, createdAt: day(1),
        }),
      ),
    ]);

    const page = await render();
    expect(page).toMatch(/<h1[^>]*>Transfer antar Campaign<\/h1>/);
    expect([...page.matchAll(/form ([\w-]+) actor a2 requester a1/g)].map((m) => m[1])).toEqual(['p-early', 'p-late']);
    const pending = rowWith(page, 'alasan p-early');
    for (const text of ['Wakaf Sumur A', 'Wakaf Sumur B', 'Wakaf', 'Rp1.500.000', 'Nama a1']) {
      expect(pending).toContain(text);
    }
    expect([...page.matchAll(/putusan-(\d+);/g)].map((m) => Number(m[1]))).toEqual(
      Array.from({ length: 20 }, (_, i) => 21 - i),
    );
    const rejected = rowWith(page, 'putusan-21;');
    expect(rejected).toContain('Ditolak');
    expect(rejected).toContain('Nama a2');
    expect(rejected).not.toContain('form ');
    expect(rowWith(page, 'putusan-20;')).toContain('Disetujui');
  });
});
