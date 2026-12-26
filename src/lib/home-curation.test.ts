// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { asc } from 'drizzle-orm';
import { campaign, campaignFeature, donation, payment, prayer, prayerHighlight, user } from '@/db/schema';
import { sealUserEmail } from '@/lib/contact-fields';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';
import { listCuration, setCampaignFeatures, setPrayerHighlights, type CampaignFeatureKind } from './home-curation';

/**
 * Admin curation of the home page (PKS pemenuhan 15): the Admin sends the
 * whole ordered list for one slot, and the list is what is stored, with who
 * and when for each mark. On a real Postgres.
 */
const T1 = new Date('2026-11-09T01:00:00Z');
const T2 = new Date('2026-11-09T02:00:00Z');

describe.skipIf(!TEST_DATABASE_URL)('home curation -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[home curation] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('home_curation');
    const { db } = world;
    await db.insert(user).values(
      [['admin-1', 'Ana'], ['admin-2', 'Budi']].map(([id, name]) => ({ id: id!, name: name!, ...sealUserEmail(`${id}@example.test`) })),
    );
    await db.insert(campaign).values(
      ['a', 'b', 'c'].map((id) => ({
        id, slug: `slug-${id}`, title: `Judul ${id}`, description: 'd', story: 's', coverImage: '/uploads/a.jpg',
        targetAmount: 1_000_000, category: `kat-${id}`, creatorId: 'admin-1',
        lifecycleStatus: id === 'c' ? ('DRAFT' as const) : ('ACTIVE' as const),
      })),
    );
    await db.insert(donation).values(
      ['p1', 'p2', 'p3'].map((id) => ({
        id: `d-${id}`, campaignId: id === 'p2' ? 'b' : 'a', amount: 10_000, paymentMethod: 'va', paymentStatus: 'confirmed',
      })),
    );
    await db.insert(payment).values(
      ['p1', 'p2', 'p3'].map((id) => ({
        id: `pay-${id}`, donationId: `d-${id}`, provider: 'test', method: 'va', providerRef: `ref-${id}`, amount: 10_000,
        status: 'PAID' as const,
      })),
    );
    await db.insert(prayer).values([
      { id: 'p1', donationId: 'd-p1', campaignId: 'a', text: 'Doa satu' },
      { id: 'p2', donationId: 'd-p2', campaignId: 'b', text: 'Doa dua', hidden: true },
      { id: 'p3', donationId: 'd-p3', campaignId: 'a', text: 'Doa terhapus', deletedAt: T1 },
    ]);
  });

  afterAll(async () => {
    await world?.drop();
  });

  beforeEach(async () => {
    await world.db.delete(campaignFeature);
    await world.db.delete(prayerHighlight);
  });

  const mark = (kind: CampaignFeatureKind, campaignIds: string[], actorId = 'admin-1', now = T1) =>
    world.db.transaction((tx) => setCampaignFeatures(tx, { kind, campaignIds, actorId, now }));
  const highlight = (prayerIds: string[], actorId = 'admin-1', now = T1) =>
    world.db.transaction((tx) => setPrayerHighlights(tx, { prayerIds, actorId, now }));
  const features = async () =>
    (await world.db.select().from(campaignFeature).orderBy(asc(campaignFeature.kind), asc(campaignFeature.position))).map(
      ({ campaignId, kind, position, markedById, markedAt }) => ({ campaignId, kind, position, markedById, markedAt }),
    );
  const highlights = async () =>
    (await world.db.select().from(prayerHighlight).orderBy(asc(prayerHighlight.position))).map(
      ({ prayerId, position, markedById, markedAt }) => ({ prayerId, position, markedById, markedAt }),
    );
  const row = (campaignId: string, kind: CampaignFeatureKind, position: number, markedById = 'admin-1', markedAt = T1) => ({
    campaignId, kind, position, markedById, markedAt,
  });

  it('stores the list in the order given, with who and when', async () => {
    expect(await mark('PILIHAN', ['c', 'a'])).toBe('OK');
    expect(await features()).toEqual([row('c', 'PILIHAN', 0), row('a', 'PILIHAN', 1)]);
  });

  it('keeps who and when for a Campaign that stays marked, and records the new one', async () => {
    await mark('PILIHAN', ['a']);
    await mark('PILIHAN', ['b', 'a'], 'admin-2', T2);
    expect(await features()).toEqual([row('b', 'PILIHAN', 0, 'admin-2', T2), row('a', 'PILIHAN', 1)]);
  });

  it('removes a mark that is no longer in the list, and leaves the other slot alone', async () => {
    await mark('PILIHAN', ['a', 'b']);
    await mark('UNGGULAN_KATEGORI', ['a']);
    await mark('PILIHAN', ['b'], 'admin-1', T2);
    expect(await features()).toEqual([row('b', 'PILIHAN', 0), row('a', 'UNGGULAN_KATEGORI', 0)]);
  });

  it('an empty list clears the slot, and only that slot', async () => {
    await mark('PILIHAN', ['a']);
    await mark('UNGGULAN_KATEGORI', ['b']);
    await mark('PILIHAN', [], 'admin-1', T2);
    expect(await features()).toEqual([row('b', 'UNGGULAN_KATEGORI', 0)]);
  });

  it('refuses a Campaign that does not exist, and changes nothing', async () => {
    await mark('PILIHAN', ['b']);
    expect(await mark('PILIHAN', ['a', 'ghost'])).toBe('UNKNOWN_ID');
    expect(await features()).toEqual([row('b', 'PILIHAN', 0)]);
  });

  it('counts a repeated id once', async () => {
    expect(await mark('PILIHAN', ['a', 'b', 'a'])).toBe('OK');
    expect(await features()).toEqual([row('a', 'PILIHAN', 0), row('b', 'PILIHAN', 1)]);
  });

  it('stores the ordered Prayer list, refuses a deleted or unknown one, and can mark a hidden one', async () => {
    expect(await highlight(['p2', 'p3'])).toBe('UNKNOWN_ID');
    expect(await highlight(['ghost'])).toBe('UNKNOWN_ID');
    expect(await highlights()).toEqual([]);

    expect(await highlight(['p2', 'p1'])).toBe('OK');
    expect(await highlight(['p1', 'p2'], 'admin-2', T2)).toBe('OK');
    expect(await highlights()).toEqual([
      { prayerId: 'p1', position: 0, markedById: 'admin-1', markedAt: T1 },
      { prayerId: 'p2', position: 1, markedById: 'admin-1', markedAt: T1 },
    ]);

    expect(await highlight(['p2'])).toBe('OK');
    expect((await highlights()).map((h) => h.prayerId)).toEqual(['p2']);
  });

  it('lists every mark in its order, with what it names and who marked it', async () => {
    await mark('PILIHAN', ['c', 'a']);
    await mark('UNGGULAN_KATEGORI', ['b'], 'gone', T2);
    await highlight(['p2', 'p1'], 'admin-2', T2);

    const named = (id: string, status: string) => ({ id, slug: `slug-${id}`, title: `Judul ${id}`, category: `kat-${id}`, status });
    expect(await listCuration(world.db)).toEqual({
      pilihan: [
        { ...named('c', 'DRAFT'), position: 0, markedByName: 'Ana', markedAt: T1 },
        { ...named('a', 'ACTIVE'), position: 1, markedByName: 'Ana', markedAt: T1 },
      ],
      unggulan: [{ ...named('b', 'ACTIVE'), position: 0, markedByName: null, markedAt: T2 }],
      sorotan: [
        { id: 'p2', text: 'Doa dua', hidden: true, campaignTitle: 'Judul b', position: 0, markedByName: 'Budi', markedAt: T2 },
        { id: 'p1', text: 'Doa satu', hidden: false, campaignTitle: 'Judul a', position: 1, markedByName: 'Budi', markedAt: T2 },
      ],
    });
  });
});
