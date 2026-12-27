import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { NextRequest } from 'next/server';

// Ticket 45. This is the first and only production trigger for
// runScheduledJobs: before it, nothing in the repo called that function, so
// matured escrow was released only when a Fundraiser happened to request a
// Payout and no reminder was ever sent at all.
//
// The seam under test is the HTTP boundary. The three phases behind it are
// already covered where they live (src/lib/money/escrow.test.ts,
// src/lib/reminders.test.ts), so prisma and the mailer -- the two system
// boundaries -- are mocked and everything between is real: the route calls
// the real runScheduledJobs, which calls the real sweeps. "Runs nothing",
// "releases nothing on a second call" and "sends one reminder, not two" are
// then assertions about state that actually moved, not about which functions
// happened to be called.
// The reminder sweeps read and claim through Drizzle (drizzle-migration 04),
// and the escrow sweep reads Payment through it (07), handed to the prisma-shaped
// mocks below; everything else behind `db` stays the build-time stand-in, which
// finds nothing.
vi.mock('@/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/db')>();
  const { prisma } = await import('../../../../../../tests/support/model-mocks');
  const { escrowDb } = await import('../../../../../../tests/support/escrow-db');
  const { payment } = await import('@/db/schema');
  const sweep = escrowDb(prisma) as { select: () => { from: (table: unknown) => unknown } };
  const standIn = actual.db.select as (...a: unknown[]) => { from: (table: unknown) => unknown };
  return {
    ...actual,
    db: {
      select: (...args: unknown[]) => ({
        from: (table: unknown) => (table === payment ? sweep.select().from(table) : standIn(...args).from(table)),
      }),
      query: { campaign: { findMany: vi.fn() }, kindAuthorisation: { findMany: vi.fn() } },
      transaction: vi.fn(),
      // The refund sweep's one raw read of its candidates.
      execute: async (query: unknown) => ({ rows: await prisma.$queryRaw(query as never) }),
    },
  };
});

