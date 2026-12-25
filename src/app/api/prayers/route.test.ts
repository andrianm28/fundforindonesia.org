import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { TEST_DATABASE_URL, setUpPublicWorld } from '../../../../tests/support/public-world';

const holder = vi.hoisted(() => ({ db: null as never }));
vi.mock('@/db', () => ({ get db() { return holder.db; } }));

import { GET } from './route';

const world = setUpPublicWorld('prayers', holder);
const describeDb = describe.skipIf(!TEST_DATABASE_URL);

const PAST = new Date('2024-01-15T10:00:00Z');

const get = (query = '') => GET(new NextRequest(new URL(`http://localhost:3000/api/prayers${query}`)));
const ids = async (query = '') => (await (await get(query)).json()).prayers.map((p: { id: string }) => p.id).sort();

describeDb('GET /api/prayers', () => {
  it('returns each Prayer with its Donor and Campaign', async () => {
    await world.seed({
      users: [{ id: 'user-1', name: 'John Doe', avatar: '/avatar.jpg' }],
      campaigns: [{ slug: 'bantu-anak', title: 'Bantu Anak Sakit' }],
      prayers: [
        { id: 'prayer-1', campaignId: 'bantu-anak', userId: 'user-1', text: 'Semoga cepat sembuh', amiinCount: 5, createdAt: PAST },
      ],
    });

    const response = await get();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      prayers: [
        {
          id: 'prayer-1',
          text: 'Semoga cepat sembuh',
          amiinCount: 5,
          createdAt: PAST.toISOString(),
          donorName: 'John Doe',
          donorAvatar: '/avatar.jpg',
          campaignSlug: 'bantu-anak',
          campaignTitle: 'Bantu Anak Sakit',
        },
      ],
      total: 1,
      page: 1,
      limit: 10,
      totalPages: 1,
    });
  });

  it('names nobody for an anonymous Donation or a guest', async () => {
    await world.seed({
      users: [{ id: 'user-1', name: 'John Doe', avatar: '/avatar.jpg' }],
      campaigns: [{ slug: 'a' }],
      prayers: [
        { id: 'anonymous', campaignId: 'a', userId: 'user-1', isAnonymous: true },
        { id: 'guest', campaignId: 'a' },
      ],
    });

    const { prayers } = await (await get()).json();

    expect(prayers).toHaveLength(2);
    for (const prayer of prayers) expect(prayer).toMatchObject({ donorName: 'Anonim', donorAvatar: null });
    expect(JSON.stringify(prayers)).not.toContain('John Doe');
  });

  it('pages newest first, 10 at a time, clamping the limit to 50 and the page to 1', async () => {
    await world.seed({
      campaigns: [{ slug: 'a' }],
      prayers: Array.from({ length: 55 }, (_, i) => ({
        id: `p${String(i).padStart(2, '0')}`,
        campaignId: 'a',
        createdAt: new Date(PAST.getTime() - i * 1000),
      })),
    });
    const page = async (query: string) => (await get(query)).json();

    const first = await page('');
    expect(first).toMatchObject({ total: 55, page: 1, limit: 10, totalPages: 6 });
    expect(first.prayers.map((p: { id: string }) => p.id)).toEqual(Array.from({ length: 10 }, (_, i) => `p0${i}`));

    const second = await page('?page=2&limit=5');
    expect(second.prayers.map((p: { id: string }) => p.id)).toEqual(['p05', 'p06', 'p07', 'p08', 'p09']);

    // Text that is no number is the default, never every row.
    const unparsable = await page('?page=xyz&limit=abc');
    expect(unparsable).toMatchObject({ page: 1, limit: 10, totalPages: 6 });
    expect(unparsable.prayers).toHaveLength(10);

    const clamped = await page('?page=0&limit=100');
    expect(clamped).toMatchObject({ page: 1, limit: 50 });
    expect(clamped.prayers).toHaveLength(50);
  });

  it('sets Cache-Control header: 60 seconds shared, never served stale (a moderated Prayer must leave within a minute)', async () => {
    await world.seed({});
    expect((await get()).headers.get('Cache-Control')).toBe('public, s-maxage=60, stale-while-revalidate=0');
  });
});

