import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GET } from './route';
import { NextRequest } from 'next/server';

// Mock Prisma
vi.mock('@/lib/prisma', () => ({
  prisma: {
    prayer: {
      findMany: vi.fn(),
      count: vi.fn(),
    },
    // Asked only when SHOW_DEMO_CAMPAIGNS is "auto": is a real Campaign Active?
    campaign: {
      findFirst: vi.fn(),
    },
  },
}));

import { prisma } from '@/lib/prisma';

const mockFindMany = vi.mocked(prisma.prayer.findMany);
const mockCount = vi.mocked(prisma.prayer.count);
const mockRealActive = vi.mocked(prisma.campaign.findFirst);

/** A Prayer nobody moderated away, whose Donation settled with real money. */
const PUBLIC_PRAYER = {
  hidden: false,
  deletedAt: null,
  donation: { paymentStatus: 'confirmed', payments: { none: { sandbox: true } } },
};
/** The Campaigns a platform-wide feed may name, before the Demo rule (zakat is off by default). */
const FEED_CAMPAIGN = { lifecycleStatus: { in: ['ACTIVE', 'EXPIRED', 'COMPLETED'] }, kind: { not: 'ZAKAT' } };

function createRequest(url: string): NextRequest {
  return new NextRequest(new URL(url, 'http://localhost:3000'));
}

