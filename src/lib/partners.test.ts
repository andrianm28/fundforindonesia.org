import { describe, it, expect } from 'vitest';
import type { Database } from '@/db';
import { TEST_DATABASE_URL, setUpPublicWorld } from '../../tests/support/public-world';
import { listPartners } from './partners';

/**
 * The Mitra page's list (PRD section 3): Partner Organisations that hold a
 * Fundraising Permit valid now, with public fields only.
 */

const NOW = new Date('2026-12-26T00:00:00Z');
const holder = { db: null as unknown as Database };
const world = setUpPublicWorld('partners', holder);

describe.skipIf(!TEST_DATABASE_URL)('listPartners', () => {
  it('lists each organisation with a valid permit once, by name, with public fields only', async () => {
    await world.seed({
      organisations: [
        { id: 'org-b', name: 'Yayasan Beta', responsiblePersonName: 'Orang Rahasia', address: 'Jalan Rahasia' },
        { id: 'org-a', name: 'Yayasan Alfa' },
      ],
      permits: [
        { id: 'p1', partnerOrganisationId: 'org-b' },
        { id: 'p2', partnerOrganisationId: 'org-b' },
        { id: 'p3', partnerOrganisationId: 'org-a' },
      ],
    });

    expect(await listPartners(holder.db, NOW)).toEqual([
      { id: 'org-a', name: 'Yayasan Alfa' },
      { id: 'org-b', name: 'Yayasan Beta' },
    ]);
  });

  it('leaves out an organisation whose permit lapsed, has not started, or was never recorded', async () => {
    await world.seed({
      organisations: [{ id: 'lewat' }, { id: 'nanti' }, { id: 'tanpa' }],
      permits: [
        { id: 'p1', partnerOrganisationId: 'lewat', validTo: new Date('2026-12-01T00:00:00Z') },
        { id: 'p2', partnerOrganisationId: 'nanti', validFrom: new Date('2027-01-01T00:00:00Z'), validTo: new Date('2027-12-31T00:00:00Z') },
      ],
    });

    expect(await listPartners(holder.db, NOW)).toEqual([]);
  });
});
