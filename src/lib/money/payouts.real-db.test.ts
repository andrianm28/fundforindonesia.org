// @vitest-environment node
import { PrismaPg } from '@prisma/adapter-pg';
import { asc } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import {
  bankAccount,
  campaign,
  category,
  ledgerEntry,
  notification,
  payout,
  payoutBalanceCheck,
  usageReport,
  user,
  volunteerTrip,
} from '@/db/schema';
import { sealBankAccountNumber, sealUserEmail } from '@/lib/contact-fields';
import { MockMailer } from '@/lib/mail';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';

/**
 * Every row the Payout lifecycle leaves behind, on a real Postgres, as
 * literals: recorded from the Prisma version before drizzle-migration 07.
 */
describe.skipIf(!TEST_DATABASE_URL)('Payout lifecycle rows -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[payouts] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;
  let prisma: PrismaClient;
  let payouts: typeof import('./payouts');
  let reports: typeof import('@/lib/usage-reports');
  const mailer = new MockMailer();

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    vi.stubEnv('BETA_SANDBOX', '');
    world = await createRealDrizzleDb('payout_rows');
    const { PrismaClient: Client } = await import('@/generated/prisma/client');
    prisma = new Client({ adapter: new PrismaPg({ connectionString: world.pool.options.connectionString }) });
    vi.doMock('@/lib/prisma', () => ({ prisma }));
    vi.doMock('@/db', () => ({ db: world.db }));
    payouts = await import('./payouts');
    reports = await import('@/lib/usage-reports');
  }, 120_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma?.$disconnect();
    await world?.drop();
  });

  beforeEach(async () => {
    if (!TEST_DATABASE_URL) return;
    const { db, pool } = world;
    await pool.query('TRUNCATE "User", "Category", "Campaign", "VolunteerTrip", "LedgerEntry" CASCADE');
    await db.insert(user).values(
      ['fundraiser', 'admin1', 'admin2'].map((id) => ({ id, name: `Nama ${id}`, ...sealUserEmail(`${id}@example.test`) })),
    );
    await db.insert(category).values({ slug: 'bencana', name: 'Bencana Alam', icon: 'x' });
    const text = { description: 'd', story: 's', coverImage: '/uploads/a.jpg' };
    await db.insert(campaign).values({
      ...text, id: 'camp', slug: 'camp', title: 'Sumur', targetAmount: 10_000_000, category: 'bencana',
      lifecycleStatus: 'ACTIVE', creatorId: 'fundraiser',
    });
    await db.insert(volunteerTrip).values({
      ...text, id: 'trip', slug: 'trip', title: 'Trip', destination: 'x', itinerary: 'x', tripFeeAmount: 100_000,
      fundraiserId: 'fundraiser', status: 'ACTIVE',
    });
    await db.insert(bankAccount).values({
      id: 'bank', ownerId: 'fundraiser', bankCode: 'BCA', accountName: 'Budi', verifiedAt: new Date('2026-10-01'),
      ...sealBankAccountNumber('1234567890'),
    });
    const funds = { direction: 'CREDIT' as const, amount: 1_000_000, legIndex: 0, createdAt: new Date() };
    await db.insert(ledgerEntry).values([
      { ...funds, account: 'CAMPAIGN_BALANCE', campaignId: 'camp', transactionId: 'seed-campaign' },
      { ...funds, account: 'TRIP_BALANCE', volunteerTripId: 'trip', transactionId: 'seed-trip' },
    ]);
    mailer.sent.length = 0;
  });

  // The calls, in the client the commands take.
  const run = {
    request: (params: Parameters<typeof import('./payouts').requestPayout>[1]) =>
      world.db.transaction((tx) => payouts.requestPayout(tx, params)),
    approve: (payoutId: string, approvedById = 'admin1') =>
      payouts.approvePayout(world.db, { payoutId, approvedById, provider: 'Sumopod', providerBalance: 900_000, mailer }),
    complete: (payoutId: string, completedById = 'admin2') =>
      payouts.completePayout(world.db, { payoutId, completedById, proofReference: ' TRX-1 ', proofNote: 'Lewat BCA', mailer }),
    reject: (payoutId: string) => payouts.rejectPayout(world.db, { payoutId, rejectedById: 'admin1', reason: ' Ganda ' }),
    fail: (payoutId: string) => payouts.failPayout(world.db, { payoutId, failedById: 'admin2', reason: 'Ditolak bank' }),
    revision: (payoutId: string) =>
      payouts.requestPayoutRevision(world.db, { payoutId, requestedById: 'admin1', reason: 'Lengkapi', mailer }),
    resubmit: (payoutId: string) =>
      payouts.resubmitPayout(world.db, { payoutId, requestedById: 'fundraiser', note: ' Kuitansi ', description: 'Pipa baru' }),
    short: (payoutId: string) =>
      payouts.recordPayoutBalanceShort(world.db, { payoutId, checkedById: 'admin1', provider: 'sumopod', providerBalance: 1_000 }),
    report: (payoutId: string) =>
      reports.submitUsageReport(world.db, {
        payoutId, submittedById: 'fundraiser', narrative: ' Pipa ', lineItems: [{ label: ' Pipa ', amount: 300_000 }],
        beneficiaryCount: 12, photos: ['https://example.test/a.jpg'],
      }),
    dispute: (usageReportId: string) =>
      reports.disputeUsageReport(world.db, { usageReportId, disputedById: 'admin1', reason: ' Foto salah ' }),
  };

  /** Generated ids become their order of creation; a set timestamp becomes "set". */
  function normal(value: unknown, names: Map<string, string>): unknown {
    if (value instanceof Date) return 'set';
    if (typeof value === 'string') {
      let text = value;
      for (const [id, name] of names) text = text.replaceAll(id, name);
      return text;
    }
    if (Array.isArray(value)) return value.map((item) => normal(item, names));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normal(item, names)]));
    }
    return value;
  }

  async function rows(ids: string[]) {
    const { db } = world;
    const names = new Map(ids.map((id, i) => [id, `payout${i + 1}`]));
    const payoutRows = await db.select().from(payout).orderBy(asc(payout.createdAt), asc(payout.id));
    const ledger = await db.select().from(ledgerEntry).orderBy(asc(ledgerEntry.transactionId), asc(ledgerEntry.legIndex));
    const posted = ledger.filter((row) => row.payoutId);
    // One posting, one createdAt.
    for (const row of posted) {
      const same = posted.filter((other) => other.transactionId === row.transactionId);
      expect(new Set(same.map((other) => other.createdAt.getTime())).size).toBe(1);
    }
    const reportRows = await db.select().from(usageReport);
    const checks = await db.select().from(payoutBalanceCheck);
    const notices = await db.select().from(notification);
    const anonymous = (list: Array<{ id: string }>) => list.map(({ id, ...row }) => (expect(id).toMatch(/^c\w{24}$/), row));
    return normal(
      {
        payouts: payoutRows.map(({ id, ...row }) => ({ id, ...row })),
        ledger: anonymous(posted),
        reports: anonymous(reportRows),
        checks: anonymous(checks),
        notifications: anonymous(notices),
        mails: mailer.sent.map((mail) => [mail.to, mail.subject]),
      },
      names,
    );
  }

  const campaignRequest = {
    subject: { type: 'campaign', campaignId: 'camp' } as const,
    requestedById: 'fundraiser', bankAccountId: 'bank', amount: 300_000, description: 'Pipa', note: ' Catatan ',
  };

  it('request, revision, resubmit, short check, approve, complete, usage report and dispute', async () => {
    const created = await run.request(campaignRequest);
    expect(normal(created, new Map([[created.id, 'payout1']]))).toMatchInlineSnapshot(`
      {
        "amount": 300000,
        "approvedAt": null,
        "approvedById": null,
        "approvedProvider": null,
        "approvedProviderBalance": null,
        "bankAccountId": "bank",
        "campaignId": "camp",
        "completedAt": null,
        "completedById": null,
        "createdAt": "set",
        "description": "Pipa",
        "id": "payout1",
        "proofImage": null,
        "providerRef": null,
        "rejectionReason": null,
        "requestedById": "fundraiser",
        "revisionReason": null,
        "revisionRequestedAt": null,
        "revisionRequestedById": null,
        "sandbox": false,
        "status": "DRAFT",
        "supportingNote": "Catatan",
        "updatedAt": "set",
        "volunteerTripId": null,
      }
    `);
    await run.revision(created.id);
    const revised = await rows([created.id]);
    expect(revised).toMatchInlineSnapshot(`
      {
        "checks": [],
        "ledger": [],
        "mails": [
          [
            "fundraiser@example.test",
            "Pencairan dana "Sumur" perlu direvisi",
          ],
        ],
        "notifications": [
          {
            "createdAt": "set",
            "isRead": false,
            "link": "/akun/kampanye-saya/camp/pencairan",
            "message": "Admin meminta revisi atas pengajuan pencairan dana Anda. Alasan: Lengkapi",
            "title": "Pencairan Dana Perlu Direvisi",
            "type": "payout_revision",
            "userId": "fundraiser",
          },
        ],
        "payouts": [
          {
            "amount": 300000,
            "approvedAt": null,
            "approvedById": null,
            "approvedProvider": null,
            "approvedProviderBalance": null,
            "bankAccountId": "bank",
            "campaignId": "camp",
            "completedAt": null,
            "completedById": null,
            "createdAt": "set",
            "description": "Pipa",
            "id": "payout1",
            "proofImage": null,
            "providerRef": null,
            "rejectionReason": null,
            "requestedById": "fundraiser",
            "revisionReason": "Lengkapi",
            "revisionRequestedAt": "set",
            "revisionRequestedById": "admin1",
            "sandbox": false,
            "status": "REVISION_REQUESTED",
            "supportingNote": "Catatan",
            "updatedAt": "set",
            "volunteerTripId": null,
          },
        ],
        "reports": [],
      }
    `);
    await run.resubmit(created.id);
    const check = await run.short(created.id);
    expect(Object.keys(check).sort()).toEqual(['checkedAt', 'checkedById', 'id', 'payoutId', 'provider', 'recordedBalance']);
    await run.approve(created.id);
    const completed = await run.complete(created.id);
    expect(normal(completed, new Map([[created.id, 'payout1']]))).toMatchInlineSnapshot(`
      {
        "amount": 300000,
        "approvedAt": "set",
        "approvedById": "admin1",
        "approvedProvider": "sumopod",
        "approvedProviderBalance": 900000,
        "bankAccountId": "bank",
        "campaignId": "camp",
        "completedAt": "set",
        "completedById": "admin2",
        "createdAt": "set",
        "description": "Pipa baru",
        "id": "payout1",
        "proofImage": "TRX-1 — Lewat BCA",
        "providerRef": null,
        "rejectionReason": null,
        "requestedById": "fundraiser",
        "revisionReason": "Lengkapi",
        "revisionRequestedAt": "set",
        "revisionRequestedById": "admin1",
        "sandbox": false,
        "status": "COMPLETED",
        "supportingNote": "Kuitansi",
        "updatedAt": "set",
        "volunteerTripId": null,
      }
    `);
    const report = await run.report(created.id);
    await run.dispute(report.id);
    expect(await rows([created.id])).toMatchInlineSnapshot(`
      {
        "checks": [
          {
            "checkedAt": "set",
            "checkedById": "admin1",
            "payoutId": "payout1",
            "provider": "sumopod",
            "recordedBalance": 1000,
          },
        ],
        "ledger": [
          {
            "account": "PAYOUT_CLEARING",
            "actorId": "admin2",
            "amount": 300000,
            "campaignId": null,
            "campaignTransferId": null,
            "collectingEntityId": null,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 0,
            "manualContributionId": null,
            "memo": null,
            "merchantEntity": "YAYASAN",
            "paymentId": null,
            "payoutId": "payout1",
            "programId": null,
            "provider": "sumopod",
            "providerWithdrawalId": null,
            "refundId": null,
            "sandbox": false,
            "transactionId": "payout-completed-payout1",
            "volunteerTripId": null,
          },
          {
            "account": "GATEWAY_CLEARING",
            "actorId": "admin2",
            "amount": 300000,
            "campaignId": null,
            "campaignTransferId": null,
            "collectingEntityId": null,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 1,
            "manualContributionId": null,
            "memo": null,
            "merchantEntity": "YAYASAN",
            "paymentId": null,
            "payoutId": "payout1",
            "programId": null,
            "provider": "sumopod",
            "providerWithdrawalId": null,
            "refundId": null,
            "sandbox": false,
            "transactionId": "payout-completed-payout1",
            "volunteerTripId": null,
          },
          {
            "account": "CAMPAIGN_BALANCE",
            "actorId": "admin1",
            "amount": 300000,
            "campaignId": "camp",
            "campaignTransferId": null,
            "collectingEntityId": null,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 0,
            "manualContributionId": null,
            "memo": null,
            "merchantEntity": "YAYASAN",
            "paymentId": null,
            "payoutId": "payout1",
            "programId": null,
            "provider": "sumopod",
            "providerWithdrawalId": null,
            "refundId": null,
            "sandbox": false,
            "transactionId": "payout-instructed-payout1",
            "volunteerTripId": null,
          },
          {
            "account": "PAYOUT_CLEARING",
            "actorId": "admin1",
            "amount": 300000,
            "campaignId": null,
            "campaignTransferId": null,
            "collectingEntityId": null,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 1,
            "manualContributionId": null,
            "memo": null,
            "merchantEntity": "YAYASAN",
            "paymentId": null,
            "payoutId": "payout1",
            "programId": null,
            "provider": "sumopod",
            "providerWithdrawalId": null,
            "refundId": null,
            "sandbox": false,
            "transactionId": "payout-instructed-payout1",
            "volunteerTripId": null,
          },
        ],
        "mails": [
          [
            "fundraiser@example.test",
            "Pencairan dana "Sumur" perlu direvisi",
          ],
          [
            "fundraiser@example.test",
            "Pencairan dana "Sumur" disetujui",
          ],
          [
            "fundraiser@example.test",
            "Dana "Sumur" sudah ditransfer",
          ],
        ],
        "notifications": [
          {
            "createdAt": "set",
            "isRead": false,
            "link": "/akun/kampanye-saya/camp/pencairan",
            "message": "Admin meminta revisi atas pengajuan pencairan dana Anda. Alasan: Lengkapi",
            "title": "Pencairan Dana Perlu Direvisi",
            "type": "payout_revision",
            "userId": "fundraiser",
          },
        ],
        "payouts": [
          {
            "amount": 300000,
            "approvedAt": "set",
            "approvedById": "admin1",
            "approvedProvider": "sumopod",
            "approvedProviderBalance": 900000,
            "bankAccountId": "bank",
            "campaignId": "camp",
            "completedAt": "set",
            "completedById": "admin2",
            "createdAt": "set",
            "description": "Pipa baru",
            "id": "payout1",
            "proofImage": "TRX-1 — Lewat BCA",
            "providerRef": null,
            "rejectionReason": null,
            "requestedById": "fundraiser",
            "revisionReason": "Lengkapi",
            "revisionRequestedAt": "set",
            "revisionRequestedById": "admin1",
            "sandbox": false,
            "status": "COMPLETED",
            "supportingNote": "Kuitansi",
            "updatedAt": "set",
            "volunteerTripId": null,
          },
        ],
        "reports": [
          {
            "beneficiaryCount": 12,
            "createdAt": "set",
            "disputedAt": "set",
            "disputedById": "admin1",
            "disputedReason": "Foto salah",
            "lineItems": [
              {
                "amount": 300000,
                "label": "Pipa",
              },
            ],
            "narrative": "Pipa",
            "payoutId": "payout1",
            "photos": [
              "https://example.test/a.jpg",
            ],
            "sandbox": false,
            "submittedById": "fundraiser",
          },
        ],
      }
    `);
  });

  it('reject a DRAFT and fail an APPROVED Payout', async () => {
    const rejected = await run.request({ ...campaignRequest, note: null });
    await run.reject(rejected.id);
    const failed = await run.request({ ...campaignRequest, amount: 200_000 });
    await run.approve(failed.id);
    const result = await run.fail(failed.id);
    expect(result.status).toBe('FAILED');
    expect(await rows([rejected.id, failed.id])).toMatchInlineSnapshot(`
      {
        "checks": [],
        "ledger": [
          {
            "account": "CAMPAIGN_BALANCE",
            "actorId": "admin2",
            "amount": 200000,
            "campaignId": "camp",
            "campaignTransferId": null,
            "collectingEntityId": null,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 0,
            "manualContributionId": null,
            "memo": null,
            "merchantEntity": "YAYASAN",
            "paymentId": null,
            "payoutId": "payout2",
            "programId": null,
            "provider": "sumopod",
            "providerWithdrawalId": null,
            "refundId": null,
            "sandbox": false,
            "transactionId": "payout-failed-payout2",
            "volunteerTripId": null,
          },
          {
            "account": "PAYOUT_CLEARING",
            "actorId": "admin2",
            "amount": 200000,
            "campaignId": null,
            "campaignTransferId": null,
            "collectingEntityId": null,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 1,
            "manualContributionId": null,
            "memo": null,
            "merchantEntity": "YAYASAN",
            "paymentId": null,
            "payoutId": "payout2",
            "programId": null,
            "provider": "sumopod",
            "providerWithdrawalId": null,
            "refundId": null,
            "sandbox": false,
            "transactionId": "payout-failed-payout2",
            "volunteerTripId": null,
          },
          {
            "account": "CAMPAIGN_BALANCE",
            "actorId": "admin1",
            "amount": 200000,
            "campaignId": "camp",
            "campaignTransferId": null,
            "collectingEntityId": null,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 0,
            "manualContributionId": null,
            "memo": null,
            "merchantEntity": "YAYASAN",
            "paymentId": null,
            "payoutId": "payout2",
            "programId": null,
            "provider": "sumopod",
            "providerWithdrawalId": null,
            "refundId": null,
            "sandbox": false,
            "transactionId": "payout-instructed-payout2",
            "volunteerTripId": null,
          },
          {
            "account": "PAYOUT_CLEARING",
            "actorId": "admin1",
            "amount": 200000,
            "campaignId": null,
            "campaignTransferId": null,
            "collectingEntityId": null,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 1,
            "manualContributionId": null,
            "memo": null,
            "merchantEntity": "YAYASAN",
            "paymentId": null,
            "payoutId": "payout2",
            "programId": null,
            "provider": "sumopod",
            "providerWithdrawalId": null,
            "refundId": null,
            "sandbox": false,
            "transactionId": "payout-instructed-payout2",
            "volunteerTripId": null,
          },
        ],
        "mails": [
          [
            "fundraiser@example.test",
            "Pencairan dana "Sumur" disetujui",
          ],
        ],
        "notifications": [],
        "payouts": [
          {
            "amount": 300000,
            "approvedAt": null,
            "approvedById": null,
            "approvedProvider": null,
            "approvedProviderBalance": null,
            "bankAccountId": "bank",
            "campaignId": "camp",
            "completedAt": null,
            "completedById": null,
            "createdAt": "set",
            "description": "Pipa",
            "id": "payout1",
            "proofImage": null,
            "providerRef": null,
            "rejectionReason": "Ganda",
            "requestedById": "fundraiser",
            "revisionReason": null,
            "revisionRequestedAt": null,
            "revisionRequestedById": null,
            "sandbox": false,
            "status": "REJECTED",
            "supportingNote": null,
            "updatedAt": "set",
            "volunteerTripId": null,
          },
          {
            "amount": 200000,
            "approvedAt": "set",
            "approvedById": "admin1",
            "approvedProvider": "sumopod",
            "approvedProviderBalance": 900000,
            "bankAccountId": "bank",
            "campaignId": "camp",
            "completedAt": null,
            "completedById": null,
            "createdAt": "set",
            "description": "Pipa",
            "id": "payout2",
            "proofImage": null,
            "providerRef": null,
            "rejectionReason": "Ditolak bank",
            "requestedById": "fundraiser",
            "revisionReason": null,
            "revisionRequestedAt": null,
            "revisionRequestedById": null,
            "sandbox": false,
            "status": "FAILED",
            "supportingNote": "Catatan",
            "updatedAt": "set",
            "volunteerTripId": null,
          },
        ],
        "reports": [],
      }
    `);
  });

  it('a Trip Payout: request, approve, complete', async () => {
    const created = await run.request({ ...campaignRequest, subject: { type: 'trip', tripId: 'trip' } });
    await run.approve(created.id);
    await run.complete(created.id);
    expect(await rows([created.id])).toMatchInlineSnapshot(`
      {
        "checks": [],
        "ledger": [
          {
            "account": "PAYOUT_CLEARING",
            "actorId": "admin2",
            "amount": 300000,
            "campaignId": null,
            "campaignTransferId": null,
            "collectingEntityId": null,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 0,
            "manualContributionId": null,
            "memo": null,
            "merchantEntity": "YAYASAN",
            "paymentId": null,
            "payoutId": "payout1",
            "programId": null,
            "provider": "sumopod",
            "providerWithdrawalId": null,
            "refundId": null,
            "sandbox": false,
            "transactionId": "payout-completed-payout1",
            "volunteerTripId": null,
          },
          {
            "account": "GATEWAY_CLEARING",
            "actorId": "admin2",
            "amount": 300000,
            "campaignId": null,
            "campaignTransferId": null,
            "collectingEntityId": null,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 1,
            "manualContributionId": null,
            "memo": null,
            "merchantEntity": "YAYASAN",
            "paymentId": null,
            "payoutId": "payout1",
            "programId": null,
            "provider": "sumopod",
            "providerWithdrawalId": null,
            "refundId": null,
            "sandbox": false,
            "transactionId": "payout-completed-payout1",
            "volunteerTripId": null,
          },
          {
            "account": "TRIP_BALANCE",
            "actorId": "admin1",
            "amount": 300000,
            "campaignId": null,
            "campaignTransferId": null,
            "collectingEntityId": null,
            "createdAt": "set",
            "direction": "DEBIT",
            "legIndex": 0,
            "manualContributionId": null,
            "memo": null,
            "merchantEntity": "YAYASAN",
            "paymentId": null,
            "payoutId": "payout1",
            "programId": null,
            "provider": "sumopod",
            "providerWithdrawalId": null,
            "refundId": null,
            "sandbox": false,
            "transactionId": "payout-instructed-payout1",
            "volunteerTripId": "trip",
          },
          {
            "account": "PAYOUT_CLEARING",
            "actorId": "admin1",
            "amount": 300000,
            "campaignId": null,
            "campaignTransferId": null,
            "collectingEntityId": null,
            "createdAt": "set",
            "direction": "CREDIT",
            "legIndex": 1,
            "manualContributionId": null,
            "memo": null,
            "merchantEntity": "YAYASAN",
            "paymentId": null,
            "payoutId": "payout1",
            "programId": null,
            "provider": "sumopod",
            "providerWithdrawalId": null,
            "refundId": null,
            "sandbox": false,
            "transactionId": "payout-instructed-payout1",
            "volunteerTripId": null,
          },
        ],
        "mails": [
          [
            "fundraiser@example.test",
            "Pencairan dana "Trip" disetujui",
          ],
          [
            "fundraiser@example.test",
            "Dana "Trip" sudah ditransfer",
          ],
        ],
        "notifications": [],
        "payouts": [
          {
            "amount": 300000,
            "approvedAt": "set",
            "approvedById": "admin1",
            "approvedProvider": "sumopod",
            "approvedProviderBalance": 900000,
            "bankAccountId": "bank",
            "campaignId": null,
            "completedAt": "set",
            "completedById": "admin2",
            "createdAt": "set",
            "description": "Pipa",
            "id": "payout1",
            "proofImage": "TRX-1 — Lewat BCA",
            "providerRef": null,
            "rejectionReason": null,
            "requestedById": "fundraiser",
            "revisionReason": null,
            "revisionRequestedAt": null,
            "revisionRequestedById": null,
            "sandbox": false,
            "status": "COMPLETED",
            "supportingNote": "Catatan",
            "updatedAt": "set",
            "volunteerTripId": "trip",
          },
        ],
        "reports": [],
      }
    `);
  });
});
