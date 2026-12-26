// @vitest-environment node
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  abuseThreshold,
  akadWakaf,
  bankAccountVerificationRequest,
  document,
  fundraisingPermit,
  identityVerification,
  kindAuthorisation,
  partnerOrganisation,
  verificationChecklistItem,
  verificationRequest,
} from '@/db/schema';
import {
  addBankAccount,
  addCampaign,
  addCategory,
  addDonation,
  addUser,
} from '../../../tests/support/moderation-world';
import {
  createRealDrizzleDb,
  TEST_DATABASE_URL,
  useFieldKeys,
  type RealDrizzleDb,
} from '../../../tests/support/real-drizzle-db';

/**
 * The reads of the Verifier's and Admin's screens on a real Postgres. Every
 * condition has a row beside it that only the condition keeps out. What each
 * screen offers is pinned by its own page.test.tsx.
 */
const { holder, view } = vi.hoisted(() => ({
  holder: { db: null as unknown as object },
  view: { akad: null as null | Record<string, unknown> },
}));

vi.mock('@/db', () => ({ db: new Proxy({}, { get: (_t, key) => Reflect.get(holder.db, key) }) }));
vi.mock('@/lib/prisma', () => ({ prisma: { donation: { count: async () => 0 } } }));
vi.mock('@/lib/auth', () => ({
  getServerSession: async () => ({ user: { id: 'op', assignments: ['ADMIN', 'VERIFIER'] } }),
}));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('@/components/akad-wakaf/AkadWakafView', () => ({
  AkadWakafView: (props: Record<string, unknown>) => {
    view.akad = props;
    return null;
  },
}));

import DashboardPage from '../admin/page';
import AdminCampaignsPage from '../admin/campaigns/page';
import ThresholdsPage from '../admin/abuse-thresholds/page';
import ModerationPage from './page';
import QueuePage from './campaigns/page';
import DetailPage from './campaigns/[id]/page';
import RenewalPage from './kind-authorisations/page';
import AkadPage from '../akad-wakaf/[token]/page';

const DAY = 24 * 60 * 60 * 1000;
const inDays = (n: number) => new Date(Date.now() + n * DAY);
const detail = async (id: string) =>
  renderToStaticMarkup(await DetailPage({ params: Promise.resolve({ id }) }));
/** The number on a dashboard card: the first element after its title. */
const card = (html: string, title: string) => new RegExp(`${title}</p><p[^>]*>([^<]*)<`).exec(html)?.[1];

