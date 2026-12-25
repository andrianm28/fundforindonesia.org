import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { isValidElement, type ReactNode } from 'react';
import { TEST_DATABASE_URL, setUpPublicWorld, type CampaignSeed } from '../../../../tests/support/public-world';

/**
 * A Category page lists the effectively Active Campaigns in its Category
 * (CONTEXT.md, Campaign Status), and follows the same Demo Campaign decision
 * as every public list (CONTEXT.md, Demo Campaign; rilis-1 91). It runs
 * against a real Postgres, so the test reads which Campaigns the
 * page hands to its grid, not how the query is built.
 */

const holder = vi.hoisted(() => ({ db: null as never }));
vi.mock('@/db', () => ({ get db() { return holder.db; } }));

import CategoryPage from './page';
import { CampaignGrid } from '@/components/campaign/CampaignGrid';

const world = setUpPublicWorld('explore', holder);
const describeDb = describe.skipIf(!TEST_DATABASE_URL);

const CATEGORIES = [{ slug: 'kesehatan', name: 'Kesehatan' }];
const NOW = new Date('2026-09-25T12:00:00Z');
const YESTERDAY = new Date('2026-09-24T12:00:00Z');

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

async function listedSlugs(): Promise<string[]> {
  const page = await CategoryPage({ params: Promise.resolve({ category: 'kesehatan' }) });
  return campaignsPassedTo(page, CampaignGrid)[0];
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describeDb('a Category page', () => {
  it('lists only the effectively Active Campaigns of its Category, and no Demo Campaign', async () => {
    await world.seed({
      categories: CATEGORIES,
      campaigns: [
        campaign('active'),
        campaign('expired-unrecorded', { deadline: YESTERDAY }),
        campaign('suspended', { lifecycleStatus: 'SUSPENDED' }),
        campaign('draft', { lifecycleStatus: 'DRAFT' }),
        campaign('other-category', { category: 'pendidikan' }),
        campaign('demo', { isDemo: true }),
      ],
    });

    expect(await listedSlugs()).toEqual(['active']);
  });
});

describeDb('a Category page with SHOW_DEMO_CAMPAIGNS=auto (rilis-1 91)', () => {
  beforeEach(async () => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', 'auto');
  });

  it('lists a Demo Campaign while no real Campaign is Active', async () => {
    await world.seed({
      categories: CATEGORIES, campaigns: [campaign('demo', { isDemo: true }), campaign('draft', { lifecycleStatus: 'DRAFT' })] });

    expect(await listedSlugs()).toEqual(['demo']);
  });

  it('lists none once a real Campaign is Active, in this Category or any other', async () => {
    await world.seed({
      categories: CATEGORIES,
      campaigns: [campaign('demo', { isDemo: true }), campaign('real-elsewhere', { category: 'pendidikan' })],
    });

    expect(await listedSlugs()).toEqual([]);
  });
});
