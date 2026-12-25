// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import type { Database } from '@/db';
import { campaign, shortLink, user } from '@/db/schema';
import { sealUserEmail } from '@/lib/contact-fields';
import { blockedStatements } from '../../tests/support/lock-wait';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';

/**
 * Short links (ticket E1/02, PRD FFI-06): `/s/<code>` on the apex domain
 * stands in for a long shared Campaign link and carries the same Traffic
 * Source the long link would, so the Donation it produces records it. The
 * database half runs on a real Postgres: "one code per channel" is the unique
 * indexes' rule, not this module's.
 */

const state = vi.hoisted(() => ({ db: null as unknown as Database }));
vi.mock('@/db', () => ({
  get db() {
    return state.db;
  },
}));

import {
  SHARE_CHANNELS,
  ensureShareLinks,
  followShortLink,
  generateShortCode,
  isWellFormedShortCode,
  shortLinkPath,
} from './short-links';

const NOW = new Date('2026-10-30T00:00:00Z');

describe('generateShortCode', () => {
  it('makes well-formed codes that differ from call to call', () => {
    const codes = new Set(Array.from({ length: 50 }, () => generateShortCode()));
    expect(codes.size).toBe(50);
    for (const code of codes) expect(isWellFormedShortCode(code)).toBe(true);
  });

  it('never uses look-alike characters a reader could mistype', () => {
    for (let i = 0; i < 200; i++) expect(generateShortCode()).not.toMatch(/[0O1lI]/);
  });
});

describe('isWellFormedShortCode', () => {
  it.each(['', 'abc', 'a/b', '../x', 'x'.repeat(40), 'abc def', 'abcO0123'])('refuses %j', (code) => {
    expect(isWellFormedShortCode(code)).toBe(false);
  });
});

describe('shortLinkPath', () => {
  it('is the apex-domain prefix the owner chose', () => {
    expect(shortLinkPath('Abc23xyz')).toBe('/s/Abc23xyz');
  });
});

