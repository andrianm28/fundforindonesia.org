import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { TEST_DATABASE_URL, setUpPublicWorld, type CampaignSeed } from '../../../../tests/support/public-world';

/**
 * The public Campaign list (explore/all and search) shows only
 * effectively Active Campaigns (CONTEXT.md, Campaign Status). Run against
 * a real Postgres, so the test asserts which Campaigns come back,
 * not how the query is built.
 */

const holder = vi.hoisted(() => ({ db: null as never }));
vi.mock('@/db', () => ({ get db() { return holder.db; } }));
vi.mock('@/lib/prisma', () => ({ prisma: {} }));

vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn() }));

import { GET } from './route';

const world = setUpPublicWorld('listing', holder);
const describeDb = describe.skipIf(!TEST_DATABASE_URL);

const NOW = new Date('2026-09-25T12:00:00Z');
const YESTERDAY = new Date('2026-09-24T12:00:00Z');
const TOMORROW = new Date('2026-09-26T12:00:00Z');

function campaign(slug: string, overrides: Partial<CampaignSeed> = {}): CampaignSeed {
  return { slug, ...overrides };
}

async function listSlugs(query = ''): Promise<string[]> {
  const response = await GET(new NextRequest(new URL(`http://localhost:3000/api/campaigns${query}`)));
  expect(response.status).toBe(200);
  const body = await response.json();
  return body.campaigns.map((c: { slug: string }) => c.slug).sort();
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  if (!TEST_DATABASE_URL) return;
  await world.seed({
    campaigns: [
      campaign('active-no-deadline'),
      campaign('active-until-tomorrow', { deadline: TOMORROW, isUrgent: true }),
      // Stored ACTIVE, but its deadline passed and nobody recorded it yet.
      campaign('expired-unrecorded', { deadline: YESTERDAY, isUrgent: true }),
      campaign('suspended', { lifecycleStatus: 'SUSPENDED' }),
      campaign('cancelled', { lifecycleStatus: 'CANCELLED' }),
      campaign('submitted', { lifecycleStatus: 'SUBMITTED' }),
      // Titled so a search for "active" would find them if the rule slipped.
      campaign('draft-active', { lifecycleStatus: 'DRAFT' }),
      campaign('rejected-active', { lifecycleStatus: 'REJECTED' }),
      campaign('completed', { lifecycleStatus: 'COMPLETED' }),
      campaign('expired', { lifecycleStatus: 'EXPIRED', deadline: YESTERDAY }),
    ],
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describeDb('GET /api/campaigns lists only effectively Active Campaigns', () => {
  it('shows effectively Active Campaigns and hides effectively Expired, Suspended, Cancelled, Draft, Submitted, Rejected and Completed ones', async () => {
    expect(await listSlugs()).toEqual(['active-no-deadline', 'active-until-tomorrow']);
  });

  it('counts only what it lists', async () => {
    const response = await GET(new NextRequest(new URL('http://localhost:3000/api/campaigns')));
    expect((await response.json()).total).toBe(2);
  });

  it('drops a Campaign from the urgent list once its deadline passes', async () => {
    expect(await listSlugs('?urgent=true')).toEqual(['active-until-tomorrow']);
  });

  it('keeps the rule when searching, even though search adds its own OR', async () => {
    expect(await listSlugs('?search=active')).toEqual(['active-no-deadline', 'active-until-tomorrow']);
    expect(await listSlugs('?search=expired')).toEqual([]);
  });

  // Regression for the ?status= leak (effective-status-listings ticket 01).
  it.each(['pending', 'suspended', 'cancelled', 'completed'])(
    'returns no hidden Campaign for ?status=%s',
    async (status) => {
      expect(await listSlugs(`?status=${status}`)).toEqual(['active-no-deadline', 'active-until-tomorrow']);
    }
  );

  it('sends lifecycleStatus and no legacy status string', async () => {
    const response = await GET(new NextRequest(new URL('http://localhost:3000/api/campaigns')));
    const { campaigns } = await response.json();

    expect(campaigns.length).toBeGreaterThan(0);
    for (const campaign of campaigns) {
      expect(campaign.lifecycleStatus).toBe('ACTIVE');
      expect(campaign).not.toHaveProperty('status');
    }
  });

  it('writes nothing while listing', async () => {
    const queries = await world.queriesOf(() => listSlugs());
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.filter((text) => !/^select/i.test(text))).toEqual([]);
  });
});

describeDb('GET /api/campaigns and a Demo Campaign', () => {
  // CONTEXT.md, Demo Campaign: its data is fiction, so nothing here may show
  // it -- the catalogue a visitor browses, the urgent list they scan, the
  // search they run, or the count above their results (prd-compliance 26).
  beforeEach(async () => {
    await world.seed({
      campaigns: [
        campaign('active', { title: 'Pemulihan Gudang' }),
        campaign('demo-active', { isDemo: true, title: 'Bantu korban bencana (contoh)' }),
        campaign('demo-urgent', { isDemo: true, isUrgent: true, title: 'Beasiswa Pesisir (contoh)' }),
        campaign('demo-with-a-future-deadline', { isDemo: true, deadline: TOMORROW }),
      ],
    });
  });

  it('lists no Demo Campaign, in the catalogue or in the urgent list', async () => {
    expect(await listSlugs()).toEqual(['active']);
    expect(await listSlugs('?urgent=true')).toEqual([]);
  });

  it('counts only the Campaigns it lists', async () => {
    const response = await GET(new NextRequest(new URL('http://localhost:3000/api/campaigns')));
    expect((await response.json()).total).toBe(1);
  });

  it('finds a Demo Campaign by neither its title nor its slug', async () => {
    expect(await listSlugs('?search=korban')).toEqual([]);
    expect(await listSlugs('?search=contoh')).toEqual([]);
    expect(await listSlugs('?search=demo')).toEqual([]);
    // A search that matches nothing real still shows nothing, and the Demo
    // Campaign is not the consolation prize.
    expect(await listSlugs('?search=Pemulihan')).toEqual(['active']);
  });
});

describeDb('GET /api/campaigns with SHOW_DEMO_CAMPAIGNS on (prd-compliance 56)', () => {
  beforeEach(async () => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', 'true');
    await world.seed({
      campaigns: [
        campaign('active', { title: 'Pemulihan Gudang' }),
        campaign('demo-active', { isDemo: true, title: 'Bantu korban bencana (contoh)' }),
        campaign('demo-urgent', { isDemo: true, isUrgent: true }),
        campaign('demo-suspended', { isDemo: true, lifecycleStatus: 'SUSPENDED' }),
      ],
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('lists effectively Active Demo Campaigns beside real ones, with isDemo so the card can badge them', async () => {
    const response = await GET(new NextRequest(new URL('http://localhost:3000/api/campaigns')));
    const body = await response.json();

    expect(body.campaigns.map((c: { slug: string }) => c.slug).sort()).toEqual(['active', 'demo-active', 'demo-urgent']);
    expect(body.total).toBe(3);
    const flags = Object.fromEntries(body.campaigns.map((c: { slug: string; isDemo: boolean }) => [c.slug, c.isDemo]));
    expect(flags).toEqual({ active: false, 'demo-active': true, 'demo-urgent': true });
  });

  it('finds them by search and in the urgent list', async () => {
    expect(await listSlugs('?search=korban')).toEqual(['demo-active']);
    expect(await listSlugs('?urgent=true')).toEqual(['demo-urgent']);
  });

  it('is off again when the flag is anything but "true"', async () => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', 'TRUE');
    expect(await listSlugs()).toEqual(['active']);
  });
});

/**
 * SHOW_DEMO_CAMPAIGNS=auto (rilis-1 91, owner decision C19): the Demo Campaigns
 * keep the site from looking empty until the first real Campaign is Active,
 * then leave every list by themselves -- no environment change, no deploy.
 */
describeDb('GET /api/campaigns with SHOW_DEMO_CAMPAIGNS=auto (rilis-1 91)', () => {
  beforeEach(async () => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', 'auto');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const demos = () => [
    campaign('demo-active', { isDemo: true, title: 'Bantu korban bencana (contoh)' }),
    campaign('demo-urgent', { isDemo: true, isUrgent: true }),
  ];

  it('lists the Demo Campaigns, with isDemo so the card can badge them, while no real Campaign is Active', async () => {
    await world.seed({
      campaigns: [
        ...demos(),
        campaign('real-draft', { lifecycleStatus: 'DRAFT' }),
        campaign('real-suspended', { lifecycleStatus: 'SUSPENDED' }),
        campaign('real-expired-unrecorded', { deadline: YESTERDAY }),
      ],
    });

    const response = await GET(new NextRequest(new URL('http://localhost:3000/api/campaigns')));
    const body = await response.json();

    expect(body.campaigns.map((c: { slug: string }) => c.slug).sort()).toEqual(['demo-active', 'demo-urgent']);
    expect(body.campaigns.every((c: { isDemo: boolean }) => c.isDemo)).toBe(true);
    expect(body.total).toBe(2);
    expect(await listSlugs('?urgent=true')).toEqual(['demo-urgent']);
    expect(await listSlugs('?search=korban')).toEqual(['demo-active']);
  });

  it('lists no Demo Campaign anywhere -- catalogue, urgent list, search, count -- once a real Campaign is Active', async () => {
    await world.seed({ campaigns: [...demos(), campaign('real', { title: 'Pemulihan Gudang' })] });

    expect(await listSlugs()).toEqual(['real']);
    expect(await listSlugs('?urgent=true')).toEqual([]);
    expect(await listSlugs('?search=korban')).toEqual([]);
    expect(await listSlugs('?search=Pemulihan')).toEqual(['real']);
    const response = await GET(new NextRequest(new URL('http://localhost:3000/api/campaigns')));
    expect((await response.json()).total).toBe(1);
  });

  it('brings the Demo Campaigns back when the last real Active Campaign leaves Active', async () => {
    await world.seed({ campaigns: [...demos(), campaign('real', { lifecycleStatus: 'COMPLETED' })] });

    expect(await listSlugs()).toEqual(['demo-active', 'demo-urgent']);
  });

  it('is one real Campaign anywhere on the platform, whatever Kind or Category the list asks for', async () => {
    await world.seed({
      campaigns: [...demos(), campaign('real-wakaf', { kind: 'WAKAF', category: 'wakaf' })],
    });

    expect(await listSlugs('?kind=DONATION')).toEqual([]);
    expect(await listSlugs('?kind=WAKAF')).toEqual(['real-wakaf']);
  });
});

describeDb('GET /api/campaigns filters by Kind', () => {
  beforeEach(async () => {
    await world.seed({
      campaigns: [
        campaign('donasi', { kind: 'DONATION' }),
        campaign('wakaf-no-deadline', { kind: 'WAKAF' }),
        campaign('wakaf-expired-unrecorded', { kind: 'WAKAF', deadline: YESTERDAY }),
        campaign('wakaf-suspended', { kind: 'WAKAF', lifecycleStatus: 'SUSPENDED' }),
        campaign('hibah', { kind: 'HIBAH' }),
      ],
    });
  });

  it('lists only the effectively Active Campaigns of the Kind asked for', async () => {
    expect(await listSlugs('?kind=WAKAF')).toEqual(['wakaf-no-deadline']);
    expect(await listSlugs('?kind=HIBAH')).toEqual(['hibah']);
  });

  it('accepts the Kind in lower case, as links write it', async () => {
    expect(await listSlugs('?kind=hibah')).toEqual(['hibah']);
  });

  it('lists every Kind when none is asked for', async () => {
    expect(await listSlugs()).toEqual(['donasi', 'hibah', 'wakaf-no-deadline']);
  });

  it('answers 400 to a Kind the platform does not know, rather than an empty list', async () => {
    const response = await GET(new NextRequest(new URL('http://localhost:3000/api/campaigns?kind=infaq')));
    expect(response.status).toBe(400);
  });
});

describeDb('what GET /api/campaigns answers', () => {
  const get = (query = '') => GET(new NextRequest(new URL(`http://localhost:3000/api/campaigns${query}`)));
  const body = async (query = '') => (await get(query)).json();

  it('carries every public column and only the name of the Fundraiser', async () => {
    await world.seed({
      users: [{ id: 'budi', name: 'Budi', avatar: '/budi.jpg' }],
      campaigns: [
        campaign('sumur', {
          creatorId: 'budi',
          beneficiaryName: 'Keluarga Mahdi',
          deadlineReminderSentAt: new Date('2026-09-20T00:00:00Z'),
          deadline: TOMORROW,
          createdAt: YESTERDAY,
          updatedAt: YESTERDAY,
          galleryImages: ['/uploads/a.jpg'],
          beneficiaryRelationship: 'Paman penerima',
        }),
      ],
    });

    expect(await body()).toEqual({
      campaigns: [
        {
          id: 'sumur',
          slug: 'sumur',
          title: 'sumur',
          description: 'deskripsi',
          story: 'cerita',
          coverImage: '/cover.jpg',
          galleryImages: ['/uploads/a.jpg'],
          targetAmount: 50_000_000,
          collectedAmount: 0,
          category: 'kesehatan',
          kind: 'DONATION',
          lifecycleStatus: 'ACTIVE',
          isUrgent: false,
          isDemo: false,
          deadline: TOMORROW.toISOString(),
          createdAt: YESTERDAY.toISOString(),
          updatedAt: YESTERDAY.toISOString(),
          collectingEntityId: null,
          location: null,
          province: null,
          regency: null,
          beneficiaryDescription: null,
          beneficiaryCount: null,
          creator: { name: 'Budi' },
        },
      ],
      total: 1,
      page: 1,
      limit: 12,
      totalPages: 1,
    });
  });

  it.each(['', '?sort=terbanyak'])(
    'never carries what only the Verifier and the Fundraiser see (PKS pasal 3.2, 3.4), listed by "%s"',
    async (query) => {
      await world.seed({ campaigns: [campaign('a', { beneficiaryRelationship: 'Paman penerima' })] });
      const [row] = (await body(query)).campaigns;
      expect(row.slug).toBe('a');
      expect(row).not.toHaveProperty('beneficiaryRelationship');
      expect(row).not.toHaveProperty('rejectionFinal');
    },
  );

  it('sends an empty gallery, not null, for a row whose list column is NULL', async () => {
    await world.seed({ campaigns: [campaign('a', { galleryImages: null })] });
    expect((await body()).campaigns[0].galleryImages).toEqual([]);
  });

  it.each(['', 'true'])('takes beta Payments back out of the progress shown, with BETA_SANDBOX=%j', async (marker) => {
    vi.stubEnv('BETA_SANDBOX', marker);
    await world.seed({
      campaigns: [campaign('c1', { collectedAmount: 500_000 }), campaign('c2', { collectedAmount: 70_000 })],
      payments: [
        { campaignId: 'c1', amount: 100_000, sandbox: true },
        { campaignId: 'c1', amount: 20_000, sandbox: true, status: 'REFUNDED' },
        // Neither of these is beta money inside the counter.
        { campaignId: 'c1', amount: 30_000, sandbox: true, status: 'PENDING' },
        { campaignId: 'c1', amount: 40_000, sandbox: false },
      ],
    });

    const { campaigns } = await body();
    vi.unstubAllEnvs();

    expect(Object.fromEntries(campaigns.map((c: { slug: string; collectedAmount: number }) => [c.slug, c.collectedAmount]))).toEqual({
      c1: 380_000,
      c2: 70_000,
    });
  });

  it('searches the title and the description, ignoring case', async () => {
    await world.seed({
      campaigns: [
        campaign('by-title', { title: 'Bantu ANAK Yatim' }),
        campaign('by-description', { description: 'untuk anak pesisir' }),
        campaign('neither'),
      ],
    });
    expect(await listSlugs('?search=anak')).toEqual(['by-description', 'by-title']);
  });

  it('applies every filter together', async () => {
    const match = { category: 'pendidikan', isUrgent: true, title: 'Buku anak' };
    await world.seed({
      campaigns: [
        campaign('all', match),
        campaign('other-category', { ...match, category: 'kesehatan' }),
        campaign('not-urgent', { ...match, isUrgent: false }),
        campaign('other-text', { ...match, title: 'Buku' }),
      ],
    });
    expect(await listSlugs('?category=pendidikan&urgent=true&search=anak')).toEqual(['all']);
    expect(await listSlugs('?category=pendidikan')).toEqual(['all', 'not-urgent', 'other-text']);
  });

  describe('pages', () => {
    beforeEach(async () => {
      await world.seed({
        campaigns: Array.from({ length: 60 }, (_, i) =>
          campaign(`c${String(i).padStart(2, '0')}`, { createdAt: new Date(YESTERDAY.getTime() - i * 60_000) }),
        ),
      });
    });

    it('pages 12 at a time, newest first, unless asked otherwise', async () => {
      const first = await body();
      expect(first).toMatchObject({ total: 60, page: 1, limit: 12, totalPages: 5 });
      expect(first.campaigns).toHaveLength(12);
      expect(first.campaigns[0].slug).toBe('c00');
      const third = await body('?page=3&limit=10');
      expect(third).toMatchObject({ page: 3, limit: 10, totalPages: 6 });
      expect(third.campaigns.map((c: { slug: string }) => c.slug)).toEqual(
        Array.from({ length: 10 }, (_, i) => `c${20 + i}`),
      );
    });

    it('answers a page or limit that is no number with the default, never with every row', async () => {
      const answer = await body('?limit=abc&page=xyz');
      expect(answer).toMatchObject({ total: 60, page: 1, limit: 12, totalPages: 5 });
      expect(answer.campaigns).toHaveLength(12);
    });

    it('clamps the limit to 50 and the page to 1', async () => {
      const clamped = await body('?limit=200&page=-1');
      expect(clamped).toMatchObject({ limit: 50, page: 1 });
      expect(clamped.campaigns).toHaveLength(50);
      expect(clamped.campaigns[0].slug).toBe('c00');
    });
  });

  it('may be cached by a shared cache for a minute', async () => {
    await world.seed({});
    expect((await get()).headers.get('Cache-Control')).toBe('public, s-maxage=60, stale-while-revalidate=300');
  });
});

describe('GET /api/campaigns when the database fails', () => {
  it('answers 500', async () => {
    const working = holder.db;
    holder.db = { select: () => { throw new Error('DB error'); } } as never;
    const response = await GET(new NextRequest(new URL('http://localhost:3000/api/campaigns')));
    holder.db = working;

    expect(response.status).toBe(500);
    expect((await response.json()).error).toBe('Failed to fetch campaigns');
  });
});