describe.skipIf(!TEST_DATABASE_URL)('moderation and oversight screens -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[moderation pages] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('moderation_pages');
    holder.db = world.db;
    const { db } = world;
    await addUser(db, 'other', 'Orang Lain');
    await addUser(db, 'owner', 'Budi Pemilik', { createdAt: new Date('2026-01-01T00:00:00Z') });
    await addUser(db, 'op', 'Sari Operator');
    await addCategory(db);

    await db.insert(partnerOrganisation).values([
      { id: 'yayasan', name: 'Yayasan Penaung', fundraiserId: 'op', registeredById: 'op' },
      { id: 'lain', name: 'Lembaga Lain', fundraiserId: 'other', registeredById: 'op' },
    ]);
    const window = { validFrom: inDays(-100), recordedById: 'op' };
    await db.insert(fundraisingPermit).values([
      // Holds the Kind of `utama`, and lapses within 30 days.
      { id: 'permit', partnerOrganisationId: 'yayasan', number: '1', issuer: 'x', kinds: ['DONATION'], validTo: inDays(10), ...window },
      { id: 'no-kinds', partnerOrganisationId: 'lain', number: '2', issuer: 'x', kinds: null, validTo: inDays(12), ...window },
    ]);
    const grant = { documentReference: 'ref', validFrom: inDays(-100), grantedById: 'op' };
    await db.insert(kindAuthorisation).values([
      { id: 'ka-near', partnerOrganisationId: 'yayasan', kind: 'ZAKAT', validTo: inDays(5), ...grant },
      { id: 'ka-far', partnerOrganisationId: 'lain', kind: 'WAKAF', validTo: inDays(200), ...grant },
    ]);

    await addCampaign(db, 'utama', 'Sumur Utama', {
      kind: 'DONATION', collectingEntityId: 'yayasan', collectedAmount: 700_000, createdAt: new Date('2026-09-02T00:00:00Z'),
      galleryImages: null,
    });
    await addCampaign(db, 'lain', 'Atap Sekolah Lain', {
      creatorId: 'other', collectingEntityId: 'lain', createdAt: new Date('2026-09-01T00:00:00Z'),
    });
    await addCampaign(db, 'selesai', 'Jembatan Selesai', { creatorId: 'other', createdAt: new Date('2026-08-01T00:00:00Z') });
    // Test money inside the stored counter of `utama`.
    await addDonation(db, 'uji', 'utama', { amount: 200_000 }, [{ sandbox: true, amount: 200_000 }]);

    await db.insert(verificationChecklistItem).values([
      { id: 'butir-lama', label: 'Butir lama', position: 1, requiresDocument: true },
      { id: 'butir-lain', label: 'Butir lain', position: 2, requiresDocument: true },
    ]);
    const request = (id: string, campaignId: string, over: Record<string, unknown> = {}) => ({
      id,
      campaignId,
      isFirst: true,
      checklist: [{ id: 'butir-lama', label: `Checklist ${id}`, required: true, position: 1, ticked: false }],
      ...over,
    });
    await db.insert(verificationRequest).values([
      request('lain-open', 'lain', { submittedAt: new Date('2026-09-03T00:00:00Z') }),
      request('utama-decided', 'utama', { outcome: 'APPROVED', submittedAt: new Date('2026-09-09T00:00:00Z') }),
      request('utama-open', 'utama', { submittedAt: new Date('2026-09-02T00:00:00Z'), isFirst: false }),
      request('selesai-decided', 'selesai', { outcome: 'REJECTED' }),
    ]);
    await db.insert(identityVerification).values({
      userId: 'other', verifierId: 'op', verifiedAt: new Date('2026-08-01T00:00:00Z'),
    });
    const paper = (id: string, over: Partial<typeof document.$inferInsert>) => ({
      id, label: `Berkas ${id}`, contentType: 'application/pdf', sizeBytes: 1, storagePath: `ab/${id}`, ...over,
    });
    await db.insert(document).values([
      paper('milik-utama', { campaignId: 'utama', checklistItemId: 'butir-lama' }),
      paper('milik-lain', { campaignId: 'lain', checklistItemId: 'butir-lama' }),
      paper('lembaga-yayasan', { partnerOrganisationId: 'yayasan' }),
      paper('lembaga-lain', { partnerOrganisationId: 'lain' }),
    ]);

    for (const [id, owner] of [['bank-1', 'owner'], ['bank-2', 'other']]) await addBankAccount(db, id!, owner!);
    await db.insert(bankAccountVerificationRequest).values([
      { bankAccountId: 'bank-1', submittedById: 'owner' },
      { bankAccountId: 'bank-2', submittedById: 'other', outcome: 'APPROVED' },
    ]);

    await db.insert(abuseThreshold).values([
      { kind: 'DONATION_REVIEW_AMOUNT', value: 60_000_000, setById: 'other', setAt: new Date('2026-09-01T03:00:00Z') },
      { kind: 'DONATION_REVIEW_AMOUNT', value: 75_000_000, setById: 'op', setAt: new Date('2026-09-20T03:00:00Z') },
    ]);

    await addDonation(db, 'wakaf-lain', 'lain', { amount: 1, guestName: 'Wakif Lain' });
    await addDonation(db, 'wakaf-akun', 'utama', { amount: 500_000, donorId: 'owner' });
    await addDonation(db, 'wakaf-anonim', 'selesai', { amount: 2, anonymisedAt: new Date() });
    await db.insert(akadWakaf).values([
      { donationId: 'wakaf-lain', token: 'tok-lain' },
      { donationId: 'wakaf-akun', token: 'tok-akun', createdAt: new Date('2026-09-26T10:00:00.000Z') },
      { donationId: 'wakaf-anonim', token: 'tok-anonim' },
    ]);
  });
  afterAll(async () => {
    await world?.drop();
  });

  it('counts every account and Campaign on the Admin dashboard', async () => {
    const html = renderToStaticMarkup(await DashboardPage());

    expect(card(html, 'Total Pengguna')).toBe('3');
    expect(card(html, 'Total Kampanye')).toBe('3');
  });

  it('lists the Admin Campaigns newest first, with the creator and the real money only', async () => {
    const html = renderToStaticMarkup(await AdminCampaignsPage());

    const at = ['Sumur Utama', 'Atap Sekolah Lain', 'Jembatan Selesai'].map((title) => html.indexOf(title));
    expect(at).toEqual([...at].sort((a, b) => a - b));
    const row = html.slice(at[0]!, at[1]!);
    expect(row).toContain('Budi Pemilik');
    expect(row).toContain('owner@example.test');
    expect(row).toContain('500.000');
    expect(row).not.toContain('700.000');
  });

  it('shows the latest limit of a kind and who set it', async () => {
    const html = renderToStaticMarkup(await ThresholdsPage());

    expect(html).toContain('75000000');
    expect(html).toContain('Terakhir diubah oleh Sari Operator');
    expect(html).not.toContain('Orang Lain');
  });

  it('counts only the open requests, and names the permits lapsing soon', async () => {
    const html = renderToStaticMarkup(await ModerationPage());

    expect(card(html, 'Kampanye Menunggu Review')).toBe('2');
    expect(card(html, 'Rekening Menunggu Verifikasi')).toBe('1');
    // Two permits and one Kind Authorisation.
    expect(card(html, 'Izin Akan Berakhir')).toBe('3');
  });

  it('queues the open requests, oldest submission first', async () => {
    const html = renderToStaticMarkup(await QueuePage());

    expect(html.indexOf('Sumur Utama')).toBeGreaterThan(-1);
    expect(html.indexOf('Sumur Utama')).toBeLessThan(html.indexOf('Atap Sekolah Lain'));
    expect(html).not.toContain('Jembatan Selesai');
    expect(html).toContain('Budi Pemilik');
    expect(html).toContain('Pengajuan ulang');
  });

  it("shows one Campaign with its own open request, papers and Collecting Entity", async () => {
    const html = await detail('utama');

    for (const own of [
      'Budi Pemilik',
      'owner@example.test',
      'Yayasan Penaung',
      'Memegang Fundraising Permit yang berlaku',
      'Checklist utama-open',
      'Berkas milik-utama',
      'Berkas lembaga-yayasan',
    ]) {
      expect(html).toContain(own);
    }
    for (const foreign of ['Checklist utama-decided', 'Checklist lain-open', 'Berkas milik-lain', 'Berkas lembaga-lain']) {
      expect(html).not.toContain(foreign);
    }
    // Another account's Identity Verification is not this Fundraiser's.
    expect(html).not.toContain('Identitas Fundraiser sudah diverifikasi');
    await expect(detail('tidak-ada')).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('reads an organisation whose permit names no Kind, and one with no open request', async () => {
    expect(await detail('lain')).toContain('Belum memegang Fundraising Permit');
    expect(await detail('selesai')).not.toContain('Checklist selesai-decided');
  });

  it('lists the Kind Authorisations due, with their organisation', async () => {
    const html = renderToStaticMarkup(await RenewalPage());

    expect(html).toContain('Yayasan Penaung');
    expect(html).not.toContain('Lembaga Lain');
  });

  it('prints the Akad Wakaf its token names', async () => {
    const open = async (token: string) => {
      renderToStaticMarkup(await AkadPage({ params: Promise.resolve({ token }) }));
      return view.akad;
    };

    expect(await open('tok-akun')).toEqual({
      wakifName: 'Budi Pemilik',
      amount: 500_000,
      purpose: 'Sumur Utama',
      nazhirName: 'Yayasan Penaung',
      createdAt: '2026-09-26T10:00:00.000Z',
    });
    expect(await open('tok-lain')).toMatchObject({ wakifName: 'Wakif Lain', nazhirName: 'Lembaga Lain' });
    expect(await open('tok-anonim')).toMatchObject({ wakifName: 'Wakif anonim', nazhirName: '' });
    await expect(open('tok-hilang')).rejects.toThrow('NEXT_NOT_FOUND');
  });

  // Last in the file: it adds Campaigns the counts above do not expect.
  it('stops the Admin list at the 50 newest Campaigns', async () => {
    for (let n = 1; n <= 48; n += 1) {
      await addCampaign(world.db, `isi-${n}`, `Isian ${n}`, { createdAt: new Date('2026-10-01T00:00:00Z') });
    }

    const html = renderToStaticMarkup(await AdminCampaignsPage());

    expect(html).toContain('(50 kampanye)');
    expect(html).toContain('Atap Sekolah Lain');
    expect(html).not.toContain('Jembatan Selesai');
  });
});
