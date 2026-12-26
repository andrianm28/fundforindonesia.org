// @vitest-environment node
import { PrismaPg } from '@prisma/adapter-pg';
import { asc } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import {
  campaign,
  category,
  donation,
  ledgerEntry,
  notification,
  payment,
  refund,
  registration,
  user,
  volunteerBatch,
  volunteerTrip,
} from '@/db/schema';
import { sealUserEmail } from '@/lib/contact-fields';
import { MockMailer } from '@/lib/mail';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';

/**
 * Every row a Refund leaves behind, on a real Postgres, as literals: recorded
 * from the Prisma version before drizzle-migration 07.
 */
describe.skipIf(!TEST_DATABASE_URL)('Refund rows -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[refunds] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;
  let prisma: PrismaClient;
  let refunds: typeof import('./refunds');
  let trips: typeof import('@/lib/volunteer/trip');
  let proposals: typeof import('./campaign-refund-proposals');
  let donors: typeof import('./donor-refunds');
  let ledger: typeof import('./ledger');
  const mailer = new MockMailer();

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    vi.stubEnv('BETA_SANDBOX', '');
    world = await createRealDrizzleDb('refund_rows');
    const { PrismaClient: Client } = await import('@/generated/prisma/client');
    prisma = new Client({ adapter: new PrismaPg({ connectionString: world.pool.options.connectionString }) });
    vi.doMock('@/lib/prisma', () => ({ prisma }));
    vi.doMock('@/db', () => ({ db: world.db }));
    refunds = await import('./refunds');
    trips = await import('@/lib/volunteer/trip');
    proposals = await import('./campaign-refund-proposals');
    donors = await import('./donor-refunds');
    ledger = await import('./ledger');
  }, 120_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma?.$disconnect();
    await world?.drop();
  });

  const NOW = new Date('2026-11-01T00:00:00Z');
  const text = { description: 'd', story: 's', coverImage: '/uploads/a.jpg' };

  beforeEach(async () => {
    if (!TEST_DATABASE_URL) return;
    const { db, pool } = world;
    await pool.query('TRUNCATE "User", "Category", "Campaign", "VolunteerTrip", "LedgerEntry" CASCADE');
    await db.insert(user).values(
      ['fundraiser', 'admin1', 'admin2', 'admin3', 'donor', 'vol1', 'vol2', 'vol3'].map((id) => ({
        id, name: `Nama ${id}`, ...sealUserEmail(`${id}@example.test`),
      })),
    );
    await db.insert(category).values({ slug: 'bencana', name: 'Bencana Alam', icon: 'x' });
    await db.insert(campaign).values({
      ...text, id: 'camp', slug: 'camp', title: 'Sumur', targetAmount: 10_000_000, category: 'bencana',
      lifecycleStatus: 'ACTIVE', creatorId: 'fundraiser',
    });
    await db.insert(volunteerTrip).values({
      ...text, id: 'trip', slug: 'trip', title: 'Trip', destination: 'x', itinerary: 'x', tripFeeAmount: 100_000,
      fundraiserId: 'fundraiser', status: 'ACTIVE',
    });
    await db.insert(volunteerBatch).values({
      id: 'batch', tripId: 'trip', startDate: new Date('2026-12-01'), endDate: new Date('2026-12-05'),
      registrationDeadline: new Date('2026-11-20'), maxQuota: 10, minQuota: 5,
    });
    mailer.sent.length = 0;
  });

  async function settle(
    subject: { type: 'campaign'; campaignId: string } | { type: 'trip'; tripId: string },
    paymentId: string,
    amounts: { amount: number; providerFee: number; platformFee: number },
    released: boolean,
    sandbox: boolean,
  ) {
    await world.db.transaction(async (tx) => {
      await ledger.postTransaction(
        tx,
        ledger.paymentSettledLegs({ subject, grossAmount: amounts.amount, providerFee: amounts.providerFee, platformFee: amounts.platformFee }),
        { merchantEntity: 'YAYASAN', paymentId, sandbox, transactionId: `settled-${paymentId}` },
      );
      if (released) {
        await ledger.postTransaction(
          tx,
          ledger.escrowReleaseLegs({ subject, amount: amounts.amount - amounts.providerFee - amounts.platformFee }),
          { merchantEntity: 'YAYASAN', paymentId, sandbox, transactionId: `released-${paymentId}` },
        );
      }
    });
  }

  /** A PAID Donation Payment of 100_000 (provider fee 5_000, platform fee 2_500), journalled. */
  async function donationPayment(id: string, options: { released?: boolean; sandbox?: boolean; donorId?: string | null } = {}) {
    const amounts = { amount: 100_000, providerFee: 5_000, platformFee: 2_500 };
    await world.db.insert(donation).values({
      id: `don-${id}`, amount: 100_000, paymentMethod: 'bank_transfer', campaignId: 'camp', donorId: options.donorId ?? null,
    });
    await world.db.insert(payment).values({
      id, donationId: `don-${id}`, provider: 'mock', method: 'bank_transfer', providerRef: `ref-${id}`, ...amounts,
      status: 'PAID', sandbox: options.sandbox ?? false, settledAt: new Date('2026-10-30'),
      escrowReleasedAt: options.released ? new Date('2026-10-31') : null,
    });
    await settle({ type: 'campaign', campaignId: 'camp' }, id, amounts, !!options.released, !!options.sandbox);
  }

  async function registrationPayment(
    id: string,
    volunteerId: string,
    status: 'HOLD' | 'CONFIRMED' | 'CANCELLED' | 'EXPIRED' = 'CONFIRMED',
  ) {
    await world.db.insert(registration).values({ id: `reg-${id}`, batchId: 'batch', volunteerId, status, holdExpiresAt: new Date('2026-11-02') });
    await world.db.insert(payment).values({
      id, registrationId: `reg-${id}`, provider: 'mock', method: 'qris_redirect', providerRef: `ref-${id}`,
      amount: 100_001, providerFee: 1_000, status: status === 'HOLD' ? 'PENDING' : 'PAID', settledAt: new Date('2026-10-30'),
    });
    if (status !== 'HOLD') {
      await settle({ type: 'trip', tripId: 'trip' }, id, { amount: 100_001, providerFee: 1_000, platformFee: 0 }, false, false);
    }
  }

  // The calls, in the client the functions take.
  const run = {
    create: (params: Parameters<typeof import('./refunds').createRefund>[1]) =>
      prisma.$transaction((tx) => refunds.createRefund(tx, params)),
    approve: (refundId: string, approvedById = 'admin2') =>
      refunds.approveRefund(prisma, {
        refundId, approvedById, donorBankCode: ' BCA ', donorAccountName: ' Budi ', donorAccountNumber: '123-456 7890', mailer,
      }),
    complete: (refundId: string, completedById = 'admin3') =>
      refunds.completeRefund(prisma, {
        refundId, completedById, proofReference: ' TRX-9 ', proofNote: 'Lewat BCA', donorAccountNumber: '1234567890', mailer,
      }),
    reject: (refundId: string) => refunds.rejectRefund(prisma, { refundId, rejectedById: 'admin2', reason: ' Ganda ' }),
    fail: (refundId: string) => refunds.failRefund(prisma, { refundId, failedById: 'admin3', reason: 'Ditolak bank', mailer }),
    cancelBatch: () =>
      trips.cancelBatch(prisma, { tripId: 'trip', batchId: 'batch', actor: { userId: 'fundraiser', assignments: [] }, now: NOW }),
    cancelRegistration: (registrationId: string, userId: string) =>
      trips.cancelRegistration(prisma, { registrationId, actor: { userId }, now: NOW }),
    late: (registrationId: string) => trips.refundLateSettlement(prisma, { registrationId, now: NOW }),
    proposeAll: () => proposals.proposeCampaignRefunds(prisma, { campaignId: 'camp', actorAdminId: 'admin1', now: NOW }),
    proposeLate: (paymentId: string) => proposals.proposeLateSettlementRefund(prisma, { paymentId, actorAdminId: 'admin1', now: NOW }),
    donorRequest: (donationId: string, env: Record<string, string>) =>
      donors.requestDonorRefund(prisma, { donorId: 'donor', donationId, amount: 40_000, reason: ' Salah ketik ', now: NOW, env }),
  };

  const request = (paymentId: string, amount: number, by = 'admin1') =>
    run.create({ subject: { type: 'campaign', campaignId: 'camp' }, paymentId, amount, reason: 'salah bayar', requestedById: by });

  /** Generated ids become their order of creation; a set timestamp becomes "set"; a sealed value "sealed". */
  function normal(value: unknown, names: Map<string, string>, key = ''): unknown {
    if (value instanceof Date) return 'set';
    if (key === 'donorAccountNumberCiphertext' && value) return 'sealed';
    if (typeof value === 'string') {
      let out = value;
      for (const [id, name] of names) out = out.replaceAll(id, name);
      return out;
    }
    if (Array.isArray(value)) return value.map((item) => normal(item, names));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, item]) => [k, normal(item, names, k)]));
    }
    return value;
  }

  async function names(): Promise<Map<string, string>> {
    const all = await world.db.select({ id: refund.id, paymentId: refund.paymentId }).from(refund).orderBy(asc(refund.createdAt), asc(refund.id));
    return new Map(all.map((r, i) => [r.id, `refund${i + 1}`]));
  }

  /** The Refunds, their journals (not the seeded settlements), Payments, Registrations, notices and mails. */
  async function rows() {
    const { db } = world;
    const map = await names();
    const refundRows = await db.select().from(refund).orderBy(asc(refund.createdAt), asc(refund.id));
    const ledgerRows = await db.select().from(ledgerEntry).orderBy(asc(ledgerEntry.transactionId), asc(ledgerEntry.legIndex));
    const posted = ledgerRows.filter((row) => !/^(settled|released)-/.test(row.transactionId));
    for (const row of posted) {
      const same = posted.filter((other) => other.transactionId === row.transactionId);
      expect(new Set(same.map((other) => other.createdAt.getTime())).size).toBe(1);
      expect(row.id).toMatch(/^c\w{24}$/);
    }
    return {
      refunds: normal(refundRows.map((r) => ({ ...r })), map),
      // Column by column, id left out, the columns that are null left out.
      ledger: normal(
        posted
          .map(({ id: _id, ...row }) => Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null)))
          .sort((a, b) =>
            normal(a.transactionId, map) === normal(b.transactionId, map)
              ? (a.legIndex as number) - (b.legIndex as number)
              : String(normal(a.transactionId, map)).localeCompare(String(normal(b.transactionId, map))),
          ),
        map,
      ),
      notifications: normal(
        (await db.select().from(notification)).map(({ id: _id, ...row }) => row),
        map,
      ),
      mails: mailer.sent.map((mail) => [mail.to, mail.subject]),
    };
  }

  const columns = async (table: typeof payment | typeof registration) =>
    normal(await world.db.select().from(table).orderBy(asc(table.id)), await names());

  it('request: two partial Refunds of an escrow-held Payment split the fees, then the remainder is refused', async () => {
    await donationPayment('p1');
    const first = await request('p1', 33_333);
    expect(normal(first, await names())).toMatchInlineSnapshot(`
      {
        "amount": 33333,
        "approvedById": null,
        "completedAt": null,
        "completedById": null,
        "createdAt": "set",
        "donorAccountName": null,
        "donorAccountNumberCiphertext": null,
        "donorAccountNumberKeyId": null,
        "donorBankCode": null,
        "failedAt": null,
        "failedById": null,
        "failureReason": null,
        "id": "refund1",
        "paymentId": "p1",
        "proofImage": null,
        "providerRef": null,
        "reason": "salah bayar",
        "rejectedAt": null,
        "rejectedById": null,
        "rejectionReason": null,
        "requestedById": "admin1",
        "sandbox": false,
        "status": "REQUESTED",
        "updatedAt": "set",
      }
    `);
    await request('p1', 66_667, 'admin3');
    await expect(request('p1', 1)).rejects.toThrow(/melebihi|sisa|exceed/i);
    expect(await rows()).toMatchInlineSnapshot(`
      {
        "ledger": [
          {
            "account": "FROZEN_BALANCE",
            "actorId": "admin1",
            "amount": 33333,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "ESCROW_HOLD",
            "actorId": "admin1",
            "amount": 30832,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "PLATFORM_FEE",
            "actorId": "admin1",
            "amount": 834,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "REFUND_COST",
            "actorId": "admin1",
            "amount": 1667,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 3,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "admin3",
            "amount": 66667,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
          },
          {
            "account": "ESCROW_HOLD",
            "actorId": "admin3",
            "amount": 61668,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
          },
          {
            "account": "PLATFORM_FEE",
            "actorId": "admin3",
            "amount": 1666,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
          },
          {
            "account": "REFUND_COST",
            "actorId": "admin3",
            "amount": 3333,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 3,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
          },
        ],
        "mails": [],
        "notifications": [],
        "refunds": [
          {
            "amount": 33333,
            "approvedById": null,
            "completedAt": null,
            "completedById": null,
            "createdAt": "set",
            "donorAccountName": null,
            "donorAccountNumberCiphertext": null,
            "donorAccountNumberKeyId": null,
            "donorBankCode": null,
            "failedAt": null,
            "failedById": null,
            "failureReason": null,
            "id": "refund1",
            "paymentId": "p1",
            "proofImage": null,
            "providerRef": null,
            "reason": "salah bayar",
            "rejectedAt": null,
            "rejectedById": null,
            "rejectionReason": null,
            "requestedById": "admin1",
            "sandbox": false,
            "status": "REQUESTED",
            "updatedAt": "set",
          },
          {
            "amount": 66667,
            "approvedById": null,
            "completedAt": null,
            "completedById": null,
            "createdAt": "set",
            "donorAccountName": null,
            "donorAccountNumberCiphertext": null,
            "donorAccountNumberKeyId": null,
            "donorBankCode": null,
            "failedAt": null,
            "failedById": null,
            "failureReason": null,
            "id": "refund2",
            "paymentId": "p1",
            "proofImage": null,
            "providerRef": null,
            "reason": "salah bayar",
            "rejectedAt": null,
            "rejectedById": null,
            "rejectionReason": null,
            "requestedById": "admin3",
            "sandbox": false,
            "status": "REQUESTED",
            "updatedAt": "set",
          },
        ],
      }
    `);
    expect(await columns(payment)).toMatchInlineSnapshot(`
      [
        {
          "amount": 100000,
          "createdAt": "set",
          "donationId": "don-p1",
          "escrowHoldDays": 7,
          "escrowReleaseAt": null,
          "escrowReleasedAt": null,
          "escrowSweepDeferredAt": null,
          "expiresAt": null,
          "id": "p1",
          "merchantEntity": "YAYASAN",
          "method": "bank_transfer",
          "paidAt": null,
          "platformFee": 2500,
          "provider": "mock",
          "providerFee": 5000,
          "providerRef": "ref-p1",
          "rawPayload": null,
          "redirectUrl": null,
          "refundSweepFailedAt": null,
          "registrationId": null,
          "sandbox": false,
          "settledAt": "set",
          "status": "PAID",
          "updatedAt": "set",
          "vaNumber": null,
        },
      ]
    `);
  });

  it('approve and complete an escrow-held Refund of a registered Donor', async () => {
    await donationPayment('p1', { donorId: 'donor' });
    const { id } = await request('p1', 100_000);
    const approved = await run.approve(id);
    expect(normal(approved, await names())).toMatchInlineSnapshot(`
      {
        "amount": 100000,
        "approvedById": "admin2",
        "completedAt": null,
        "completedById": null,
        "createdAt": "set",
        "donorAccountName": "Budi",
        "donorAccountNumberCiphertext": "sealed",
        "donorAccountNumberKeyId": "enc-test",
        "donorBankCode": "BCA",
        "failedAt": null,
        "failedById": null,
        "failureReason": null,
        "id": "refund1",
        "paymentId": "p1",
        "proofImage": null,
        "providerRef": null,
        "reason": "salah bayar",
        "rejectedAt": null,
        "rejectedById": null,
        "rejectionReason": null,
        "requestedById": "admin1",
        "sandbox": false,
        "status": "APPROVED",
        "updatedAt": "set",
      }
    `);
    const completed = await run.complete(id);
    expect(normal(completed, await names())).toMatchInlineSnapshot(`
      {
        "amount": 100000,
        "approvedById": "admin2",
        "completedAt": "set",
        "completedById": "admin3",
        "createdAt": "set",
        "donorAccountName": "Budi",
        "donorAccountNumberCiphertext": "sealed",
        "donorAccountNumberKeyId": "enc-test",
        "donorBankCode": "BCA",
        "failedAt": null,
        "failedById": null,
        "failureReason": null,
        "id": "refund1",
        "paymentId": "p1",
        "proofImage": "TRX-9 — Lewat BCA",
        "providerRef": null,
        "reason": "salah bayar",
        "rejectedAt": null,
        "rejectedById": null,
        "rejectionReason": null,
        "requestedById": "admin1",
        "sandbox": false,
        "status": "COMPLETED",
        "updatedAt": "set",
      }
    `);
    expect(await rows()).toMatchInlineSnapshot(`
      {
        "ledger": [
          {
            "account": "REFUND_CLEARING",
            "actorId": "admin2",
            "amount": 100000,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-approved-refund1",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "admin2",
            "amount": 100000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-approved-refund1",
          },
          {
            "account": "REFUND_CLEARING",
            "actorId": "admin3",
            "amount": 100000,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-completed-refund1",
          },
          {
            "account": "GATEWAY_CLEARING",
            "actorId": "admin3",
            "amount": 100000,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-completed-refund1",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "admin1",
            "amount": 100000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "ESCROW_HOLD",
            "actorId": "admin1",
            "amount": 92500,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "PLATFORM_FEE",
            "actorId": "admin1",
            "amount": 2500,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "REFUND_COST",
            "actorId": "admin1",
            "amount": 5000,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 3,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
        ],
        "mails": [
          [
            "donor@example.test",
            "Refund untuk "Sumur" sudah ditransfer",
          ],
        ],
        "notifications": [
          {
            "createdAt": "set",
            "isRead": false,
            "link": "/campaign/camp",
            "message": "Dana sebesar Rp100.000 telah dikembalikan ke rekening Anda.",
            "title": "Refund Selesai",
            "type": "refund_completed",
            "userId": "donor",
          },
        ],
        "refunds": [
          {
            "amount": 100000,
            "approvedById": "admin2",
            "completedAt": "set",
            "completedById": "admin3",
            "createdAt": "set",
            "donorAccountName": "Budi",
            "donorAccountNumberCiphertext": "sealed",
            "donorAccountNumberKeyId": "enc-test",
            "donorBankCode": "BCA",
            "failedAt": null,
            "failedById": null,
            "failureReason": null,
            "id": "refund1",
            "paymentId": "p1",
            "proofImage": "TRX-9 — Lewat BCA",
            "providerRef": null,
            "reason": "salah bayar",
            "rejectedAt": null,
            "rejectedById": null,
            "rejectionReason": null,
            "requestedById": "admin1",
            "sandbox": false,
            "status": "COMPLETED",
            "updatedAt": "set",
          },
        ],
      }
    `);
    expect(await columns(payment)).toMatchInlineSnapshot(`
      [
        {
          "amount": 100000,
          "createdAt": "set",
          "donationId": "don-p1",
          "escrowHoldDays": 7,
          "escrowReleaseAt": null,
          "escrowReleasedAt": null,
          "escrowSweepDeferredAt": null,
          "expiresAt": null,
          "id": "p1",
          "merchantEntity": "YAYASAN",
          "method": "bank_transfer",
          "paidAt": null,
          "platformFee": 2500,
          "provider": "mock",
          "providerFee": 5000,
          "providerRef": "ref-p1",
          "rawPayload": null,
          "redirectUrl": null,
          "refundSweepFailedAt": null,
          "registrationId": null,
          "sandbox": false,
          "settledAt": "set",
          "status": "PAID",
          "updatedAt": "set",
          "vaNumber": null,
        },
      ]
    `);
  });

  it('approve with a shortfall after the released pool was drawn down, then fail it', async () => {
    await donationPayment('p1', { released: true });
    const { id } = await request('p1', 50_000);
    await world.db.insert(ledgerEntry).values({
      account: 'CAMPAIGN_BALANCE', direction: 'DEBIT', amount: 80_000, campaignId: 'camp', transactionId: 'settled-drawn', legIndex: 0, createdAt: new Date(),
    });
    await run.approve(id);
    const failed = await run.fail(id);
    expect(normal(failed, await names())).toMatchInlineSnapshot(`
      {
        "amount": 50000,
        "approvedById": "admin2",
        "completedAt": null,
        "completedById": null,
        "createdAt": "set",
        "donorAccountName": "Budi",
        "donorAccountNumberCiphertext": "sealed",
        "donorAccountNumberKeyId": "enc-test",
        "donorBankCode": "BCA",
        "failedAt": "set",
        "failedById": "admin3",
        "failureReason": "Ditolak bank",
        "id": "refund1",
        "paymentId": "p1",
        "proofImage": null,
        "providerRef": null,
        "reason": "salah bayar",
        "rejectedAt": null,
        "rejectedById": null,
        "rejectionReason": null,
        "requestedById": "admin1",
        "sandbox": false,
        "status": "FAILED",
        "updatedAt": "set",
      }
    `);
    expect(await rows()).toMatchInlineSnapshot(`
      {
        "ledger": [
          {
            "account": "REFUND_CLEARING",
            "actorId": "admin2",
            "amount": 50000,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-approved-refund1",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "admin2",
            "amount": 50000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-approved-refund1",
          },
          {
            "account": "REFUND_COST",
            "actorId": "admin2",
            "amount": 33750,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-approved-refund1",
          },
          {
            "account": "CAMPAIGN_BALANCE",
            "actorId": "admin2",
            "amount": 33750,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 3,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-approved-refund1",
          },
          {
            "account": "REFUND_CLEARING",
            "actorId": "admin3",
            "amount": 50000,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-failed-refund1",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "admin3",
            "amount": 50000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-failed-refund1",
          },
          {
            "account": "REFUND_COST",
            "actorId": "admin3",
            "amount": 33750,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-failed-refund1",
          },
          {
            "account": "CAMPAIGN_BALANCE",
            "actorId": "admin3",
            "amount": 33750,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 3,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-failed-refund1",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "admin3",
            "amount": 50000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 4,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-failed-refund1",
          },
          {
            "account": "CAMPAIGN_BALANCE",
            "actorId": "admin3",
            "amount": 46250,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 5,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-failed-refund1",
          },
          {
            "account": "PLATFORM_FEE",
            "actorId": "admin3",
            "amount": 1250,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 6,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-failed-refund1",
          },
          {
            "account": "REFUND_COST",
            "actorId": "admin3",
            "amount": 2500,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 7,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-failed-refund1",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "admin1",
            "amount": 50000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "CAMPAIGN_BALANCE",
            "actorId": "admin1",
            "amount": 46250,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "PLATFORM_FEE",
            "actorId": "admin1",
            "amount": 1250,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "REFUND_COST",
            "actorId": "admin1",
            "amount": 2500,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 3,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
        ],
        "mails": [],
        "notifications": [],
        "refunds": [
          {
            "amount": 50000,
            "approvedById": "admin2",
            "completedAt": null,
            "completedById": null,
            "createdAt": "set",
            "donorAccountName": "Budi",
            "donorAccountNumberCiphertext": "sealed",
            "donorAccountNumberKeyId": "enc-test",
            "donorBankCode": "BCA",
            "failedAt": "set",
            "failedById": "admin3",
            "failureReason": "Ditolak bank",
            "id": "refund1",
            "paymentId": "p1",
            "proofImage": null,
            "providerRef": null,
            "reason": "salah bayar",
            "rejectedAt": null,
            "rejectedById": null,
            "rejectionReason": null,
            "requestedById": "admin1",
            "sandbox": false,
            "status": "FAILED",
            "updatedAt": "set",
          },
        ],
      }
    `);
  });

  it('reject returns the freeze, and a Refund frozen in escrow that was released since is moved on', async () => {
    await donationPayment('p1');
    await donationPayment('p2');
    const first = await request('p1', 40_000);
    const second = await request('p2', 40_000);
    const rejected = await run.reject(first.id);
    expect(normal(rejected, await names())).toMatchInlineSnapshot(`
      {
        "amount": 40000,
        "approvedById": null,
        "completedAt": null,
        "completedById": null,
        "createdAt": "set",
        "donorAccountName": null,
        "donorAccountNumberCiphertext": null,
        "donorAccountNumberKeyId": null,
        "donorBankCode": null,
        "failedAt": null,
        "failedById": null,
        "failureReason": null,
        "id": "refund1",
        "paymentId": "p1",
        "proofImage": null,
        "providerRef": null,
        "reason": "salah bayar",
        "rejectedAt": "set",
        "rejectedById": "admin2",
        "rejectionReason": "Ganda",
        "requestedById": "admin1",
        "sandbox": false,
        "status": "REJECTED",
        "updatedAt": "set",
      }
    `);
    await world.db.update(payment).set({ escrowReleasedAt: new Date('2026-10-31') });
    await run.reject(second.id);
    expect(await rows()).toMatchInlineSnapshot(`
      {
        "ledger": [
          {
            "account": "FROZEN_BALANCE",
            "actorId": "admin2",
            "amount": 40000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-rejected-refund1",
          },
          {
            "account": "ESCROW_HOLD",
            "actorId": "admin2",
            "amount": 37000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-rejected-refund1",
          },
          {
            "account": "PLATFORM_FEE",
            "actorId": "admin2",
            "amount": 1000,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-rejected-refund1",
          },
          {
            "account": "REFUND_COST",
            "actorId": "admin2",
            "amount": 2000,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 3,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-rejected-refund1",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "admin2",
            "amount": 40000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-rejected-refund2",
          },
          {
            "account": "ESCROW_HOLD",
            "actorId": "admin2",
            "amount": 37000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-rejected-refund2",
          },
          {
            "account": "PLATFORM_FEE",
            "actorId": "admin2",
            "amount": 1000,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-rejected-refund2",
          },
          {
            "account": "REFUND_COST",
            "actorId": "admin2",
            "amount": 2000,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 3,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-rejected-refund2",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "admin1",
            "amount": 40000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "ESCROW_HOLD",
            "actorId": "admin1",
            "amount": 37000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "PLATFORM_FEE",
            "actorId": "admin1",
            "amount": 1000,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "REFUND_COST",
            "actorId": "admin1",
            "amount": 2000,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 3,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "admin1",
            "amount": 40000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
          },
          {
            "account": "ESCROW_HOLD",
            "actorId": "admin1",
            "amount": 37000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
          },
          {
            "account": "PLATFORM_FEE",
            "actorId": "admin1",
            "amount": 1000,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
          },
          {
            "account": "REFUND_COST",
            "actorId": "admin1",
            "amount": 2000,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 3,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
          },
          {
            "account": "ESCROW_HOLD",
            "actorId": "admin2",
            "amount": 37000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "paymentId": "p2",
            "sandbox": false,
            "transactionId": "refund-reversal-release-refund2",
          },
          {
            "account": "CAMPAIGN_BALANCE",
            "actorId": "admin2",
            "amount": 37000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "paymentId": "p2",
            "sandbox": false,
            "transactionId": "refund-reversal-release-refund2",
          },
        ],
        "mails": [],
        "notifications": [],
        "refunds": [
          {
            "amount": 40000,
            "approvedById": null,
            "completedAt": null,
            "completedById": null,
            "createdAt": "set",
            "donorAccountName": null,
            "donorAccountNumberCiphertext": null,
            "donorAccountNumberKeyId": null,
            "donorBankCode": null,
            "failedAt": null,
            "failedById": null,
            "failureReason": null,
            "id": "refund1",
            "paymentId": "p1",
            "proofImage": null,
            "providerRef": null,
            "reason": "salah bayar",
            "rejectedAt": "set",
            "rejectedById": "admin2",
            "rejectionReason": "Ganda",
            "requestedById": "admin1",
            "sandbox": false,
            "status": "REJECTED",
            "updatedAt": "set",
          },
          {
            "amount": 40000,
            "approvedById": null,
            "completedAt": null,
            "completedById": null,
            "createdAt": "set",
            "donorAccountName": null,
            "donorAccountNumberCiphertext": null,
            "donorAccountNumberKeyId": null,
            "donorBankCode": null,
            "failedAt": null,
            "failedById": null,
            "failureReason": null,
            "id": "refund2",
            "paymentId": "p2",
            "proofImage": null,
            "providerRef": null,
            "reason": "salah bayar",
            "rejectedAt": "set",
            "rejectedById": "admin2",
            "rejectionReason": "Ganda",
            "requestedById": "admin1",
            "sandbox": false,
            "status": "REJECTED",
            "updatedAt": "set",
          },
        ],
      }
    `);
  });

  it('a sandbox Payment: the Refund and every leg are sandbox, and approval needs the beta marker', async () => {
    await donationPayment('p1', { sandbox: true });
    const { id } = await request('p1', 100_000);
    await expect(run.approve(id)).rejects.toThrow(/sandbox|uji/i);
    vi.stubEnv('BETA_SANDBOX', 'true');
    try {
      await run.approve(id);
      await run.complete(id);
    } finally {
      vi.stubEnv('BETA_SANDBOX', '');
    }
    expect(await rows()).toMatchInlineSnapshot(`
      {
        "ledger": [
          {
            "account": "REFUND_CLEARING",
            "actorId": "admin2",
            "amount": 100000,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": true,
            "transactionId": "refund-approved-refund1",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "admin2",
            "amount": 100000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": true,
            "transactionId": "refund-approved-refund1",
          },
          {
            "account": "REFUND_CLEARING",
            "actorId": "admin3",
            "amount": 100000,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": true,
            "transactionId": "refund-completed-refund1",
          },
          {
            "account": "GATEWAY_CLEARING",
            "actorId": "admin3",
            "amount": 100000,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": true,
            "transactionId": "refund-completed-refund1",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "admin1",
            "amount": 100000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": true,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "ESCROW_HOLD",
            "actorId": "admin1",
            "amount": 92500,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": true,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "PLATFORM_FEE",
            "actorId": "admin1",
            "amount": 2500,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": true,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "REFUND_COST",
            "actorId": "admin1",
            "amount": 5000,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 3,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": true,
            "transactionId": "refund-requested-refund1",
          },
        ],
        "mails": [],
        "notifications": [],
        "refunds": [
          {
            "amount": 100000,
            "approvedById": "admin2",
            "completedAt": "set",
            "completedById": "admin3",
            "createdAt": "set",
            "donorAccountName": "Budi",
            "donorAccountNumberCiphertext": "sealed",
            "donorAccountNumberKeyId": "enc-test",
            "donorBankCode": "BCA",
            "failedAt": null,
            "failedById": null,
            "failureReason": null,
            "id": "refund1",
            "paymentId": "p1",
            "proofImage": "TRX-9 — Lewat BCA",
            "providerRef": null,
            "reason": "salah bayar",
            "rejectedAt": null,
            "rejectedById": null,
            "rejectionReason": null,
            "requestedById": "admin1",
            "sandbox": true,
            "status": "COMPLETED",
            "updatedAt": "set",
          },
        ],
      }
    `);
  });

  it('cancelBatch refunds each paid Registration once, and the Trip Fee Refund is approved by email', async () => {
    await registrationPayment('p1', 'vol1');
    await registrationPayment('p2', 'vol2');
    await registrationPayment('p3', 'vol3', 'HOLD');
    const result = await run.cancelBatch();
    expect(normal(result.refunds, await names())).toMatchInlineSnapshot(`
      [
        {
          "amount": 100001,
          "refundId": "refund1",
          "registrationId": "reg-p1",
        },
        {
          "amount": 100001,
          "refundId": "refund2",
          "registrationId": "reg-p2",
        },
      ]
    `);
    await expect(run.cancelBatch()).rejects.toThrow();
    await run.approve(result.refunds[0]!.refundId, 'admin1');
    await run.complete(result.refunds[0]!.refundId);
    expect(await rows()).toMatchInlineSnapshot(`
      {
        "ledger": [
          {
            "account": "REFUND_CLEARING",
            "actorId": "admin1",
            "amount": 100001,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-approved-refund1",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "admin1",
            "amount": 100001,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-approved-refund1",
            "volunteerTripId": "trip",
          },
          {
            "account": "REFUND_CLEARING",
            "actorId": "admin3",
            "amount": 100001,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-completed-refund1",
          },
          {
            "account": "GATEWAY_CLEARING",
            "actorId": "admin3",
            "amount": 100001,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-completed-refund1",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "fundraiser",
            "amount": 100001,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
            "volunteerTripId": "trip",
          },
          {
            "account": "ESCROW_HOLD",
            "actorId": "fundraiser",
            "amount": 99001,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
            "volunteerTripId": "trip",
          },
          {
            "account": "REFUND_COST",
            "actorId": "fundraiser",
            "amount": 1000,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "fundraiser",
            "amount": 100001,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
            "volunteerTripId": "trip",
          },
          {
            "account": "ESCROW_HOLD",
            "actorId": "fundraiser",
            "amount": 99001,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
            "volunteerTripId": "trip",
          },
          {
            "account": "REFUND_COST",
            "actorId": "fundraiser",
            "amount": 1000,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
          },
        ],
        "mails": [
          [
            "vol1@example.test",
            "Refund Trip Fee "Trip" disetujui",
          ],
          [
            "vol1@example.test",
            "Refund Trip Fee "Trip" sudah ditransfer",
          ],
        ],
        "notifications": [],
        "refunds": [
          {
            "amount": 100001,
            "approvedById": "admin1",
            "completedAt": "set",
            "completedById": "admin3",
            "createdAt": "set",
            "donorAccountName": "Budi",
            "donorAccountNumberCiphertext": "sealed",
            "donorAccountNumberKeyId": "enc-test",
            "donorBankCode": "BCA",
            "failedAt": null,
            "failedById": null,
            "failureReason": null,
            "id": "refund1",
            "paymentId": "p1",
            "proofImage": "TRX-9 — Lewat BCA",
            "providerRef": null,
            "reason": "Batch dibatalkan karena tidak mencapai kuota minimum",
            "rejectedAt": null,
            "rejectedById": null,
            "rejectionReason": null,
            "requestedById": "fundraiser",
            "sandbox": false,
            "status": "COMPLETED",
            "updatedAt": "set",
          },
          {
            "amount": 100001,
            "approvedById": null,
            "completedAt": null,
            "completedById": null,
            "createdAt": "set",
            "donorAccountName": null,
            "donorAccountNumberCiphertext": null,
            "donorAccountNumberKeyId": null,
            "donorBankCode": null,
            "failedAt": null,
            "failedById": null,
            "failureReason": null,
            "id": "refund2",
            "paymentId": "p2",
            "proofImage": null,
            "providerRef": null,
            "reason": "Batch dibatalkan karena tidak mencapai kuota minimum",
            "rejectedAt": null,
            "rejectedById": null,
            "rejectionReason": null,
            "requestedById": "fundraiser",
            "sandbox": false,
            "status": "REQUESTED",
            "updatedAt": "set",
          },
        ],
      }
    `);
    expect(await columns(registration)).toMatchInlineSnapshot(`
      [
        {
          "attended": false,
          "batchId": "batch",
          "createdAt": "set",
          "holdExpiresAt": "set",
          "id": "reg-p1",
          "status": "CANCELLED",
          "updatedAt": "set",
          "volunteerId": "vol1",
        },
        {
          "attended": false,
          "batchId": "batch",
          "createdAt": "set",
          "holdExpiresAt": "set",
          "id": "reg-p2",
          "status": "CANCELLED",
          "updatedAt": "set",
          "volunteerId": "vol2",
        },
        {
          "attended": false,
          "batchId": "batch",
          "createdAt": "set",
          "holdExpiresAt": "set",
          "id": "reg-p3",
          "status": "CANCELLED",
          "updatedAt": "set",
          "volunteerId": "vol3",
        },
      ]
    `);
    expect(await columns(payment)).toMatchInlineSnapshot(`
      [
        {
          "amount": 100001,
          "createdAt": "set",
          "donationId": null,
          "escrowHoldDays": 7,
          "escrowReleaseAt": null,
          "escrowReleasedAt": null,
          "escrowSweepDeferredAt": null,
          "expiresAt": null,
          "id": "p1",
          "merchantEntity": "YAYASAN",
          "method": "qris_redirect",
          "paidAt": null,
          "platformFee": 0,
          "provider": "mock",
          "providerFee": 1000,
          "providerRef": "ref-p1",
          "rawPayload": null,
          "redirectUrl": null,
          "refundSweepFailedAt": null,
          "registrationId": "reg-p1",
          "sandbox": false,
          "settledAt": "set",
          "status": "PAID",
          "updatedAt": "set",
          "vaNumber": null,
        },
        {
          "amount": 100001,
          "createdAt": "set",
          "donationId": null,
          "escrowHoldDays": 7,
          "escrowReleaseAt": null,
          "escrowReleasedAt": null,
          "escrowSweepDeferredAt": null,
          "expiresAt": null,
          "id": "p2",
          "merchantEntity": "YAYASAN",
          "method": "qris_redirect",
          "paidAt": null,
          "platformFee": 0,
          "provider": "mock",
          "providerFee": 1000,
          "providerRef": "ref-p2",
          "rawPayload": null,
          "redirectUrl": null,
          "refundSweepFailedAt": null,
          "registrationId": "reg-p2",
          "sandbox": false,
          "settledAt": "set",
          "status": "PAID",
          "updatedAt": "set",
          "vaNumber": null,
        },
        {
          "amount": 100001,
          "createdAt": "set",
          "donationId": null,
          "escrowHoldDays": 7,
          "escrowReleaseAt": null,
          "escrowReleasedAt": null,
          "escrowSweepDeferredAt": null,
          "expiresAt": null,
          "id": "p3",
          "merchantEntity": "YAYASAN",
          "method": "qris_redirect",
          "paidAt": null,
          "platformFee": 0,
          "provider": "mock",
          "providerFee": 1000,
          "providerRef": "ref-p3",
          "rawPayload": null,
          "redirectUrl": null,
          "refundSweepFailedAt": null,
          "registrationId": "reg-p3",
          "sandbox": false,
          "settledAt": "set",
          "status": "PENDING",
          "updatedAt": "set",
          "vaNumber": null,
        },
      ]
    `);
  });

  it('cancelRegistration refunds by the tier, and the late and lapsed Settlements refund in full once', async () => {
    await registrationPayment('p1', 'vol1');
    await registrationPayment('p2', 'vol2', 'CANCELLED');
    await registrationPayment('p3', 'vol3', 'EXPIRED');
    const cancelled = await run.cancelRegistration('reg-p1', 'vol1');
    expect(normal(cancelled, await names())).toMatchInlineSnapshot(`
      {
        "refund": {
          "amount": 100001,
          "approvedById": null,
          "completedAt": null,
          "completedById": null,
          "createdAt": "set",
          "donorAccountName": null,
          "donorAccountNumberCiphertext": null,
          "donorAccountNumberKeyId": null,
          "donorBankCode": null,
          "failedAt": null,
          "failedById": null,
          "failureReason": null,
          "id": "refund1",
          "paymentId": "p1",
          "proofImage": null,
          "providerRef": null,
          "reason": "Volunteer membatalkan Registrasi",
          "rejectedAt": null,
          "rejectedById": null,
          "rejectionReason": null,
          "requestedById": "vol1",
          "sandbox": false,
          "status": "REQUESTED",
          "updatedAt": "set",
        },
        "registration": {
          "attended": false,
          "batch": {
            "createdAt": "set",
            "endDate": "set",
            "id": "batch",
            "maxQuota": 10,
            "minQuota": 5,
            "registrationDeadline": "set",
            "startDate": "set",
            "status": "OPEN",
            "tripId": "trip",
            "updatedAt": "set",
          },
          "batchId": "batch",
          "createdAt": "set",
          "holdExpiresAt": "set",
          "id": "reg-p1",
          "payment": {
            "amount": 100001,
            "createdAt": "set",
            "donationId": null,
            "escrowHoldDays": 7,
            "escrowReleaseAt": null,
            "escrowReleasedAt": null,
            "escrowSweepDeferredAt": null,
            "expiresAt": null,
            "id": "p1",
            "merchantEntity": "YAYASAN",
            "method": "qris_redirect",
            "paidAt": null,
            "platformFee": 0,
            "provider": "mock",
            "providerFee": 1000,
            "providerRef": "ref-p1",
            "rawPayload": null,
            "redirectUrl": null,
            "refundSweepFailedAt": null,
            "registrationId": "reg-p1",
            "sandbox": false,
            "settledAt": "set",
            "status": "PAID",
            "updatedAt": "set",
            "vaNumber": null,
          },
          "status": "CANCELLED",
          "updatedAt": "set",
          "volunteerId": "vol1",
        },
      }
    `);
    const late = await run.late('reg-p2');
    expect(normal(late, await names())).toMatchInlineSnapshot(`
      {
        "refund": {
          "amount": 100001,
          "approvedById": null,
          "completedAt": null,
          "completedById": null,
          "createdAt": "set",
          "donorAccountName": null,
          "donorAccountNumberCiphertext": null,
          "donorAccountNumberKeyId": null,
          "donorBankCode": null,
          "failedAt": null,
          "failedById": null,
          "failureReason": null,
          "id": "refund2",
          "paymentId": "p2",
          "proofImage": null,
          "providerRef": null,
          "reason": "Trip Fee settlement arrived after the Registration was already cancelled -- refunded automatically",
          "rejectedAt": null,
          "rejectedById": null,
          "rejectionReason": null,
          "requestedById": "vol2",
          "sandbox": false,
          "status": "REQUESTED",
          "updatedAt": "set",
        },
      }
    `);
    await run.late('reg-p3');
    await expect(run.late('reg-p3')).rejects.toThrow();
    expect(await run.late('reg-p1').then(() => 'ok', (e: Error) => e.name)).toMatchInlineSnapshot(`"RefundExceedsRemainingError"`);
    expect(await rows()).toMatchInlineSnapshot(`
      {
        "ledger": [
          {
            "account": "FROZEN_BALANCE",
            "actorId": "vol1",
            "amount": 100001,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
            "volunteerTripId": "trip",
          },
          {
            "account": "ESCROW_HOLD",
            "actorId": "vol1",
            "amount": 99001,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
            "volunteerTripId": "trip",
          },
          {
            "account": "REFUND_COST",
            "actorId": "vol1",
            "amount": 1000,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "vol2",
            "amount": 100001,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
            "volunteerTripId": "trip",
          },
          {
            "account": "ESCROW_HOLD",
            "actorId": "vol2",
            "amount": 99001,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
            "volunteerTripId": "trip",
          },
          {
            "account": "REFUND_COST",
            "actorId": "vol2",
            "amount": 1000,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "vol3",
            "amount": 100001,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund3",
            "sandbox": false,
            "transactionId": "refund-requested-refund3",
            "volunteerTripId": "trip",
          },
          {
            "account": "ESCROW_HOLD",
            "actorId": "vol3",
            "amount": 99001,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund3",
            "sandbox": false,
            "transactionId": "refund-requested-refund3",
            "volunteerTripId": "trip",
          },
          {
            "account": "REFUND_COST",
            "actorId": "vol3",
            "amount": 1000,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund3",
            "sandbox": false,
            "transactionId": "refund-requested-refund3",
          },
        ],
        "mails": [],
        "notifications": [],
        "refunds": [
          {
            "amount": 100001,
            "approvedById": null,
            "completedAt": null,
            "completedById": null,
            "createdAt": "set",
            "donorAccountName": null,
            "donorAccountNumberCiphertext": null,
            "donorAccountNumberKeyId": null,
            "donorBankCode": null,
            "failedAt": null,
            "failedById": null,
            "failureReason": null,
            "id": "refund1",
            "paymentId": "p1",
            "proofImage": null,
            "providerRef": null,
            "reason": "Volunteer membatalkan Registrasi",
            "rejectedAt": null,
            "rejectedById": null,
            "rejectionReason": null,
            "requestedById": "vol1",
            "sandbox": false,
            "status": "REQUESTED",
            "updatedAt": "set",
          },
          {
            "amount": 100001,
            "approvedById": null,
            "completedAt": null,
            "completedById": null,
            "createdAt": "set",
            "donorAccountName": null,
            "donorAccountNumberCiphertext": null,
            "donorAccountNumberKeyId": null,
            "donorBankCode": null,
            "failedAt": null,
            "failedById": null,
            "failureReason": null,
            "id": "refund2",
            "paymentId": "p2",
            "proofImage": null,
            "providerRef": null,
            "reason": "Trip Fee settlement arrived after the Registration was already cancelled -- refunded automatically",
            "rejectedAt": null,
            "rejectedById": null,
            "rejectionReason": null,
            "requestedById": "vol2",
            "sandbox": false,
            "status": "REQUESTED",
            "updatedAt": "set",
          },
          {
            "amount": 100001,
            "approvedById": null,
            "completedAt": null,
            "completedById": null,
            "createdAt": "set",
            "donorAccountName": null,
            "donorAccountNumberCiphertext": null,
            "donorAccountNumberKeyId": null,
            "donorBankCode": null,
            "failedAt": null,
            "failedById": null,
            "failureReason": null,
            "id": "refund3",
            "paymentId": "p3",
            "proofImage": null,
            "providerRef": null,
            "reason": "Trip Fee settlement arrived after the seat hold had expired -- refunded automatically",
            "rejectedAt": null,
            "rejectedById": null,
            "rejectionReason": null,
            "requestedById": "vol3",
            "sandbox": false,
            "status": "REQUESTED",
            "updatedAt": "set",
          },
        ],
      }
    `);
    expect(await columns(registration)).toMatchInlineSnapshot(`
      [
        {
          "attended": false,
          "batchId": "batch",
          "createdAt": "set",
          "holdExpiresAt": "set",
          "id": "reg-p1",
          "status": "CANCELLED",
          "updatedAt": "set",
          "volunteerId": "vol1",
        },
        {
          "attended": false,
          "batchId": "batch",
          "createdAt": "set",
          "holdExpiresAt": "set",
          "id": "reg-p2",
          "status": "CANCELLED",
          "updatedAt": "set",
          "volunteerId": "vol2",
        },
        {
          "attended": false,
          "batchId": "batch",
          "createdAt": "set",
          "holdExpiresAt": "set",
          "id": "reg-p3",
          "status": "EXPIRED",
          "updatedAt": "set",
          "volunteerId": "vol3",
        },
      ]
    `);
  });

  it('proposals for a Cancelled Campaign and for a late Settlement', async () => {
    await donationPayment('p1');
    await donationPayment('p2', { released: true });
    await world.db.update(campaign).set({ lifecycleStatus: 'CANCELLED' });
    const result = await run.proposeAll();
    expect(normal(result, await names())).toMatchInlineSnapshot(`
      {
        "alreadyProposed": 0,
        "created": [
          {
            "amount": 100000,
            "paymentId": "p1",
            "refundId": "refund1",
          },
          {
            "amount": 100000,
            "paymentId": "p2",
            "refundId": "refund2",
          },
        ],
        "gagal": [],
        "paidOut": {
          "amount": 0,
          "count": 0,
        },
        "skipped": [],
      }
    `);
    expect(normal(await run.proposeAll(), await names())).toMatchInlineSnapshot(`
      {
        "alreadyProposed": 2,
        "created": [],
        "gagal": [],
        "paidOut": {
          "amount": 0,
          "count": 0,
        },
        "skipped": [],
      }
    `);
    expect(await rows()).toMatchInlineSnapshot(`
      {
        "ledger": [
          {
            "account": "FROZEN_BALANCE",
            "actorId": "admin1",
            "amount": 100000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "ESCROW_HOLD",
            "actorId": "admin1",
            "amount": 92500,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "PLATFORM_FEE",
            "actorId": "admin1",
            "amount": 2500,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "REFUND_COST",
            "actorId": "admin1",
            "amount": 5000,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 3,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund1",
            "sandbox": false,
            "transactionId": "refund-requested-refund1",
          },
          {
            "account": "FROZEN_BALANCE",
            "actorId": "admin1",
            "amount": 100000,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
          },
          {
            "account": "CAMPAIGN_BALANCE",
            "actorId": "admin1",
            "amount": 92500,
            "campaignId": "camp",
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
          },
          {
            "account": "PLATFORM_FEE",
            "actorId": "admin1",
            "amount": 2500,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 2,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
          },
          {
            "account": "REFUND_COST",
            "actorId": "admin1",
            "amount": 5000,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 3,
            "merchantEntity": "YAYASAN",
            "provider": "mock",
            "refundId": "refund2",
            "sandbox": false,
            "transactionId": "refund-requested-refund2",
          },
        ],
        "mails": [],
        "notifications": [],
        "refunds": [
          {
            "amount": 100000,
            "approvedById": null,
            "completedAt": null,
            "completedById": null,
            "createdAt": "set",
            "donorAccountName": null,
            "donorAccountNumberCiphertext": null,
            "donorAccountNumberKeyId": null,
            "donorBankCode": null,
            "failedAt": null,
            "failedById": null,
            "failureReason": null,
            "id": "refund1",
            "paymentId": "p1",
            "proofImage": null,
            "providerRef": null,
            "reason": "Usulan penutupan Campaign: Campaign berstatus Dibatalkan",
            "rejectedAt": null,
            "rejectedById": null,
            "rejectionReason": null,
            "requestedById": "admin1",
            "sandbox": false,
            "status": "REQUESTED",
            "updatedAt": "set",
          },
          {
            "amount": 100000,
            "approvedById": null,
            "completedAt": null,
            "completedById": null,
            "createdAt": "set",
            "donorAccountName": null,
            "donorAccountNumberCiphertext": null,
            "donorAccountNumberKeyId": null,
            "donorBankCode": null,
            "failedAt": null,
            "failedById": null,
            "failureReason": null,
            "id": "refund2",
            "paymentId": "p2",
            "proofImage": null,
            "providerRef": null,
            "reason": "Usulan penutupan Campaign: Campaign berstatus Dibatalkan",
            "rejectedAt": null,
            "rejectedById": null,
            "rejectionReason": null,
            "requestedById": "admin1",
            "sandbox": false,
            "status": "REQUESTED",
            "updatedAt": "set",
          },
        ],
      }
    `);
    await donationPayment('p3');
    await world.pool.query(
      `INSERT INTO "CampaignStatusChange" (id, "campaignId", action, "fromStatus", "toStatus", "actorId", capacity, "createdAt")
       VALUES ('csc', 'camp', 'CANCELLED', 'ACTIVE', 'CANCELLED', 'admin1', 'ADMIN', '2026-10-29')`,
    );
    const late = await run.proposeLate('p3');
    expect(normal(late, await names())).toMatchInlineSnapshot(`
      {
        "amount": 100000,
        "approvedById": null,
        "completedAt": null,
        "completedById": null,
        "createdAt": "set",
        "donorAccountName": null,
        "donorAccountNumberCiphertext": null,
        "donorAccountNumberKeyId": null,
        "donorBankCode": null,
        "failedAt": null,
        "failedById": null,
        "failureReason": null,
        "id": "refund3",
        "paymentId": "p3",
        "proofImage": null,
        "providerRef": null,
        "reason": "dana masuk setelah Campaign ditutup",
        "rejectedAt": null,
        "rejectedById": null,
        "rejectionReason": null,
        "requestedById": "admin1",
        "sandbox": false,
        "status": "REQUESTED",
        "updatedAt": "set",
      }
    `);
    await expect(run.proposeLate('p3')).rejects.toThrow();
  });

  const limits = {
    DONOR_REFUND_WINDOW_HOURS: '72',
    DONOR_REFUND_MAX_OPEN_PER_DONOR: '1',
    DONOR_REFUND_MAX_AMOUNT_DONATION: '50000',
  };

  it('a Donor asks for a Refund of their own Donation: the Prisma version fails on the advisory lock', async () => {
    await donationPayment('p1', { donorId: 'donor' });
    await expect(run.donorRequest('don-p1', limits)).rejects.toThrow(/void/);
    expect((await rows()).refunds).toEqual([]);
  });
});
