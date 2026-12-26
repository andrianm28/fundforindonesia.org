// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { NextRequest } from 'next/server';
import { sql } from 'drizzle-orm';
import { aamiinMark, prayer } from '@/db/schema';
import { addCampaign, addCategory, addPrayer, addUser } from '../../../../../../tests/support/moderation-world';
import {
  createRealDrizzleDb,
  TEST_DATABASE_URL,
  useFieldKeys,
  type RealDrizzleDb,
} from '../../../../../../tests/support/real-drizzle-db';

/**
 * Aamiin (PKS pemenuhan 15, Pasal 3.7(5)): one per (Prayer, marker), on a real
 * Postgres. The two races are made by triggers on AamiinMark: a moderator
 * hiding, or a hard delete, inside the request's own transaction.
 */
const state = vi.hoisted(() => ({
  db: null as unknown as object,
  session: null as null | { user: { id: string } },
  /** What the per-address limiter answers. */
  limiter: { allowed: true, count: 1, retryAfterSeconds: 60 },
}));

vi.mock('@/lib/rate-limit', () => ({ consumeRateLimit: vi.fn(async () => state.limiter) }));
vi.mock('@/lib/auth', () => ({ getServerSession: async () => state.session }));
vi.mock('@/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get: (_t, key) => Reflect.get(state.db, key) }) }));

import { POST } from './route';

const secret = ['test', 'signing', 'key'].join('-');

function request(id: string, cookie?: string): NextRequest {
  return new NextRequest(`http://localhost:3000/api/prayers/${id}/amiin`, {
    method: 'POST',
    headers: cookie ? { cookie } : {},
  });
}

const call = (id: string, cookie?: string) => POST(request(id, cookie), { params: Promise.resolve({ id }) });

/** The `name=value` of the cookie the response sets, to send back as the visitor's browser would. */
function cookieFrom(res: Response): string {
  return (res.headers.get('set-cookie') ?? '').split(';')[0];
}

let world: RealDrizzleDb;
const countOf = async (id = 'p1') => (await world.db.select().from(prayer)).find((p) => p.id === id)!.amiinCount;
const marks = async () => (await world.db.select().from(aamiinMark)).length;
/** Runs `statement` inside the request's transaction, before or after its mark is inserted. */
const onMark = (when: 'BEFORE' | 'AFTER', statement: string) =>
  world.db.execute(
    sql.raw(`CREATE FUNCTION race() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN ${statement}; RETURN NEW; END';
      CREATE TRIGGER race ${when} INSERT ON "AamiinMark" FOR EACH ROW EXECUTE FUNCTION race()`),
  );

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  useFieldKeys();
  world = await createRealDrizzleDb('amiin');
  state.db = world.db;
  await addUser(world.db, 'owner', 'Budi');
  await addCategory(world.db);
  await addCampaign(world.db, 'c1', 'Sumur Desa');
});
afterAll(async () => {
  await world?.drop();
});

beforeEach(async () => {
  vi.stubEnv('NEXTAUTH_SECRET', secret);
  state.session = null;
  state.limiter = { allowed: true, count: 1, retryAfterSeconds: 60 };
  if (!TEST_DATABASE_URL) return;
  await world.db.execute(sql`DROP TRIGGER IF EXISTS race ON "AamiinMark"`);
  await world.db.execute(sql`DROP FUNCTION IF EXISTS race()`);
  await world.db.execute(sql`TRUNCATE "Prayer", "Payment", "Donation" CASCADE`);
  // First, with another count: a read that forgot its Prayer would meet it.
  await addPrayer(world.db, 'other', 'c1', { amiinCount: 100 });
  await addPrayer(world.db, 'p1', 'c1', { amiinCount: 5 });
});

