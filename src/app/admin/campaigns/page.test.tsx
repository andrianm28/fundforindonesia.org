import { render, screen, cleanup, within } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { CampaignStatus } from '@/generated/prisma/client';

// The page checks the assignment itself (operator-pages-check-assignment.test.ts).
vi.mock('@/lib/auth', () => ({ getServerSession: async () => ({ user: { id: 'operator-1', assignments: ['ADMIN'] } }) }));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    campaign: {
      findMany: vi.fn(),
    },
    // The counted progress figure asks which Payments are beta money (ticket 94).
    payment: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

import { prisma } from '@/lib/prisma';
import AdminCampaignsPage from './page';

describe('AdminCampaignsPage actions', () => {
  afterEach(() => {
    cleanup();
  });

  it('offers no way to delete a Campaign, since a Campaign stops only through its lifecycle (ADR 0016)', async () => {
    vi.mocked(prisma.campaign.findMany).mockResolvedValue([
      {
        id: 'campaign-1',
        slug: 'sumur-desa',
        title: 'Sumur untuk Desa',
        lifecycleStatus: 'ACTIVE',
        deadline: null,
        targetAmount: 10_000_000,
        collectedAmount: 2_500_000,
        createdAt: new Date('2026-09-01T00:00:00.000Z'),
        creator: { name: 'Budi', email: 'budi@test.com' },
      },
    ] as any);

    render(await AdminCampaignsPage());

    const row = screen.getByText('Sumur untuk Desa').closest('tr')!;
    expect(within(row).getByText('Lihat')).toBeDefined();
    expect(within(row).queryByText(/hapus/i)).toBeNull();
  });

  // rilis-1-benda 66: Urgent is set on any Active Campaign, and the queue at
  // /admin/campaigns/lifecycle lists only the flagged, suspended and
  // cancelling ones, so this table is where an Admin finds the rest.
  it("links each Campaign to its lifecycle screen, where an Admin sets Urgent, handles Flags and Suspension", async () => {
    vi.mocked(prisma.campaign.findMany).mockResolvedValue([
      {
        id: 'campaign-1',
        slug: 'sumur-desa',
        title: 'Sumur untuk Desa',
        lifecycleStatus: 'ACTIVE',
        deadline: null,
        targetAmount: 10_000_000,
        collectedAmount: 2_500_000,
        createdAt: new Date('2026-09-01T00:00:00.000Z'),
        creator: { name: 'Budi', email: 'budi@test.com' },
      },
    ] as never);

    render(await AdminCampaignsPage());

    const row = screen.getByText('Sumur untuk Desa').closest('tr')!;
    expect(within(row).getByRole('link', { name: 'Kelola' }).getAttribute('href')).toBe(
      '/admin/campaigns/lifecycle/sumur-desa',
    );
  });
});

describe('AdminCampaignsPage status badges', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  function row(title: string, lifecycleStatus: CampaignStatus, deadline: Date | null = null) {
    return {
      id: title,
      slug: title,
      title,
      lifecycleStatus,
      deadline,
      targetAmount: 10_000_000,
      collectedAmount: 0,
      createdAt: new Date('2026-09-01T00:00:00.000Z'),
      creator: { name: 'Budi', email: 'budi@test.com' },
    };
  }

  async function badgeOf(title: string): Promise<string> {
    const tr = screen.getByText(title).closest('tr')!;
    return within(tr).getAllByRole('cell')[2].textContent ?? '';
  }

  it('shows each Campaign Status by its Indonesian badge label', async () => {
    const statuses: [CampaignStatus, string][] = [
      ['DRAFT', 'Draf'],
      ['SUBMITTED', 'Diajukan'],
      ['REJECTED', 'Perlu revisi'],
      ['ACTIVE', 'Aktif'],
      ['SUSPENDED', 'Ditangguhkan'],
      ['CANCELLED', 'Ditarik'],
      ['COMPLETED', 'Selesai'],
      ['EXPIRED', 'Berakhir'],
    ];
    vi.mocked(prisma.campaign.findMany).mockResolvedValue(
      statuses.map(([status]) => row(`campaign-${status}`, status)) as any,
    );

    render(await AdminCampaignsPage());

    for (const [status, label] of statuses) {
      expect(await badgeOf(`campaign-${status}`)).toBe(label);
    }
  });

  it('shows an Active Campaign past its deadline as Expired, before anyone records it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-25T12:00:00Z'));
    vi.mocked(prisma.campaign.findMany).mockResolvedValue([
      row('lapsed', 'ACTIVE', new Date('2026-09-24T12:00:00Z')),
      row('running', 'ACTIVE', new Date('2026-09-26T12:00:00Z')),
    ] as any);

    render(await AdminCampaignsPage());

    expect(await badgeOf('lapsed')).toBe('Berakhir');
    expect(await badgeOf('running')).toBe('Aktif');
  });

  // rilis-1-benda 72: /campaign/[slug]/edit never existed. The owner edits at
  // /akun/kampanye-saya/[slug]; an Admin works through the lifecycle screen.
  it('has no link to the dead /campaign/[slug]/edit route', async () => {
    vi.mocked(prisma.campaign.findMany).mockResolvedValue([
      {
        id: 'campaign-1',
        slug: 'sumur-desa',
        title: 'Sumur untuk Desa',
        lifecycleStatus: 'DRAFT',
        deadline: null,
        targetAmount: 10_000_000,
        collectedAmount: 0,
        createdAt: new Date('2026-09-01T00:00:00.000Z'),
        creator: { name: 'Budi', email: 'budi@test.com' },
      },
    ] as never);

    const { container } = render(await AdminCampaignsPage());

    expect(container.querySelector('a[href$="/edit"]')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Edit' })).toBeNull();
  });
});
