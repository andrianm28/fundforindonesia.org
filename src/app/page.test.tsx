import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { isValidElement, type ReactNode } from 'react';
import { TEST_DATABASE_URL, setUpPublicWorld, type CampaignSeed, type WorldSeed } from '../../tests/support/public-world';

/**
 * The home page's lists (the Urgent rail, "Yang Baru", "Pilihan Kami") show
 * only effectively Active Campaigns (CONTEXT.md, Campaign Status). The page
 * runs against a real Postgres and the test reads which Campaigns
 * it hands to each section.
 */

const holder = vi.hoisted(() => ({ db: null as never }));
vi.mock('@/db', () => ({ get db() { return holder.db; } }));

import HomePage from './page';
import { UrgentCampaigns } from '@/components/home/UrgentCampaigns';
import { CampaignGrid } from '@/components/campaign/CampaignGrid';
import { CategoryFeatured } from '@/components/home/CategoryFeatured';
import { HeroBanner } from '@/components/home/HeroBanner';
import { TrustPoints } from '@/components/home/TrustPoints';
import { PrayerWall } from '@/components/home/PrayerWall';
import { PrayerHighlights } from '@/components/home/PrayerHighlights';

const world = setUpPublicWorld('home', holder);
const describeDb = describe.skipIf(!TEST_DATABASE_URL);

const NOW = new Date('2026-09-25T12:00:00Z');
const YESTERDAY = new Date('2026-09-24T12:00:00Z');
const TOMORROW = new Date('2026-09-26T12:00:00Z');

function campaign(slug: string, overrides: Partial<CampaignSeed> = {}): CampaignSeed {
  return { slug, ...overrides };
}

/** The `campaigns` prop of every element of the given component type in the tree. */
function campaignsPassedTo(node: ReactNode, type: unknown): string[][] {
  if (Array.isArray(node)) return node.flatMap((child) => campaignsPassedTo(child, type));
  if (!isValidElement(node)) return [];
  const props = node.props as { campaigns?: Array<{ slug: string }>; children?: ReactNode };
  const here = node.type === type && props.campaigns ? [props.campaigns.map((c) => c.slug).sort()] : [];
  return [...here, ...campaignsPassedTo(props.children, type)];
}

function elementsOf<P>(node: ReactNode, type: unknown): P[] {
  if (Array.isArray(node)) return node.flatMap((child) => elementsOf<P>(child, type));
  if (!isValidElement(node)) return [];
  const props = node.props as { children?: ReactNode };
  return [...(node.type === type ? [node.props as P] : []), ...elementsOf<P>(props.children, type)];
}

