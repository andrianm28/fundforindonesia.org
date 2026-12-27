import { render, screen, cleanup, within } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';

const { findPayout, findSubject } = vi.hoisted(() => ({ findPayout: vi.fn(), findSubject: vi.fn() }));
vi.mock('@/db', () => ({ db: { query: { payout: { findFirst: findPayout } } } }));
// Which Campaign or Trip is read is pinned on a real database (pages.real-db.test.tsx).
vi.mock('@/lib/payout-subject-lookup', () => ({ loadPayoutSubject: findSubject }));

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
import AdminPayoutDetailPage from './page';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const DRAFT_PAYOUT = {
  id: 'payout-1',
  campaignId: 'campaign-1',
  volunteerTripId: null,
  amount: 5_000_000,
  description: 'Untuk material sumur',
  status: 'DRAFT',
  createdAt: new Date('2026-09-20T00:00:00.000Z'),
  requestedById: 'fundraiser-1',
  approvedById: null,
  approvedAt: null,
  approvedProvider: null,
  approvedProviderBalance: null,
  completedById: null,
  completedAt: null,
  proofImage: null,
  requestedBy: { name: 'Budi' },
  bankAccount: { bankCode: 'BCA', accountName: 'Budi Santoso' },
  balanceChecks: [] as Array<{
    id: string;
    provider: string;
    recordedBalance: number;
    checkedAt: Date;
    checkedBy: { name: string };
  }>,
  accountReveals: [] as Array<{ id: string; revealedAt: Date; revealedBy: { name: string } }>,
  supportingNote: null as string | null,
  revisionReason: null as string | null,
  revisionRequestedAt: null as Date | null,
  documents: [] as Array<{ id: string; label: string; contentType: string; sizeBytes: number; uploadedAt: Date }>,
};

type Named = { name: string };
type Fixture = typeof DRAFT_PAYOUT & {
  approvedBy?: Named;
  completedBy?: Named;
  usageReport?: Record<string, unknown> | null;
  revisionReason: string | null;
};

/** The fixture in the shape the relational query answers. */
function serve(row: Record<string, unknown> | null) {
  if (!row) return findPayout.mockResolvedValue(undefined);
  const { requestedBy, approvedBy, completedBy, usageReport, balanceChecks, accountReveals, ...columns } =
    row as unknown as Fixture;
  findPayout.mockResolvedValue({
    ...columns,
    user_requestedById: requestedBy,
    user_approvedById: approvedBy ?? null,
    user_completedById: completedBy ?? null,
    usageReports: usageReport ? [usageReport] : [],
    payoutBalanceChecks: balanceChecks.map(({ checkedBy, ...check }) => ({ ...check, user: checkedBy })),
    payoutAccountReveals: accountReveals.map(({ revealedBy, ...reveal }) => ({ ...reveal, user: revealedBy })),
  });
}

const CAMPAIGN = { type: 'campaign', slug: 'sumur-desa', title: 'Sumur untuk Desa' };