describe('GET /api/prayers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns paginated prayers with default parameters', async () => {
    const mockPrayers = [
      {
        id: 'prayer-1',
        text: 'Semoga cepat sembuh',
        amiinCount: 5,
        donationId: 'donation-1',
        campaignId: 'campaign-1',
        userId: 'user-1',
        createdAt: new Date('2024-01-15T10:00:00Z'),
        user: { name: 'John Doe', avatar: '/avatar.jpg' },
        campaign: { slug: 'bantu-anak', title: 'Bantu Anak Sakit' },
        donation: { isAnonymous: false },
      },
    ];

    mockFindMany.mockResolvedValue(mockPrayers as never);
    mockCount.mockResolvedValue(1);

    const request = createRequest('http://localhost:3000/api/prayers');
    const response = await GET(request);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.prayers).toHaveLength(1);
    expect(data.total).toBe(1);
    expect(data.page).toBe(1);
    expect(data.limit).toBe(10);
    expect(data.totalPages).toBe(1);
  });

  it('maps prayer data correctly for non-anonymous donation', async () => {
    const mockPrayers = [
      {
        id: 'prayer-1',
        text: 'Semoga cepat sembuh',
        amiinCount: 5,
        donationId: 'donation-1',
        campaignId: 'campaign-1',
        userId: 'user-1',
        createdAt: new Date('2024-01-15T10:00:00Z'),
        user: { name: 'John Doe', avatar: '/avatar.jpg' },
        campaign: { slug: 'bantu-anak', title: 'Bantu Anak Sakit' },
        donation: { isAnonymous: false },
      },
    ];

    mockFindMany.mockResolvedValue(mockPrayers as never);
    mockCount.mockResolvedValue(1);

    const request = createRequest('http://localhost:3000/api/prayers');
    const response = await GET(request);
    const data = await response.json();

    const prayer = data.prayers[0];
    expect(prayer.id).toBe('prayer-1');
    expect(prayer.text).toBe('Semoga cepat sembuh');
    expect(prayer.amiinCount).toBe(5);
    expect(prayer.donorName).toBe('John Doe');
    expect(prayer.donorAvatar).toBe('/avatar.jpg');
    expect(prayer.campaignSlug).toBe('bantu-anak');
    expect(prayer.campaignTitle).toBe('Bantu Anak Sakit');
  });

  it('returns "Anonim" for anonymous donations', async () => {
    const mockPrayers = [
      {
        id: 'prayer-2',
        text: 'Semoga diberikan kesembuhan',
        amiinCount: 3,
        donationId: 'donation-2',
        campaignId: 'campaign-1',
        userId: 'user-2',
        createdAt: new Date('2024-01-15T09:00:00Z'),
        user: { name: 'Jane Doe', avatar: '/jane.jpg' },
        campaign: { slug: 'bantu-anak', title: 'Bantu Anak Sakit' },
        donation: { isAnonymous: true },
      },
    ];

    mockFindMany.mockResolvedValue(mockPrayers as never);
    mockCount.mockResolvedValue(1);

    const request = createRequest('http://localhost:3000/api/prayers');
    const response = await GET(request);
    const data = await response.json();

    const prayer = data.prayers[0];
    expect(prayer.donorName).toBe('Anonim');
    expect(prayer.donorAvatar).toBeNull();
  });

  it('returns "Anonim" when user is null (guest donor)', async () => {
    const mockPrayers = [
      {
        id: 'prayer-3',
        text: 'Semoga dimudahkan',
        amiinCount: 0,
        donationId: 'donation-3',
        campaignId: 'campaign-1',
        userId: null,
        createdAt: new Date('2024-01-15T08:00:00Z'),
        user: null,
        campaign: { slug: 'bantu-anak', title: 'Bantu Anak Sakit' },
        donation: { isAnonymous: false },
      },
    ];

    mockFindMany.mockResolvedValue(mockPrayers as never);
    mockCount.mockResolvedValue(1);

    const request = createRequest('http://localhost:3000/api/prayers');
    const response = await GET(request);
    const data = await response.json();

    const prayer = data.prayers[0];
    expect(prayer.donorName).toBe('Anonim');
    expect(prayer.donorAvatar).toBeNull();
  });

  it('applies pagination correctly', async () => {
    mockFindMany.mockResolvedValue([]);
    mockCount.mockResolvedValue(25);

    const request = createRequest('http://localhost:3000/api/prayers?page=2&limit=5');
    const response = await GET(request);
    const data = await response.json();

    expect(mockFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skip: 5,
        take: 5,
      })
    );
    expect(data.page).toBe(2);
    expect(data.limit).toBe(5);
    expect(data.totalPages).toBe(5);
  });

  it('clamps limit to max 50', async () => {
    mockFindMany.mockResolvedValue([]);
    mockCount.mockResolvedValue(0);

    const request = createRequest('http://localhost:3000/api/prayers?limit=100');
    const response = await GET(request);
    const data = await response.json();

    expect(data.limit).toBe(50);
    expect(mockFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 50 })
    );
  });

  it('clamps page to minimum 1', async () => {
    mockFindMany.mockResolvedValue([]);
    mockCount.mockResolvedValue(0);

    const request = createRequest('http://localhost:3000/api/prayers?page=0');
    const response = await GET(request);
    const data = await response.json();

    expect(data.page).toBe(1);
    expect(mockFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 0 })
    );
  });

  it('orders prayers by createdAt desc', async () => {
    mockFindMany.mockResolvedValue([]);
    mockCount.mockResolvedValue(0);

    const request = createRequest('http://localhost:3000/api/prayers');
    await GET(request);

    expect(mockFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: { createdAt: 'desc' },
      })
    );
  });

  it('includes correct relations', async () => {
    mockFindMany.mockResolvedValue([]);
    mockCount.mockResolvedValue(0);

    const request = createRequest('http://localhost:3000/api/prayers');
    await GET(request);

    expect(mockFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        include: {
          user: { select: { name: true, avatar: true } },
          campaign: { select: { slug: true, title: true } },
          donation: { select: { isAnonymous: true } },
        },
      })
    );
  });

  it('sets Cache-Control header: 60 seconds shared, never served stale (a moderated Prayer must leave within a minute)', async () => {
    mockFindMany.mockResolvedValue([]);
    mockCount.mockResolvedValue(0);

    const request = createRequest('http://localhost:3000/api/prayers');
    const response = await GET(request);

    expect(response.headers.get('Cache-Control')).toBe(
      'public, s-maxage=60, stale-while-revalidate=0'
    );
  });

  it('names no Demo Campaign when it answers for the whole platform', async () => {
    mockFindMany.mockResolvedValue([]);
    mockCount.mockResolvedValue(0);

    const request = createRequest('http://localhost:3000/api/prayers');
    await GET(request);

    // Every entry in this feed links to the Campaign it names, so the feed
    // may not name one that no public list shows (CONTEXT.md, Demo Campaign).
    const { where } = mockFindMany.mock.calls[0][0] as { where: Record<string, unknown> };
    expect(where).toEqual({ ...PUBLIC_PRAYER, campaign: { ...FEED_CAMPAIGN, isDemo: false } });
    expect(mockCount).toHaveBeenCalledWith({ where: { ...PUBLIC_PRAYER, campaign: { ...FEED_CAMPAIGN, isDemo: false } } });
  });

  it('answers about the one Campaign asked for by slug, Demo or not', async () => {
    mockFindMany.mockResolvedValue([]);
    mockCount.mockResolvedValue(0);

    const request = createRequest('http://localhost:3000/api/prayers?campaignSlug=bantu-anak');
    await GET(request);

    // That Campaign's own page is still open and badges itself, so its
    // Prayers stay where the page shows them.
    const { where } = mockFindMany.mock.calls[0][0] as { where: Record<string, unknown> };
    expect(where).toEqual({ ...PUBLIC_PRAYER, campaign: { slug: 'bantu-anak' } });
  });

  it('returns 500 on database error', async () => {
    mockFindMany.mockRejectedValue(new Error('DB error'));

    const request = createRequest('http://localhost:3000/api/prayers');
    const response = await GET(request);

    expect(response.status).toBe(500);
    const data = await response.json();
    expect(data.error).toBe('Failed to fetch prayers');
  });
});

