import { describe, it, expect } from 'vitest';
import type { Database } from '@/db';
import { TEST_DATABASE_URL, setUpPublicWorld } from '../../tests/support/public-world';
import { getOrganisationProfile } from './organisation-profile';

/**
 * The public profile of a Partner Organisation (PKS Pasal 12(5)): only
 * public fields leave this module, and an organisation with no valid permit
 * is described as it is.
 */

const NOW = new Date('2026-11-09T00:00:00Z');

const holder = { db: null as unknown as Database };
const world = setUpPublicWorld('lembaga', holder);

const permit = (id: string, over: { validFrom?: Date; validTo?: Date } = {}) => ({
  id,
  partnerOrganisationId: 'org1',
  number: 'SK-123/2026',
  ...over,
});

const organisation = {
  id: 'org1',
  name: 'Yayasan Contoh',
  address: 'Jalan Rahasia 1',
  responsiblePersonName: 'Penanggung Jawab',
  responsiblePersonPhoneCiphertext: 'cipher-phone',
  responsiblePersonPhoneKeyId: 'enc-test',
};

describe.skipIf(!TEST_DATABASE_URL)('getOrganisationProfile', () => {
  it('returns null for an unknown organisation', async () => {
    await world.seed({});
    expect(await getOrganisationProfile(holder.db, 'nope', NOW)).toBeNull();
  });

  it('returns only public fields, whatever else the row carries', async () => {
    await world.seed({ organisations: [organisation], permits: [permit('p1')] });
    const profile = await getOrganisationProfile(holder.db, 'org1', NOW);
    expect(profile).toEqual({
      id: 'org1',
      name: 'Yayasan Contoh',
      permitStatus: 'valid',
      permits: [
        {
          id: 'p1',
          number: 'SK-123/2026',
          issuer: 'Kementerian Sosial',
          kinds: ['DONATION'],
          validFrom: new Date('2026-01-01T00:00:00Z'),
          validTo: new Date('2026-12-31T00:00:00Z'),
          status: 'valid',
        },
      ],
      campaigns: [],
    });
  });

  it('asks the database for public columns only', async () => {
    await world.seed({ organisations: [organisation], permits: [permit('p1')] });
    const queries = await world.queriesOf(() => getOrganisationProfile(holder.db, 'org1', NOW));
    const text = queries.join('\n');
    expect(text).toContain('from "PartnerOrganisation"');
    for (const forbidden of ['address', 'responsiblePerson', 'fundraiserId', 'recordedBy', 'registeredBy', '"User"', 'Document', 'BankAccount']) {
      expect(text, forbidden).not.toContain(forbidden);
    }
  });

  it('marks each permit as valid, expired or not yet valid, ends inclusive', async () => {
    await world.seed({
      organisations: [organisation],
      permits: [
        permit('a', { validTo: NOW }),
        permit('b', { validFrom: new Date('2025-01-01T00:00:00Z'), validTo: new Date('2026-11-08T23:59:59Z') }),
        permit('c', { validFrom: new Date('2026-11-10T00:00:00Z'), validTo: new Date('2027-11-10T00:00:00Z') }),
      ],
    });
    const profile = await getOrganisationProfile(holder.db, 'org1', NOW);
    const byId = Object.fromEntries(profile!.permits.map((p) => [p.id, p.status]));
    expect(byId).toEqual({ a: 'valid', b: 'expired', c: 'not_yet_valid' });
    expect(profile!.permitStatus).toBe('valid');
  });

  it('says so when it has no permit at all, and when none is valid now', async () => {
    await world.seed({ organisations: [organisation] });
    expect((await getOrganisationProfile(holder.db, 'org1', NOW))!.permitStatus).toBe('none');
    await world.seed({ organisations: [organisation], permits: [permit('p1', { validTo: new Date('2026-06-30T00:00:00Z') })] });
    expect((await getOrganisationProfile(holder.db, 'org1', NOW))!.permitStatus).toBe('none_valid');
  });

  it('lists permits valid first, then newest', async () => {
    await world.seed({
      organisations: [organisation],
      permits: [
        permit('older', { validFrom: new Date('2023-01-01T00:00:00Z'), validTo: new Date('2023-12-31T00:00:00Z') }),
        permit('old', { validFrom: new Date('2024-01-01T00:00:00Z'), validTo: new Date('2024-12-31T00:00:00Z') }),
        permit('now'),
      ],
    });
    const profile = await getOrganisationProfile(holder.db, 'org1', NOW);
    expect(profile!.permits.map((p) => p.id)).toEqual(['now', 'old', 'older']);
  });

  it('lists the active Campaigns it collects for, newest first, as public card fields', async () => {
    const own = { collectingEntityId: 'org1' };
    await world.seed({
      organisations: [organisation, { id: 'org2' }],
      campaigns: [
        { ...own, slug: 'sumur', title: 'Sumur', createdAt: new Date('2026-10-01T00:00:00Z') },
        { ...own, slug: 'sekolah', title: 'Sekolah', createdAt: new Date('2026-10-02T00:00:00Z') },
        { ...own, slug: 'draft', lifecycleStatus: 'DRAFT' },
        { ...own, slug: 'lewat', deadline: new Date('2026-11-01T00:00:00Z') },
        { ...own, slug: 'demo', isDemo: true },
        { slug: 'lain', collectingEntityId: 'org2' },
      ],
    });
    const profile = await getOrganisationProfile(holder.db, 'org1', NOW);
    expect(profile!.campaigns).toEqual([
      { slug: 'sekolah', title: 'Sekolah' },
      { slug: 'sumur', title: 'Sumur' },
    ]);
  });
});