const REAL_AND_DEMO = {
  campaigns: [{ slug: 'real' }, { slug: 'demo', isDemo: true }],
  prayers: [
    { id: 'on-real', campaignId: 'real' },
    { id: 'on-demo', campaignId: 'demo' },
  ],
};

describeDb('GET /api/prayers and a Demo Campaign', () => {
  it('names none when it answers for the whole platform, and counts none', async () => {
    // Every entry in this feed links to the Campaign it names, so the feed
    // may not name one that no public list shows (CONTEXT.md, Demo Campaign).
    await world.seed(REAL_AND_DEMO);
    expect(await ids()).toEqual(['on-real']);
    expect((await (await get()).json()).total).toBe(1);
  });

  it('answers about the one Campaign asked for by slug, Demo or not', async () => {
    // That Campaign's own page is still open and badges itself, so its
    // Prayers stay where the page shows them.
    await world.seed(REAL_AND_DEMO);
    expect(await ids('?campaignSlug=demo')).toEqual(['on-demo']);
    expect(await ids('?campaignSlug=real')).toEqual(['on-real']);
    expect(await ids('?campaignSlug=tidak-ada')).toEqual([]);
  });
});

/**
 * SHOW_DEMO_CAMPAIGNS=auto (rilis-1 91): the Prayer Wall follows the same
 * decision as the lists it links into -- it may name a Demo Campaign only
 * while the lists show one.
 */
describeDb('GET /api/prayers with SHOW_DEMO_CAMPAIGNS=auto (rilis-1 91)', () => {
  beforeEach(() => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', 'auto');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('may name a Demo Campaign while no real Campaign is Active', async () => {
    await world.seed({ ...REAL_AND_DEMO, campaigns: [{ slug: 'real', lifecycleStatus: 'COMPLETED' }, { slug: 'demo', isDemo: true }] });
    expect(await ids()).toEqual(['on-demo', 'on-real']);
  });

  it('names none once a real Campaign is Active', async () => {
    await world.seed(REAL_AND_DEMO);
    expect(await ids()).toEqual(['on-real']);
  });

  it('answers about the one Campaign asked for by slug without asking whether a real one is Active', async () => {
    await world.seed(REAL_AND_DEMO);
    const queries = await world.queriesOf(() => get('?campaignSlug=demo'));
    // The page and its count, both of the Prayer table.
    expect(queries).toHaveLength(2);
    expect(queries.every((text) => text.includes('from "Prayer"'))).toBe(true);
  });
});

describeDb('GET /api/prayers leaves out moderated Prayers (PKS 3.7c)', () => {
  it.each([
    ['one Campaign', '?campaignSlug=real'],
    ['the whole platform', ''],
  ])('lists no hidden or deleted Prayer for %s, and counts without them', async (_label, query) => {
    await world.seed({
      campaigns: [{ slug: 'real' }],
      prayers: [
        { id: 'shown', campaignId: 'real' },
        { id: 'hidden', campaignId: 'real', hidden: true },
        { id: 'deleted', campaignId: 'real', deletedAt: PAST },
        { id: 'hidden-and-deleted', campaignId: 'real', hidden: true, deletedAt: PAST },
      ],
    });
    expect(await ids(query)).toEqual(['shown']);
    expect((await (await get(query)).json()).total).toBe(1);
  });
});

describe('GET /api/prayers when the database fails', () => {
  it('answers 500', async () => {
    const working = holder.db;
    holder.db = { select: () => { throw new Error('DB error'); } } as never;
    const response = await get();
    holder.db = working;

    expect(response.status).toBe(500);
    expect((await response.json()).error).toBe('Failed to fetch prayers');
  });
});
