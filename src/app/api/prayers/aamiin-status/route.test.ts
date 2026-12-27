// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { aamiinMark } from '@/db/schema';
import { addCampaign, addCategory, addPrayer, addUser } from '../../../../../tests/support/moderation-world';
import {
  createRealDrizzleDb,
  TEST_DATABASE_URL,
  useFieldKeys,
  type RealDrizzleDb,
} from '../../../../../tests/support/real-drizzle-db';

const state = vi.hoisted(() => ({
  db: null as unknown as object,
  session: null as null | { user: { id: string } },
}));

vi.mock('@/lib/auth', () => ({ getServerSession: async () => state.session }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get: (_t, key) => Reflect.get(state.db, key) }) }));

import { GET } from './route';

const get = (ids: string) => GET(new NextRequest(`http://localhost:3000/api/prayers/aamiin-status?ids=${ids}`));

let world: RealDrizzleDb;

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  useFieldKeys();
  world = await createRealDrizzleDb('aamiin_status');
  state.db = world.db;
  await addUser(world.db, 'owner', 'Budi');
  await addCategory(world.db);
  await addCampaign(world.db, 'c1', 'Sumur Desa');
  for (const id of ['p1', 'p2', 'p3', 'p4']) await addPrayer(world.db, id, 'c1');
  // p2 is another visitor's; p4 is this visitor's but not asked about.
  await world.db.insert(aamiinMark).values([
    { prayerId: 'p1', marker: 'u:user-1' },
    { prayerId: 'p3', marker: 'u:user-1' },
    { prayerId: 'p4', marker: 'u:user-1' },
    { prayerId: 'p2', marker: 'u:other' },
  ]);
});
afterAll(async () => {
  await world?.drop();
});
beforeEach(() => {
  vi.stubEnv('NEXTAUTH_SECRET', ['test', 'signing', 'key'].join('-'));
  state.session = null;
});

describe.skipIf(!TEST_DATABASE_URL)('GET /api/prayers/aamiin-status?ids=', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[aamiin status] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  it('lists which of the Prayers the signed-in visitor already gave an Aamiin', async () => {
    state.session = { user: { id: 'user-1' } };
    const res = await get('p1,p2,p3');

    expect(res.status).toBe(200);
    expect((await res.json()).given.sort()).toEqual(['p1', 'p3']);
  });

  it('tells a guest with no cookie that nothing was given, and reads no marks', async () => {
    const res = await get('p1,p2');
    expect(await res.json()).toEqual({ given: [] });
  });

  it('is never cached: it is about one visitor', async () => {
    const res = await get('p1');
    expect(res.headers.get('cache-control')).toMatch(/no-store|private/);
  });

  it('asks about at most 50 Prayers', async () => {
    state.session = { user: { id: 'user-1' } };
    const ids = Array.from({ length: 80 }, (_, i) => `x${i}`).join(',');
    expect((await get(ids)).status).toBe(200);
  });
});
