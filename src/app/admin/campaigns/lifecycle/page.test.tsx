import { render, screen, cleanup, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The page checks the assignment itself (operator-pages-check-assignment.test.ts).
vi.mock('@/lib/auth', () => ({ getServerSession: async () => ({ user: { id: 'operator-1', assignments: ['ADMIN'] } }) }));
// Which Campaigns each queue takes is proven on a real Postgres
// (lifecycle-pages.real-db.test.tsx); here the two Campaign queues are told
// apart by their condition.
vi.mock('@/db', async () => ({ db: (await import('../../../../../tests/support/db-double')).dbDouble }));

import { rendered, statements } from '../../../../../tests/support/db-double';
import AdminCampaignLifecycleQueuePage from './page';

const reads = {
  campaign: { findMany: vi.fn() },
  cancellationRequest: { findMany: vi.fn() },
};

beforeEach(() => {
  statements.select.mockImplementation(async ({ table, where }) => {
    if (table === 'CancellationRequest') return reads.cancellationRequest.findMany();
    // The flagged queue's condition is an EXISTS over the Flags; the double
    // cannot render its subquery, so it is told apart by failing to.
    let lifecycleStatus: unknown;
    try {
      lifecycleStatus = rendered(where).params[0];
    } catch {
      lifecycleStatus = undefined;
    }
    return reads.campaign.findMany({ where: lifecycleStatus === 'SUSPENDED' ? { lifecycleStatus } : { flags: true } });
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/**
 * ticket 25 (map.md FFI-07b/07: "Layar Admin menjatuhkan/mencabut
 * Suspension" -- 0 hasil). Three groups: Campaigns with an open Flag
 * (candidates for Suspension), Campaigns already SUSPENDED (candidates for
 * lifting), and pending Cancellation requests -- each links to the detail
 * page that acts on it.
 */
describe('AdminCampaignLifecycleQueuePage', () => {
  it('lists a flagged Campaign under "menunggu keputusan suspension", linking to its detail page', async () => {
    vi.mocked(reads.campaign.findMany).mockImplementation(((args: {
      where: { flags?: unknown; lifecycleStatus?: unknown };
    }) => {
      if (args.where.flags) {
        return Promise.resolve([
          { id: 'c1', slug: 'sumur-desa', title: 'Sumur untuk Desa' },
        ]);
      }
      return Promise.resolve([]);
    }) as never);
    vi.mocked(reads.cancellationRequest.findMany).mockResolvedValue([] as never);

    render(await AdminCampaignLifecycleQueuePage());

    expect(screen.getByText(/menunggu keputusan suspension/i)).toBeDefined();
    const row = screen.getByText('Sumur untuk Desa').closest('tr')!;
    const link = within(row).getByRole('link', { name: /tinjau/i });
    expect(link.getAttribute('href')).toBe('/admin/campaigns/lifecycle/sumur-desa');
  });

  it('lists a SUSPENDED Campaign under "bisa dicabut"', async () => {
    vi.mocked(reads.campaign.findMany).mockImplementation(((args: {
      where: { flags?: unknown; lifecycleStatus?: unknown };
    }) => {
      if (args.where.lifecycleStatus) {
        return Promise.resolve([
          { id: 'c2', slug: 'bantuan-banjir', title: 'Bantuan Banjir' },
        ]);
      }
      return Promise.resolve([]);
    }) as never);
    vi.mocked(reads.cancellationRequest.findMany).mockResolvedValue([] as never);

    render(await AdminCampaignLifecycleQueuePage());

    expect(screen.getByText(/bisa dicabut/i)).toBeDefined();
    expect(screen.getByText('Bantuan Banjir')).toBeDefined();
  });

  it('lists a pending Cancellation request under its own section', async () => {
    vi.mocked(reads.campaign.findMany).mockResolvedValue([] as never);
    vi.mocked(reads.cancellationRequest.findMany).mockResolvedValue([
      {
        id: 'req-1',
        reason: 'Sudah tidak butuh dana lagi.',
        campaign: { slug: 'sumur-desa', title: 'Sumur untuk Desa' },
      },
    ] as never);

    render(await AdminCampaignLifecycleQueuePage());

    expect(screen.getByText(/pengajuan cancellation/i)).toBeDefined();
    const row = screen.getByText('Sumur untuk Desa').closest('tr')!;
    const link = within(row).getByRole('link', { name: /tinjau/i });
    expect(link.getAttribute('href')).toBe('/admin/campaigns/lifecycle/sumur-desa');
  });

  it('says so when every queue is empty rather than showing empty tables', async () => {
    vi.mocked(reads.campaign.findMany).mockResolvedValue([] as never);
    vi.mocked(reads.cancellationRequest.findMany).mockResolvedValue([] as never);

    render(await AdminCampaignLifecycleQueuePage());

    expect(screen.getAllByText(/tidak ada/i).length).toBeGreaterThan(0);
  });
});
