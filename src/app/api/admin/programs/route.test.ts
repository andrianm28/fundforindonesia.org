import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { NextRequest } from 'next/server';
import { makeProgramDb, programRow } from '../../../../../tests/support/in-memory-program-db';

/**
 * ADMIN-only Program list and create (ticket 78): 404 for anyone else
 * (ticket 90), the module's refusals as 400. Real handler and real
 * src/lib/programs.ts, with the session and the database stood in.
 */
vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn() }));
const holder = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof import('../../../../../tests/support/in-memory-program-db').makeProgramDb>,
}));
const touched = vi.hoisted(() => vi.fn());
vi.mock('@/db', () => ({
  db: new Proxy({}, { get: (_target, key: string) => (touched(), (holder.db.db as Record<string, unknown>)[key]) }),
}));

import { GET, POST } from './route';
import { getServerSession } from '@/lib/auth';

const mockSession = getServerSession as unknown as Mock;
const URL = 'http://localhost:3000/api/admin/programs';

const get = (query = '') => GET(new NextRequest(URL + query));
const post = (body: unknown) => POST(new NextRequest(URL, { method: 'POST', body: JSON.stringify(body) }));

const VALID = {
  title: 'Klinik Keliling Pesisir',
  sector: 'HEALTH',
  problem: 'Akses layanan kesehatan dasar masih jauh.',
  beneficiaries: '1.000 warga pesisir.',
  location: 'Pesisir Utara',
  activities: 'Pemeriksaan rutin dan rujukan.',
  budget: 500000000,
  timeline: 'Jan–Des 2027',
};

describe('/api/admin/programs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSession.mockResolvedValue({ user: { id: 'admin-1', assignments: ['ADMIN'] } });
    holder.db = makeProgramDb();
  });

  it('answers 404 to someone who is not an Admin, on both methods, and touches nothing', async () => {
    mockSession.mockResolvedValue({ user: { id: 'u-1', assignments: ['VERIFIER'] } });

    expect((await get()).status).toBe(404);
    expect((await post(VALID)).status).toBe(404);
    expect(touched).not.toHaveBeenCalled();
  });

  it('answers 401 to a visitor who is not signed in', async () => {
    mockSession.mockResolvedValue(null);
    expect((await get()).status).toBe(401);
    expect((await post(VALID)).status).toBe(401);
  });

  const seed = () =>
    makeProgramDb({
      programs: [
        programRow({ id: 'p1', slug: 'a', sector: 'HEALTH', createdAt: new Date('2026-01-01') }),
        programRow({ id: 'p2', slug: 'b', sector: 'EDUCATION', createdAt: new Date('2026-02-01') }),
      ],
    });
  const ids = async (res: Response) => (await res.json()).programs.map((p: { id: string }) => p.id);

  it('lists every Program, newest first', async () => {
    holder.db = seed();

    const res = await get();

    expect(res.status).toBe(200);
    expect(await ids(res)).toEqual(['p2', 'p1']);
  });

  it('narrows the list to a Sector named in any case', async () => {
    holder.db = seed();
    expect(await ids(await get('?sector=education'))).toEqual(['p2']);
  });

  it('refuses an unknown Sector with 400 instead of an empty list', async () => {
    const res = await get('?sector=sports');
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Sektor Program tidak dikenal.');
    expect(touched).not.toHaveBeenCalled();
  });

  it('creates a Program with 201 and derives the slug from the title', async () => {
    const res = await post(VALID);

    expect(res.status).toBe(201);
    expect((await res.json()).program.slug).toBe('klinik-keliling-pesisir');
  });

  it('answers 400 with the module message for an invalid Program', async () => {
    const res = await post({ ...VALID, sector: 'SPORTS' });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Sektor Program tidak dikenal.');
    expect(holder.db.programs).toHaveLength(0);
  });

  it('answers 400 when the body is not a JSON object', async () => {
    expect((await post([1, 2])).status).toBe(400);
  });
});
