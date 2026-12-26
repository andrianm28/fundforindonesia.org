// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { duplicateSimilarityThreshold } from '@/db/schema';
import { addCampaign, addCategory, addUser } from '../../tests/support/moderation-world';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';
import {
  DuplicateCampaignNotFoundError,
  findDuplicateCampaignHints,
  InvalidDuplicateSimilarityThresholdError,
  setDuplicateSimilarityThreshold,
} from './duplicate-hints';

/**
 * Duplicate hints for a Verifier about to judge a Campaign (prd-compliance
 * 14, PRD FFI-05): the few existing Campaigns this one most resembles, so a
 * duplicate or a repeat fraud is caught before the Campaign is published.
 *
 * The three matches the PRD names -- same Fundraiser, trigram title
 * similarity over the Admin's threshold, identical beneficiary name -- are one
 * SQL question to Postgres, so they are asked of a real one.
 */

const NOW = new Date('2026-09-27T09:00:00Z');
const TITLE = 'Bantu Korban Banjir';

describe.skipIf(!TEST_DATABASE_URL)('duplicate hints -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[duplicate hints] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('duplicate_hints');
    for (const id of ['creator-1', 'creator-2', 'admin-1']) await addUser(world.db, id, id);
    await addCategory(world.db);
  });
  afterAll(async () => {
    await world?.drop();
  });
  beforeEach(async () => {
    await world.db.execute(sql`TRUNCATE "Campaign", "DuplicateSimilarityThreshold" CASCADE`);
  });

  const add = (id: string, title: string, over: { creatorId?: string; beneficiaryName?: string | null } = {}) =>
    addCampaign(world.db, id, title, { creatorId: 'creator-2', ...over });
  const subject = (beneficiaryName: string | null = 'Keluarga Mahdi') =>
    add('campaign-1', TITLE, { creatorId: 'creator-1', beneficiaryName });
  const find = (campaignId = 'campaign-1', threshold?: number) =>
    findDuplicateCampaignHints(world.db, { campaignId, threshold });
  const ids = async () => (await find()).map((hint) => hint.campaignId);

  it('names the Campaigns a Verifier should look at first, and why each one matched, never the Campaign itself', async () => {
    await subject();
    await add('unrelated', 'Sekolah untuk Anak Pedalaman', { beneficiaryName: 'Keluarga Lain' });
    await add('same-name', 'Rumah Sihat untuk Mbak Sari', { beneficiaryName: 'Keluarga Mahdi' });
    await add('same-title', TITLE);
    await add('same-owner', 'Atap Masjid', { creatorId: 'creator-1' });

    const hints = await find();

    expect(hints).toEqual([
      {
        campaignId: 'same-owner',
        slug: 'same-owner',
        title: 'Atap Masjid',
        lifecycleStatus: 'ACTIVE',
        reasons: ['SAME_FUNDRAISER'],
        titleSimilarity: expect.any(Number),
      },
      {
        campaignId: 'same-name',
        slug: 'same-name',
        title: 'Rumah Sihat untuk Mbak Sari',
        lifecycleStatus: 'ACTIVE',
        reasons: ['SAME_BENEFICIARY'],
        titleSimilarity: expect.any(Number),
      },
      {
        campaignId: 'same-title',
        slug: 'same-title',
        title: TITLE,
        lifecycleStatus: 'ACTIVE',
        reasons: ['SIMILAR_TITLE'],
        titleSimilarity: 1,
      },
    ]);
  });

  it("matches titles on the threshold the Admin set last, and on the PRD's 0.6 until they set one", async () => {
    await subject();
    // similarity() of the two is between 0.6 and 0.85.
    await add('near', 'Bantu Korban Banjir Jabar');
    expect(await ids()).toEqual(['near']);

    await world.db.insert(duplicateSimilarityThreshold).values([
      { threshold: 0.5, setById: 'admin-1', setAt: new Date('2026-01-01T00:00:00Z') },
      { threshold: 0.95, setById: 'admin-1', setAt: new Date('2026-02-01T00:00:00Z') },
    ]);
    expect(await ids()).toEqual([]);
    expect((await find('campaign-1', 0.5)).map((h) => h.campaignId)).toEqual(['near']);
  });

  it('never matches two Campaigns that both name no beneficiary', async () => {
    await subject(null);
    await add('nameless', 'Sekolah untuk Anak Pedalaman', { beneficiaryName: null });

    expect(await ids()).toEqual([]);
  });

  it('never hands a Verifier more than five hints', async () => {
    await subject();
    for (let i = 0; i < 8; i++) await add(`copy-${i}`, TITLE);

    expect(await find()).toHaveLength(5);
  });

  it('keeps a quote in a title a parameter', async () => {
    await add('quoted', "Bantu 'Korban' Banjir", { creatorId: 'creator-1' });
    await add('other', 'Atap Masjid', { creatorId: 'creator-1' });

    expect((await find('quoted')).map((h) => h.campaignId)).toEqual(['other']);
  });

  it('refuses a Campaign that is not there, rather than showing hints about nothing', async () => {
    await subject();
    await expect(find('gone')).rejects.toThrow(DuplicateCampaignNotFoundError);
  });

  it('records the Admin and the time by inserting a new threshold, never by editing the old one', async () => {
    await setDuplicateSimilarityThreshold(world.db, { threshold: 0.7, actorId: 'admin-1', now: new Date('2026-09-01T00:00:00Z') });
    const row = await setDuplicateSimilarityThreshold(world.db, { threshold: 0.8, actorId: 'admin-1', now: NOW });

    expect(row).toEqual({ id: expect.any(String), threshold: 0.8, setById: 'admin-1', setAt: NOW });
    expect(await world.db.select().from(duplicateSimilarityThreshold)).toHaveLength(2);
  });

  it.each([0, -0.1, 1.1, Number.NaN, '0.7'])('refuses %p, which is no similarity score', async (threshold) => {
    await expect(
      setDuplicateSimilarityThreshold(world.db, { threshold: threshold as number, actorId: 'admin-1' }),
    ).rejects.toThrow(InvalidDuplicateSimilarityThresholdError);
    expect(await world.db.select().from(duplicateSimilarityThreshold)).toEqual([]);
  });
});
