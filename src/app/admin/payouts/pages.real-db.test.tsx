// @vitest-environment node
import { renderToStaticMarkup } from 'react-dom/server';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  bankAccount, campaign, category, document, payout, payoutAccountReveal, payoutBalanceCheck,
  usageReport, user, volunteerTrip,
} from '@/db/schema';
import { sealBankAccountNumber, sealUserEmail } from '@/lib/contact-fields';
import { loadPayoutSubject, loadPayoutSubjects } from '@/lib/payout-subject-lookup';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../../tests/support/real-drizzle-db';

/**
 * The Admin's Payout queue and detail page, the subject lookup they share, and
 * the balance read, on a real Postgres. What the detail page offers per status
 * is pinned by [id]/page.test.tsx.
 */
const { holder, session } = vi.hoisted(() => ({
  holder: { db: null as unknown },
  session: { user: { id: 'admin', assignments: ['ADMIN'] as string[] } },
}));

vi.mock('@/db', () => ({ db: new Proxy({}, { get: (_t, key) => Reflect.get(holder.db as object, key) }) }));
vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn(async () => session) }));
vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import { GET as getBalance } from '@/app/api/balance/route';
import QueuePage from './page';
import DetailPage from './[id]/page';

const NUMBER = '5550001112';
const detail = async (id: string) => renderToStaticMarkup(await DetailPage({ params: Promise.resolve({ id }) }));

