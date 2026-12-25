import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { TEST_DATABASE_URL, setUpPublicWorld, type PaymentSeed } from '../../../../tests/support/public-world';

/**
 * GET /api/campaigns?sort= (PKS Pasal 3.7): each of the four orders, ranked on
 * the COUNTED figure where the order depends on money.
 */

const holder = vi.hoisted(() => ({ db: null as never }));
vi.mock('@/db', () => ({ get db() { return holder.db; } }));
vi.mock('@/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn() }));

import { GET } from './route';

const world = setUpPublicWorld('sort', holder);

const row = (slug: string, collectedAmount: number, createdAt: string, deadline: string | null = null) => ({
  slug,
  collectedAmount,
  targetAmount: 1000,
  createdAt: new Date(createdAt),
  deadline: deadline ? new Date(deadline) : null,
});

const seedRows = (payments: PaymentSeed[] = []) =>
  world.seed({
    campaigns: [
      row('a', 100, '2026-01-01T00:00:00Z', '2099-12-01T00:00:00Z'),
      row('b', 900, '2026-02-01T00:00:00Z', null),
      row('c', 500, '2026-03-01T00:00:00Z', '2099-11-20T00:00:00Z'),
    ],
    payments,
  });

async function get(query: string) {
  return GET(new NextRequest(new URL(`http://localhost:3000/api/campaigns${query}`)));
}
const slugs = async (query: string) => (await (await get(query)).json()).campaigns.map((c: { slug: string }) => c.slug);

beforeEach(async () => {
  if (TEST_DATABASE_URL) await seedRows();
});

describe.skipIf(!TEST_DATABASE_URL)('GET /api/campaigns?sort=', () => {
  it('terbaru (the default) orders by creation, newest first', async () => {
    expect(await slugs('')).toEqual(['c', 'b', 'a']);
    expect(await slugs('?sort=terbaru')).toEqual(['c', 'b', 'a']);
  });

  it('segera-berakhir orders by deadline ascending with no-deadline Campaigns last', async () => {
    expect(await slugs('?sort=segera-berakhir')).toEqual(['c', 'a', 'b']);
  });

  it('hampir-tercapai ranks by share of target collected', async () => {
    expect(await slugs('?sort=hampir-tercapai')).toEqual(['b', 'c', 'a']);
  });

  it('terbanyak ranks by collected amount', async () => {
    expect(await slugs('?sort=terbanyak')).toEqual(['b', 'c', 'a']);
  });

  it('ranks on the counted figure: beta money in the stored counter does not lift a Campaign', async () => {
    // b's 900 is 850 of sandbox money: counted, it is 50 and falls last.
    await seedRows([{ campaignId: 'b', amount: 850, sandbox: true }]);
    expect(await slugs('?sort=terbanyak')).toEqual(['c', 'a', 'b']);
    expect(await slugs('?sort=hampir-tercapai')).toEqual(['c', 'a', 'b']);
  });

  it('pages the ranked list: page 2 of limit 1 is the second Campaign', async () => {
    const body = await (await get('?sort=terbanyak&limit=1&page=2')).json();
    expect(body.campaigns.map((c: { slug: string }) => c.slug)).toEqual(['c']);
    expect(body.total).toBe(3);
    expect(body.totalPages).toBe(3);
  });

  it('refuses an unknown order with 400', async () => {
    const response = await get('?sort=populer');
    expect(response.status).toBe(400);
  });
});