describe('AdminPayoutDetailPage', () => {
  it('404s when the Payout does not exist', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-1', assignments: ['ADMIN'] } } as never);
    serve(null);

    await expect(AdminPayoutDetailPage({ params: Promise.resolve({ id: 'nope' }) })).rejects.toThrow(
      'NEXT_NOT_FOUND',
    );
  });

  it('shows a DRAFT Campaign Payout with its Campaign, requester and bank account, and the approve form', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-2', assignments: ['ADMIN'] } } as never);
    serve(DRAFT_PAYOUT);
    findSubject.mockResolvedValue(CAMPAIGN);

    render(await AdminPayoutDetailPage({ params: Promise.resolve({ id: 'payout-1' }) }));

    expect(screen.getByText('Sumur untuk Desa')).toBeDefined();
    expect(screen.getByText('Budi')).toBeDefined();
    expect(screen.getByText(/BCA.*Budi Santoso/)).toBeDefined();
    expect(screen.getByText(/Rp5\.000\.000/)).toBeDefined();
    // The approve form is rendered for a DRAFT payout when the viewer is a
    // different Admin than the requester.
    expect(screen.getByLabelText(/^penyedia pembayaran$/i)).toBeDefined();
  });

  it("shows the Fundraiser's note and supporting papers as links through the ACL route, never a storage path (PKS Pasal 4.5)", async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-2', assignments: ['ADMIN'] } } as never);
    serve({
      ...DRAFT_PAYOUT,
      supportingNote: 'RAB terlampir',
      documents: [{ id: 'doc-1', label: 'Nota pembelian', contentType: 'application/pdf', sizeBytes: 10, uploadedAt: new Date('2026-09-21T00:00:00.000Z') }],
    });
    findSubject.mockResolvedValue(CAMPAIGN);

    render(await AdminPayoutDetailPage({ params: Promise.resolve({ id: 'payout-1' }) }));

    expect(screen.getByText('RAB terlampir')).toBeDefined();
    expect(screen.getByRole('link', { name: 'Nota pembelian' }).getAttribute('href')).toBe('/api/documents/doc-1');
  });

  it('offers "Minta revisi" on a DRAFT Payout to a different Admin', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-2', assignments: ['ADMIN'] } } as never);
    serve(DRAFT_PAYOUT);
    findSubject.mockResolvedValue(CAMPAIGN);

    render(await AdminPayoutDetailPage({ params: Promise.resolve({ id: 'payout-1' }) }));

    expect(screen.getByRole('button', { name: 'Minta revisi' })).toBeDefined();
  });

  it('says a REVISION_REQUESTED Payout waits for the Fundraiser, with the reason, and offers no approval', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-2', assignments: ['ADMIN'] } } as never);
    serve({
      ...DRAFT_PAYOUT,
      status: 'REVISION_REQUESTED',
      revisionReason: 'Lampirkan RAB yang terbaru',
      revisionRequestedAt: new Date('2026-09-22T00:00:00.000Z'),
    });
    findSubject.mockResolvedValue(CAMPAIGN);

    render(await AdminPayoutDetailPage({ params: Promise.resolve({ id: 'payout-1' }) }));

    expect(screen.getByText(/Lampirkan RAB yang terbaru/)).toBeDefined();
    expect(screen.getByText(/Dana belum bergerak/)).toBeDefined();
    expect(screen.queryByRole('button', { name: /setujui pencairan/i })).toBeNull();
    expect(screen.queryByLabelText(/^penyedia pembayaran$/i)).toBeNull();
  });

  it('never selects the Bank Account number or a storage path into the page payload (ticket 89: the number is opened only by the explicit reveal action)', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-2', assignments: ['ADMIN'] } } as never);
    serve(DRAFT_PAYOUT);
    findSubject.mockResolvedValue(CAMPAIGN);

    render(await AdminPayoutDetailPage({ params: Promise.resolve({ id: 'payout-1' }) }));

    const [query] = findPayout.mock.calls[0]!;
    expect(query.with.bankAccount).toEqual({ columns: { bankCode: true, accountName: true } });
    expect(query.with.documents.columns).toEqual({ id: true, label: true, contentType: true, sizeBytes: true, uploadedAt: true });
  });

  it('resolves a Volunteer Trip Payout through the Trip lookup, not the Campaign one', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-2', assignments: ['ADMIN'] } } as never);
    serve({
      ...DRAFT_PAYOUT,
      campaignId: null,
      volunteerTripId: 'trip-1',
    });
    findSubject.mockResolvedValue({ type: 'trip', slug: 'trip-lombok', title: 'Trip ke Lombok' });

    render(await AdminPayoutDetailPage({ params: Promise.resolve({ id: 'payout-1' }) }));

    expect(screen.getByText('Trip ke Lombok')).toBeDefined();
  });

  it('shows the complete form, with the approving Admin, for an APPROVED Payout', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-3', assignments: ['ADMIN'] } } as never);
    serve({
      ...DRAFT_PAYOUT,
      status: 'APPROVED',
      approvedById: 'admin-2',
      approvedAt: new Date('2026-09-21T00:00:00.000Z'),
      approvedProvider: 'sumopod',
      approvedProviderBalance: 8_000_000,
      approvedBy: { name: 'Admin Dua' },
    });
    findSubject.mockResolvedValue(CAMPAIGN);

    render(await AdminPayoutDetailPage({ params: Promise.resolve({ id: 'payout-1' }) }));

    expect(screen.getByText(/Admin Dua/)).toBeDefined();
    expect(screen.getByLabelText(/referensi transaksi/i)).toBeDefined();
  });

  it('shows a read-only summary, no form, for a COMPLETED Payout', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-4', assignments: ['ADMIN'] } } as never);
    serve({
      ...DRAFT_PAYOUT,
      status: 'COMPLETED',
      approvedById: 'admin-2',
      approvedAt: new Date('2026-09-21T00:00:00.000Z'),
      completedById: 'admin-3',
      completedAt: new Date('2026-09-22T00:00:00.000Z'),
      proofImage: 'TRX-001 — Ditransfer via BCA',
      approvedBy: { name: 'Admin Dua' },
      completedBy: { name: 'Admin Tiga' },
    });
    findSubject.mockResolvedValue(CAMPAIGN);

    render(await AdminPayoutDetailPage({ params: Promise.resolve({ id: 'payout-1' }) }));

    expect(screen.getByText(/TRX-001/)).toBeDefined();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says the Usage Report has not been sent yet, for a COMPLETED Campaign Payout with none', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-4', assignments: ['ADMIN'] } } as never);
    serve({
      ...DRAFT_PAYOUT,
      status: 'COMPLETED',
      approvedById: 'admin-2',
      completedById: 'admin-3',
      proofImage: 'TRX-001',
      approvedBy: { name: 'Admin Dua' },
      completedBy: { name: 'Admin Tiga' },
      usageReport: null,
    });
    findSubject.mockResolvedValue(CAMPAIGN);

    render(await AdminPayoutDetailPage({ params: Promise.resolve({ id: 'payout-1' }) }));

    expect(screen.getByText(/belum mengirim Usage Report/)).toBeDefined();
  });

  it('shows the Usage Report and a way to mark it dipertanyakan, for a COMPLETED Campaign Payout that has one', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-4', assignments: ['ADMIN'] } } as never);
    serve({
      ...DRAFT_PAYOUT,
      status: 'COMPLETED',
      approvedById: 'admin-2',
      completedById: 'admin-3',
      proofImage: 'TRX-001',
      approvedBy: { name: 'Admin Dua' },
      completedBy: { name: 'Admin Tiga' },
      usageReport: {
        id: 'ur-1',
        narrative: 'Dana dipakai untuk material sumur.',
        lineItems: [{ label: 'Material', amount: 5_000_000 }],
        beneficiaryCount: 30,
        photos: ['https://example.com/bukti.jpg'],
        disputedAt: null,
        disputedReason: null,
      },
    });
    findSubject.mockResolvedValue(CAMPAIGN);

    render(await AdminPayoutDetailPage({ params: Promise.resolve({ id: 'payout-1' }) }));

    expect(screen.getByText('Dana dipakai untuk material sumur.')).toBeDefined();
    expect(screen.getByRole('button', { name: /Tandai dipertanyakan/ })).toBeDefined();
  });

  it('shows the dispute reason for an already-disputed Usage Report, with no button to dispute it again', async () => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-4', assignments: ['ADMIN'] } } as never);
    serve({
      ...DRAFT_PAYOUT,
      status: 'COMPLETED',
      approvedById: 'admin-2',
      completedById: 'admin-3',
      proofImage: 'TRX-001',
      approvedBy: { name: 'Admin Dua' },
      completedBy: { name: 'Admin Tiga' },
      usageReport: {
        id: 'ur-1',
        narrative: 'Dana dipakai untuk material sumur.',
        lineItems: [{ label: 'Material', amount: 5_000_000 }],
        beneficiaryCount: 30,
        photos: ['https://example.com/bukti.jpg'],
        disputedAt: new Date('2026-09-25T00:00:00.000Z'),
        disputedReason: 'Foto tidak sesuai narasi.',
      },
    });
    findSubject.mockResolvedValue(CAMPAIGN);

    render(await AdminPayoutDetailPage({ params: Promise.resolve({ id: 'payout-1' }) }));

    expect(screen.getByText(/Foto tidak sesuai narasi\./)).toBeDefined();
    expect(screen.queryByRole('button', { name: /Tandai dipertanyakan/ })).toBeNull();
  });

  describe('balance check history (ticket 30)', () => {
    it('shows the "menunggu saldo penyedia" marker and the check history for a DRAFT Payout with an unresolved short check', async () => {
      vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-2', assignments: ['ADMIN'] } } as never);
      serve({
        ...DRAFT_PAYOUT,
        balanceChecks: [
          {
            id: 'check-2',
            provider: 'sumopod',
            recordedBalance: 3_000_000,
            checkedAt: new Date('2026-09-27T00:00:00.000Z'),
            checkedBy: { name: 'Admin Dua' },
          },
          {
            id: 'check-1',
            provider: 'sumopod',
            recordedBalance: 2_000_000,
            checkedAt: new Date('2026-09-25T00:00:00.000Z'),
            checkedBy: { name: 'Admin Dua' },
          },
        ],
      });
      findSubject.mockResolvedValue(CAMPAIGN);

      render(await AdminPayoutDetailPage({ params: Promise.resolve({ id: 'payout-1' }) }));

      expect(screen.getByText(/Menunggu saldo penyedia/)).toBeDefined();
      expect(screen.getByText(/Rp3\.000\.000/)).toBeDefined();
      expect(screen.getByText(/Rp2\.000\.000/)).toBeDefined();
    });

    it('shows no marker or history for a Payout that has never been checked', async () => {
      vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-2', assignments: ['ADMIN'] } } as never);
      serve(DRAFT_PAYOUT);
      findSubject.mockResolvedValue(CAMPAIGN);

      render(await AdminPayoutDetailPage({ params: Promise.resolve({ id: 'payout-1' }) }));

      expect(screen.queryByText(/Menunggu saldo penyedia/)).toBeNull();
      expect(screen.queryByText(/Riwayat cek saldo/)).toBeNull();
    });

    it('keeps the history visible once the Payout is APPROVED, but drops the "menunggu" marker -- resolution is read off the status', async () => {
      vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-3', assignments: ['ADMIN'] } } as never);
      serve({
        ...DRAFT_PAYOUT,
        status: 'APPROVED',
        approvedById: 'admin-2',
        approvedAt: new Date('2026-09-28T00:00:00.000Z'),
        approvedProvider: 'sumopod',
        approvedProviderBalance: 8_000_000,
        approvedBy: { name: 'Admin Dua' },
        balanceChecks: [
          {
            id: 'check-1',
            provider: 'sumopod',
            recordedBalance: 2_000_000,
            checkedAt: new Date('2026-09-25T00:00:00.000Z'),
            checkedBy: { name: 'Admin Dua' },
          },
        ],
      });
      findSubject.mockResolvedValue(CAMPAIGN);

      render(await AdminPayoutDetailPage({ params: Promise.resolve({ id: 'payout-1' }) }));

      expect(screen.queryByText(/Menunggu saldo penyedia/)).toBeNull();
      expect(screen.getByText(/Rp2\.000\.000/)).toBeDefined();
    });
  });

  describe('account number reveal history (M2 drill: reveal tercatat without SQL)', () => {
    it('lists every reveal of the account number with who and when, newest first as loaded', async () => {
      vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-2', assignments: ['ADMIN'] } } as never);
      serve({
        ...DRAFT_PAYOUT,
        accountReveals: [
          { id: 'rev-2', revealedAt: new Date('2026-10-29T03:15:00.000Z'), revealedBy: { name: 'Admin Dua' } },
          { id: 'rev-1', revealedAt: new Date('2026-10-28T02:00:00.000Z'), revealedBy: { name: 'Admin Satu' } },
        ],
      });
      findSubject.mockResolvedValue(CAMPAIGN);

      render(await AdminPayoutDetailPage({ params: Promise.resolve({ id: 'payout-1' }) }));

      const history = screen.getByRole('region', { name: /riwayat buka nomor rekening/i });
      const items = within(history).getAllByRole('listitem');
      expect(items).toHaveLength(2);
      expect(items[0].textContent).toContain('Admin Dua');
      expect(items[0].textContent).toContain('29 Oktober 2026');
      expect(items[0].textContent).toContain('10.15 WIB');
      expect(items[1].textContent).toContain('Admin Satu');
    });

    it('says the number has never been opened when there is no reveal', async () => {
      vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'admin-2', assignments: ['ADMIN'] } } as never);
      serve(DRAFT_PAYOUT);
      findSubject.mockResolvedValue(CAMPAIGN);

      render(await AdminPayoutDetailPage({ params: Promise.resolve({ id: 'payout-1' }) }));

      expect(screen.getByRole('region', { name: /riwayat buka nomor rekening/i }).textContent).toMatch(
        /belum pernah dibuka/i,
      );
    });
  });
});
