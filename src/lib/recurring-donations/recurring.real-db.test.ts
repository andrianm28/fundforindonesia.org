// @vitest-environment node
import { asc, eq } from 'drizzle-orm';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as t from '@/db/schema';
import type { Database } from '@/db';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';

/**
 * Every condition of the recurring donation reads and writes, against a real
 * Postgres, each with a row it must leave out (drizzle-migration 06). The
 * billing rules themselves are in donasi-rutin-real-db.test.ts.
 */

const NOW = new Date('2026-11-15T03:00:00.000Z');
const day = (d: string) => new Date(`${d}T00:00:00.000Z`);

describe.skipIf(!TEST_DATABASE_URL)('recurring donation rows -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) console.warn('[recurring real db] TEST_DATABASE_URL is not set: SKIPPED, not passing.');

  let real: RealDrizzleDb;
  let db: Database;
  let service: typeof import('./service');
  let billing: typeof import('./billing');
  const createCharged = vi.fn();

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    process.env.NEXTAUTH_SECRET ??= ['recurring', String(process.pid)].join('-');
    real = await createRealDrizzleDb('recurring');
    db = real.db;
    vi.doMock('@/db', () => ({ db }));
    vi.doMock('@/lib/donations', async () => ({
      ...(await vi.importActual<typeof import('@/lib/donations')>('@/lib/donations')),
      donationsEnabled: () => true,
      sandboxInProductionReason: () => null,
    }));
    vi.doMock('@/lib/payments/active-provider', () => ({
      resolveActivePaymentProvider: async () => ({ provider: {}, enabledMethods: ['qris_redirect'] }),
    }));
    vi.doMock('@/lib/money/create-charged-donation', () => ({ createChargedDonation: createCharged }));
    service = await import('./service');
    billing = await import('./billing');

    const { insertWithContact } = await import('@/db/contact-writes');
    for (const id of ['admin', 'donor', 'other', 'full']) {
      await insertWithContact(db, 'user', { id, name: id, email: `${id}@example.test` });
    }
    await db.insert(t.partnerOrganisation).values({ id: 'org', name: 'Yayasan Uji', fundraiserId: 'admin', registeredById: 'admin' });
    await db.insert(t.fundraisingPermit).values({
      partnerOrganisationId: 'org',
      number: 'IZIN-1',
      issuer: 'Uji',
      kinds: ['DONATION'],
      validFrom: day('2020-01-01'),
      validTo: day('2099-01-01'),
      recordedById: 'admin',
    });
    await db.insert(t.campaign).values({
      id: 'c-1',
      slug: 'c-1',
      title: 'Satu',
      description: 'd',
      story: 's',
      coverImage: 'https://example.com/c.jpg',
      targetAmount: 10_000_000,
      category: 'test',
      creatorId: 'admin',
      lifecycleStatus: 'ACTIVE',
      collectingEntityId: 'org',
      updatedAt: new Date(),
    });
  }, 120_000);

  afterAll(async () => {
    await real?.drop();
  }, 60_000);

  async function recurring(donorId: string, over: Partial<typeof t.recurringDonation.$inferInsert> = {}) {
    const [row] = await db
      .insert(t.recurringDonation)
      .values({ donorId, campaignId: 'c-1', amount: 50_000, period: 'MONTHLY', startDate: day('2026-09-01'), ...over })
      .returning();
    return row!;
  }

  /** A cycle whose Donation holds these Payments. */
  async function cycle(
    recurringId: string,
    index: number,
    donationStatus: string,
    payments: Array<{ status: 'PENDING' | 'EXPIRED'; createdAt: string; expiresAt: string; url: string }>,
  ) {
    const id = `${recurringId}-d${index}`;
    await db.insert(t.donation).values({ id, amount: 50_000, paymentMethod: 'qris', paymentStatus: donationStatus, campaignId: 'c-1', donorId: 'donor' });
    for (const [n, p] of payments.entries()) {
      await db.insert(t.payment).values({
        donationId: id,
        provider: 'mock',
        method: 'qris_redirect',
        providerRef: `${id}-${n}`,
        amount: 50_000,
        status: p.status,
        createdAt: new Date(p.createdAt),
        expiresAt: new Date(p.expiresAt),
        redirectUrl: p.url,
      });
    }
    await db
      .insert(t.recurringDonationCycle)
      .values({ recurringId, cycleIndex: index, dueDate: day('2026-09-01'), donationId: id, createdAt: day('2026-09-01') });
  }

  const clear = () => db.delete(t.recurringDonation);

  it('counts only this Donor’s ACTIVE ones towards the limit', async () => {
    await clear();
    for (let i = 0; i < service.MAX_ACTIVE_RECURRING_PER_DONOR; i += 1) {
      await recurring('full');
      await recurring('donor', { status: 'STOPPED' });
    }
    const create = (donorId: string) =>
      service.createRecurringDonation(db, { donorId, campaignId: 'c-1', amount: 50_000, period: 'MONTHLY', startDate: day('2026-12-01'), now: NOW });
    expect(await create('full')).toEqual({ ok: false, error: 'too_many' });
    const made = await create('donor');
    expect(made).toEqual({ ok: true, id: expect.stringMatching(/^c[0-9a-z]{24}$/) });
  });

  it('lists this Donor’s own, newest cycles first and capped, with the open link only', async () => {
    await clear();
    const mine = await recurring('donor');
    await recurring('other');
    for (let index = 0; index < 13; index += 1) {
      await cycle(mine.id, index, 'pending', [
        { status: 'PENDING', createdAt: '2026-11-01T00:00:00Z', expiresAt: '2027-01-01T00:00:00Z', url: `https://pay.example.test/old${index}` },
        { status: 'PENDING', createdAt: '2026-11-02T00:00:00Z', expiresAt: '2027-01-01T00:00:00Z', url: `https://pay.example.test/open${index}` },
        { status: 'EXPIRED', createdAt: '2026-11-03T00:00:00Z', expiresAt: '2027-01-01T00:00:00Z', url: `https://pay.example.test/gone${index}` },
      ]);
    }
    const views = await service.listRecurringDonations(db, 'donor', NOW);
    expect(views.map((v) => v.id)).toEqual([mine.id]);
    expect(Object.keys(views[0]!)).toEqual(['id', 'campaign', 'amount', 'period', 'startDate', 'status', 'stoppedAt', 'cycles']);
    expect(views[0]!.campaign).toEqual({ id: 'c-1', slug: 'c-1', title: 'Satu' });
    expect(views[0]!.cycles.map((c) => c.cycleIndex)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect(views[0]!.cycles[0]).toEqual({ cycleIndex: 12, dueDate: day('2026-09-01'), status: 'PENDING', payUrl: 'https://pay.example.test/open12' });
  });

  it('stops only the named row of the named Donor, and keeps the first stop time', async () => {
    await clear();
    const mine = await recurring('donor');
    const sibling = await recurring('donor');
    const theirs = await recurring('other');
    const read = async (id: string) => (await db.select().from(t.recurringDonation).where(eq(t.recurringDonation.id, id)))[0]!;

    expect(await service.stopRecurringDonation(db, { id: theirs.id, donorId: 'donor' }, NOW)).toEqual({ ok: false, error: 'not_found' });
    expect(await service.stopRecurringDonation(db, { id: mine.id, donorId: 'donor' }, NOW)).toEqual({ ok: true });
    expect(await service.stopRecurringDonation(db, { id: mine.id, donorId: 'donor' }, new Date())).toEqual({ ok: true });
    expect(await read(mine.id)).toMatchObject({ status: 'STOPPED', stoppedAt: NOW });
    expect((await read(mine.id)).updatedAt.getTime()).toBeGreaterThan(mine.updatedAt.getTime());
    expect((await read(sibling.id)).status).toBe('ACTIVE');
    expect((await read(theirs.id)).status).toBe('ACTIVE');
  });

  it('bills the ACTIVE and started ones, judged on the latest cycle and its open Payments, once', async () => {
    await clear();
    createCharged.mockReset();
    createCharged.mockImplementation(async () => ({ ok: false, reason: 'provider_error', donation: { id: 'x' } }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const expired = { status: 'PENDING' as const, createdAt: '2026-10-01T00:00:00Z', expiresAt: '2026-10-02T00:00:00Z', url: 'https://pay.example.test/a' };
    const due = await recurring('donor');
    // Latest cycle long overdue (an older one still open): billed. A closed Payment's later expiry is ignored.
    await cycle(due.id, 0, 'pending', [{ ...expired, expiresAt: '2027-01-01T00:00:00Z' }]);
    await cycle(due.id, 1, 'pending', [expired, { ...expired, status: 'EXPIRED', expiresAt: '2027-01-01T00:00:00Z' }]);
    await recurring('donor', { status: 'STOPPED' });
    await recurring('donor', { startDate: day('2026-12-01') });

    const results = await Promise.all([billing.runRecurringDonationBilling(NOW), billing.runRecurringDonationBilling(NOW)]);
    vi.mocked(console.error).mockRestore();

    expect(results.map((r) => r.consideredCount)).toEqual([1, 1]);
    expect(createCharged).toHaveBeenCalledTimes(1);
    const cycles = await db
      .select({ index: t.recurringDonationCycle.cycleIndex })
      .from(t.recurringDonationCycle)
      .where(eq(t.recurringDonationCycle.recurringId, due.id))
      .orderBy(asc(t.recurringDonationCycle.cycleIndex));
    expect(cycles.map((c) => c.index)).toEqual([0, 1, 2]);
  });

  it('counts a bill as failed when its cycle is gone before the Donation is linked to it', async () => {
    await clear();
    const due = await recurring('donor');
    createCharged.mockReset();
    createCharged.mockImplementation(async (params: { onDonationCreated: (donation: { id: string }) => Promise<void> }) => {
      await db.delete(t.recurringDonationCycle).where(eq(t.recurringDonationCycle.recurringId, due.id));
      await params.onDonationCreated({ id: 'x' });
      return { ok: true, donation: { id: 'x' }, charge: { method: 'qris_redirect', redirectUrl: 'https://pay.example.test/x' } };
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await billing.runRecurringDonationBilling(NOW, { send: vi.fn() } as never);
    vi.mocked(console.error).mockRestore();
    expect(result).toMatchObject({ consideredCount: 1, issuedCount: 0, failedCount: 1 });
  });

  it('the stop page shows only the donation its token names', async () => {
    await clear();
    await db
      .insert(t.campaign)
      .values({
        id: 'c-2',
        slug: 'c-2',
        title: 'Lain Sendiri',
        description: 'd',
        story: 's',
        coverImage: 'https://example.com/c.jpg',
        targetAmount: 10_000_000,
        category: 'test',
        creatorId: 'admin',
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
    // Inserted first, so a read without its condition would find this one.
    await recurring('other', { campaignId: 'c-2', amount: 999_000, status: 'STOPPED' });
    const mine = await recurring('donor');
    const { default: StopPage } = await import('@/app/donasi-rutin/berhenti/[token]/page');
    const { signRecurringStopToken } = await import('./stop-token');
    const token = signRecurringStopToken(mine.id, Date.now());
    const html = renderToStaticMarkup(
      await StopPage({ params: Promise.resolve({ token }), searchParams: Promise.resolve({}) }),
    );
    expect(html).toContain('Satu');
    expect(html).toContain('50.000');
    expect(html).toContain('Hentikan donasi rutin ini?');
    expect(html).not.toContain('Lain Sendiri');
    expect(html).not.toContain('999.000');
  });
});