describe.skipIf(!TEST_DATABASE_URL)('POST /api/prayers/[id]/amiin', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[amiin] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  it('counts a first Aamiin from a guest and hands them a signed anonymous id', async () => {
    const res = await call('p1');

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: 'p1', amiinCount: 6, alreadyAamiin: false });
    expect(res.headers.get('set-cookie')).toMatch(/ffi_aamiin=/);
    expect(res.headers.get('set-cookie')).toMatch(/HttpOnly/i);
  });

  it('a second Aamiin from the same guest adds nothing and says it was already given', async () => {
    const first = await call('p1');
    const second = await call('p1', cookieFrom(first));

    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ amiinCount: 6, alreadyAamiin: true });
    expect(await countOf()).toBe(6);
  });

  it('two different guests each count once, and only on the Prayer given', async () => {
    await call('p1');
    await call('p1');
    expect(await countOf()).toBe(7);
    expect(await countOf('other')).toBe(100);
  });

  it('a tampered cookie is not trusted: it is treated as a new guest', async () => {
    const first = await call('p1');
    const tampered = cookieFrom(first).replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
    const res = await call('p1', tampered);

    expect((await res.json()).alreadyAamiin).toBe(false);
    expect(await countOf()).toBe(7);
  });

  it('a signed-in visitor counts once, needs no anonymous cookie, and is not counted twice by a cookie', async () => {
    state.session = { user: { id: 'user-1' } };
    await call('p1');
    const again = await call('p1');

    expect((await again.json()).alreadyAamiin).toBe(true);
    expect(await countOf()).toBe(6);
    expect(again.headers.get('set-cookie')).toBeNull();
  });

  it('a guest Aamiin and a user Aamiin are different markers', async () => {
    const guest = await call('p1');
    state.session = { user: { id: 'user-1' } };
    await call('p1', cookieFrom(guest));
    expect(await countOf()).toBe(7);
  });

  it('answers 404 when the Prayer does not exist', async () => {
    const res = await call('nope');
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('Doa tidak ditemukan');
  });

  it.each([
    ['hidden', { hidden: true }, {}],
    ['deleted', { deletedAt: new Date('2026-11-11T00:00:00Z') }, {}],
    ['not yet paid for', {}, { paymentStatus: 'pending' as const }],
    ['paid with test money', {}, { sandbox: true }],
  ])('answers 404 for a %s Prayer and records nothing (PKS 3.7c)', async (_label, moderation, settled) => {
    await addPrayer(world.db, 'closed', 'c1', { amiinCount: 5, ...moderation }, settled);
    const res = await call('closed');

    expect(res.status).toBe(404);
    expect(await marks()).toBe(0);
    expect(await countOf('closed')).toBe(5);
  });

  it('a Prayer hidden between the check and the increment rolls the whole Aamiin back and answers 404', async () => {
    await onMark('AFTER', 'UPDATE "Prayer" SET hidden = true WHERE id = NEW."prayerId"');
    const res = await call('p1');

    expect(res.status).toBe(404);
    expect(await marks()).toBe(0);
    expect(await countOf()).toBe(5);
  });

  it('a Prayer hard-deleted between the read and the insert (FK violation) answers 404, not 500', async () => {
    await onMark('BEFORE', 'DELETE FROM "Prayer" WHERE id = NEW."prayerId"');
    const res = await call('p1');

    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('Doa tidak ditemukan');
  });

  it('answers 429 with Retry-After over the per-address limit and counts nothing', async () => {
    state.limiter = { allowed: false, count: 99, retryAfterSeconds: 42 };
    const res = await call('p1');

    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('42');
    expect((await res.json()).error).toMatch(/terlalu banyak/i);
    expect(await marks()).toBe(0);
    expect(await countOf()).toBe(5);
  });

  it('counts the attempt per client address, scope amiin', async () => {
    const { consumeRateLimit } = await import('@/lib/rate-limit');
    const req = new NextRequest('http://localhost:3000/api/prayers/p1/amiin', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.9' },
    });
    await POST(req, { params: Promise.resolve({ id: 'p1' }) });

    expect(consumeRateLimit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scope: 'prayer-amiin', subject: '203.0.113.9' }),
    );
  });

  it('serves the Aamiin when the limiter itself is down (fail open)', async () => {
    const { consumeRateLimit } = await import('@/lib/rate-limit');
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    (consumeRateLimit as unknown as Mock).mockRejectedValueOnce(new Error('limiter down'));
    const res = await call('p1');

    expect(res.status).toBe(200);
    expect(await countOf()).toBe(6);
  });

  it('answers 500 when the database fails', async () => {
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    vi.spyOn(world.db, 'select').mockImplementationOnce(() => {
      throw new Error('DB error');
    });
    const res = await call('p1');
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe('Gagal menambahkan amiin');
  });
});
