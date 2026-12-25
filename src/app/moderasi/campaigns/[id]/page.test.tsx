import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import type { CampaignStatus } from '@/generated/prisma/client';

// The page checks the assignment itself (operator-pages-check-assignment.test.ts).
vi.mock('@/lib/auth', () => ({ getServerSession: async () => ({ user: { id: 'operator-1', assignments: ['VERIFIER'] } }) }));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    campaign: { findUnique: vi.fn() },
    verificationRequest: { findFirst: vi.fn() },
    identityVerification: { findUnique: vi.fn() },
    duplicateSimilarityThreshold: { findFirst: vi.fn() },
    document: { findMany: vi.fn(async () => []) },
    verificationChecklistItem: { findMany: vi.fn(async () => []) },
    campaignStatusChange: { findMany: vi.fn(async () => []) },
    $queryRaw: vi.fn(),
  },
}));

vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  useRouter: () => ({ refresh: vi.fn() }),
}));

import { prisma } from '@/lib/prisma';
import ModerasiCampaignDetailPage from './page';

function campaign(lifecycleStatus: CampaignStatus, overrides: Record<string, unknown> = {}) {
  return {
    id: 'campaign-1',
    slug: 'sumur-untuk-desa',
    title: 'Sumur untuk Desa',
    lifecycleStatus,
    deadline: null,
    coverImage: '',
    description: 'Deskripsi',
    story: 'Cerita',
    category: 'lingkungan',
    targetAmount: 10_000_000,
    createdAt: new Date('2026-09-01T00:00:00Z'),
    creatorId: 'creator-1',
    creator: { name: 'Budi', email: 'budi@test.com' },
    galleryImages: [] as string[],
    rejectionFinal: false,
    ...overrides,
  };
}

const PENDING_REQUEST = {
  id: 'verification-1',
  campaignId: 'campaign-1',
  submittedAt: new Date('2026-09-24T08:00:00Z'),
  outcome: 'PENDING',
  isFirst: true,
  // A request raised by a Fundraiser is a SUBMISSION; the System's
  // Verifikasi Tambahan is the third kind (prd-compliance 38), and what it
  // carries that a submission does not.
  kind: 'SUBMISSION' as 'SUBMISSION' | 'CHANGE' | 'AMOUNT_REVIEW',
  raisedByAmount: null as unknown,
  checklist: [
    { id: 'item-1', label: 'KTP penanggung jawab', required: true, position: 1, ticked: false },
    { id: 'item-2', label: 'Foto kondisi lapangan', required: false, position: 2, ticked: false },
  ],
};

async function renderFor(
  row: ReturnType<typeof campaign>,
  {
    request = null as typeof PENDING_REQUEST | null,
    identity = null as Record<string, unknown> | null,
    hints = [] as Record<string, unknown>[],
  } = {},
) {
  vi.mocked(prisma.campaign.findUnique).mockResolvedValue(row as any);
  vi.mocked(prisma.verificationRequest.findFirst).mockResolvedValue(request as any);
  vi.mocked(prisma.identityVerification.findUnique).mockResolvedValue(identity as any);
  vi.mocked(prisma.duplicateSimilarityThreshold.findFirst).mockResolvedValue(null as never);
  vi.mocked(prisma.$queryRaw).mockResolvedValue(hints as never);
  render(await ModerasiCampaignDetailPage({ params: Promise.resolve({ id: row.id }) }));
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the Collecting Entity on the moderation page (prd-compliance 10)', () => {
  const permit = (validTo: string) => ({
    kinds: ['DONATION'],
    validFrom: new Date('2026-01-01T00:00:00Z'),
    validTo: new Date(validTo),
  });

  it('names the sponsoring organisation of an individual Fundraiser, and that approving confirms it', async () => {
    await renderFor(
      campaign('SUBMITTED', {
        kind: 'DONATION',
        collectingEntity: { id: 'p', name: 'Yayasan Penaung', fundraiserId: 'other', permits: [permit('2099-01-01T00:00:00Z')] },
      }),
      { request: PENDING_REQUEST },
    );

    expect(screen.getByText('Yayasan Penaung (menaungi Fundraiser perorangan)')).toBeDefined();
    expect(screen.getByText('Memegang Fundraising Permit yang berlaku untuk Kind Donasi.')).toBeDefined();
    expect(screen.getByText(/Meloloskan pengajuan ini mengonfirmasi Yayasan Penaung sebagai Collecting Entity/)).toBeDefined();
  });

  it('warns when the Collecting Entity holds no permit valid now for the Kind', async () => {
    await renderFor(
      campaign('SUBMITTED', {
        kind: 'DONATION',
        collectingEntity: { id: 'p', name: 'YIEM', fundraiserId: 'creator-1', permits: [permit('2026-01-02T00:00:00Z')] },
      }),
      { request: PENDING_REQUEST },
    );

    expect(screen.getByText('YIEM (akun organisasi ini)')).toBeDefined();
    expect(
      screen.getByText('Belum memegang Fundraising Permit yang berlaku untuk Kind Donasi: Campaign ini tidak dapat diloloskan.'),
    ).toBeDefined();
  });

  it('says when the Campaign names none', async () => {
    await renderFor(campaign('ACTIVE', { kind: 'DONATION', collectingEntity: null }));

    expect(screen.getByText('Belum ada')).toBeDefined();
  });
});

