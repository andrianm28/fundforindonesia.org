import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TEST_DATABASE_URL, setUpPublicWorld, type CampaignSeed } from '../../tests/support/public-world';

/**
 * The sitemap lists Active Campaigns and ended (Expired, Completed) ones, so
 * an ended Campaign's transparency page stays findable; Suspended, Cancelled
 * and not-yet-approved Campaigns are listed nowhere (CONTEXT.md, Campaign
 * Status).
 */

const holder = vi.hoisted(() => ({ db: null as never }));
vi.mock('@/db', () => ({ get db() { return holder.db; } }));

import sitemap from './sitemap';

const world = setUpPublicWorld('sitemap', holder);
const describeDb = describe.skipIf(!TEST_DATABASE_URL);

const NOW = new Date('2026-09-25T12:00:00Z');
const YESTERDAY = new Date('2026-09-24T12:00:00Z');

function campaign(slug: string, overrides: Partial<CampaignSeed> = {}): CampaignSeed {
  return { slug, ...overrides };
}

async function campaignSlugsInSitemap(): Promise<string[]> {
  const entries = await sitemap();
  return entries
    .map((entry) => /\/campaign\/([^/]+)$/.exec(entry.url)?.[1])
    .filter((slug): slug is string => slug !== undefined)
    .sort();
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  await world.seed({
    organisations: [{ id: 'org-1' }, { id: 'org-2' }],
    campaigns: [
      campaign('active'),
      // Stored ACTIVE with a past deadline: effectively Expired.
      campaign('expired-unrecorded', { deadline: YESTERDAY }),
      campaign('expired', { lifecycleStatus: 'EXPIRED', deadline: YESTERDAY }),
      campaign('completed', { lifecycleStatus: 'COMPLETED' }),
      campaign('suspended', { lifecycleStatus: 'SUSPENDED' }),
      campaign('cancelled', { lifecycleStatus: 'CANCELLED' }),
      campaign('submitted', { lifecycleStatus: 'SUBMITTED' }),
      campaign('rejected', { lifecycleStatus: 'REJECTED' }),
      campaign('draft', { lifecycleStatus: 'DRAFT' }),
      // Fiction is listed nowhere, so a crawler is never sent to one
      // (CONTEXT.md, Demo Campaign; prd-compliance 26).
      campaign('demo-active', { isDemo: true }),
      campaign('demo-expired', { isDemo: true, lifecycleStatus: 'EXPIRED', deadline: YESTERDAY }),
      campaign('demo-completed', { isDemo: true, lifecycleStatus: 'COMPLETED' }),
    ],
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describeDb('sitemap Campaign pages', () => {
  it('includes Active, Expired and Completed Campaigns and excludes Suspended, Cancelled and unapproved ones', async () => {
    expect(await campaignSlugsInSitemap()).toEqual(['active', 'completed', 'expired', 'expired-unrecorded']);
  });

  it('sends a crawler to no Demo Campaign page, in any status', async () => {
    const slugs = await campaignSlugsInSitemap();
    expect(slugs.filter((slug) => slug.startsWith('demo-'))).toEqual([]);
  });
});

describeDb('sitemap support pages', () => {
  it('lists Stories and Mitra', async () => {
    const urls = (await sitemap()).map((entry) => entry.url);
    expect(urls).toContain('https://fundforindonesia.org/stories');
    expect(urls).toContain('https://fundforindonesia.org/mitra');
  });
});

describeDb('sitemap organisation profiles', () => {
  it('lists every Partner Organisation profile page (PKS Pasal 12(5))', async () => {
    const urls = (await sitemap()).map((entry) => entry.url);
    expect(urls).toContain('https://fundforindonesia.org/lembaga/org-1');
    expect(urls).toContain('https://fundforindonesia.org/lembaga/org-2');
  });
});

describeDb('the sitemap links the canonical public site', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('falls back to https://fundforindonesia.org when NEXT_PUBLIC_BASE_URL is unset', async () => {
    vi.stubEnv('NEXT_PUBLIC_BASE_URL', '');

    const urls = (await sitemap()).map((entry) => entry.url);

    expect(urls).toContain('https://fundforindonesia.org');
    expect(urls).toContain('https://fundforindonesia.org/campaign/active');
    expect(urls.every((url) => new URL(url).origin === 'https://fundforindonesia.org')).toBe(true);
  });

  it('uses NEXT_PUBLIC_BASE_URL, without its trailing slash', async () => {
    vi.stubEnv('NEXT_PUBLIC_BASE_URL', 'https://staging.example.test/');

    const urls = (await sitemap()).map((entry) => entry.url);

    expect(urls).toContain('https://staging.example.test');
    expect(urls).not.toContain('https://staging.example.test/zakat');
  });
});

describeDb('the zakat module in the sitemap (ADR 0028)', () => {
  const zakatCampaign = () => campaign('zakat-yayasan', { kind: 'ZAKAT' });

  it('lists neither /zakat nor a zakat Campaign while the module is off (the default)', async () => {
    await world.seed({ zakatOn: false, campaigns: [zakatCampaign(), campaign('banjir')] });

    const urls = (await sitemap()).map((entry) => new URL(entry.url).pathname);

    expect(urls).not.toContain('/zakat');
    expect(urls).not.toContain('/campaign/zakat-yayasan');
    expect(urls).toContain('/campaign/banjir');
  });

  it('lists /zakat and its Campaigns once an Admin switched the module on', async () => {
    await world.seed({ zakatOn: true, campaigns: [zakatCampaign()] });

    const urls = (await sitemap()).map((entry) => new URL(entry.url).pathname);

    expect(urls).toContain('/zakat');
    expect(urls).toContain('/campaign/zakat-yayasan');
  });
});

describeDb('the sitemap lists the module landings', () => {
  it('includes the CSR portfolio, the CSR, Wakaf and Hibah landings', async () => {
    await world.seed({ campaigns: [] });
    const urls = (await sitemap()).map((entry) => new URL(entry.url).pathname);

    expect(urls).toEqual(expect.arrayContaining(['/program', '/kolaborasi-csr', '/wakaf', '/hibah']));
  });
});
