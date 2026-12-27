import { render, screen, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn() }));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    category: { findUnique: vi.fn() },
  },
}));
// The Category is still Prisma's (drizzle-migration 05D); the rest is read
// through `db`, answered below by table.
vi.mock('@/db', async () => ({ db: (await import('../../../../../tests/support/db-double')).dbDouble }));
vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  redirect: vi.fn((to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  }),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import { getServerSession } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { statements } from '../../../../../tests/support/db-double';
import ManageCampaignPage from './page';

const reads = {
  campaign: { findUnique: vi.fn() },
  verificationRequest: { count: vi.fn() },
  campaignUpdate: { count: vi.fn() },
  cancellationRequest: { count: vi.fn() },
};
const COUNTED = {
  VerificationRequest: reads.verificationRequest,
  CampaignUpdate: reads.campaignUpdate,
  CancellationRequest: reads.cancellationRequest,
};

/** Tickets 72 and 65: the Fundraiser's screen for one of their Campaigns. */
const CAMPAIGN = {
  id: 'c1',
  slug: 'sumur',
  title: 'Sumur Desa',
  story: 'Cerita yang cukup panjang untuk lolos dari batas minimal lima puluh karakter itu.',
  coverImage: '/uploads/cover.jpg',
  galleryImages: ['/uploads/g1-aa.jpg'],
  rejectionFinal: false,
  kind: 'DONATION',
  targetAmount: 50_000_000,
  category: 'bencana-alam',
  deadline: new Date('2099-12-31T16:59:59.999Z'),
  collectingEntityId: 'mitra-1',
  creatorId: 'u1',
  lifecycleStatus: 'DRAFT',
};