vi.mock('../../../../../../tests/support/model-mocks', () => ({
  prisma: {
    payment: { findMany: vi.fn() },
    company: { findMany: vi.fn().mockResolvedValue([]) },
    partnershipInquiry: { findMany: vi.fn().mockResolvedValue([]) },
    $transaction: vi.fn(),
    $queryRaw: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock('@/lib/mail', () => ({
  sendReportingFailure: vi.fn().mockResolvedValue(true),
}));

// The queue phase is tested against a real Postgres (PKS pemenuhan 05); here it
// is a zero result, so this file stays about the HTTP boundary.
vi.mock('@/lib/failed-notifications', () => ({
  runNotificationQueuePhase: vi.fn().mockResolvedValue({ attemptedCount: 0, sentCount: 0, failedCount: 0, alertsSent: [], purgedCount: 0 }),
}));

vi.mock('@/lib/jobs-heartbeat', () => ({
  recordJobsRun: vi.fn(),
}));

// Recurring donation billing is tested against a real Postgres
// (src/__tests__/integration/donasi-rutin-real-db.test.ts); here it is a zero result.
vi.mock('@/lib/recurring-donations/billing', () => ({
  runRecurringDonationBilling: vi.fn().mockResolvedValue({ consideredCount: 0, issuedCount: 0, skippedCount: 0, failedCount: 0 }),
}));

import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { db as drizzleDb } from '@/db';
import * as schema from '@/db/schema';
import { sealUserEmail } from '@/lib/contact-fields';
import { prisma } from '../../../../../../tests/support/model-mocks';
import { sendReportingFailure } from '@/lib/mail';
import { recordJobsRun } from '@/lib/jobs-heartbeat';
import { POST } from './route';
import { escrowDb } from '../../../../../../tests/support/escrow-db';

const mockPaymentFindMany = prisma.payment.findMany as unknown as Mock;
const mockCampaignFindMany = drizzleDb.query.campaign.findMany as unknown as Mock;
const mockKindAuthFindMany = drizzleDb.query.kindAuthorisation.findMany as unknown as Mock;
const mockDrizzleTransaction = drizzleDb.transaction as unknown as Mock;
const mockTransaction = prisma.$transaction as unknown as Mock;
const mockSendReportingFailure = sendReportingFailure as unknown as Mock;

const SECRET = 'correct-horse-battery-staple';
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const FUNDRAISER_EMAIL = 'budi@example.test';

function post(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest('http://localhost/api/internal/jobs/run', { method: 'POST', headers });
}

/**
 * An in-memory database holding one of everything the three phases look for:
 * a Payment whose 7-day hold has matured, a Campaign whose deadline is two
 * days out, and a Kind Authorisation expiring in ten days. Each claim
 * predicate (`escrowReleasedAt IS NULL`, `deadlineReminderSentAt IS NULL`,
 * `expiryWarningSentAt IS NULL`) is honoured against this shared state, and
 * every write is recorded, so a second call through the route has to find
 * genuinely nothing left to do.
 *
 * Times are relative to the live clock on purpose: the route reads the real
 * `new Date()`, and these horizons are days wide, so no fake timer is needed
 * to place a row inside or outside a sweep window.
 */
function makeDb() {
  const now = new Date();
  const payment = {
    id: 'payment-1',
    status: 'PAID',
    amount: 100_000,
    providerFee: 0,
    merchantEntity: 'YAYASAN',
    donationId: 'donation-1',
    registrationId: null,
    escrowReleaseAt: new Date(now.getTime() - MS_PER_DAY),
    escrowReleasedAt: null as Date | null,
    donation: { campaignId: 'campaign-1' },
    registration: null,
  };
  const campaign = {
    id: 'campaign-1',
    slug: 'bantu-sekolah',
    title: 'Bantu Sekolah',
    // Two days out: inside CAMPAIGN_DEADLINE_REMINDER_DAYS, and in the
    // future, so the subject is still ACTIVE and its escrow is not frozen.
    deadline: new Date(now.getTime() + 2 * MS_PER_DAY),
    lifecycleStatus: 'ACTIVE',
    creatorId: 'fundraiser-1',
    deadlineReminderSentAt: null as Date | null,
    user: { name: 'Budi', ...sealUserEmail(FUNDRAISER_EMAIL) },
  };
  const authorisation = {
    id: 'authorisation-1',
    kind: 'ZAKAT',
    validFrom: new Date(now.getTime() - MS_PER_DAY),
    validTo: new Date(now.getTime() + 10 * MS_PER_DAY),
    expiryWarningSentAt: null as Date | null,
    partnerOrganisation: {
      name: 'Yayasan Merdeka',
      fundraiserId: 'fundraiser-1',
      user_fundraiserId: { name: 'Budi', ...sealUserEmail(FUNDRAISER_EMAIL) },
    },
  };

  const ledger: Record<string, unknown>[] = [];
  const notifications: Record<string, unknown>[] = [];

  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ id: 'locked' }]),
    campaign: {
      findUnique: vi.fn(async () => ({
        creatorId: 'fundraiser-1',
        isDemo: false,
        lifecycleStatus: 'ACTIVE',
        deadline: null,
        kind: 'DONATION',
        collectingEntityId: null,
      })),
    },
    payment: {
      updateMany: vi.fn(
        async ({ where, data }: { where: { id: string; escrowReleasedAt: null }; data: Record<string, unknown> }) => {
          if (payment.id !== where.id || payment.escrowReleasedAt !== where.escrowReleasedAt) return { count: 0 };
          Object.assign(payment, data);
          return { count: 1 };
        },
      ),
    },
    // No Refund against this Payment: nothing is in flight and nothing has
    // already taken a share, so the sweep releases the full net.
    refund: { findMany: vi.fn().mockResolvedValue([]) },
    ledgerEntry: {
      createMany: vi.fn(async ({ data }: { data: Record<string, unknown>[] }) => {
        ledger.push(...data);
        return { count: data.length };
      }),
    },
  };

  mockPaymentFindMany.mockImplementation(
    async ({ where }: { where: { status: string; escrowReleaseAt: { lte: Date }; escrowReleasedAt: null } }) => {
      const matches =
        payment.status === where.status &&
        payment.escrowReleasedAt === where.escrowReleasedAt &&
        payment.escrowReleaseAt.getTime() <= where.escrowReleaseAt.lte.getTime();
      return matches ? [{ ...payment }] : [];
    },
  );

  // The query's window is proven in src/lib/reminders.test.ts
  // against a real Postgres; here a row is simply claimed or not.
  mockCampaignFindMany.mockImplementation(async () => (campaign.deadlineReminderSentAt ? [] : [{ ...campaign }]));
  mockKindAuthFindMany.mockImplementation(async () => (authorisation.expiryWarningSentAt ? [] : [{ ...authorisation }]));

  // A claim: the row is taken only if the statement's own `IS NULL` predicate
  // does not rule it out, so a claim that lost it would send twice here too.
  const claim = <T extends object>(row: T, stamp: keyof T & string, data: object, where: SQL) => {
    const taken = new PgDialect().sqlToQuery(where).sql.includes(`"${stamp}" is null`) && row[stamp] !== null;
    if (taken) return [];
    Object.assign(row, data);
    return [{ id: 'claimed' }];
  };
  const drizzleTx = {
    update: (table: unknown) => ({
      set: (data: object) => ({
        where: (where: SQL) => ({
          returning: async () =>
            table === schema.campaign
              ? claim(campaign, 'deadlineReminderSentAt', data, where)
              : claim(authorisation, 'expiryWarningSentAt', data, where),
        }),
      }),
    }),
    insert: () => ({
      values: async (data: Record<string, unknown>) => {
        notifications.push(data);
      },
    }),
  };
  // One transaction for both: the escrow sweep's statements go to `tx` above,
  // the reminders' claims and Notifications to `drizzleTx`.
  type Writes = { update: (table: unknown) => unknown; insert: (table: unknown) => unknown };
  const sweepDb = escrowDb(prisma) as { transaction: (run: (client: Writes) => unknown) => Promise<unknown> };
  mockDrizzleTransaction.mockImplementation(async (cb: (client: unknown) => unknown) =>
    sweepDb.transaction((sweepTx) =>
      cb({
        ...sweepTx,
        update: (table: unknown) => (table === schema.payment ? sweepTx.update(table) : drizzleTx.update(table)),
        insert: (table: unknown) => (table === schema.ledgerEntry ? sweepTx.insert(table) : drizzleTx.insert()),
      }),
    ),
  );

  mockTransaction.mockImplementation(async (cb: (client: unknown) => unknown) => cb(tx));

  return { ledger, notifications, campaign, authorisation, payment };
}

