import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { NextRequest } from 'next/server';

/** ADMIN-only rename and delete of one Category; delete is refused while a Campaign uses it. */

vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn() }));
vi.mock('@/db', async () => ({ db: (await import('../../../../../../tests/support/db-double')).dbDouble }));

import { PATCH, DELETE } from './route';
import { getServerSession } from '@/lib/auth';
import { rendered, statements } from '../../../../../../tests/support/db-double';

const mockSession = getServerSession as unknown as Mock;
/** A Category looked up by `{ id }` or `{ name }`, and the Campaigns that use it. */
const mockFindUnique = vi.fn();
const mockCount = vi.fn();
const mockUpdate = statements.update;
const mockDelete = statements.delete;
const URL = 'http://localhost:3000/api/admin/categories/c1';
const ctx = { params: Promise.resolve({ id: 'c1' }) };
const existing = { id: 'c1', name: 'Masjid', slug: 'masjid', icon: '🕌', order: 1 };

function patch(body: unknown) {
  return PATCH(new NextRequest(URL, { method: 'PATCH', body: JSON.stringify(body) }), ctx);
}
const del = () => DELETE(new NextRequest(URL, { method: 'DELETE' }), ctx);

describe('/api/admin/categories/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSession.mockResolvedValue({ user: { id: 'admin-1', assignments: ['ADMIN'] } });
    mockFindUnique.mockImplementation(async ({ where }) => (where.id === 'c1' ? existing : null));
    statements.select.mockImplementation(async ({ table, where }) => {
      const { sql, params } = rendered(where);
      if (table === 'Campaign') return [{ total: await mockCount(params[0]) }];
      const found = await mockFindUnique({ where: { [sql.includes('"name"') ? 'name' : 'id']: params[0] } });
      return found ? [found] : [];
    });
    mockUpdate.mockImplementation(async ({ values }) => [{ ...existing, ...values }]);
    mockDelete.mockResolvedValue([{ id: 'c1' }]);
    mockCount.mockResolvedValue(0);
  });

  it('answers 404 to someone who is not an Admin and changes nothing', async () => {
    mockSession.mockResolvedValue({ user: { id: 'u-1', assignments: [] } });

    expect((await patch({ name: 'Baru' })).status).toBe(404);
    expect((await del()).status).toBe(404);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('renames a category and leaves its slug alone', async () => {
    const res = await patch({ name: ' Masjid Raya ' });

    expect(res.status).toBe(200);
    const [[written]] = mockUpdate.mock.calls;
    expect(written.values).toEqual({ name: 'Masjid Raya' });
    expect(rendered(written.where).params).toEqual(['c1']);
  });

  it('answers 400 when the slug is sent, or nothing, or a blank name', async () => {
    expect((await patch({ slug: 'lain' })).status).toBe(400);
    expect((await patch({})).status).toBe(400);
    expect((await patch({ name: '' })).status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('answers 409 when the new name belongs to another category', async () => {
    mockFindUnique.mockImplementation(async ({ where }) =>
      where.id === 'c1' ? existing : where.name ? { id: 'c2', name: where.name } : null
    );
    const res = await patch({ name: 'Sekolah' });
    expect(res.status).toBe(409);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('answers 409, not 500, when a concurrent rename wins the unique race', async () => {
    mockFindUnique.mockImplementation(async ({ where }) => (where.id === 'c1' ? existing : null));
    mockUpdate.mockRejectedValue(Object.assign(new Error('Failed query'), { cause: { code: '23505' } }));
    const res = await patch({ name: 'Sekolah' });
    expect(res.status).toBe(409);
  });

  it('answers 404 for a category that does not exist', async () => {
    mockFindUnique.mockResolvedValue(null);
    expect((await patch({ name: 'Baru' })).status).toBe(404);
    expect((await del()).status).toBe(404);
  });

  it('refuses to delete a category a Campaign uses with 409', async () => {
    mockCount.mockResolvedValue(2);

    const res = await del();

    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain('2 Campaign');
    expect(mockCount).toHaveBeenCalledWith('masjid');
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('deletes an unused category with 204', async () => {
    const res = await del();

    expect(res.status).toBe(204);
    expect(rendered(mockDelete.mock.calls[0]![0].where).params).toEqual(['c1']);
  });
});
