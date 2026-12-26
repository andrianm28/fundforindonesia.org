import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import type { Database } from '@/db';
import { campaignUpdate } from '@/db/schema';
import { TEST_DATABASE_URL, setUpPublicWorld } from '../../tests/support/public-world';
import { listStories, STORIES_PER_PAGE } from './stories';

/**
 * The Stories feed (PRD section 3): Campaign Updates of public Campaigns,
 * newest first. A Demo Campaign's update is fiction and is never a story.
 */

const NOW = new Date('2026-12-26T00:00:00Z');
const holder = { db: null as unknown as Database };
const world = setUpPublicWorld('stories', holder);

const update = (campaignId: string, title: string, day = 1, images: string[] | null = []) => ({
  campaignId,
  title,
  content: `isi ${title}`,
  images,
  createdAt: new Date(Date.UTC(2026, 10, day)),
});

describe.skipIf(!TEST_DATABASE_URL)('listStories', () => {
  beforeEach(async () => {
    await world.seed({
      campaigns: [
        { slug: 'aktif', title: 'Sumur Desa' },
        { slug: 'selesai', lifecycleStatus: 'COMPLETED' },
        { slug: 'ditangguhkan', lifecycleStatus: 'SUSPENDED' },
        { slug: 'dibatalkan', lifecycleStatus: 'CANCELLED' },
        { slug: 'draf', lifecycleStatus: 'DRAFT' },
        { slug: 'demo', isDemo: true },
        { slug: 'zakat', kind: 'ZAKAT' },
      ],
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('lists the updates of public Campaigns, newest first, with the Campaign they belong to', async () => {
    await holder.db.insert(campaignUpdate).values([update('aktif', 'lama', 1), update('selesai', 'baru', 5)]);

    const { stories, totalPages } = await listStories(holder.db, { page: 1, now: NOW });

    expect(stories.map((s) => s.title)).toEqual(['baru', 'lama']);
    expect(stories[1]).toMatchObject({ content: 'isi lama', campaign: { slug: 'aktif', title: 'Sumur Desa' } });
    expect(totalPages).toBe(1);
  });

  it('leaves out Campaigns the public cannot see, and zakat while the module is off', async () => {
    await holder.db
      .insert(campaignUpdate)
      .values(['aktif', 'ditangguhkan', 'dibatalkan', 'draf', 'zakat'].map((slug) => update(slug, slug)));

    const { stories } = await listStories(holder.db, { page: 1, now: NOW });

    expect(stories.map((s) => s.title)).toEqual(['aktif']);
  });

  it('never tells a Demo Campaign story, even while the catalogue shows Demo Campaigns', async () => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', 'true');
    await holder.db.insert(campaignUpdate).values([update('demo', 'fiksi')]);

    expect((await listStories(holder.db, { page: 1, now: NOW })).stories).toEqual([]);
  });

  it('keeps only image addresses that are safe to show', async () => {
    await holder.db
      .insert(campaignUpdate)
      .values([update('aktif', 'foto', 2, ['javascript:alert(1)', '/uploads/a.jpg']), update('aktif', 'tanpa', 1, null)]);

    const { stories } = await listStories(holder.db, { page: 1, now: NOW });

    expect(stories.map((s) => s.images)).toEqual([['/uploads/a.jpg'], []]);
  });

  it('splits the feed into pages without repeating or losing a story', async () => {
    // All at one instant, so only the tie-break keeps the order stable.
    await holder.db
      .insert(campaignUpdate)
      .values(Array.from({ length: STORIES_PER_PAGE + 1 }, (_, i) => update('aktif', `kabar ${i}`)));

    const first = await listStories(holder.db, { page: 1, now: NOW });
    const second = await listStories(holder.db, { page: 2, now: NOW });

    expect(first.totalPages).toBe(2);
    expect(first.stories).toHaveLength(STORIES_PER_PAGE);
    expect(second.stories).toHaveLength(1);
    expect(new Set([...first.stories, ...second.stories].map((s) => s.id)).size).toBe(STORIES_PER_PAGE + 1);
  });
});