describe('POST /api/internal/jobs/run -- the secret', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.JOBS_SECRET = SECRET;
    // Nothing has matured: these tests are about who is allowed in, so any
    // call into the database at all is the failure.
    mockPaymentFindMany.mockResolvedValue([]);
    mockCampaignFindMany.mockResolvedValue([]);
    mockKindAuthFindMany.mockResolvedValue([]);
  });

  afterEach(() => {
    delete process.env.JOBS_SECRET;
  });

  it('refuses a request with no secret at all, and runs nothing', async () => {
    const response = await POST(post());

    expect(response.status).toBe(401);
    expect(mockPaymentFindMany).not.toHaveBeenCalled();
    expect(mockCampaignFindMany).not.toHaveBeenCalled();
    expect(mockKindAuthFindMany).not.toHaveBeenCalled();
    expect(mockSendReportingFailure).not.toHaveBeenCalled();
  });

  it('refuses a request whose secret is wrong, and runs nothing', async () => {
    const response = await POST(post({ 'x-jobs-secret': 'not-the-secret' }));

    expect(response.status).toBe(401);
    expect(mockPaymentFindMany).not.toHaveBeenCalled();
    expect(mockSendReportingFailure).not.toHaveBeenCalled();
  });

  it('refuses everything when JOBS_SECRET is not configured, rather than running unauthenticated', async () => {
    delete process.env.JOBS_SECRET;

    const response = await POST(post());

    expect(response.status).toBe(503);
    expect(mockPaymentFindMany).not.toHaveBeenCalled();
  });

  it('never caches the response, refused or not', async () => {
    const refused = await POST(post());

    expect(refused.headers.get('Cache-Control')).toBe('no-store');
  });
});

describe('POST /api/internal/jobs/run -- an authorised run', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.JOBS_SECRET = SECRET;
  });

  afterEach(() => {
    delete process.env.JOBS_SECRET;
  });

  it('runs all three phases and reports each phase\'s own counts', async () => {
    makeDb();

    const response = await POST(post({ 'x-jobs-secret': SECRET }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      result: {
        escrowRelease: { releasedCount: 1, consideredCount: 1 },
        campaignDeadlineReminders: { attemptedCount: 1, consideredCount: 1 },
        kindAuthorisationExpiryWarnings: { attemptedCount: 1, consideredCount: 1 },
        lateSettlementRefunds: { consideredCount: 0, attemptedCount: 0, refundedCount: 0, skippedCount: 0, failedCount: 0 },
        companyRetention: { consideredCount: 0, anonymisedCount: 0, anonymisedInquiryCount: 0 },
        notificationQueue: { attemptedCount: 0, sentCount: 0, failedCount: 0, alertsSent: [], purgedCount: 0 },
        recurringDonations: { consideredCount: 0, issuedCount: 0, skippedCount: 0, failedCount: 0 },
      },
    });
  });

  it('releases the matured hold out of escrow and credits the campaign balance', async () => {
    const db = makeDb();

    await POST(post({ 'x-jobs-secret': SECRET }));

    // The two legs escrowReleaseLegs posts: out of ESCROW_HOLD, into the
    // Campaign's withdrawable balance. The hold is the money; this is the
    // whole point of the route existing.
    expect(db.ledger).toEqual([
      expect.objectContaining({ account: 'ESCROW_HOLD', direction: 'DEBIT', amount: 100_000, campaignId: 'campaign-1' }),
      expect.objectContaining({ account: 'CAMPAIGN_BALANCE', direction: 'CREDIT', amount: 100_000, campaignId: 'campaign-1' }),
    ]);
  });

  it('reports counts only: no secret, no email address, no name, no title', async () => {
    makeDb();

    const response = await POST(post({ 'x-jobs-secret': SECRET }));
    const body = JSON.stringify(await response.json());

    expect(body).not.toContain(SECRET);
    expect(body).not.toContain(FUNDRAISER_EMAIL);
    expect(body).not.toContain('Budi');
    expect(body).not.toContain('Bantu Sekolah');
  });
});