describe('the moderation page of one Campaign', () => {
  it("renders the open request's checklist with tick boxes, a reason field, and approve and reject", async () => {    await renderFor(campaign('SUBMITTED'), { request: PENDING_REQUEST });

    expect(screen.getByText('Diajukan')).toBeDefined();
    const ktp = screen.getByRole('checkbox', { name: /KTP penanggung jawab/ }) as HTMLInputElement;
    expect(ktp.checked).toBe(false);
    expect(screen.getByRole('checkbox', { name: /Foto kondisi lapangan/ })).toBeDefined();
    expect(screen.getByText('Wajib')).toBeDefined();
    expect(screen.getByRole('textbox', { name: /Alasan penolakan/ })).toBeDefined();
    expect(screen.getByRole('button', { name: /Loloskan/ })).toBeDefined();
    expect(screen.getByRole('button', { name: /Tolak/ })).toBeDefined();
  });

  it('says why an amount review is open, and that deciding it does not freeze the Campaign (prd-compliance 38)', async () => {
    await renderFor(campaign('ACTIVE'), {
      request: {
        ...PENDING_REQUEST,
        kind: 'AMOUNT_REVIEW' as const,        isFirst: false,
        raisedByAmount: { cumulativeGross: 120_000_000, threshold: 100_000_000 },
      },
    });

    expect(screen.getByText('Verifikasi Tambahan')).toBeDefined();
    expect(screen.getByText(/tidak membekukan Campaign dan tidak memblokir donasi baru/)).toBeDefined();
    // The Gross the Verifier is judging the Campaign at, not a figure
    // recomputed from whatever has been collected since.
    expect(screen.getByText(/Rp120.000.000/)).toBeDefined();
    expect(screen.getByText(/Rp100.000.000/)).toBeDefined();
  });

  it('asks for an optional identity note when the Fundraiser has no Identity Verification yet', async () => {    await renderFor(campaign('SUBMITTED'), { request: PENDING_REQUEST });

    expect(screen.getByRole('textbox', { name: /Catatan verifikasi identitas/ })).toBeDefined();
  });

  it('says the identity was already verified, and asks for no note, when it was', async () => {
    await renderFor(campaign('SUBMITTED'), {
      request: PENDING_REQUEST,
      identity: { userId: 'creator-1', verifiedAt: new Date('2026-08-01T00:00:00Z') },
    });

    expect(screen.queryByRole('textbox', { name: /Catatan verifikasi identitas/ })).toBeNull();
    expect(screen.getByText(/Identitas Fundraiser sudah diverifikasi/)).toBeDefined();
  });

  it('approving sends the request id, the ticked items and the note', async () => {
    await renderFor(campaign('SUBMITTED'), { request: PENDING_REQUEST });

    fireEvent.click(screen.getByRole('checkbox', { name: /KTP penanggung jawab/ }));
    fireEvent.change(screen.getByRole('textbox', { name: /Catatan verifikasi identitas/ }), {
      target: { value: 'KTP cocok.' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Loloskan/ }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/moderasi/campaigns/campaign-1');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body)).toEqual({
      action: 'approve',
      requestId: 'verification-1',
      ticked: ['item-1'],
      identityNote: 'KTP cocok.',
    });
  });

  describe('required checklist items', () => {
    const TWO_REQUIRED = {
      ...PENDING_REQUEST,
      checklist: [
        { id: 'item-1', label: 'KTP penanggung jawab', required: true, position: 1, ticked: false },
        { id: 'item-2', label: 'Rencana anggaran', required: true, position: 2, ticked: false },
        { id: 'item-3', label: 'Foto kondisi lapangan', required: false, position: 3, ticked: false },
      ],
    };
    const approve = () => screen.getByRole('button', { name: /Loloskan/ }) as HTMLButtonElement;

    it('disables approve, and says which required items are unticked, until every one is ticked', async () => {
      await renderFor(campaign('SUBMITTED'), { request: TWO_REQUIRED });

      expect(approve().disabled).toBe(true);
      expect(
        screen.getByText('Centang semua butir wajib untuk meloloskan: KTP penanggung jawab, Rencana anggaran.'),
      ).toBeDefined();

      fireEvent.click(screen.getByRole('checkbox', { name: /KTP penanggung jawab/ }));
      expect(approve().disabled).toBe(true);
      expect(screen.getByText('Centang semua butir wajib untuk meloloskan: Rencana anggaran.')).toBeDefined();

      fireEvent.click(screen.getByRole('checkbox', { name: /Rencana anggaran/ }));
      expect(approve().disabled).toBe(false);
      expect(screen.queryByText(/Centang semua butir wajib/)).toBeNull();
    });

    it('does not ask the server when approve is clicked while disabled', async () => {
      await renderFor(campaign('SUBMITTED'), { request: TWO_REQUIRED });

      fireEvent.click(approve());

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('leaves reject available whatever is ticked', async () => {
      await renderFor(campaign('SUBMITTED'), { request: TWO_REQUIRED });

      expect((screen.getByRole('button', { name: /Tolak/ }) as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it('rejecting sends the reason', async () => {
    await renderFor(campaign('SUBMITTED'), { request: PENDING_REQUEST });

    fireEvent.change(screen.getByRole('textbox', { name: /Alasan penolakan/ }), {
      target: { value: 'KTP buram.' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Tolak/ }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      action: 'reject',
      requestId: 'verification-1',
      reason: 'KTP buram.',
    });
  });

  it('an ordinary rejection leaves the Campaign revisable: no final marker is sent (PKS pasal 3.4)', async () => {
    await renderFor(campaign('SUBMITTED'), { request: PENDING_REQUEST });

    fireEvent.change(screen.getByRole('textbox', { name: /Alasan penolakan/ }), { target: { value: 'KTP buram.' } });
    fireEvent.click(screen.getByRole('button', { name: /Tolak/ }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).final).toBeUndefined();
  });

  it('ticking "Tolak final" sends final: true with the rejection, and says the Fundraiser cannot resubmit', async () => {
    await renderFor(campaign('SUBMITTED'), { request: PENDING_REQUEST });

    const finalBox = screen.getByRole('checkbox', { name: /Tolak final/ });
    expect(finalBox.closest('label')?.textContent).toContain('tidak dapat diajukan ulang');
    fireEvent.click(finalBox);
    fireEvent.change(screen.getByRole('textbox', { name: /Alasan penolakan/ }), { target: { value: 'Penipuan.' } });
    fireEvent.click(screen.getByRole('button', { name: /Tolak/ }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      action: 'reject',
      reason: 'Penipuan.',
      final: true,
    });
  });

  it('never sends the final marker with an approval, even if it was ticked first', async () => {
    await renderFor(campaign('SUBMITTED'), { request: PENDING_REQUEST });

    fireEvent.click(screen.getByRole('checkbox', { name: /Tolak final/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /KTP penanggung jawab/ }));
    fireEvent.click(screen.getByRole('button', { name: /Loloskan/ }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).final).toBeUndefined();
  });

  it('refuses to reject without a reason before asking the server', async () => {
    await renderFor(campaign('SUBMITTED'), { request: PENDING_REQUEST });

    fireEvent.click(screen.getByRole('button', { name: /Tolak/ }));

    expect(await screen.findByText('Alasan penolakan wajib diisi.')).toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows the server's refusal", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Verification Request ini sudah diputuskan.' }), { status: 409 }),
    );
    await renderFor(campaign('SUBMITTED'), { request: PENDING_REQUEST });

    fireEvent.click(screen.getByRole('checkbox', { name: /KTP penanggung jawab/ }));
    fireEvent.click(screen.getByRole('button', { name: /Loloskan/ }));

    expect(await screen.findByText('Verification Request ini sudah diputuskan.')).toBeDefined();
  });

  it.each<CampaignStatus>(['DRAFT', 'ACTIVE', 'REJECTED', 'SUSPENDED', 'CANCELLED', 'COMPLETED', 'EXPIRED'])(
    'offers no decision for a %s Campaign with no open request',
    async (status) => {
      await renderFor(campaign(status));

      expect(screen.queryByRole('button', { name: /Loloskan/ })).toBeNull();
      expect(screen.queryByRole('checkbox')).toBeNull();
      expect(screen.getByText('Tidak ada Verification Request yang menunggu keputusan.')).toBeDefined();
    },
  );

  it('asks only for the open request of this Campaign', async () => {
    await renderFor(campaign('SUBMITTED'), { request: PENDING_REQUEST });

    expect(prisma.verificationRequest.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { campaignId: 'campaign-1', outcome: 'PENDING' } }),
    );
  });

  it('shows an Active Campaign past its deadline as Expired', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-25T12:00:00Z'));

    await renderFor(campaign('ACTIVE', { deadline: new Date('2026-09-24T12:00:00Z') }));

    expect(screen.getByText('Berakhir')).toBeDefined();
  });
});

/**
 * The duplicate hints a Verifier reads before ticking "bukan duplikat"
 * (prd-compliance 14, PRD FFI-05). Which Campaigns these are, and why each
 * one matched, is the lib's business; the page's is to show both plainly.
 */
describe('the duplicate hints on the moderation page', () => {
  it('names the Campaigns this one resembles, and why each one matched', async () => {
    await renderFor(campaign('SUBMITTED', { kind: 'DONATION' }), {
      request: PENDING_REQUEST,
      hints: [
        {
          id: 'campaign-2',
          slug: 'bantu-korban-banjir-jawa-barat',
          title: 'Bantu Korban Banjir Jawa Barat',
          lifecycleStatus: 'ACTIVE',
          reasons: ['SAME_FUNDRAISER', 'SIMILAR_TITLE'],
          titleSimilarity: 0.91,
        },
        {
          id: 'campaign-3',
          slug: 'rumah-sihat-untuk-mba-sari',
          title: 'Rumah Sihat untuk Mbak Sari',
          lifecycleStatus: 'ACTIVE',
          reasons: ['SAME_BENEFICIARY'],
          titleSimilarity: 0.12,
        },
      ],
    });

    expect(screen.getByText('Bantu Korban Banjir Jawa Barat')).toBeDefined();
    expect(screen.getByText(/Fundraiser sama/)).toBeDefined();
    expect(screen.getByText(/Judul mirip 91%/)).toBeDefined();
    expect(screen.getByText('Rumah Sihat untuk Mbak Sari')).toBeDefined();
    expect(screen.getByText(/Nama penerima manfaat sama/)).toBeDefined();
    // The Verifier's other question: is the duplicate still live?
    expect(screen.getAllByText('Active')).toHaveLength(2);
  });

  it('says nothing resembles it, rather than showing an empty box', async () => {
    await renderFor(campaign('SUBMITTED', { kind: 'DONATION' }), { request: PENDING_REQUEST, hints: [] });

    expect(screen.getByText(/Tidak ada Campaign lain yang mirip/)).toBeDefined();
  });

  it('shows the beneficiary name the hints are matched on', async () => {
    await renderFor(campaign('SUBMITTED', { kind: 'DONATION', beneficiaryName: 'Keluarga Mahdi' }), {
      request: PENDING_REQUEST,
    });

    expect(screen.getByText('Keluarga Mahdi')).toBeDefined();
  });

  it('shows the structured location and the beneficiaries the Fundraiser gave', async () => {
    await renderFor(
      campaign('SUBMITTED', {
        kind: 'DONATION',
        province: '33',
        regency: 'Kabupaten Banyumas',
        beneficiaryDescription: 'Warga RT 03 yang kesulitan air bersih',
        beneficiaryCount: 120,
      }),
      { request: PENDING_REQUEST },
    );

    expect(screen.getByText('Kabupaten Banyumas, Jawa Tengah')).toBeDefined();
    expect(screen.getByText(/Warga RT 03 yang kesulitan air bersih/)).toBeDefined();
    expect(screen.getByText(/120/)).toBeDefined();
  });

  it('falls back to the legacy free-text location, and says so when nothing was given', async () => {
    await renderFor(campaign('SUBMITTED', { kind: 'DONATION', location: 'Banyumas, Jawa Tengah' }), {
      request: PENDING_REQUEST,
    });
    expect(screen.getByText('Banyumas, Jawa Tengah')).toBeDefined();
    cleanup();

    await renderFor(campaign('SUBMITTED', { kind: 'DONATION' }), { request: PENDING_REQUEST });
    expect(screen.getByText('Lokasi')).toBeDefined();
    expect(screen.getAllByText('Belum diisi').length).toBeGreaterThan(0);
  });
});

/**
 * rilis-1-benda 66: the Verifier raises a Flag from this screen. Which
 * statuses can be flagged is the lifecycle module's list (ADR 0015: the
 * statuses an Admin can suspend from -- Active, Expired, Completed); the
 * page asks it rather than keeping a copy, so these cases pin the outcome.
 */
describe('the Flag form on the moderation page', () => {
  const flagButton = () => screen.queryByRole('button', { name: /pasang flag/i });

  it("offers a Flag on an Active Campaign, posted to that Campaign's flags route", async () => {
    await renderFor(campaign('ACTIVE'));

    fireEvent.change(screen.getByRole('textbox', { name: /alasan flag/i }), {
      target: { value: 'Foto sampul dipakai ulang.' },
    });
    fireEvent.click(screen.getByRole('button', { name: /pasang flag/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/campaigns/sumur-untuk-desa/flags');
    expect(JSON.parse(init.body)).toEqual({ reason: 'Foto sampul dipakai ulang.' });
  });

  it.each<CampaignStatus>(['EXPIRED', 'COMPLETED'])('offers a Flag on a %s Campaign too', async (status) => {
    await renderFor(campaign(status));

    expect(flagButton()).not.toBeNull();
  });

  it('offers a Flag on an Active Campaign whose deadline has passed, since it counts as Expired', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-25T12:00:00Z'));

    await renderFor(campaign('ACTIVE', { deadline: new Date('2026-09-24T12:00:00Z') }));

    expect(flagButton()).not.toBeNull();
  });

  it.each<CampaignStatus>(['DRAFT', 'SUBMITTED', 'REJECTED', 'SUSPENDED', 'CANCELLED'])(
    'offers no Flag on a %s Campaign',
    async (status) => {
      await renderFor(campaign(status));

      expect(flagButton()).toBeNull();
    },
  );

  it('keeps the Flag form beside an open Verification Request, since a review is when a Verifier finds a reason to flag', async () => {
    await renderFor(campaign('ACTIVE'), {
      request: { ...PENDING_REQUEST, kind: 'AMOUNT_REVIEW' as const, isFirst: false },
    });

    expect(screen.getByRole('button', { name: /loloskan/i })).toBeDefined();
    expect(flagButton()).not.toBeNull();
  });
});

describe('the story on the moderation page', () => {
  it('is shown as plain text, so markup a Fundraiser types never runs in a Verifier session', async () => {
    const story = 'Baris satu\n<img src=x onerror="window.__pwned=1">';
    await renderFor(campaign('SUBMITTED', { story }));
    expect(document.querySelector('img[src="x"]')).toBeNull();
    expect(screen.getByText(/Baris satu/).textContent).toBe(story);
  });
});

describe('the documents on the moderation page (ticket 64)', () => {
  const WITH_DOCUMENT_ITEM = {
    ...PENDING_REQUEST,
    checklist: [
      { id: 'ktp', label: 'KTP Fundraiser', required: true, position: 1, ticked: false, requiresDocument: true },
      { id: 'bukan-duplikat', label: 'Bukan duplikat', required: true, position: 2, ticked: false, requiresDocument: false },
    ],
  };
  const KTP_DOCUMENT = {
    id: 'doc-1',
    label: 'KTP Fundraiser',
    checklistItemId: 'ktp',
    contentType: 'application/pdf',
    sizeBytes: 250_000,
    uploadedAt: new Date('2026-10-28T03:00:00Z'),
  };
  const ktpBox = () => screen.getByRole('checkbox', { name: /KTP Fundraiser/ }) as HTMLInputElement;

  it('keeps a document item disabled, and says why, while the Fundraiser has uploaded nothing for it', async () => {
    vi.mocked(prisma.document.findMany).mockResolvedValue([] as never);
    await renderFor(campaign('SUBMITTED'), { request: WITH_DOCUMENT_ITEM });

    expect(ktpBox().disabled).toBe(true);
    expect(screen.getByText('Belum ada dokumen yang diunggah Fundraiser untuk butir ini.')).toBeDefined();
    expect(screen.getByText('Fundraiser belum mengunggah dokumen.')).toBeDefined();
    expect((screen.getByRole('checkbox', { name: /Bukan duplikat/ }) as HTMLInputElement).disabled).toBe(false);
  });

  it('enables the item once a document exists, linking it only through the ACL route', async () => {
    vi.mocked(prisma.document.findMany).mockResolvedValue([KTP_DOCUMENT] as never);
    await renderFor(campaign('SUBMITTED'), { request: WITH_DOCUMENT_ITEM });

    expect(ktpBox().disabled).toBe(false);
    const links = screen.getAllByRole('link').filter((a) => a.getAttribute('href')?.startsWith('/api/documents/'));
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.getAttribute('href')).toBe('/api/documents/doc-1');
      expect(link.getAttribute('target')).toBe('_blank');
    }
    expect(document.body.innerHTML).not.toMatch(/\/uploads\//);
  });

  it('judges a request snapshotted before ticket 64 by the current setting of its items', async () => {
    vi.mocked(prisma.document.findMany).mockResolvedValue([] as never);
    vi.mocked(prisma.verificationChecklistItem.findMany).mockResolvedValue([
      { id: 'item-1', requiresDocument: true },
      { id: 'item-2', requiresDocument: false },
    ] as never);
    await renderFor(campaign('SUBMITTED'), { request: PENDING_REQUEST });

    expect((screen.getByRole('checkbox', { name: /KTP penanggung jawab/ }) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('checkbox', { name: /Foto kondisi/ }) as HTMLInputElement).disabled).toBe(false);
    vi.mocked(prisma.verificationChecklistItem.findMany).mockResolvedValue([] as never);
  });
});

describe('what PKS pasal 3.3 and 3.4 add to the moderation page', () => {
  it('shows the status history, oldest first, so the Verifier sees how the Campaign got here', async () => {
    vi.mocked(prisma.campaignStatusChange.findMany).mockResolvedValue([
      { id: 'c1', action: 'SUBMITTED', final: false, capacity: 'FUNDRAISER', reason: null, createdAt: new Date('2026-09-01T01:00:00Z'), actor: { name: 'Budi' } },
      { id: 'c2', action: 'SUBMISSION_REJECTED', final: false, capacity: 'VERIFIER', reason: 'KTP buram.', createdAt: new Date('2026-09-02T01:00:00Z'), actor: { name: 'Sari' } },
      { id: 'c3', action: 'SUBMITTED', final: false, capacity: 'FUNDRAISER', reason: null, createdAt: new Date('2026-09-03T01:00:00Z'), actor: { name: 'Budi' } },
    ] as never);
    await renderFor(campaign('SUBMITTED'), { request: PENDING_REQUEST });

    const history = screen.getByRole('region', { name: 'Riwayat Status' });
    expect(Array.from(history.querySelectorAll('li > p:first-child')).map((p) => p.textContent)).toEqual([
      'Diajukan',
      'Perlu revisi',
      'Diajukan',
    ]);
    expect(history.textContent).toContain('KTP buram.');
    vi.mocked(prisma.campaignStatusChange.findMany).mockResolvedValue([] as never);
  });

  it('shows Disetujui in the history of an approved Campaign', async () => {
    vi.mocked(prisma.campaignStatusChange.findMany).mockResolvedValue([
      { id: 'c1', action: 'SUBMISSION_APPROVED', final: false, capacity: 'VERIFIER', reason: null, createdAt: new Date('2026-09-02T01:00:00Z'), actor: { name: 'Sari' } },
    ] as never);
    await renderFor(campaign('ACTIVE'));

    expect(screen.getByRole('region', { name: 'Riwayat Status' }).textContent).toContain('Disetujui');
    vi.mocked(prisma.campaignStatusChange.findMany).mockResolvedValue([] as never);
  });

  it('badges a final rejection Ditolak and a revisable one Perlu revisi', async () => {
    await renderFor(campaign('REJECTED', { rejectionFinal: true }));
    expect(screen.getByText('Ditolak', { selector: 'span' })).toBeTruthy();
    cleanup();
    await renderFor(campaign('REJECTED'));
    expect(screen.getByText('Perlu revisi', { selector: 'span' })).toBeTruthy();
  });

  it('shows the gallery and when the Fundraiser ticked the truth statement', async () => {
    await renderFor(campaign('SUBMITTED', { galleryImages: ['/uploads/lx1-ab.jpg', '/uploads/lx2-cd.png'] }), {
      request: { ...PENDING_REQUEST, truthStatementAcceptedAt: new Date('2026-09-24T01:30:00Z') } as never,
    });

    expect(screen.getAllByAltText('Galeri Sumur untuk Desa')).toHaveLength(2);
    expect(screen.getByText('Pernyataan Kebenaran Data')).toBeTruthy();
    expect(screen.getByText(/08\.30 WIB/)).toBeTruthy();
  });

  it('filters the gallery at render: only an upload path or an https URL is shown', async () => {
    await renderFor(
      campaign('SUBMITTED', {
        galleryImages: ['/uploads/lx1-ab.jpg', 'https://cdn.example.org/a.jpg', 'javascript:alert(1)', 'http://x.example/a.jpg', '/etc/passwd'],
      }),
    );

    expect(screen.getAllByAltText('Galeri Sumur untuk Desa')).toHaveLength(2);
  });

  it('shows no Galeri heading when every gallery entry is filtered out', async () => {
    await renderFor(campaign('SUBMITTED', { galleryImages: ['javascript:alert(1)'] }));

    expect(screen.queryByText('Galeri')).toBeNull();
  });

  it('says nothing of a truth statement on a request that predates it', async () => {
    await renderFor(campaign('SUBMITTED'), { request: PENDING_REQUEST });

    expect(screen.queryByText('Pernyataan Kebenaran Data')).toBeNull();
    expect(screen.queryByText('Galeri')).toBeNull();
  });
});
