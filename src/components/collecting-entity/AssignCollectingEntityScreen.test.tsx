import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const holder = vi.hoisted(() => ({ db: null as never }));
vi.mock('@/db', () => ({ get db() { return holder.db; } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { TEST_DATABASE_URL, setUpPublicWorld, type CampaignSeed } from '../../../tests/support/public-world';
import { AssignCollectingEntityScreen } from './AssignCollectingEntityScreen';

/**
 * The dedicated screen where an Admin or Verifier names the Collecting
 * Entity of an Active Campaign that has none (prd-compliance 10).
 */
const ORGANISATIONS = [
  { id: 'yiem', name: 'YIEM', fundraiserId: 'yiem-account', acceptsIndividualCampaigns: false },
  { id: 'sponsor', name: 'Yayasan Penaung', fundraiserId: 'other', acceptsIndividualCampaigns: true },
];

const world = setUpPublicWorld('entity_screen', holder);
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(Response.json({}));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function renderWith(campaigns: CampaignSeed[]) {
  await world.seed({
    organisations: ORGANISATIONS,
    users: [{ id: 'budi', name: 'Budi' }],
    campaigns,
  });
  render(await AssignCollectingEntityScreen());
}

/** The Campaigns the screen offers, by slug, in the order shown. */
const offered = () =>
  screen.queryAllByLabelText('Collecting Entity').map((select) => select.id.replace(/^entity-/, ''));

describe.skipIf(!TEST_DATABASE_URL)('AssignCollectingEntityScreen', () => {
  it('offers only effectively Active Campaigns that name no Collecting Entity, oldest first', async () => {
    await renderWith([
      { slug: 'newer', createdAt: new Date('2026-02-01T00:00:00Z') },
      { slug: 'older', createdAt: new Date('2026-01-01T00:00:00Z') },
      { slug: 'has-one', collectingEntityId: 'sponsor' },
      { slug: 'suspended', lifecycleStatus: 'SUSPENDED' },
      { slug: 'draft', lifecycleStatus: 'DRAFT' },
      { slug: 'past-deadline', deadline: new Date('2020-01-01T00:00:00Z') },
    ]);
    expect(offered()).toEqual(['older', 'newer']);
  });

  it('says so when every Active Campaign names one', async () => {
    await renderWith([{ slug: 'has-one', collectingEntityId: 'sponsor' }]);
    expect(screen.getByText('Semua Campaign Aktif sudah memiliki Collecting Entity.')).toBeDefined();
  });

  it("offers an organisation's own account only its organisation, and an individual those accepting individual Campaigns", async () => {
    await renderWith([
      { slug: 'yiem-campaign', title: 'Sumur Desa', creatorId: 'yiem-account' },
      { slug: 'solo-campaign', title: 'Operasi Adik', creatorId: 'budi' },
    ]);

    const own = screen.getByLabelText('Collecting Entity', { selector: '#entity-yiem-campaign' }) as HTMLSelectElement;
    expect(Array.from(own.options).map((o) => o.value)).toEqual(['', 'yiem']);
    expect(own.value).toBe('yiem');
    const solo = screen.getByLabelText('Collecting Entity', { selector: '#entity-solo-campaign' }) as HTMLSelectElement;
    expect(Array.from(solo.options).map((o) => o.value)).toEqual(['', 'sponsor']);
  });

  it('still offers a Demo Campaign, which no public list shows (CONTEXT.md, Demo Campaign)', async () => {
    // The exclusion is for visitors, not for the people who have to work on a
    // Campaign: an Admin keeps every Campaign in front of them
    // (prd-compliance 26).
    await renderWith([{ slug: 'demo', isDemo: true }]);
    expect(offered()).toEqual(['demo']);
  });

  it('still offers a Demo Campaign when a real Campaign is Active and SHOW_DEMO_CAMPAIGNS=auto has hidden it from visitors (rilis-1 91)', async () => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', 'auto');
    await renderWith([{ slug: 'demo', isDemo: true }, { slug: 'real-active', collectingEntityId: 'sponsor' }]);
    expect(offered()).toEqual(['demo']);
  });

  it('assigns the chosen organisation with a reason', async () => {
    await renderWith([{ slug: 'solo-campaign', title: 'Operasi Adik', creatorId: 'budi' }]);

    fireEvent.change(screen.getByLabelText('Collecting Entity'), { target: { value: 'sponsor' } });
    fireEvent.change(screen.getByLabelText('Alasan'), { target: { value: 'Campaign lama.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Tetapkan' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/campaigns/solo-campaign/collecting-entity');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ collectingEntityId: 'sponsor', reason: 'Campaign lama.' });
  });
});