describe.skipIf(!TEST_DATABASE_URL)('short links -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[short links] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('short_links');
    await world.db.insert(user).values({ id: 'creator-1', name: 'Siti', ...sealUserEmail('siti@example.test') });
    await world.db.insert(campaign).values({
      id: 'campaign-1', slug: 'bantu korban', title: 't', description: 'd', story: 's', coverImage: '/c.jpg',
      targetAmount: 1_000_000, category: 'bencana', creatorId: 'creator-1',
    });
  }, 120_000);

  afterAll(async () => {
    await world?.drop();
  }, 60_000);

  beforeEach(async () => {
    state.db = world.db;
    await world.db.execute(sql`TRUNCATE "ShortLink"`);
    await world.db.update(campaign).set({ lifecycleStatus: 'ACTIVE', deadline: null });
  });

  const rows = () => world.db.select().from(shortLink);

  /** `db` with one of its methods replaced, to fail or to be watched. */
  function dbWith(method: 'select' | 'insert' | 'update', replacement: () => never) {
    return Object.assign(Object.create(world.db) as Database, { [method]: replacement });
  }

  /** One link per channel but `copy`. */
  const allButCopy = () =>
    world.db.insert(shortLink).values(
      SHARE_CHANNELS.filter((s) => s !== 'copy').map((source) => ({ campaignId: 'campaign-1', source, code: `${source}xyz` })),
    );

  describe('ensureShareLinks', () => {
    it('creates one link per share channel the first time and returns every code', async () => {
      const before = Date.now();

      const links = await ensureShareLinks('campaign-1');

      expect(Object.keys(links).sort()).toEqual([...SHARE_CHANNELS].sort());
      const stored = await rows();
      expect(stored).toHaveLength(SHARE_CHANNELS.length);
      for (const channel of SHARE_CHANNELS) {
        const row = stored.find((r) => r.source === channel)!;
        expect(row).toMatchObject({ campaignId: 'campaign-1', code: links[channel], clickCount: 0 });
        expect(row.id).toMatch(/^c[0-9a-z]{24}$/);
        expect(Math.abs(row.createdAt.getTime() - before)).toBeLessThan(60_000);
      }
    });

    it('reuses the links that already exist, so a shared code stays stable', async () => {
      await world.db.insert(shortLink).values(
        SHARE_CHANNELS.map((source, i) => ({ campaignId: 'campaign-1', source, code: `Code${i}abc` })),
      );

      const links = await ensureShareLinks('campaign-1');

      expect(await rows()).toHaveLength(SHARE_CHANNELS.length);
      expect(links.whatsapp).toBe('Code0abc');
    });

    it('tries a fresh code when a random one is already taken', async () => {
      await allButCopy();
      let inserts = 0;
      // The first code the module rolls is taken by the time it is written.
      state.db = Object.assign(Object.create(world.db) as Database, {
        insert: (table: typeof shortLink) => ({
          values: async (values: typeof shortLink.$inferInsert) => {
            if (++inserts === 1) {
              await world.db.insert(campaign).values({
                id: 'other', slug: 'other', title: 't', description: 'd', story: 's', coverImage: '/c.jpg',
                targetAmount: 1, category: 'bencana', creatorId: 'creator-1',
              });
              await world.db.insert(shortLink).values({ campaignId: 'other', source: 'copy', code: values.code });
            }
            await world.db.insert(table).values(values);
          },
        }),
      });

      const links = await ensureShareLinks('campaign-1');

      expect(inserts).toBe(2);
      expect(isWellFormedShortCode(links.copy)).toBe(true);
      const mine = (await rows()).filter((r) => r.campaignId === 'campaign-1' && r.source === 'copy');
      expect(mine.map((r) => r.code)).toEqual([links.copy]);
    });

    it('takes the winner when a concurrent share created the same channel first', async () => {
      await allButCopy();
      const rival = await world.pool.connect();
      try {
        // Uncommitted, so the module's read misses it and its insert waits on the unique index.
        await rival.query('BEGIN');
        await rival.query(
          `INSERT INTO "ShortLink" (id, code, "campaignId", source) VALUES ('rival', 'Winner23', 'campaign-1', 'copy')`,
        );
        const running = ensureShareLinks('campaign-1');
        expect(await blockedStatements(world.pool, 1, running)).toHaveLength(1);
        await rival.query('COMMIT');

        expect((await running).copy).toBe('Winner23');
      } finally {
        await rival.query('ROLLBACK');
        rival.release();
      }
    });

    it('rethrows anything that is not a unique violation', async () => {
      state.db = dbWith('insert', () => {
        throw new Error('db down');
      });

      await expect(ensureShareLinks('campaign-1')).rejects.toThrow('db down');
    });
  });

  describe('followShortLink', () => {
    const seed = () =>
      world.db.insert(shortLink).values({ id: 'link-1', campaignId: 'campaign-1', source: 'whatsapp', code: 'Abc23xyz' });
    const clicks = async () => (await rows())[0]!.clickCount;

    it('answers the Campaign page with the link source as src, and counts the visit', async () => {
      await seed();

      const target = await followShortLink('Abc23xyz', NOW);

      expect(target).toBe('/campaign/bantu%20korban?src=whatsapp');
      expect(await clicks()).toBe(1);
    });

    it('counts every one of concurrent visits', async () => {
      await seed();

      await Promise.all(Array.from({ length: 10 }, () => followShortLink('Abc23xyz', NOW)));

      expect(await clicks()).toBe(10);
    });

    it('answers null for an unknown code', async () => {
      await seed();

      expect(await followShortLink('Zzz23xyz', NOW)).toBeNull();
      expect(await clicks()).toBe(0);
    });

    it('never reaches the database for a malformed code', async () => {
      const select = vi.fn();
      state.db = Object.assign(Object.create(world.db) as Database, { select });

      expect(await followShortLink('../admin', NOW)).toBeNull();
      expect(select).not.toHaveBeenCalled();
    });

    it('answers null for a Campaign that is no longer public, without saying it exists', async () => {
      await seed();
      await world.db.update(campaign).set({ lifecycleStatus: 'DRAFT' }).where(eq(campaign.id, 'campaign-1'));

      expect(await followShortLink('Abc23xyz', NOW)).toBeNull();
      expect(await clicks()).toBe(0);
    });

    it('still redirects an Expired Campaign, whose page stays public', async () => {
      await seed();
      await world.db.update(campaign).set({ deadline: new Date('2026-01-01T00:00:00Z') });

      expect(await followShortLink('Abc23xyz', NOW)).toBe('/campaign/bantu%20korban?src=whatsapp');
    });

    it('still redirects when counting the visit fails', async () => {
      await seed();
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      state.db = dbWith('update', () => {
        throw new Error('db busy');
      });

      expect(await followShortLink('Abc23xyz', NOW)).toBe('/campaign/bantu%20korban?src=whatsapp');
      expect(logged).toHaveBeenCalled();
      logged.mockRestore();
    });
  });
});
