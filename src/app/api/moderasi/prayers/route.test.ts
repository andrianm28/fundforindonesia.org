// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { NextRequest } from 'next/server';
import { sql } from 'drizzle-orm';
import { prayer } from '@/db/schema';
import { addCampaign, addCategory, addPrayer, addUser } from '../../../../../tests/support/moderation-world';
import {
  createRealDrizzleDb,
  TEST_DATABASE_URL,
  useFieldKeys,
  type RealDrizzleDb,
} from '../../../../../tests/support/real-drizzle-db';

const { holder } = vi.hoisted(() => ({ holder: { db: null as unknown as object } }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get: (_t, key) => Reflect.get(holder.db, key) }) }));
vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { GET } from './route';
import { PATCH } from './[id]/route';
import { revalidatePath } from 'next/cache';
import { getServerSession } from '@/lib/auth';

const session = getServerSession as unknown as Mock;
const revalidate = revalidatePath as unknown as Mock;
const as = (assignments: string[] | null) =>
  session.mockResolvedValue(assignments ? { user: { id: 'mod-1', assignments } } : null);

const list = (query = '') => GET(new NextRequest(`http://localhost:3000/api/moderasi/prayers${query}`));
const patch = (body: unknown, id = 'p1') =>
  PATCH(
    new NextRequest(`http://localhost:3000/api/moderasi/prayers/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );
const at = (day: number) => new Date(`2026-11-0${day}T00:00:00.000Z`);

describe.skipIf(!TEST_DATABASE_URL)('the Prayer moderation API -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[prayer moderation API] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;
  const stored = async (id = 'p1') => (await world.db.select().from(prayer)).find((p) => p.id === id)!;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('prayer_api');
    holder.db = world.db;
    await addUser(world.db, 'owner', 'Budi');
    // Listed first, so a lookup of moderators that forgot its ids would name the wrong one.
    await addUser(world.db, 'mod-0', 'Orang Lain');
    await addUser(world.db, 'mod-9', 'Verifier Satu');
    await addCategory(world.db);
    await addCampaign(world.db, 'banjir', 'Banjir');
  });
  afterAll(async () => {
    await world?.drop();
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    await world.db.execute(sql`TRUNCATE "Prayer", "Payment", "Donation" CASCADE`);
    await addPrayer(world.db, 'p1', 'banjir', { createdAt: at(1), amiinCount: 2 });
  });

  describe('is Verifier or Admin only, anyone else gets 404', () => {
    it('answers 401 signed out', async () => {
      as(null);
      expect((await list()).status).toBe(401);
      expect((await patch({ action: 'hide' })).status).toBe(401);
    });

    it.each([[[]], [['CSR_TEAM']], [['DONOR']]])('answers 404 to a signed-in user holding %j, reading and writing nothing', async (assignments) => {
      as(assignments as string[]);
      expect((await list()).status).toBe(404);
      expect((await patch({ action: 'hide' })).status).toBe(404);
      expect((await stored()).hidden).toBe(false);
    });

    it.each(['VERIFIER', 'ADMIN'])('lets a holder of %s alone in', async (assignment) => {
      as([assignment]);
      expect((await list()).status).toBe(200);
      expect((await patch({ action: 'hide' })).status).toBe(200);
    });
  });

  describe('GET /api/moderasi/prayers', () => {
    beforeEach(async () => {
      as(['VERIFIER']);
      await addPrayer(world.db, 'newer', 'banjir', { createdAt: at(3) });
      await addPrayer(world.db, 'hidden', 'banjir', { createdAt: at(2), hidden: true, hiddenAt: at(4), hiddenById: 'mod-9' });
      await addPrayer(world.db, 'deleted', 'banjir', { createdAt: at(5), deletedAt: at(6) });
      await addPrayer(world.db, 'deleted-hidden', 'banjir', { createdAt: at(5), hidden: true, deletedAt: at(6) });
    });

    it('lists visible, not-deleted Prayers newest first, naming the Campaign and nobody else', async () => {
      const res = await list();
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      const item = (id: string, day: number, amiinCount: number) => ({
        id,
        text: `doa ${id}`,
        amiinCount,
        createdAt: at(day).toISOString(),
        hidden: false,
        hiddenAt: null,
        hiddenByName: null,
        campaignSlug: 'banjir',
        campaignTitle: 'Banjir',
      });
      expect(await res.json()).toEqual({
        prayers: [item('newer', 3, 0), item('p1', 1, 2)],
        total: 2,
        page: 1,
        limit: 20,
        totalPages: 1,
      });
    });

    it('lists the hidden ones on request, with who hid each, reading only those accounts', async () => {
      const queries = vi.spyOn(world.pool, 'query');
      const body = await (await list('?filter=hidden')).json();
      expect(body.total).toBe(1);
      expect(body.prayers).toHaveLength(1);
      expect(body.prayers[0]).toMatchObject({ id: 'hidden', hidden: true, hiddenAt: at(4).toISOString(), hiddenByName: 'Verifier Satu' });
      expect((await list('?filter=deleted')).status).toBe(400);
      // The names are matched by id afterwards, so only the query shows what was read.
      const users = queries.mock.calls.filter(([q]) => /from "User"/.test((q as unknown as { text: string }).text));
      expect(users.map((call) => (call as unknown[])[1])).toEqual([['mod-9']]);
      queries.mockRestore();
    });

    it('pages through them, counting all', async () => {
      const body = await (await list('?page=2&limit=1')).json();
      expect(body.prayers.map((p: { id: string }) => p.id)).toEqual(['p1']);
      expect(body).toMatchObject({ total: 2, page: 2, limit: 1, totalPages: 2 });
    });
  });

  describe('PATCH /api/moderasi/prayers/[id]', () => {
    beforeEach(() => as(['ADMIN']));

    it('records the moderator and the time when hiding', async () => {
      await patch({ action: 'hide' });
      const row = await stored();
      expect(row).toMatchObject({ hidden: true, hiddenById: 'mod-1' });
      expect(row.hiddenAt).toBeInstanceOf(Date);
    });

    it('records the moderator and the time when deleting', async () => {
      await patch({ action: 'delete' });
      const row = await stored();
      expect(row).toMatchObject({ deletedById: 'mod-1' });
      expect(row.deletedAt).toBeInstanceOf(Date);
    });

    it('refuses an unknown action with 400', async () => {
      expect((await patch({ action: 'purge' })).status).toBe(400);
      expect((await patch({})).status).toBe(400);
      expect((await stored()).lastModeratedAt).toBeNull();
    });

    it('answers 404 for a Prayer that does not exist and 409 for one already deleted', async () => {
      expect((await patch({ action: 'hide' }, 'nope')).status).toBe(404);
      await patch({ action: 'delete' });
      expect((await patch({ action: 'hide' })).status).toBe(409);
    });

    it('records who and when as the last moderation on every action', async () => {
      for (const action of ['hide', 'show', 'delete']) {
        await world.db.update(prayer).set({ lastModeratedAt: null, lastModeratedById: null });
        await patch({ action });
        const row = await stored();
        expect(row).toMatchObject({ lastModeratedById: 'mod-1' });
        expect(row.lastModeratedAt).toBeInstanceOf(Date);
      }
    });

    it('shows a hidden Prayer again: 200', async () => {
      await patch({ action: 'hide' });
      expect((await patch({ action: 'show' })).status).toBe(200);
      expect((await stored()).hidden).toBe(false);
    });

    it('showing a Prayer that is already visible changes nothing and answers 409', async () => {
      expect((await patch({ action: 'show' })).status).toBe(409);
      expect(revalidate).not.toHaveBeenCalled();
    });

    it('hiding a Prayer that is already hidden answers 409', async () => {
      await patch({ action: 'hide' });
      expect((await patch({ action: 'hide' })).status).toBe(409);
    });

    it('showing a deleted Prayer answers 409', async () => {
      await patch({ action: 'delete' });
      expect((await patch({ action: 'show' })).status).toBe(409);
    });

    it('deleting twice: the second answers 409', async () => {
      expect((await patch({ action: 'delete' })).status).toBe(200);
      expect((await patch({ action: 'delete' })).status).toBe(409);
    });

    it('after a change that took effect, refreshes the Prayer feed, the home page and the Campaign pages', async () => {
      for (const action of ['hide', 'show', 'delete']) {
        revalidate.mockClear();
        await patch({ action });
        const paths = revalidate.mock.calls.map((c) => c[0]);
        expect(paths).toEqual(expect.arrayContaining(['/api/prayers', '/', '/campaign/[slug]']));
      }
    });

    it('does not refresh anything when the change was refused', async () => {
      await patch({ action: 'hide' }, 'nope');
      expect(revalidate).not.toHaveBeenCalled();
    });
  });
});