/** The Campaigns the Prayer Wall names, sorted. */
function campaignsOnPrayerWall(page: ReactNode): string[] {
  const [wall] = elementsOf<{ initialPrayers: Array<{ campaign: { slug: string } }> }>(page, PrayerWall);
  return wall.initialPrayers.map((prayer) => prayer.campaign.slug).sort();
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  await world.seed({
    campaigns: [
      campaign('urgent-active', { isUrgent: true, deadline: TOMORROW }),
      // Stored ACTIVE and urgent, but its deadline passed yesterday.
      campaign('urgent-expired-unrecorded', { isUrgent: true, deadline: YESTERDAY }),
      campaign('urgent-suspended', { isUrgent: true, lifecycleStatus: 'SUSPENDED' }),
      campaign('urgent-cancelled', { isUrgent: true, lifecycleStatus: 'CANCELLED' }),
      campaign('active'),
      campaign('submitted', { lifecycleStatus: 'SUBMITTED' }),
      campaign('draft', { lifecycleStatus: 'DRAFT' }),
      campaign('urgent-draft', { isUrgent: true, lifecycleStatus: 'DRAFT' }),
    ],
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describeDb('home page message', () => {
  it('opens with the main message and the trust elements (PRD section 1)', async () => {
    const page = await HomePage();
    const [hero] = elementsOf<{ slides: Array<{ headline: string; cta: { href: string } }> }>(page, HeroBanner);
    expect(hero.slides[0]).toMatchObject({
      headline: 'Connecting Generosity with Real Impact in Indonesia.',
      cta: { href: '/explore/all' },
    });
    expect(elementsOf(page, TrustPoints)).toHaveLength(1);
  });
});

describeDb('home page Campaign lists', () => {
  it('the Urgent rail drops a Campaign once it is effectively Expired, and never shows Suspended or Cancelled ones', async () => {
    const page = await HomePage();
    expect(campaignsPassedTo(page, UrgentCampaigns)).toEqual([['urgent-active']]);
  });

  it('"Yang Baru" and "Pilihan Kami" show only effectively Active Campaigns', async () => {
    const page = await HomePage();
    expect(campaignsPassedTo(page, CampaignGrid)).toEqual([
      ['active', 'urgent-active'],
      ['active', 'urgent-active'],
    ]);
  });

  it('writes nothing while rendering', async () => {
    const queries = await world.queriesOf(() => HomePage());
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.filter((text) => !/^select/i.test(text))).toEqual([]);
  });
});

describeDb('the home page and a Demo Campaign', () => {
  // Whatever section a visitor lands on first, fiction is not in it
  // (CONTEXT.md, Demo Campaign; prd-compliance 26).
  beforeEach(async () => {
    await world.seed({
      campaigns: [
        campaign('active', { isUrgent: true }),
        campaign('demo-newest', { isDemo: true }),
        campaign('demo-urgent', { isDemo: true, isUrgent: true, deadline: TOMORROW }),
        campaign('demo-biggest', { isDemo: true, targetAmount: 900_000_000 }),
      ],
      prayers: [
        { id: 'on-real', campaignId: 'active' },
        { id: 'on-demo', campaignId: 'demo-newest' },
        { id: 'hidden', campaignId: 'active', hidden: true },
        { id: 'deleted', campaignId: 'active', deletedAt: YESTERDAY },
      ],
    });
  });

  it('shows no Demo Campaign in the Urgent rail, in "Yang Baru" or in "Pilihan Kami"', async () => {
    const page = await HomePage();
    expect(campaignsPassedTo(page, UrgentCampaigns)).toEqual([['active']]);
    expect(campaignsPassedTo(page, CampaignGrid)).toEqual([['active'], ['active']]);
  });

  it('names no Demo Campaign in the Prayer Wall, which links to the Campaign it names', async () => {
    // One Prayer: the hidden and the deleted one are left out as well.
    expect(campaignsOnPrayerWall(await HomePage())).toEqual(['active']);
  });

  it('shows on the Prayer Wall only a settled, real Donation\'s Prayer, on a Campaign the public may be sent to', async () => {
    await world.seed({
      campaigns: [
        campaign('active'),
        campaign('expired', { lifecycleStatus: 'EXPIRED' }),
        campaign('completed', { lifecycleStatus: 'COMPLETED' }),
        campaign('suspended', { lifecycleStatus: 'SUSPENDED' }),
        campaign('cancelled', { lifecycleStatus: 'CANCELLED' }),
        campaign('zakat', { kind: 'ZAKAT' }),
        campaign('unpaid'),
        campaign('sandbox'),
      ],
      prayers: ['active', 'expired', 'completed', 'suspended', 'cancelled', 'zakat', 'unpaid', 'sandbox'].map((slug) => ({
        id: `on-${slug}`,
        campaignId: slug,
        paymentStatus: slug === 'unpaid' ? 'pending' : 'confirmed',
        sandbox: slug === 'sandbox',
      })),
    });
    expect(campaignsOnPrayerWall(await HomePage())).toEqual(['active', 'completed', 'expired']);
  });
});

describeDb('the home page with SHOW_DEMO_CAMPAIGNS on (prd-compliance 56)', () => {
  beforeEach(async () => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', 'true');
    await world.seed({
      campaigns: [
        campaign('active', { isUrgent: true }),
        campaign('demo-urgent', { isDemo: true, isUrgent: true, deadline: TOMORROW }),
      ],
      prayers: [{ id: 'on-demo', campaignId: 'demo-urgent' }],
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('shows a Demo Campaign in the Urgent rail, and the Prayer Wall no longer leaves its Campaign out', async () => {
    const page = await HomePage();
    expect(campaignsPassedTo(page, UrgentCampaigns)[0].sort()).toEqual(['active', 'demo-urgent']);

    expect(campaignsOnPrayerWall(page)).toEqual(['demo-urgent']);
  });
});

/**
 * SHOW_DEMO_CAMPAIGNS=auto (rilis-1 91): the page keeps the Demo Campaigns
 * until the first real Campaign is Active, in the lists and in the Prayer
 * Wall alike, and drops them from both together.
 */
describeDb('the home page with SHOW_DEMO_CAMPAIGNS=auto (rilis-1 91)', () => {
  beforeEach(async () => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', 'auto');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('shows a Demo Campaign in the Urgent rail, and lets the Prayer Wall name its Campaign, while no real Campaign is Active', async () => {
    await world.seed({
      campaigns: [
        campaign('demo-urgent', { isDemo: true, isUrgent: true, deadline: TOMORROW }),
        campaign('real-draft', { lifecycleStatus: 'DRAFT' }),
      ],
      prayers: [{ id: 'on-demo', campaignId: 'demo-urgent' }],
    });

    const page = await HomePage();

    expect(campaignsPassedTo(page, UrgentCampaigns)).toEqual([['demo-urgent']]);
    expect(campaignsPassedTo(page, CampaignGrid)).toEqual([['demo-urgent'], ['demo-urgent']]);
    expect(campaignsOnPrayerWall(page)).toEqual(['demo-urgent']);
  });

  it('shows no Demo Campaign in any list, and the Prayer Wall names none, once a real Campaign is Active', async () => {
    await world.seed({
      campaigns: [
        campaign('real', { isUrgent: true }),
        campaign('demo-urgent', { isDemo: true, isUrgent: true, deadline: TOMORROW }),
        campaign('demo-newest', { isDemo: true }),
      ],
      prayers: [
        { id: 'on-real', campaignId: 'real' },
        { id: 'on-demo', campaignId: 'demo-urgent' },
      ],
    });

    const page = await HomePage();

    expect(campaignsPassedTo(page, UrgentCampaigns)).toEqual([['real']]);
    expect(campaignsPassedTo(page, CampaignGrid)).toEqual([['real'], ['real']]);
    expect(campaignsOnPrayerWall(page)).toEqual(['real']);
  });

  it('decides once for the whole page, with one bounded read of the Campaigns', async () => {
    await world.seed({ campaigns: [campaign('real'), campaign('demo', { isDemo: true })] });

    const queries = await world.queriesOf(() => HomePage());

    // The decision is the only read that asks for one Campaign's id alone.
    expect(queries.filter((text) => /^select "id" from "Campaign" .* limit \$\d+$/i.test(text))).toHaveLength(1);
  });
});

/** The slugs a component of `type` was handed, in order (not sorted, unlike campaignsPassedTo). */
function orderedCampaignsPassedTo(node: ReactNode, type: unknown, variant?: string): string[][] {
  if (Array.isArray(node)) return node.flatMap((child) => orderedCampaignsPassedTo(child, type, variant));
  if (!isValidElement(node)) return [];
  const props = node.props as { campaigns?: Array<{ slug: string }>; variant?: string; children?: ReactNode };
  const here =
    node.type === type && props.campaigns && (!variant || props.variant === variant)
      ? [props.campaigns.map((c) => c.slug)]
      : [];
  return [...here, ...orderedCampaignsPassedTo(props.children, type, variant)];
}


describeDb('the home page uses the Admin curation (PKS pemenuhan 15)', () => {
  // Counted amounts that rank a, b, c; the draft and the expired one would lead if they were listed.
  const seedCurated = (features: WorldSeed['features'] = []) =>
    world.seed({
      campaigns: [
        campaign('a', { collectedAmount: 300 }),
        campaign('b', { collectedAmount: 200 }),
        campaign('c', { collectedAmount: 100 }),
        campaign('draft', { lifecycleStatus: 'DRAFT', collectedAmount: 900 }),
        campaign('expired', { deadline: YESTERDAY, collectedAmount: 800 }),
      ],
      features,
    });

  it('"Pilihan Kami" shows the marked Campaigns in the Admin order, not in the automatic order', async () => {
    await seedCurated([
      { kind: 'PILIHAN', campaignId: 'c', position: 0 },
      { kind: 'PILIHAN', campaignId: 'a', position: 1 },
    ]);

    const page = await HomePage();

    expect(orderedCampaignsPassedTo(page, CampaignGrid, 'standard')).toEqual([['c', 'a']]);
  });

  it('a marked Campaign that is not publicly visible (draft, expired) never appears, marked or not', async () => {
    await seedCurated([
      { kind: 'PILIHAN', campaignId: 'draft', position: 0 },
      { kind: 'PILIHAN', campaignId: 'expired', position: 1 },
      { kind: 'PILIHAN', campaignId: 'b', position: 2 },
    ]);

    const page = await HomePage();

    expect(orderedCampaignsPassedTo(page, CampaignGrid, 'standard')).toEqual([['b']]);
  });

  it('falls back to the automatic order when nothing is marked, or nothing marked is visible', async () => {
    await seedCurated();
    const automatic = orderedCampaignsPassedTo(await HomePage(), CampaignGrid, 'standard');
    expect(automatic).toEqual([['a', 'b', 'c']]);

    await seedCurated([{ kind: 'PILIHAN', campaignId: 'draft', position: 0 }]);
    expect(orderedCampaignsPassedTo(await HomePage(), CampaignGrid, 'standard')).toEqual(automatic);
  });

  it('"Unggulan kategori" shows each Category its own marked, visible Campaigns, in order, and no section for a Category with none', async () => {
    await world.seed({
      campaigns: [
        campaign('m1', { category: 'masjid' }),
        campaign('m2', { category: 'masjid' }),
        campaign('s1', { category: 'sekolah' }),
        campaign('s-draft', { category: 'sekolah', lifecycleStatus: 'DRAFT' }),
        campaign('k1', { category: 'kesehatan' }),
      ],
      categories: [
        { slug: 'masjid', name: 'Masjid', order: 1 },
        { slug: 'sekolah', name: 'Sekolah', order: 2 },
        { slug: 'kesehatan', name: 'Kesehatan', order: 3 },
      ],
      features: [
        { kind: 'UNGGULAN_KATEGORI', campaignId: 'm2', position: 0 },
        { kind: 'UNGGULAN_KATEGORI', campaignId: 'm1', position: 1 },
        { kind: 'UNGGULAN_KATEGORI', campaignId: 's-draft', position: 2 },
      ],
    });

    const page = await HomePage();

    const [props] = elementsOf<{ groups: Array<{ slug: string; campaigns: Array<{ slug: string }> }> }>(page, CategoryFeatured);
    expect(props.groups.map((g) => [g.slug, g.campaigns.map((c) => c.slug)])).toEqual([['masjid', ['m2', 'm1']]]);
  });

  it('shows no "Unggulan kategori" at all when nothing is marked', async () => {
    await seedCurated();
    expect(elementsOf(await HomePage(), CategoryFeatured)).toEqual([]);
  });

  it('"Sorotan doa" shows the marked Prayers in order, read through the public Prayer rule and the Demo filter', async () => {
    await world.seed({
      users: [{ id: 'budi', name: 'Budi', avatar: '/budi.jpg' }],
      campaigns: [campaign('a'), campaign('demo', { isDemo: true }), campaign('suspended', { lifecycleStatus: 'SUSPENDED' })],
      prayers: [
        { id: 'p1', campaignId: 'a', userId: 'budi', isAnonymous: true },
        { id: 'p2', campaignId: 'a', userId: 'budi' },
        { id: 'guest', campaignId: 'a' },
        { id: 'hidden', campaignId: 'a', hidden: true },
        { id: 'deleted', campaignId: 'a', deletedAt: YESTERDAY },
        { id: 'on-demo', campaignId: 'demo' },
        { id: 'unpaid', campaignId: 'a', paymentStatus: 'pending' },
        { id: 'sandbox', campaignId: 'a', sandbox: true },
        { id: 'on-suspended', campaignId: 'suspended' },
        { id: 'unmarked', campaignId: 'a' },
      ],
      highlights: ['hidden', 'p2', 'deleted', 'unpaid', 'p1', 'sandbox', 'on-demo', 'on-suspended', 'guest'].map((prayerId, position) => ({ prayerId, position })),
    });

    const [props] = elementsOf<{ prayers: Array<{ id: string; user: unknown }> }>(await HomePage(), PrayerHighlights);

    expect(props.prayers.map((p) => [p.id, p.user])).toEqual([
      ['p2', { id: 'budi', name: 'Budi', avatar: '/budi.jpg' }],
      // An anonymous Donor's name never leaves the server; a guest has none.
      ['p1', null],
      ['guest', null],
    ]);
  });
});