describe('POST /api/internal/jobs/run -- a repeated call', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.JOBS_SECRET = SECRET;
  });

  afterEach(() => {
    delete process.env.JOBS_SECRET;
  });

  it('releases nothing and sends nothing the second time, however often it is called', async () => {
    const db = makeDb();

    await POST(post({ 'x-jobs-secret': SECRET }));
    const second = await POST(post({ 'x-jobs-secret': SECRET }));
    const third = await POST(post({ 'x-jobs-secret': SECRET }));

    // Three runs, one set of effects. This is what makes a scheduler safe to
    // retry, to run twice on the hour, and to overlap itself.
    expect(db.ledger).toHaveLength(2);
    expect(db.notifications).toHaveLength(2);
    expect(mockSendReportingFailure).toHaveBeenCalledTimes(2);
    expect(await second.json()).toEqual({
      ok: true,
      result: {
        escrowRelease: { releasedCount: 0, consideredCount: 0 },
        campaignDeadlineReminders: { attemptedCount: 0, consideredCount: 0 },
        kindAuthorisationExpiryWarnings: { attemptedCount: 0, consideredCount: 0 },
        lateSettlementRefunds: { consideredCount: 0, attemptedCount: 0, refundedCount: 0, skippedCount: 0, failedCount: 0 },
        companyRetention: { consideredCount: 0, anonymisedCount: 0, anonymisedInquiryCount: 0 },
        notificationQueue: { attemptedCount: 0, sentCount: 0, failedCount: 0, alertsSent: [], purgedCount: 0 },
        recurringDonations: { consideredCount: 0, issuedCount: 0, skippedCount: 0, failedCount: 0 },
      },
    });
    expect((await third.json()).result.escrowRelease.releasedCount).toBe(0);
  });

  it('leaves money that has not matured alone', async () => {
    const db = makeDb();
    // The hold matures in six days: still escrow, still nobody's to withdraw.
    db.payment.escrowReleaseAt = new Date(Date.now() + 6 * MS_PER_DAY);

    await POST(post({ 'x-jobs-secret': SECRET }));

    expect(db.ledger).toEqual([]);
    expect(db.payment.escrowReleasedAt).toBeNull();
  });
});

describe('POST /api/internal/jobs/run -- a phase that failed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.JOBS_SECRET = SECRET;
    mockPaymentFindMany.mockResolvedValue([]);
    mockCampaignFindMany.mockResolvedValue([]);
    mockKindAuthFindMany.mockResolvedValue([]);
  });

  afterEach(() => {
    delete process.env.JOBS_SECRET;
    vi.restoreAllMocks();
  });

  it('answers 500 with the failed phase named, so curl -f and a monitor see it', async () => {
    mockPaymentFindMany.mockRejectedValue(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await POST(post({ 'x-jobs-secret': SECRET }));
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.ok).toBe(false);
    expect(body.failedPhases).toEqual(['escrowRelease']);
    expect(body.result).toBeDefined();
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(JSON.stringify(body)).not.toContain('db down');
    expect(recordJobsRun).toHaveBeenCalledWith({ ok: false, failedPhases: ['escrowRelease'] }, expect.any(Date));
  });

  it('answers 200 and records a success heartbeat when every phase succeeded', async () => {
    const response = await POST(post({ 'x-jobs-secret': SECRET }));

    expect(response.status).toBe(200);
    expect(recordJobsRun).toHaveBeenCalledWith({ ok: true, failedPhases: [] }, expect.any(Date));
  });

  it('records no heartbeat for a refused request', async () => {
    await POST(post());

    expect(recordJobsRun).not.toHaveBeenCalled();
  });
});