const page = () => ManageCampaignPage({ params: Promise.resolve({ slug: 'sumur' }) });

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ own: null, sponsors: [] })),
  );
  statements.select.mockImplementation(async ({ table }) => {
    if (table === 'Campaign') {
      const campaign = await reads.campaign.findUnique();
      return campaign ? [campaign] : [];
    }
    return [{ rows: await COUNTED[table as keyof typeof COUNTED].count() }];
  });
  vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'u1' } } as never);
  vi.mocked(reads.campaign.findUnique).mockResolvedValue(CAMPAIGN as never);
  vi.mocked(prisma.category.findUnique).mockResolvedValue({ name: 'Bencana Alam' } as never);
  vi.mocked(reads.verificationRequest.count).mockResolvedValue(0 as never);
  vi.mocked(reads.campaignUpdate.count).mockResolvedValue(1 as never);
  vi.mocked(reads.cancellationRequest.count).mockResolvedValue(0 as never);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the Fundraiser manage page', () => {
  it('sends a signed-out visitor to sign in', async () => {
    vi.mocked(getServerSession).mockResolvedValue(null);
    await expect(page()).rejects.toThrow('NEXT_REDIRECT /login');
  });

  it('answers 404 for another Fundraiser, the same as for a Campaign that does not exist', async () => {
    vi.mocked(reads.campaign.findUnique).mockResolvedValue({ ...CAMPAIGN, creatorId: 'someone-else' } as never);
    await expect(page()).rejects.toThrow('NEXT_NOT_FOUND');

    vi.mocked(reads.campaign.findUnique).mockResolvedValue(null as never);
    await expect(page()).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('does not let an Admin who is not the owner in', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-1', assignments: ['ADMIN'] } } as never);
    await expect(page()).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it.each(['DRAFT', 'REJECTED'])('offers the edit form for a %s Campaign', async (lifecycleStatus) => {
    vi.mocked(reads.campaign.findUnique).mockResolvedValue({ ...CAMPAIGN, lifecycleStatus } as never);

    render(await page());

    expect((screen.getByLabelText(/Judul Campaign/) as HTMLInputElement).value).toBe('Sumur Desa');
    expect((screen.getByLabelText(/Batas Waktu/) as HTMLInputElement).value).toBe('2099-12-31');
    expect(screen.getByTestId('edit-category').textContent).toContain('Bencana Alam');
    expect(screen.queryByRole('button', { name: 'Ajukan Perubahan' })).toBeNull();
  });

  it('shows the stored gallery in the edit form, and badges a revisable rejection Perlu revisi (PKS pasal 3.3, 3.4)', async () => {
    vi.mocked(reads.campaign.findUnique).mockResolvedValue({ ...CAMPAIGN, lifecycleStatus: 'REJECTED' } as never);

    render(await page());

    expect(screen.getAllByAltText('Gambar galeri')).toHaveLength(1);
    expect(screen.getByText('Perlu revisi')).toBeDefined();
  });

  it('closes the edit form on a Campaign rejected for good: badge Ditolak, nothing to edit or resubmit (PKS pasal 3.4)', async () => {
    vi.mocked(reads.campaign.findUnique).mockResolvedValue({
      ...CAMPAIGN,
      lifecycleStatus: 'REJECTED',
      rejectionFinal: true,
    } as never);

    render(await page());

    expect(screen.getByText('Ditolak')).toBeDefined();
    expect(screen.getByTestId('manage-not-editable').textContent).toContain('ditolak secara final');
    expect(screen.queryByRole('button', { name: 'Simpan Perubahan' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Simpan dan Ajukan ke Verifier' })).toBeNull();
  });

  it('offers the change request form for an Active Campaign, not the edit form', async () => {
    vi.mocked(reads.campaign.findUnique).mockResolvedValue({ ...CAMPAIGN, lifecycleStatus: 'ACTIVE' } as never);

    render(await page());

    expect(screen.getByRole('button', { name: 'Ajukan Perubahan' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Simpan Perubahan' })).toBeNull();
  });

  it('says a change request is waiting', async () => {
    vi.mocked(reads.campaign.findUnique).mockResolvedValue({ ...CAMPAIGN, lifecycleStatus: 'ACTIVE' } as never);
    vi.mocked(reads.verificationRequest.count).mockResolvedValue(1 as never);

    render(await page());

    expect(screen.getByTestId('change-request-waiting')).toBeDefined();
  });

  it('treats an Active Campaign past its deadline as Expired: nothing to edit or ask', async () => {
    vi.mocked(reads.campaign.findUnique).mockResolvedValue({
      ...CAMPAIGN,
      lifecycleStatus: 'ACTIVE',
      deadline: new Date('2020-01-01T00:00:00Z'),
    } as never);

    render(await page());

    expect(screen.queryByRole('button', { name: 'Ajukan Perubahan' })).toBeNull();
    expect(screen.getByTestId('manage-not-editable')).toBeDefined();
  });

  it('tells a Fundraiser with a Submitted Campaign to withdraw it first', async () => {
    vi.mocked(reads.campaign.findUnique).mockResolvedValue({ ...CAMPAIGN, lifecycleStatus: 'SUBMITTED' } as never);

    render(await page());

    expect(screen.getByTestId('manage-not-editable').textContent).toContain('ditarik dulu');
    expect(screen.queryByRole('button', { name: 'Simpan Perubahan' })).toBeNull();
  });

  it.each(['COMPLETED', 'SUSPENDED', 'CANCELLED', 'EXPIRED'])(
    'says plainly that a %s Campaign cannot be edited, without asking for a withdrawal',
    async (lifecycleStatus) => {
      vi.mocked(reads.campaign.findUnique).mockResolvedValue({ ...CAMPAIGN, lifecycleStatus } as never);

      render(await page());

      const note = screen.getByTestId('manage-not-editable').textContent ?? '';
      expect(note).toContain('tidak dapat diedit');
      expect(note).not.toContain('ditarik dulu');
    },
  );

  it('links an Active Campaign to its donations and to writing an update', async () => {
    vi.mocked(reads.campaign.findUnique).mockResolvedValue({ ...CAMPAIGN, lifecycleStatus: 'ACTIVE' } as never);

    render(await page());

    expect(screen.getByRole('link', { name: 'Daftar donasi' }).getAttribute('href')).toBe('/akun/kampanye-saya/sumur/donasi');
    expect(screen.getByRole('link', { name: 'Tulis kabar' }).getAttribute('href')).toBe('/akun/kampanye-saya/sumur/kabar');
  });

  describe('ending the Campaign (ticket 65)', () => {
    it('offers Tandai Selesai and Ajukan Pembatalan on an Active Campaign', async () => {
      vi.mocked(reads.campaign.findUnique).mockResolvedValue({ ...CAMPAIGN, lifecycleStatus: 'ACTIVE' } as never);

      render(await page());

      expect(screen.getByRole('button', { name: 'Tandai Selesai' })).toBeDefined();
      expect(screen.getByRole('button', { name: 'Ajukan Pembatalan' })).toBeDefined();
      expect(screen.queryByTestId('complete-needs-update')).toBeNull();
    });

    it('warns up front when the Campaign has no Campaign Update yet', async () => {
      vi.mocked(reads.campaign.findUnique).mockResolvedValue({ ...CAMPAIGN, lifecycleStatus: 'ACTIVE' } as never);
      vi.mocked(reads.campaignUpdate.count).mockResolvedValue(0 as never);

      render(await page());

      expect(screen.getByTestId('complete-needs-update')).toBeDefined();
    });

    it('shows a waiting Cancellation request instead of the form', async () => {
      vi.mocked(reads.campaign.findUnique).mockResolvedValue({ ...CAMPAIGN, lifecycleStatus: 'ACTIVE' } as never);
      vi.mocked(reads.cancellationRequest.count).mockResolvedValue(1 as never);

      render(await page());

      expect(screen.getByTestId('cancellation-waiting')).toBeDefined();
      expect(screen.queryByRole('button', { name: 'Ajukan Pembatalan' })).toBeNull();
    });

    it.each(['DRAFT', 'SUBMITTED', 'REJECTED', 'COMPLETED', 'CANCELLED', 'SUSPENDED'])(
      'offers neither on a %s Campaign',
      async (lifecycleStatus) => {
        vi.mocked(reads.campaign.findUnique).mockResolvedValue({ ...CAMPAIGN, lifecycleStatus } as never);

        render(await page());

        expect(screen.queryByRole('button', { name: 'Tandai Selesai' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Ajukan Pembatalan' })).toBeNull();
      },
    );

    it('offers neither on an Active Campaign past its deadline, which is Expired', async () => {
      vi.mocked(reads.campaign.findUnique).mockResolvedValue({
        ...CAMPAIGN,
        lifecycleStatus: 'ACTIVE',
        deadline: new Date('2020-01-01T00:00:00Z'),
      } as never);

      render(await page());

      expect(screen.queryByRole('button', { name: 'Tandai Selesai' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Ajukan Pembatalan' })).toBeNull();
    });
  });
});
