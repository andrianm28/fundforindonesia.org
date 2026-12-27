import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { NextRequest } from 'next/server';
import { makeProgramDb, programRow } from '../../../../../../tests/support/in-memory-program-db';

/** ADMIN-only single Program read and edit (ticket 78): 404 for anyone else. */
vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn() }));
const holder = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof import('../../../../../../tests/support/in-memory-program-db').makeProgramDb>,
}));
const touched = vi.hoisted(() => vi.fn());
vi.mock('@/db', () => ({
  db: new Proxy({}, { get: (_target, key: string) => (touched(), (holder.db.db as Record<string, unknown>)[key]) }),
}));

import { GET, PATCH } from './route';
import { getServerSession } from '@/lib/auth';

const mockSession = getServerSession as unknown as Mock;
const URL = 'http://localhost:3000/api/admin/programs/p1';
const ctx = { params: Promise.resolve({ id: 'p1' }) };

const get = () => GET(new NextRequest(URL), ctx);
const patch = (body: unknown) => PATCH(new NextRequest(URL, { method: 'PATCH', body: JSON.stringify(body) }), ctx);

const ROW = programRow({ id: 'p1', slug: 'klinik', title: 'Klinik' });
const OTHER = programRow({ id: 'p2', slug: 'lain', title: 'Lain' });

describe('/api/admin/programs/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSession.mockResolvedValue({ user: { id: 'admin-1', assignments: ['ADMIN'] } });
    holder.db = makeProgramDb({ programs: [OTHER, ROW] });
  });

  it('answers 404 to someone who is not an Admin and touches nothing', async () => {
    mockSession.mockResolvedValue({ user: { id: 'u-1', assignments: [] } });

    expect((await get()).status).toBe(404);
    expect((await patch({ title: 'X' })).status).toBe(404);
    expect(touched).not.toHaveBeenCalled();
  });

  it('reads one Program', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect((await res.json()).program.id).toBe('p1');
  });

  it('answers 404 for a Program that does not exist', async () => {
    holder.db = makeProgramDb({ programs: [OTHER] });
    expect((await get()).status).toBe(404);
    expect((await patch({ title: 'X' })).status).toBe(404);
  });

  it('edits a Program', async () => {
    const res = await patch({ title: 'Klinik Baru', sector: 'EDUCATION' });

    expect(res.status).toBe(200);
    expect(holder.db.programs).toEqual([
      OTHER,
      { ...ROW, title: 'Klinik Baru', sector: 'EDUCATION', updatedAt: expect.any(Date) },
    ]);
  });

  it('answers 400 with the module message for an invalid change', async () => {
    const res = await patch({ sector: 'SPORTS' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Sektor Program tidak dikenal.');
    expect(holder.db.programs).toEqual([OTHER, ROW]);
  });

  it('answers 400 when nothing changes', async () => {
    const res = await patch({});
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Tidak ada perubahan untuk Program.');
  });
});