/**
 * SHOW_DEMO_CAMPAIGNS=auto (rilis-1 91): the Prayer Wall follows the same
 * decision as the lists it links into -- it may name a Demo Campaign only
 * while the lists show one.
 */
describe('GET /api/prayers with SHOW_DEMO_CAMPAIGNS=auto (rilis-1 91)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', 'auto');
    mockFindMany.mockResolvedValue([]);
    mockCount.mockResolvedValue(0);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('may name a Demo Campaign while no real Campaign is Active', async () => {
    mockRealActive.mockResolvedValue(null);

    await GET(createRequest('http://localhost:3000/api/prayers'));

    const { where } = mockFindMany.mock.calls[0][0] as { where: Record<string, unknown> };
    expect(where).toEqual({ ...PUBLIC_PRAYER, campaign: FEED_CAMPAIGN });
    expect(mockCount).toHaveBeenCalledWith({ where: { ...PUBLIC_PRAYER, campaign: FEED_CAMPAIGN } });
  });

  it('names none once a real Campaign is Active', async () => {
    mockRealActive.mockResolvedValue({ id: 'campaign-real' } as never);

    await GET(createRequest('http://localhost:3000/api/prayers'));

    const { where } = mockFindMany.mock.calls[0][0] as { where: Record<string, unknown> };
    expect(where).toEqual({ ...PUBLIC_PRAYER, campaign: { ...FEED_CAMPAIGN, isDemo: false } });
    expect(mockCount).toHaveBeenCalledWith({ where: { ...PUBLIC_PRAYER, campaign: { ...FEED_CAMPAIGN, isDemo: false } } });
  });

  it('answers about the one Campaign asked for by slug without asking whether a real one is Active', async () => {
    await GET(createRequest('http://localhost:3000/api/prayers?campaignSlug=bantu-anak'));

    const { where } = mockFindMany.mock.calls[0][0] as { where: Record<string, unknown> };
    expect(where).toEqual({ ...PUBLIC_PRAYER, campaign: { slug: 'bantu-anak' } });
    expect(mockRealActive).not.toHaveBeenCalled();
  });
});

describe('GET /api/prayers leaves out moderated Prayers (PKS 3.7c)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindMany.mockResolvedValue([] as never);
    mockCount.mockResolvedValue(0);
  });

  it.each([
    ['one Campaign', 'http://localhost:3000/api/prayers?campaignSlug=bantu-anak'],
    ['the whole platform', 'http://localhost:3000/api/prayers'],
  ])('lists no hidden or deleted Prayer for %s, and counts without them', async (_label, url) => {
    mockRealActive.mockResolvedValue({ id: 'real' } as never);
    await GET(createRequest(url));

    const findWhere = mockFindMany.mock.calls[0][0]!.where;
    const countWhere = mockCount.mock.calls[0][0]!.where;
    for (const where of [findWhere, countWhere]) {
      expect(where).toMatchObject({ hidden: false, deletedAt: null });
    }
  });
});
