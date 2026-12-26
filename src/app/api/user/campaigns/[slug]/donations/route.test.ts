import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/db', async () => ({ db: (await import('../../../../../../../tests/support/db-double')).dbDouble }));
vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn() }));

import { GET } from './route';
import { statements } from '../../../../../../../tests/support/db-double';
import { getServerSession } from '@/lib/auth';

const campaignFind = vi.fn();
const donationFind = vi.fn();
const donationCount = vi.fn();
const session = getServerSession as unknown as Mock;

const ctx = { params: Promise.resolve({ slug: 'banjir' }) };
const req = (qs = '') => new NextRequest(`http://localhost:3000/api/user/campaigns/banjir/donations${qs}`);

beforeEach(() => {
  vi.clearAllMocks();
  session.mockResolvedValue({ user: { id: 'owner-1' } });
  campaignFind.mockResolvedValue({ id: 'c1', creatorId: 'owner-1' });
  donationCount.mockResolvedValue(0);
  donationFind.mockResolvedValue([]);
  statements.select.mockImplementation(async ({ table, fields }) => {
    if (table === 'Campaign') {
      const campaign = await campaignFind();
      return campaign ? [campaign] : [];
    }
    return 'total' in fields! ? [{ total: await donationCount() }] : donationFind();
  });
});

describe('GET /api/user/campaigns/[slug]/donations', () => {
  it('401 tanpa sesi', async () => {
    session.mockResolvedValue(null);
    expect((await GET(req(), ctx)).status).toBe(401);
  });

  it('404 untuk non-pemilik, sama dengan slug yang tidak ada', async () => {
    session.mockResolvedValue({ user: { id: 'orang-lain' } });
    const res = await GET(req(), ctx);
    expect(res.status).toBe(404);
    expect(donationFind).not.toHaveBeenCalled();

    campaignFind.mockResolvedValue(null);
    expect((await GET(req(), ctx)).status).toBe(404);
  });

  it('pemilik melihat donasi; anonim jadi Anonim; tanpa email, kontak, atau token', async () => {
    donationCount.mockResolvedValue(2);
    donationFind.mockResolvedValue([
      { id: 'd1', amount: 50_000, isAnonymous: true, createdAt: new Date('2026-10-01T00:00:00Z'), donor: { name: 'Budi' }, guestName: null },
      { id: 'd2', amount: 25_000, isAnonymous: false, createdAt: new Date('2026-10-02T00:00:00Z'), donor: null, guestName: 'Tamu' },
    ]);
    const res = await GET(req(), ctx);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.donations.map((d: { donorName: string }) => d.donorName)).toEqual(['Anonim', 'Tamu']);
    expect(Object.keys(data.donations[0]).sort()).toEqual(['amount', 'createdAt', 'donorName', 'id']);
    expect(JSON.stringify(data)).not.toMatch(/Budi|email|phone|token/i);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(data).toMatchObject({ total: 2, page: 1, limit: 10, totalPages: 1 });
  });

  // Saringan confirmed dan non-sandbox dibuktikan di Postgres asli:
  // src/app/api/campaigns/campaign-reads.real-db.test.ts.
  it('memakai halaman yang diminta dan tidak memilih kolom kontak', async () => {
    await GET(req('?page=3&limit=5'), ctx);
    const list = statements.select.mock.calls.map(([statement]) => statement).find((s) => s.offset !== undefined)!;
    expect(list.offset).toBe(10);
    expect(list.limit).toBe(5);
    expect(Object.keys(list.fields!).sort()).toEqual(['amount', 'createdAt', 'donor', 'guestName', 'id', 'isAnonymous']);
    expect(Object.keys(list.fields!.donor as object)).toEqual(['name']);
  });
});
