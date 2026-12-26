// @vitest-environment node
import { asc, eq, sql } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as t from '@/db/schema';
import type { Database } from '@/db';
import { blockedStatements } from '../../../../tests/support/lock-wait';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../../tests/support/real-drizzle-db';

/**
 * What a Donor reads and removes of their own giving (drizzle-migration 06),
 * against a real Postgres, always with another Donor's and another Donation's
 * rows beside it.
 */

describe.skipIf(!TEST_DATABASE_URL)('Donor reads -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) console.warn('[donor reads real db] TEST_DATABASE_URL is not set: SKIPPED, not passing.');

  let real: RealDrizzleDb;
  let db: Database;
  let donorId = 'donor';

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    process.env.NEXTAUTH_SECRET ??= ['donor-reads', String(process.pid)].join('-');
    real = await createRealDrizzleDb('donor_reads');
    db = real.db;
    vi.doMock('@/db', () => ({ db }));
    vi.doMock('@/lib/auth', () => ({ getServerSession: async () => ({ user: { id: donorId } }) }));
    vi.doMock('@/lib/guest-donation-claim', () => ({ claimGuestDonations: async () => ({ verified: true }) }));
    vi.doMock('next/navigation', () => ({
      notFound: () => {
        throw new Error('NEXT_NOT_FOUND');
      },
      useRouter: () => ({ refresh: () => {} }),
    }));

    const { insertWithContact } = await import('@/db/contact-writes');
    for (const id of ['admin', 'donor', 'other', 'quiet']) {
      await insertWithContact(db, 'user', { id, name: `Nama ${id}`, email: `${id}@example.test` });
    }
    await db.insert(t.partnerOrganisation).values({ id: 'org', name: 'Yayasan Uji', fundraiserId: 'admin', registeredById: 'admin' });
    const campaign = { description: 'd', story: 's', targetAmount: 10_000_000, category: 'test', creatorId: 'admin', lifecycleStatus: 'ACTIVE' as const, collectingEntityId: 'org', updatedAt: new Date() };
    await db.insert(t.campaign).values([
      { ...campaign, id: 'c1', slug: 'sekolah', title: 'Sekolah', coverImage: '/a.jpg' },
      { ...campaign, id: 'c2', slug: 'sumur', title: 'Sumur', coverImage: '/b.jpg' },
    ]);

    const donations: Array<[string, string | null, string, number, string, 'PAID' | 'PENDING', boolean]> = [
      // id, donor, campaign, amount, status, Payment status, sandbox
      ['mine-1', 'donor', 'c1', 100_000, 'confirmed', 'PAID', false],
      ['mine-2', 'donor', 'c1', 50_000, 'confirmed', 'PAID', false],
      ['mine-pending', 'donor', 'c1', 900_000, 'pending', 'PENDING', false],
      ['mine-failed', 'donor', 'c2', 700_000, 'failed', 'PENDING', false],
      ['mine-sandbox', 'donor', 'c2', 3_000_000, 'confirmed', 'PAID', true],
      ['mine-c2', 'donor', 'c2', 25_000, 'confirmed', 'PAID', false],
      ['theirs', 'other', 'c2', 999_000, 'confirmed', 'PAID', false],
      ['guest-1', null, 'c1', 60_000, 'confirmed', 'PAID', false],
      ['guest-2', null, 'c2', 70_000, 'confirmed', 'PAID', false],
    ];
    let day = 0;
    for (const [id, donor, campaignId, amount, paymentStatus, status, sandbox] of donations) {
      const createdAt = new Date(Date.UTC(2026, 9, ++day));
      await insertWithContact(db, 'donation', {
        id,
        donorId: donor,
        campaignId,
        amount,
        paymentStatus,
        paymentMethod: 'qris',
        message: `doa ${id}`,
        createdAt,
        ...(donor ? {} : { guestName: `Tamu ${id}`, guestEmail: 'tamu@example.test', guestPhone: '0812' }),
      });
      await db.insert(t.payment).values({ donationId: id, provider: 'mock', method: 'qris_redirect', providerRef: `ref-${id}`, amount, status, sandbox, paidAt: status === 'PAID' ? createdAt : null, createdAt });
      if (paymentStatus === 'confirmed') {
        await db.insert(t.receipt).values({ id: `r-${id}`, donationId: id, token: `tok-${id}`, createdAt, sentAt: createdAt });
      }
      await db.insert(t.prayer).values({ donationId: id, campaignId, userId: donor, text: `doa ${id}` });
    }
    await db.insert(t.akadWakaf).values([
      { donationId: 'mine-c2', token: 'akad-mine' },
      { donationId: 'theirs', token: 'akad-theirs' },
    ]);
  }, 120_000);

  afterAll(async () => {
    await real?.drop();
  }, 60_000);

  const mine = async (query = '') => {
    const { GET } = await import('./mine/route');
    return GET(new NextRequest(`http://localhost/api/donations/mine${query}`));
  };

  it('lists only this Donor’s own, newest first, page by page, with exactly these fields', async () => {
    donorId = 'donor';
    const body = await (await mine('?limit=2')).json();
    expect(body).toEqual({
      donations: [
        {
          id: 'mine-c2', amount: 25_000, paymentMethod: 'qris', paymentStatus: 'confirmed', isAnonymous: false, message: 'doa mine-c2',
          createdAt: '2026-10-06T00:00:00.000Z', campaign: { title: 'Sumur', slug: 'sumur', coverImage: '/b.jpg' },
          receiptToken: 'tok-mine-c2', akadWakafToken: 'akad-mine',
        },
        {
          id: 'mine-sandbox', amount: 3_000_000, paymentMethod: 'qris', paymentStatus: 'confirmed', isAnonymous: false, message: 'doa mine-sandbox',
          createdAt: '2026-10-05T00:00:00.000Z', campaign: { title: 'Sumur', slug: 'sumur', coverImage: '/b.jpg' },
          receiptToken: 'tok-mine-sandbox', akadWakafToken: null,
        },
      ],
      total: 6,
      emailVerified: true,
      // Settled and counted only, biggest total first.
      supportedCampaigns: [
        { slug: 'sekolah', title: 'Sekolah', coverImage: '/a.jpg', totalAmount: 150_000, donationCount: 2 },
        { slug: 'sumur', title: 'Sumur', coverImage: '/b.jpg', totalAmount: 25_000, donationCount: 1 },
      ],
      page: 1,
      limit: 2,
      totalPages: 3,
    });
    const last = await (await mine('?limit=2&page=3')).json();
    expect(last.donations.map((d: { id: string }) => d.id)).toEqual(['mine-2', 'mine-1']);
    expect(last.donations.map((d: { receiptToken: string | null }) => d.receiptToken)).toEqual(['tok-mine-2', 'tok-mine-1']);
    donorId = 'quiet';
    expect(await (await mine()).json()).toMatchObject({ donations: [], total: 0, supportedCampaigns: [], limit: 10 });
  });

  it('refuses a page or limit that is not a number instead of answering every row', async () => {
    donorId = 'donor';
    await expect(mine('?limit=abc')).rejects.toThrow('must be numbers');
    await expect(mine('?page=abc')).rejects.toThrow('must be numbers');
  });

  it('a result token opens only its own Donation', async () => {
    const { default: Page } = await import('@/app/donasi/hasil/[token]/page');
    const { signPaymentResultToken } = await import('@/lib/money/payment-result-token');
    const render = async (id: string) =>
      renderToStaticMarkup(
        await Page({ params: Promise.resolve({ token: signPaymentResultToken(id, Date.now()) }), searchParams: Promise.resolve({}) }),
      );
    const html = await render('guest-1');
    expect(html).toContain('href="/campaign/sekolah"');
    expect(html).toContain('60.000');
    expect(html).toContain('ref-guest-1');
    expect(html).toContain('Pembayaran berhasil');
    expect(html).not.toContain('ref-guest-2');
    expect(html).not.toContain('Tamu');
    expect(await render('mine-pending')).toContain('ref-mine-pending');
    await expect(render('tidak-ada')).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('a receipt token reads only its own Donation, with exactly what is shown of it', async () => {
    const { receiptByToken } = await import('@/db/receipt-read');
    const { readDonationGuestEmail, readUserEmail } = await import('@/lib/contact-fields');
    const at = new Date('2026-10-08T00:00:00.000Z');
    const guest = (await receiptByToken(db, 'tok-guest-1'))!;
    expect(readDonationGuestEmail(guest.donation)).toBe('tamu@example.test');
    expect(guest).toEqual({
      id: 'r-guest-1',
      token: 'tok-guest-1',
      sentAt: at,
      lastSentAt: null,
      resendCount: 0,
      createdAt: at,
      donation: {
        id: 'guest-1',
        amount: 60_000,
        donorId: null,
        guestName: 'Tamu guest-1',
        guestEmailCiphertext: expect.any(String),
        guestEmailKeyId: 'enc-test',
        anonymisedAt: null,
        donor: null,
        campaign: { title: 'Sekolah', kind: 'DONATION', collectingEntity: { name: 'Yayasan Uji' } },
        payments: [{ sandbox: false }],
      },
    });
    const owned = (await receiptByToken(db, 'tok-mine-sandbox'))!;
    expect(owned.donation.donor).toMatchObject({ id: 'donor', name: 'Nama donor' });
    expect(readUserEmail(owned.donation.donor!)).toBe('donor@example.test');
    expect(owned.donation.payments).toEqual([{ sandbox: true }]);
    expect(await receiptByToken(db, 'tok-tidak-ada')).toBeNull();
  });

  it('stamps a resend on its own Receipt only', async () => {
    vi.doMock('@/lib/mail', () => ({ sendReportingFailure: async () => true }));
    const { POST } = await import('@/app/api/receipts/[token]/resend/route');
    const response = await POST(new NextRequest('http://localhost/x', { method: 'POST' }), {
      params: Promise.resolve({ token: 'tok-theirs' }),
    });
    expect(response.status).toBe(200);
    const stamped = await db.select({ id: t.receipt.id, n: t.receipt.resendCount }).from(t.receipt).orderBy(asc(t.receipt.id));
    expect(stamped.filter((r) => r.n !== 0)).toEqual([{ id: 'r-theirs', n: 1 }]);
  });

  const snapshot = async () => ({
    donations: await db.select().from(t.donation).orderBy(asc(t.donation.id)),
    prayers: await db.select().from(t.prayer).orderBy(asc(t.prayer.donationId)),
  });
  type Snapshot = Awaited<ReturnType<typeof snapshot>>;
  const CLEARED = {
    guestName: null,
    guestEmailHmac: null,
    guestEmailHmacKeyId: null,
    guestEmailCiphertext: null,
    guestEmailKeyId: null,
    guestPhoneCiphertext: null,
    guestPhoneKeyId: null,
    donorId: null,
    isAnonymous: true,
  };
  /** `before` with these Donations anonymised at `at`, and nothing else changed. */
  const anonymised = (before: Snapshot, ids: string[], at: Date) => ({
    donations: before.donations.map((d) => (ids.includes(d.id) ? { ...d, ...CLEARED, anonymisedAt: at } : d)),
    prayers: before.prayers.map((p) => (ids.includes(p.donationId) ? { ...p, userId: null } : p)),
  });
  const MINE = ['mine-1', 'mine-2', 'mine-c2', 'mine-failed', 'mine-pending', 'mine-sandbox'];

  it('anonymises in one transaction: nothing changes when the Prayer cannot be unlinked', async () => {
    const { anonymiseRegisteredDonor } = await import('@/lib/donor-anonymisation');
    const before = await snapshot();
    await db.execute(sql`CREATE FUNCTION refuse_prayer() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$`);
    await db.execute(sql`CREATE TRIGGER refuse_prayer BEFORE UPDATE ON "Prayer" FOR EACH ROW EXECUTE FUNCTION refuse_prayer()`);
    try {
      await expect(anonymiseRegisteredDonor(db, { userId: 'donor' })).rejects.toThrow();
    } finally {
      await db.execute(sql`DROP TRIGGER refuse_prayer ON "Prayer"`);
    }
    expect(await snapshot()).toEqual(before);
  });

  it('a Receipt token anonymises its own Guest Donation only, and can be used twice', async () => {
    const { anonymiseGuestDonor } = await import('@/lib/donor-anonymisation');
    const before = await snapshot();
    const now = new Date('2026-11-01T00:00:00.000Z');
    const call = () => anonymiseGuestDonor(db, { token: 'tok-guest-1', email: 'tamu@example.test', now });
    expect(await call()).toEqual({ status: 'anonymised', anonymisedCount: 1 });
    expect(await snapshot()).toEqual(anonymised(before, ['guest-1'], now));
    expect(await call()).toEqual({ status: 'already-anonymised', anonymisedCount: 0 });
    expect(await snapshot()).toEqual(anonymised(before, ['guest-1'], now));
  });

  it('leaves a Guest Donation alone when an account claims it just before the transaction', async () => {
    const { anonymiseGuestDonor } = await import('@/lib/donor-anonymisation');
    const claimed = new Proxy(db, {
      get: (target, key) =>
        key === 'transaction'
          ? async (...args: Parameters<Database['transaction']>) => {
              await target.update(t.donation).set({ donorId: 'other' }).where(eq(t.donation.id, 'guest-2'));
              return target.transaction(...args);
            }
          : Reflect.get(target, key),
    });
    const call = anonymiseGuestDonor(claimed, { token: 'tok-guest-2', email: 'tamu@example.test' });
    expect(await call).toEqual({ status: 'already-anonymised', anonymisedCount: 0 });
    const [row] = await db.select().from(t.donation).where(eq(t.donation.id, 'guest-2'));
    expect(row).toMatchObject({ donorId: 'other', guestName: 'Tamu guest-2', anonymisedAt: null });
    await db.update(t.donation).set({ donorId: null }).where(eq(t.donation.id, 'guest-2'));
  });

  it('counts a Donation once when two requests anonymise it at the same time', async () => {
    const { anonymiseGuestDonor } = await import('@/lib/donor-anonymisation');
    const holder = await real.pool.connect();
    await holder.query('BEGIN');
    await holder.query(`SELECT id FROM "Payment" WHERE "donationId" = 'guest-2' FOR UPDATE`);
    const call = () => anonymiseGuestDonor(db, { token: 'tok-guest-2', email: 'tamu@example.test' });
    const both = Promise.all([call(), call()]);
    // Both have chosen the Donation and are queued behind the Payment lock.
    expect(await blockedStatements(real.pool, 2, both)).toHaveLength(2);
    await holder.query('COMMIT');
    holder.release();
    expect((await both).map((r) => ('anonymisedCount' in r ? r.anonymisedCount : -1)).sort()).toEqual([0, 1]);
  });

  it('a registered Donor anonymises exactly their own rows, and can ask twice', async () => {
    const { anonymiseRegisteredDonor } = await import('@/lib/donor-anonymisation');
    const before = await snapshot();
    const now = new Date('2026-11-02T00:00:00.000Z');
    expect(await anonymiseRegisteredDonor(db, { userId: 'donor', now })).toEqual({ status: 'anonymised', anonymisedCount: 6 });
    expect(await snapshot()).toEqual(anonymised(before, MINE, now));
    expect(await anonymiseRegisteredDonor(db, { userId: 'donor' })).toEqual({ status: 'already-anonymised', anonymisedCount: 0 });
    expect(await snapshot()).toEqual(anonymised(before, MINE, now));
    expect((await db.select().from(t.donation).where(eq(t.donation.id, 'theirs')))[0]!.donorId).toBe('other');
  });
});
