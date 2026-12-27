// @vitest-environment node
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { campaign, manualContribution, program } from '@/db/schema';
import { createMoneyWorld, type MoneyWorld } from '../../../../tests/support/money-command-world';
import { TEST_DATABASE_URL } from '../../../../tests/support/real-drizzle-db';

/** The three Admin screens of a Manual Contribution, on a real Postgres. */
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
vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  redirect: vi.fn(),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import QueuePage from './page';
import DetailPage from './[id]/page';
import NewPage from './new/page';

const queue = async () => renderToStaticMarkup(await QueuePage());
const detail = async (id: string) => renderToStaticMarkup(await DetailPage({ params: Promise.resolve({ id }) }));
const search = async (q?: string) => renderToStaticMarkup(await NewPage({ searchParams: Promise.resolve({ q }) }));

describe.skipIf(!TEST_DATABASE_URL)('Manual Contribution screens -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[manual contribution pages] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: MoneyWorld;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    world = await createMoneyWorld('manual_contribution_pages');
    holder.db = world.db;
    holder.prisma = world.prisma;
    await world.users('owner', 'a1', 'a2', 'a3');
    await world.db.insert(campaign).values(
      ['wakaf-sumur', 'kembar'].map((id) => ({
        id: `c-${id}`, slug: id, title: `Campaign ${id}`, description: 'd', story: 's', coverImage: '/uploads/a.jpg',
        targetAmount: 1, category: 'bencana', creatorId: 'owner',
      })),
    );
    await world.db.insert(program).values(
      ['pendidikan', 'kembar'].map((id) => ({
        id: `p-${id}`, slug: id, title: `Program ${id}`, sector: 'EDUCATION' as const, problem: 'p',
        beneficiaries: 'b', location: 'l', activities: 'a', budget: 1, timeline: 't',
      })),
    );
    const row = (id: string, day: number, over: Record<string, unknown> = {}) => ({
      id, amount: 250_000, campaignId: 'c-wakaf-sumur' as string | null, proofReference: `bukti-${id}.pdf`,
      recordedById: 'a1', createdAt: new Date(Date.UTC(2026, 8, day)), ...over,
    });
    await world.db.insert(manualContribution).values([
      row('mc-late', 25, { amount: 100_000, campaignId: null, programId: 'p-pendidikan' }),
      row('mc-early', 20, { note: 'transfer tunai' }),
      row('mc-approved', 1, { status: 'APPROVED', decidedById: 'a2' }),
      row('mc-rejected', 2, { status: 'REJECTED', decidedById: 'a2', decisionReason: 'bukti buram' }),
      row('mc-reversed', 3, { status: 'REVERSED', decidedById: 'a2', reversedById: 'a3', decisionReason: 'salah catat' }),
    ]);
  }, 120_000);

  afterAll(async () => {
    if (TEST_DATABASE_URL) await world.close();
  }, 60_000);

  it('queues only PENDING contributions, oldest first, with the recorder and the subject', async () => {
    const page = await queue();
    expect([...page.matchAll(/href="\/admin\/manual-contributions\/(mc-[a-z]+)"/g)].map((m) => m[1])).toEqual([
      'mc-early',
      'mc-late',
    ]);
    expect(page).toContain('Campaign wakaf-sumur');
    expect(page).toContain('Program pendidikan');
    expect(page).toContain('Nama a1');
    expect(page.replace(/\u00a0/g, ' ')).toMatch(/Rp ?250\.000/);
    expect(page).toContain('href="/admin/manual-contributions/new"');

    await world.pool.query(`UPDATE "ManualContribution" SET status = 'REJECTED' WHERE status = 'PENDING'`);
    expect(await queue()).toContain('Tidak ada Manual Contribution');
    await world.pool.query(`UPDATE "ManualContribution" SET status = 'PENDING' WHERE id IN ('mc-early', 'mc-late')`);
  });

  it('shows one contribution with its people, and the form its status allows', async () => {
    const pending = await detail('mc-early');
    for (const text of ['Campaign wakaf-sumur', 'bukti-mc-early.pdf', 'transfer tunai', 'Nama a1', 'Setujui']) {
      expect(pending).toContain(text);
    }
    expect(pending.replace(/\u00a0/g, ' ')).toMatch(/Rp ?250\.000/);
    expect(await detail('mc-late')).toContain('Program pendidikan');
    const rejected = await detail('mc-rejected');
    expect(rejected).toContain('Ditolak oleh');
    expect(rejected).toContain('Nama a2');
    expect(rejected).toContain('bukti buram');
    expect(rejected).not.toContain('Tindakan');
    const reversed = await detail('mc-reversed');
    expect(reversed).toContain('Dibalikkan oleh');
    expect(reversed).toContain('Nama a3');
    expect(reversed).toContain('salah catat');
    await expect(detail('tidak-ada')).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('finds the target by slug, Campaign before Program', async () => {
    expect(await search()).toContain('Slug Campaign atau Program');
    expect(await search('wakaf-sumur')).toContain('Campaign wakaf-sumur');
    expect(await search('wakaf-sumur')).toContain('Bukti transfer');
    expect(await search('pendidikan')).toContain('Program pendidikan');
    const both = await search('kembar');
    expect(both).toContain('Campaign kembar');
    expect(both).not.toContain('Program kembar');
    expect(await search('tidak-ada')).toContain('Tidak ditemukan');
  });
});
