import { render, screen, cleanup, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Every read goes through `db`; `reads` below answers each select by its table.
vi.mock('@/db', async () => ({ db: (await import('../../../../../../tests/support/db-double')).dbDouble }));

vi.mock('@/lib/auth', () => ({
  getServerSession: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  useRouter: () => ({ refresh: vi.fn() }),
}));

import { getServerSession } from '@/lib/auth';
import { rendered, statements } from '../../../../../../tests/support/db-double';
import AdminCampaignLifecyclePage from './page';

const reads = {
  campaign: { findUnique: vi.fn() },
  campaignFlag: { findMany: vi.fn() },
  cancellationRequest: { findFirst: vi.fn() },
  campaignStatusChange: { findFirst: vi.fn() },
  history: vi.fn(),
};
const one = (row: unknown) => (row ? [row] : []);

beforeEach(() => {
  statements.select.mockImplementation(async ({ table, fields }) => {
    if (table === 'Campaign') return one(await reads.campaign.findUnique());
    if (table === 'CampaignFlag') return reads.campaignFlag.findMany();
    if (table === 'CancellationRequest') return one(await reads.cancellationRequest.findFirst());
    if (Object.keys(fields!).join() === 'actorId') return one(await reads.campaignStatusChange.findFirst());
    return reads.history();
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const ACTIVE_CAMPAIGN = {
  id: 'campaign-1',
  slug: 'sumur-desa',
  title: 'Sumur untuk Desa',
  lifecycleStatus: 'ACTIVE',
  deadline: new Date('2027-01-01T00:00:00.000Z'),
  creatorId: 'fundraiser-1',
  isUrgent: false,
  rejectionFinal: false,
};

/** An open Flag row as the page reads it: the Verifier is a relation, the instant a Date. */
function flagRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'flag-1',
    reason: 'Laporan donatur mencurigakan.',
    createdAt: new Date('2026-10-07T20:30:00.000Z'),
    verifier: { name: 'Sari' },
    ...overrides,
  };
}

describe('AdminCampaignLifecyclePage (ticket 25)', () => {
  it('404s when the Campaign does not exist', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-1', assignments: ['ADMIN'] } } as never);
    vi.mocked(reads.campaign.findUnique).mockResolvedValue(null);

    await expect(
      AdminCampaignLifecyclePage({ params: Promise.resolve({ slug: 'nope' }) }),
    ).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('shows the Campaign, its open Flags, and the suspend form for an effectively ACTIVE Campaign', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-2', assignments: ['ADMIN'] } } as never);
    vi.mocked(reads.campaign.findUnique).mockResolvedValue(ACTIVE_CAMPAIGN as never);
    vi.mocked(reads.campaignFlag.findMany).mockResolvedValue([flagRow()] as never);
    vi.mocked(reads.cancellationRequest.findFirst).mockResolvedValue(null);

    render(await AdminCampaignLifecyclePage({ params: Promise.resolve({ slug: 'sumur-desa' }) }));

    expect(screen.getByText('Sumur untuk Desa')).toBeDefined();
    expect(screen.getByText('Laporan donatur mencurigakan.')).toBeDefined();
    expect(screen.getByLabelText(/alasan suspension/i)).toBeDefined();
    expect(reads.campaignStatusChange.findFirst).not.toHaveBeenCalled();
  });

  it('shows the Campaign\'s status history, oldest first, with who acted and why (PKS pasal 3.4)', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-2', assignments: ['ADMIN'] } } as never);
    vi.mocked(reads.campaign.findUnique).mockResolvedValue(ACTIVE_CAMPAIGN as never);
    vi.mocked(reads.campaignFlag.findMany).mockResolvedValue([] as never);
    vi.mocked(reads.cancellationRequest.findFirst).mockResolvedValue(null);
    reads.history.mockResolvedValueOnce([
      { id: 'c1', action: 'SUBMITTED', final: false, capacity: 'FUNDRAISER', reason: null, createdAt: new Date('2026-10-01T01:00:00Z'), actorName: 'Siti' },
      { id: 'c2', action: 'SUBMISSION_APPROVED', final: false, capacity: 'VERIFIER', reason: null, createdAt: new Date('2026-10-02T01:00:00Z'), actorName: 'Budi' },
    ]);

    render(await AdminCampaignLifecyclePage({ params: Promise.resolve({ slug: 'sumur-desa' }) }));

    const history = screen.getByRole('region', { name: 'Riwayat Status' });
    expect(within(history).getAllByRole('listitem').map((li) => li.querySelector('p')?.textContent)).toEqual(['Diajukan', 'Disetujui']);
    const statement = statements.select.mock.calls.map(([s]) => s).find((s) => s.table === 'CampaignStatusChange')!;
    expect(rendered(statement.where).params).toEqual(['campaign-1']);
  });

  it('badges a Campaign the Verifier rejected for good as Ditolak, and a revisable one as Perlu revisi', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-2', assignments: ['ADMIN'] } } as never);
    vi.mocked(reads.campaignFlag.findMany).mockResolvedValue([] as never);
    vi.mocked(reads.cancellationRequest.findFirst).mockResolvedValue(null);

    for (const [rejectionFinal, label] of [[true, 'Ditolak'], [false, 'Perlu revisi']] as const) {
      vi.mocked(reads.campaign.findUnique).mockResolvedValue({ ...ACTIVE_CAMPAIGN, lifecycleStatus: 'REJECTED', rejectionFinal } as never);
      const { unmount } = render(await AdminCampaignLifecyclePage({ params: Promise.resolve({ slug: 'sumur-desa' }) }));
      expect(screen.getByText(label)).toBeDefined();
      unmount();
    }
  });

  it('shows the lift form for a SUSPENDED Campaign, looking up who imposed it', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-2', assignments: ['ADMIN'] } } as never);
    vi.mocked(reads.campaign.findUnique).mockResolvedValue({
      ...ACTIVE_CAMPAIGN,
      lifecycleStatus: 'SUSPENDED',
    } as never);
    vi.mocked(reads.campaignFlag.findMany).mockResolvedValue([] as never);
    vi.mocked(reads.cancellationRequest.findFirst).mockResolvedValue(null);
    vi.mocked(reads.campaignStatusChange.findFirst).mockResolvedValue({ actorId: 'admin-9' } as never);

    render(await AdminCampaignLifecyclePage({ params: Promise.resolve({ slug: 'sumur-desa' }) }));

    expect(screen.getByLabelText(/alasan pencabutan/i)).toBeDefined();
  });

  it('shows a note instead of the lift form for the Admin who imposed the Suspension', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-9', assignments: ['ADMIN'] } } as never);
    vi.mocked(reads.campaign.findUnique).mockResolvedValue({
      ...ACTIVE_CAMPAIGN,
      lifecycleStatus: 'SUSPENDED',
    } as never);
    vi.mocked(reads.campaignFlag.findMany).mockResolvedValue([] as never);
    vi.mocked(reads.cancellationRequest.findFirst).mockResolvedValue(null);
    vi.mocked(reads.campaignStatusChange.findFirst).mockResolvedValue({ actorId: 'admin-9' } as never);

    render(await AdminCampaignLifecyclePage({ params: Promise.resolve({ slug: 'sumur-desa' }) }));

    expect(screen.queryByLabelText(/alasan pencabutan/i)).toBeNull();
    expect(screen.getByText(/admin lain/i)).toBeDefined();
  });

  it('shows a pending Cancellation request with its Fundraiser reason', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-2', assignments: ['ADMIN'] } } as never);
    vi.mocked(reads.campaign.findUnique).mockResolvedValue(ACTIVE_CAMPAIGN as never);
    vi.mocked(reads.campaignFlag.findMany).mockResolvedValue([] as never);
    vi.mocked(reads.cancellationRequest.findFirst).mockResolvedValue({
      id: 'req-1',
      reason: 'Sudah tidak butuh dana lagi.',
      requestedBy: { name: 'Budi' },
    } as never);

    render(await AdminCampaignLifecyclePage({ params: Promise.resolve({ slug: 'sumur-desa' }) }));

    expect(screen.getByText('Sudah tidak butuh dana lagi.')).toBeDefined();
  });

  it('shows a note instead of any action form when the Admin is this Campaign\'s own Fundraiser', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'fundraiser-1', assignments: ['ADMIN'] } } as never);
    vi.mocked(reads.campaign.findUnique).mockResolvedValue(ACTIVE_CAMPAIGN as never);
    vi.mocked(reads.campaignFlag.findMany).mockResolvedValue([] as never);
    vi.mocked(reads.cancellationRequest.findFirst).mockResolvedValue(null);

    render(await AdminCampaignLifecyclePage({ params: Promise.resolve({ slug: 'sumur-desa' }) }));

    expect(screen.queryByLabelText(/alasan suspension/i)).toBeNull();
    expect(screen.getByText(/milik anda sendiri/i)).toBeDefined();
  });
});