describe.skipIf(!TEST_DATABASE_URL)('Admin Payout screens -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[payout pages] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('payout_pages');
    holder.db = world.db;
    const { db } = world;
    const names: Array<[string, string]> = [
      ['owner', 'Budi'], ['approver', 'Sari'], ['completer', 'Tono'], ['admin', 'Ana'],
    ];
    await db.insert(user).values(
      names.map(([id, name]) => ({
        id, name, donationBalance: id === 'admin' ? 1_371_884 : 7, ...sealUserEmail(`${id}@example.test`),
      })),
    );
    await db.insert(category).values({ slug: 'bencana', name: 'Bencana Alam', icon: 'x' });
    const text = { description: 'd', story: 's', coverImage: '/uploads/a.jpg' };
    const camp = { ...text, targetAmount: 1_000_000, category: 'bencana', creatorId: 'owner' };
    await db.insert(campaign).values([
      { ...camp, id: 'other', slug: 'lain', title: 'Campaign Lain' },
      { ...camp, id: 'well', slug: 'sumur-desa', title: 'Sumur untuk Desa' },
    ]);
    const trip = { ...text, destination: 'x', itinerary: 'x', tripFeeAmount: 1, fundraiserId: 'owner' };
    await db.insert(volunteerTrip).values([
      { ...trip, id: 'other', slug: 'trip-lain', title: 'Trip Lain' },
      { ...trip, id: 'lombok', slug: 'trip-lombok', title: 'Trip ke Lombok' },
    ]);
    await db.insert(bankAccount).values({
      id: 'acc', ownerId: 'owner', bankCode: 'BCA', accountName: 'Budi Santoso', ...sealBankAccountNumber(NUMBER),
    });
    const base = { campaignId: 'well', bankAccountId: 'acc', amount: 5_000_000, requestedById: 'owner' };
    const at = (day: number) => new Date(Date.UTC(2026, 8, day));
    await db.insert(payout).values([
      { ...base, id: 'later', description: 'diajukan kedua', createdAt: at(21) },
      { ...base, id: 'first', description: 'diajukan pertama', createdAt: at(20), supportingNote: 'RAB terlampir' },
      { ...base, id: 'revise', description: 'perlu revisi', status: 'REVISION_REQUESTED', createdAt: at(22) },
      {
        ...base, id: 'trip', campaignId: null, volunteerTripId: 'lombok', description: 'trip fee', status: 'APPROVED',
        approvedById: 'approver', createdAt: at(23),
      },
      {
        ...base, id: 'done', description: 'sudah selesai', status: 'COMPLETED', approvedById: 'approver',
        completedById: 'completer', approvedProvider: 'sumopod', approvedProviderBalance: 8_000_000,
        proofImage: 'TRX-001', createdAt: at(1),
      },
      { ...base, id: 'no', description: 'sudah ditolak', status: 'REJECTED', createdAt: at(2) },
      { ...base, id: 'failed', description: 'sudah gagal', status: 'FAILED', createdAt: at(3) },
    ]);
    const paper = { contentType: 'application/pdf', sizeBytes: 1 };
    await db.insert(document).values([
      { ...paper, id: 'd2', storagePath: 'rahasia/2.pdf', payoutId: 'first', label: 'Kuitansi', uploadedAt: at(22) },
      { ...paper, id: 'd1', storagePath: 'rahasia/1.pdf', payoutId: 'first', label: 'Nota pembelian', uploadedAt: at(21) },
      { ...paper, id: 'd3', storagePath: 'rahasia/3.pdf', payoutId: 'later', label: 'Kertas Payout lain' },
    ]);
    const check = { checkedById: 'approver', provider: 'sumopod' };
    await db.insert(payoutBalanceCheck).values([
      { ...check, payoutId: 'first', recordedBalance: 2_000_000, checkedAt: at(25) },
      { ...check, payoutId: 'first', recordedBalance: 3_000_000, checkedAt: at(27) },
      { ...check, payoutId: 'trip', recordedBalance: 1_000_000, checkedAt: at(26) },
    ]);
    await db.insert(payoutAccountReveal).values([
      { payoutId: 'done', revealedById: 'approver', revealedAt: at(2) },
      { payoutId: 'done', revealedById: 'completer', revealedAt: at(3) },
      { payoutId: 'first', revealedById: 'admin', revealedAt: at(4) },
    ]);
    const report = { beneficiaryCount: 30, submittedById: 'owner', lineItems: [{ label: 'Material', amount: 5_000_000 }] };
    await db.insert(usageReport).values([
      { ...report, payoutId: 'done', narrative: 'Dana dipakai untuk sumur.', photos: null },
      { ...report, payoutId: 'no', narrative: 'Laporan Payout lain.', photos: [] },
    ]);
  });

  afterAll(async () => {
    await world?.drop();
  });

  it('queues only the three open statuses, oldest first, with the marker on the checked DRAFT row only', async () => {
    const html = renderToStaticMarkup(await QueuePage());

    const [waiting, revision, completion] = html.split(/<h2[^>]*>/).slice(1);
    expect(waiting).toContain('Menunggu persetujuan');
    expect(waiting!.indexOf('diajukan pertama')).toBeLessThan(waiting!.indexOf('diajukan kedua'));
    expect(revision).toContain('perlu revisi');
    expect(completion).toContain('trip fee');
    expect(completion).toContain('Trip ke Lombok');
    for (const closed of ['sudah selesai', 'sudah ditolak', 'sudah gagal']) expect(html).not.toContain(closed);
    expect(waiting).toContain('Sumur untuk Desa');
    expect(waiting).toContain('Budi');
    expect(waiting).toContain('BCA - Budi Santoso');
    expect(waiting).toContain('>Rp5.000.000<');
    const links = [...html.matchAll(/<a[^>]*href="([^"]*)"[^>]*>Tinjau<\/a>/g)].map((m) => m[1]);
    expect(links).toEqual(['first', 'later', 'revise', 'trip'].map((id) => `/admin/payouts/${id}`));
    expect(html).not.toContain('Tidak ada Payout di antrean ini.');
    // The APPROVED trip row has a check too, and carries no marker.
    expect(html.match(/Menunggu saldo penyedia/g)).toHaveLength(1);
    expect(html).not.toContain(NUMBER);
  });

  it('says so in a queue with no rows, and in that queue only', async () => {
    const move = (status: 'REJECTED' | 'REVISION_REQUESTED') =>
      world.db.update(payout).set({ status }).where(eq(payout.id, 'revise'));
    await move('REJECTED');
    try {
      const [waiting, revision, completion] = renderToStaticMarkup(await QueuePage()).split(/<h2[^>]*>/).slice(1);
      expect(revision).toContain('Tidak ada Payout di antrean ini.');
      expect(waiting + completion!).not.toContain('Tidak ada Payout di antrean ini.');
    } finally {
      await move('REVISION_REQUESTED');
    }
  });

  it("shows one Payout's own papers and checks, ordered, and never the number or a storage path", async () => {
    const html = await detail('first');

    expect(html).toContain('RAB terlampir');
    expect(html.indexOf('Nota pembelian')).toBeLessThan(html.indexOf('Kuitansi'));
    expect(html).not.toContain('Kertas Payout lain');
    expect(html.indexOf('3.000.000')).toBeLessThan(html.indexOf('2.000.000'));
    expect(html).not.toContain('1.000.000');
    expect(html).toContain('oleh Sari');
    expect(html).toContain('Dibuka Ana');
    expect(html).not.toContain('Dibuka Sari');
    expect(html).not.toContain(NUMBER);
    expect(html).not.toContain('rahasia');
  });

  it('shows who approved, completed and opened the number, newest first, and its own Usage Report', async () => {
    const html = await detail('done');

    expect(html).toContain('Sari · sumopod');
    expect(html).toContain('Tono');
    expect(html.indexOf('Dibuka Tono')).toBeLessThan(html.indexOf('Dibuka Sari'));
    expect(html).toContain('Dana dipakai untuk sumur.');
    expect(html).not.toContain('Laporan Payout lain.');
    expect(html).not.toContain(NUMBER);
  });

  it('404s an unknown Payout', async () => {
    await expect(detail('nope')).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('looks up each subject by its own id, and answers null or nothing when there is none', async () => {
    const { db } = world;
    const well = { campaignId: 'well', volunteerTripId: null };
    const lombok = { campaignId: null, volunteerTripId: 'lombok' };

    expect(await loadPayoutSubject(db, well)).toEqual({ type: 'campaign', slug: 'sumur-desa', title: 'Sumur untuk Desa' });
    expect(await loadPayoutSubject(db, lombok)).toEqual({ type: 'trip', slug: 'trip-lombok', title: 'Trip ke Lombok' });
    expect(await loadPayoutSubject(db, { campaignId: 'gone', volunteerTripId: null })).toBeNull();
    expect([...(await loadPayoutSubjects(db, [well, lombok])).keys()].sort()).toEqual(['campaign:well', 'trip:lombok']);
    expect((await loadPayoutSubjects(db, [])).size).toBe(0);
  });

  it("answers the signed-in User's own balance", async () => {
    expect(await (await getBalance()).json()).toEqual({ balance: 1_371_884 });
  });
});
