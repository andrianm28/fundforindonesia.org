// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { prayer } from '@/db/schema';
import { moderatePrayer, publicPrayerWhere } from './prayer-moderation';
import { addCampaign, addCategory, addPrayer, addUser } from '../../tests/support/moderation-world';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';

/**
 * Prayer moderation (PKS Pasal 3.7c): hide, show again, soft delete, each
 * recording who and when, on a real Postgres. Another Prayer sits beside the
 * one moderated, and must not move.
 */

const NOW = new Date('2026-11-11T03:00:00Z');
const LATER = new Date('2026-11-12T03:00:00Z');

describe('publicPrayerWhere', () => {
  // What it lets through is tested on a real database:
  // src/__tests__/integration/public-prayer-rule-real-db.test.ts.
  it('leaves out moderated Prayers and those whose Donation has not settled with real money', () => {
    expect(publicPrayerWhere()).toEqual({
      hidden: false,
      deletedAt: null,
      donation: { paymentStatus: 'confirmed', payments: { none: { sandbox: true } } },
    });
  });
});

describe.skipIf(!TEST_DATABASE_URL)('moderatePrayer -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[prayer moderation] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('prayer_moderation');
    await addUser(world.db, 'owner', 'Budi');
    await addCategory(world.db);
    await addCampaign(world.db, 'c1', 'Sumur Desa');
  });
  afterAll(async () => {
    await world?.drop();
  });
  beforeEach(async () => {
    await world.db.execute(sql`TRUNCATE "Prayer", "Payment", "Donation" CASCADE`);
  });

  const row = async (id: string) => (await world.db.select().from(prayer)).find((p) => p.id === id)!;
  const seed = async (over: Partial<typeof prayer.$inferInsert> = {}) => {
    await addPrayer(world.db, 'p1', 'c1', over);
    await addPrayer(world.db, 'other', 'c1', over);
  };
  const act = (action: 'hide' | 'show' | 'delete', actorId: string, now = NOW, prayerId = 'p1') =>
    moderatePrayer(world.db, { prayerId, action, actorId, now });

  it('hides a Prayer, recording who and when, and leaves every other one', async () => {
    await seed();
    expect(await act('hide', 'mod-1')).toBe('OK');
    expect(await row('p1')).toMatchObject({ hidden: true, hiddenAt: NOW, hiddenById: 'mod-1', deletedAt: null });
    expect(await row('other')).toMatchObject({ hidden: false, hiddenAt: null, lastModeratedAt: null });
  });

  it('hiding again changes nothing (UNCHANGED): the first moderator and time stay on record', async () => {
    await seed();
    await act('hide', 'mod-1');
    expect(await act('hide', 'mod-2', LATER)).toBe('UNCHANGED');
    expect(await row('p1')).toMatchObject({ hiddenAt: NOW, hiddenById: 'mod-1' });
  });

  it('shows a hidden Prayer again and clears the hide record', async () => {
    await seed({ hidden: true, hiddenAt: NOW, hiddenById: 'mod-1' });
    expect(await act('show', 'mod-2', LATER)).toBe('OK');
    expect(await row('p1')).toMatchObject({ hidden: false, hiddenAt: null, hiddenById: null });
    expect(await row('other')).toMatchObject({ hidden: true, hiddenById: 'mod-1' });
  });

  it('soft-deletes a Prayer, recording who and when, and keeps the row', async () => {
    await seed();
    expect(await act('delete', 'mod-1')).toBe('OK');
    expect(await world.db.select().from(prayer)).toHaveLength(2);
    expect(await row('p1')).toMatchObject({ deletedAt: NOW, deletedById: 'mod-1' });
    expect(await row('other')).toMatchObject({ deletedAt: null });
  });

  it.each(['hide', 'show', 'delete'] as const)('refuses to %s a deleted Prayer (GONE) and leaves its record alone', async (action) => {
    // Hidden or not, so that each action's own condition would otherwise match.
    await seed({ hidden: action === 'show', deletedAt: NOW, deletedById: 'mod-1' });
    expect(await act(action, 'mod-2', LATER)).toBe('GONE');
    expect(await row('p1')).toMatchObject({ hidden: action === 'show', deletedAt: NOW, deletedById: 'mod-1', lastModeratedAt: null });
  });

  it('answers NOT_FOUND for a Prayer that does not exist', async () => {
    await seed({ deletedAt: NOW });
    expect(await act('hide', 'm', NOW, 'nope')).toBe('NOT_FOUND');
  });

  it('showing a Prayer that is not hidden is UNCHANGED and touches nothing', async () => {
    await seed();
    expect(await act('show', 'm')).toBe('UNCHANGED');
    expect(await row('p1')).toMatchObject({ hidden: false, lastModeratedAt: null });
  });

  it('keeps who moderated last and when, even after showing clears the hide record', async () => {
    await seed();
    await act('hide', 'mod-1');
    expect(await row('p1')).toMatchObject({ lastModeratedAt: NOW, lastModeratedById: 'mod-1' });
    await act('show', 'mod-2', LATER);
    expect(await row('p1')).toMatchObject({ hiddenById: null, lastModeratedAt: LATER, lastModeratedById: 'mod-2' });
    await act('delete', 'mod-3', LATER);
    expect(await row('p1')).toMatchObject({ lastModeratedById: 'mod-3' });
  });

  it('a refused change leaves the last-moderated record alone', async () => {
    await seed({ deletedAt: NOW, lastModeratedAt: NOW, lastModeratedById: 'mod-1' });
    await act('show', 'mod-2', LATER);
    expect(await row('p1')).toMatchObject({ lastModeratedAt: NOW, lastModeratedById: 'mod-1' });
  });
});