/**
 * rilis-1-benda 66: the Flag and Urgent halves of the screen. The page reads
 * what the Admin needs to decide (who raised each open Flag, and when; whether
 * the Campaign is Urgent) and asks the lifecycle module's own lists whether
 * Urgent can be set; it decides nothing about who may act.
 */
describe('AdminCampaignLifecyclePage -- Flags and Urgent (rilis-1-benda 66)', () => {
  function asAdmin(id = 'admin-2') {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id, assignments: ['ADMIN'] } } as never);
    vi.mocked(reads.cancellationRequest.findFirst).mockResolvedValue(null);
    vi.mocked(reads.campaignFlag.findMany).mockResolvedValue([] as never);
  }

  async function renderPage() {
    render(await AdminCampaignLifecyclePage({ params: Promise.resolve({ slug: 'sumur-desa' }) }));
  }

  it('shows each open Flag with the Verifier who raised it and when, in WIB', async () => {
    asAdmin();
    vi.mocked(reads.campaign.findUnique).mockResolvedValue(ACTIVE_CAMPAIGN as never);
    vi.mocked(reads.campaignFlag.findMany).mockResolvedValue([
      flagRow(),
      flagRow({ id: 'flag-2', reason: 'Rekening tidak cocok.', createdAt: new Date('2026-10-08T01:00:00.000Z'), verifier: { name: 'Dewi' } }),
    ] as never);

    await renderPage();

    const first = within(screen.getByText('Laporan donatur mencurigakan.').closest('li')!);
    expect(first.getByText(/Sari/)).toBeDefined();
    // 20:30 UTC on 7 October is 03:30 on 8 October in Jakarta.
    expect(first.getByText(/8 Oktober 2026/)).toBeDefined();
    expect(first.getByText(/03\.30 WIB/)).toBeDefined();
    expect(within(screen.getByText('Rekening tidak cocok.').closest('li')!).getByText(/Dewi/)).toBeDefined();
  });

  it('asks only for the Flags still open on this Campaign', async () => {
    asAdmin();
    vi.mocked(reads.campaign.findUnique).mockResolvedValue(ACTIVE_CAMPAIGN as never);

    await renderPage();

    const flags = statements.select.mock.calls.map(([s]) => s).find((s) => s.table === 'CampaignFlag')!;
    expect(rendered(flags.where)).toEqual({
      sql: '("CampaignFlag"."campaignId" = $1 and "CampaignFlag"."resolution" is null)',
      params: ['campaign-1'],
    });
  });

  it('lists the open Flags of a Campaign that has since been cancelled, so they can still be dismissed', async () => {
    asAdmin();
    vi.mocked(reads.campaign.findUnique).mockResolvedValue({ ...ACTIVE_CAMPAIGN, lifecycleStatus: 'CANCELLED' } as never);
    vi.mocked(reads.campaignFlag.findMany).mockResolvedValue([flagRow()] as never);

    await renderPage();

    expect(screen.getByRole('button', { name: /tolak flag/i })).toBeDefined();
    expect(screen.queryByLabelText(/alasan suspension/i)).toBeNull();
  });

  it("does not hand an Admin the Verifier's Flags on their own Campaign", async () => {
    asAdmin('fundraiser-1');
    vi.mocked(reads.campaign.findUnique).mockResolvedValue(ACTIVE_CAMPAIGN as never);
    vi.mocked(reads.campaignFlag.findMany).mockResolvedValue([flagRow()] as never);

    await renderPage();

    expect(screen.queryByText('Laporan donatur mencurigakan.')).toBeNull();
    expect(screen.queryByText(/Sari/)).toBeNull();
    expect(screen.queryByRole('button', { name: /tolak flag/i })).toBeNull();
  });

  it('offers to set Urgent on an Active Campaign that is not Urgent', async () => {
    asAdmin();
    vi.mocked(reads.campaign.findUnique).mockResolvedValue(ACTIVE_CAMPAIGN as never);

    await renderPage();

    expect(screen.getByRole('button', { name: /^pasang urgent$/i })).toBeDefined();
    expect(screen.queryByRole('button', { name: /^lepas urgent$/i })).toBeNull();
  });

  it('offers to clear Urgent on an Urgent Campaign', async () => {
    asAdmin();
    vi.mocked(reads.campaign.findUnique).mockResolvedValue({ ...ACTIVE_CAMPAIGN, isUrgent: true } as never);

    await renderPage();

    expect(screen.getByRole('button', { name: /^lepas urgent$/i })).toBeDefined();
    expect(screen.queryByRole('button', { name: /^pasang urgent$/i })).toBeNull();
  });

  // Expired is an effective status (Active past its deadline), not a stored
  // one: Urgent cannot be set on it, and with Urgent off there is nothing to
  // clear either, so no Urgent control at all.
  it('offers no Urgent control on an Active Campaign past its deadline that is not Urgent', async () => {
    asAdmin();
    vi.mocked(reads.campaign.findUnique).mockResolvedValue({
      ...ACTIVE_CAMPAIGN,
      deadline: new Date('2020-01-01T00:00:00.000Z'),
      isUrgent: false,
    } as never);

    await renderPage();

    expect(screen.queryByRole('button', { name: /urgent/i })).toBeNull();
  });

  it('still offers to clear Urgent once the deadline has passed, though Urgent can no longer be set', async () => {
    asAdmin();
    vi.mocked(reads.campaign.findUnique).mockResolvedValue({
      ...ACTIVE_CAMPAIGN,
      deadline: new Date('2020-01-01T00:00:00.000Z'),
      isUrgent: true,
    } as never);

    await renderPage();

    expect(screen.getByRole('button', { name: /^lepas urgent$/i })).toBeDefined();
    expect(screen.queryByRole('button', { name: /^pasang urgent$/i })).toBeNull();
  });

  it.each(['DRAFT', 'SUBMITTED', 'REJECTED', 'SUSPENDED', 'CANCELLED', 'COMPLETED'])(
    'offers no Urgent control on a %s Campaign that is not Urgent',
    async (lifecycleStatus) => {
      asAdmin();
      vi.mocked(reads.campaign.findUnique).mockResolvedValue({ ...ACTIVE_CAMPAIGN, lifecycleStatus } as never);
      vi.mocked(reads.campaignStatusChange.findFirst).mockResolvedValue({ actorId: 'admin-9' } as never);

      await renderPage();

      expect(screen.queryByRole('button', { name: /urgent/i })).toBeNull();
    },
  );
});
