import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Database } from '@/db';
import { insertWithContact } from '@/db/contact-writes';
import * as relations from '@/db/relations';
import * as schema from '@/db/schema';
import { blockedStatements } from '../../tests/support/lock-wait';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';

/**
 * Both sweeps against a real Postgres (drizzle-migration 04): which rows they
 * pick, and the claim that lets two overlapping runs send each reminder once.
 */

const holder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/db', () => ({
  get db() {
    return holder.db;
  },
}));

// The email content itself (escaping, wording) is covered by
// src/lib/mail/reminders.test.ts; these tests only need to know
// sendReportingFailure was reached with the right recipient and report tag.
vi.mock('@/lib/mail', () => ({
  sendReportingFailure: vi.fn().mockResolvedValue(true),
}));

import { sendReportingFailure } from '@/lib/mail';
import {
  sendCampaignDeadlineReminders,
  sendKindAuthorisationExpiryWarnings,
  CAMPAIGN_DEADLINE_REMINDER_DAYS,
  KIND_AUTHORISATION_EXPIRY_WARNING_DAYS,
} from './reminders';

const mockSendReportingFailure = sendReportingFailure as unknown as Mock;

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-09-27T00:00:00.000Z');

let real: RealDrizzleDb | undefined;
let db: Database;
const statements: string[] = [];

beforeAll(async () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[reminders] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
    return;
  }
  useFieldKeys();
  real = await createRealDrizzleDb('reminders');
  db = drizzle({
    client: real.pool,
    schema: { ...schema, ...relations },
    logger: { logQuery: (query) => statements.push(query) },
  }) as Database;
  holder.db = db;
}, 120_000);

afterAll(async () => {
  await real?.drop();
});

async function reset() {
  vi.clearAllMocks();
  await db.execute(sql`TRUNCATE "User" CASCADE`);
  statements.length = 0;
}

async function seedUser(id: string, name: string, email: string) {
  await insertWithContact(db, 'user', { id, name, email });
}

type CampaignSeed = {
  id: string;
  slug: string;
  deadline: Date;
  isDemo: boolean;
  deadlineReminderSentAt: Date | null;
};

function makeCampaign(overrides: Partial<CampaignSeed> = {}): CampaignSeed {
  return {
    id: 'campaign-1',
    slug: 'bantu-sekolah',
    deadline: new Date(NOW.getTime() + 2 * MS_PER_DAY),
    isDemo: false,
    deadlineReminderSentAt: null,
    ...overrides,
  };
}

async function makeCampaignDb(campaigns: CampaignSeed[]) {
  await seedUser('fundraiser-1', 'Budi', 'fundraiser@example.test');
  await db.insert(schema.campaign).values(
    campaigns.map((c) => ({
      ...c,
      title: 'Bantu Sekolah',
      description: 'd',
      story: 's',
      coverImage: 'https://example.test/c.jpg',
      targetAmount: 1_000_000,
      category: 'pendidikan',
      creatorId: 'fundraiser-1',
      lifecycleStatus: 'ACTIVE' as const,
    })),
  );
  statements.length = 0;
}

const sentAt = async (id: string) =>
  (await db.select().from(schema.campaign).where(eq(schema.campaign.id, id)))[0]!.deadlineReminderSentAt;
const notifications = () => db.select().from(schema.notification);

/** Makes every Notification insert fail, until the returned function is called. */
async function breakNotifications() {
  await db.execute(sql`ALTER TABLE "Notification" ADD CONSTRAINT "broken" CHECK (false) NOT VALID`);
  return () => db.execute(sql`ALTER TABLE "Notification" DROP CONSTRAINT "broken"`);
}

/** Holds the row's lock while both sweeps run, so both have read it before either claims. */
async function raceOnLockedRow(table: 'Campaign' | 'KindAuthorisation', sweep: () => Promise<{ attemptedCount: number }>) {
  const client = await real!.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT id FROM "${table}" FOR UPDATE`);
    const both = Promise.all([sweep(), sweep()]);
    expect(await blockedStatements(real!.pool, 2, both)).toHaveLength(2);
    await client.query('COMMIT');
    return await both;
  } finally {
    client.release();
  }
}

describe.skipIf(!TEST_DATABASE_URL)('sendCampaignDeadlineReminders', () => {
  beforeEach(reset);

  it(`sends a reminder for an Active Campaign whose deadline is within ${CAMPAIGN_DEADLINE_REMINDER_DAYS} days`, async () => {
    await makeCampaignDb([makeCampaign()]);

    const result = await sendCampaignDeadlineReminders(NOW);

    expect(result).toEqual({ attemptedCount: 1, consideredCount: 1 });
    expect(await sentAt('campaign-1')).toEqual(NOW);
    expect(await notifications()).toEqual([
      expect.objectContaining({
        type: 'campaign_deadline_reminder',
        userId: 'fundraiser-1',
        link: '/campaign/bantu-sekolah',
      }),
    ]);
    expect(mockSendReportingFailure).toHaveBeenCalledTimes(1);
    const [message, report] = mockSendReportingFailure.mock.calls[0];
    expect(message.to).toBe('fundraiser@example.test');
    expect(report).toMatchObject({ mail: 'campaign_deadline_reminder', campaignId: 'campaign-1' });
  });

  it('sends nothing for a Demo Campaign, and still reminds the real one beside it', async () => {
    await makeCampaignDb([
      makeCampaign({ id: 'demo-1', slug: 'demo', isDemo: true }),
      makeCampaign({ id: 'real-1', slug: 'real' }),
    ]);

    const result = await sendCampaignDeadlineReminders(NOW);

    expect(result).toEqual({ attemptedCount: 1, consideredCount: 1 });
    expect(await sentAt('demo-1')).toBeNull();
    expect(await notifications()).toEqual([expect.objectContaining({ link: '/campaign/real' })]);
    expect(mockSendReportingFailure).toHaveBeenCalledTimes(1);
    // The exclusion is the query's, not a filter after it: a Demo Campaign takes no slot of the sweep limit.
    expect(statements[0]).toMatch(/"isDemo" = \$\d/);
  });

  it('uses the seven-day lead time the PRD asks for (FFI-03)', () => {
    expect(CAMPAIGN_DEADLINE_REMINDER_DAYS).toBe(7);
  });

  it('reminds a Campaign whose deadline is five days out, and exactly seven days out', async () => {
    await makeCampaignDb([
      makeCampaign({ id: 'campaign-5d', slug: 'campaign-5d', deadline: new Date(NOW.getTime() + 5 * MS_PER_DAY) }),
      makeCampaign({ id: 'campaign-7d', slug: 'campaign-7d', deadline: new Date(NOW.getTime() + 7 * MS_PER_DAY) }),
    ]);

    const result = await sendCampaignDeadlineReminders(NOW);

    expect(result).toEqual({ attemptedCount: 2, consideredCount: 2 });
  });

  it('does not remind a Campaign whose deadline is just past seven days out', async () => {
    await makeCampaignDb([makeCampaign({ deadline: new Date(NOW.getTime() + 7 * MS_PER_DAY + 1) })]);

    const result = await sendCampaignDeadlineReminders(NOW);

    expect(result).toEqual({ attemptedCount: 0, consideredCount: 0 });
  });

  it('does not remind a Campaign whose deadline is further out than the reminder window', async () => {
    await makeCampaignDb([makeCampaign({ deadline: new Date(NOW.getTime() + 10 * MS_PER_DAY) })]);

    const result = await sendCampaignDeadlineReminders(NOW);

    expect(result).toEqual({ attemptedCount: 0, consideredCount: 0 });
    expect(mockSendReportingFailure).not.toHaveBeenCalled();
  });

  it('does not remind a Campaign whose deadline has already passed', async () => {
    await makeCampaignDb([makeCampaign({ deadline: new Date(NOW.getTime() - MS_PER_DAY) })]);

    const result = await sendCampaignDeadlineReminders(NOW);

    expect(result).toEqual({ attemptedCount: 0, consideredCount: 0 });
  });

  it('never reconsiders a Campaign that was already reminded', async () => {
    await makeCampaignDb([makeCampaign({ deadlineReminderSentAt: new Date(NOW.getTime() - MS_PER_DAY) })]);

    const result = await sendCampaignDeadlineReminders(NOW);

    expect(result).toEqual({ attemptedCount: 0, consideredCount: 0 });
    expect(mockSendReportingFailure).not.toHaveBeenCalled();
  });

  it('does not remind again a Campaign already reminded under the old three-day rule, now inside the seven-day window', async () => {
    await makeCampaignDb([
      makeCampaign({
        deadline: new Date(NOW.getTime() + 2 * MS_PER_DAY),
        deadlineReminderSentAt: new Date(NOW.getTime() - MS_PER_DAY),
      }),
    ]);

    const result = await sendCampaignDeadlineReminders(NOW);

    expect(result).toEqual({ attemptedCount: 0, consideredCount: 0 });
    expect(mockSendReportingFailure).not.toHaveBeenCalled();
  });

  it('sends exactly one reminder when two overlapping scheduler runs race for the same Campaign', async () => {
    await makeCampaignDb([makeCampaign()]);

    const [a, b] = await raceOnLockedRow('Campaign', () => sendCampaignDeadlineReminders(NOW));

    expect(a.attemptedCount + b.attemptedCount).toBe(1);
    expect(await notifications()).toHaveLength(1);
    expect(mockSendReportingFailure).toHaveBeenCalledTimes(1);
  });

  it("one Campaign's failure does not stop the rest of the sweep", async () => {
    await makeCampaignDb([
      makeCampaign({ id: 'campaign-bad', slug: 'campaign-bad' }),
      makeCampaign({ id: 'campaign-good', slug: 'campaign-good' }),
    ]);
    mockSendReportingFailure.mockRejectedValueOnce(new Error('mailer exploded'));

    const result = await sendCampaignDeadlineReminders(NOW);

    // Both were claimed and notified in-app (the transaction, not the best-
    // effort email, is what "sent" means here); only the email for the first
    // one blew up, and that must not have stopped the second from being
    // claimed and notified too.
    expect(result.consideredCount).toBe(2);
    expect(await notifications()).toHaveLength(2);
  });

  it('keeps the claim and the in-app Notification in one transaction', async () => {
    await makeCampaignDb([makeCampaign()]);
    const mend = await breakNotifications();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await sendCampaignDeadlineReminders(NOW);
    await mend();
    logged.mockRestore();

    expect(result).toEqual({ attemptedCount: 0, consideredCount: 1 });
    expect(await sentAt('campaign-1')).toBeNull();
    expect(mockSendReportingFailure).not.toHaveBeenCalled();
  });
});

type KindAuthorisationSeed = { validFrom: Date; validTo: Date; expiryWarningSentAt: Date | null };

function makeKindAuthorisation(overrides: Partial<KindAuthorisationSeed> = {}): KindAuthorisationSeed {
  return {
    validFrom: new Date(NOW.getTime() - 30 * MS_PER_DAY),
    validTo: new Date(NOW.getTime() + 10 * MS_PER_DAY),
    expiryWarningSentAt: null,
    ...overrides,
  };
}

async function makeKindAuthorisationDb([authorisation]: [KindAuthorisationSeed]) {
  await seedUser('fundraiser-org-1', 'Siti', 'org@example.test');
  await db.insert(schema.partnerOrganisation).values({
    id: 'org-1',
    name: 'Yayasan Contoh',
    fundraiserId: 'fundraiser-org-1',
    registeredById: 'fundraiser-org-1',
  });
  await db.insert(schema.kindAuthorisation).values({
    id: 'kind-auth-1',
    partnerOrganisationId: 'org-1',
    kind: 'ZAKAT',
    documentReference: 'SK-1',
    grantedById: 'fundraiser-org-1',
    ...authorisation,
  });
}

const warnedAt = async () => (await db.select().from(schema.kindAuthorisation))[0]!.expiryWarningSentAt;

describe.skipIf(!TEST_DATABASE_URL)('sendKindAuthorisationExpiryWarnings', () => {
  beforeEach(reset);

  it(`warns a Partner Organisation whose Kind Authorisation expires within ${KIND_AUTHORISATION_EXPIRY_WARNING_DAYS} days`, async () => {
    await makeKindAuthorisationDb([makeKindAuthorisation()]);

    const result = await sendKindAuthorisationExpiryWarnings(NOW);

    expect(result).toEqual({ attemptedCount: 1, consideredCount: 1 });
    expect(await warnedAt()).toEqual(NOW);
    expect(await notifications()).toEqual([
      expect.objectContaining({ type: 'kind_authorisation_expiry_warning', userId: 'fundraiser-org-1' }),
    ]);
    const [message, report] = mockSendReportingFailure.mock.calls[0];
    expect(message.to).toBe('org@example.test');
    expect(report).toMatchObject({ mail: 'kind_authorisation_expiry_warning', kindAuthorisationId: 'kind-auth-1' });
  });

  it('does not warn about an authorisation expiring further out than the warning window', async () => {
    await makeKindAuthorisationDb([makeKindAuthorisation({ validTo: new Date(NOW.getTime() + 60 * MS_PER_DAY) })]);

    const result = await sendKindAuthorisationExpiryWarnings(NOW);

    expect(result).toEqual({ attemptedCount: 0, consideredCount: 0 });
  });

  it('does not warn about an authorisation that has already lapsed', async () => {
    await makeKindAuthorisationDb([
      makeKindAuthorisation({
        validFrom: new Date(NOW.getTime() - 60 * MS_PER_DAY),
        validTo: new Date(NOW.getTime() - MS_PER_DAY),
      }),
    ]);

    const result = await sendKindAuthorisationExpiryWarnings(NOW);

    expect(result).toEqual({ attemptedCount: 0, consideredCount: 0 });
  });

  it('does not warn about an authorisation not valid yet', async () => {
    await makeKindAuthorisationDb([
      makeKindAuthorisation({
        validFrom: new Date(NOW.getTime() + MS_PER_DAY),
        validTo: new Date(NOW.getTime() + 5 * MS_PER_DAY),
      }),
    ]);

    const result = await sendKindAuthorisationExpiryWarnings(NOW);

    expect(result).toEqual({ attemptedCount: 0, consideredCount: 0 });
  });

  it('never reconsiders an authorisation already warned about', async () => {
    await makeKindAuthorisationDb([makeKindAuthorisation({ expiryWarningSentAt: new Date(NOW.getTime() - MS_PER_DAY) })]);

    const result = await sendKindAuthorisationExpiryWarnings(NOW);

    expect(result).toEqual({ attemptedCount: 0, consideredCount: 0 });
  });

  it('sends exactly one warning when two overlapping scheduler runs race for the same authorisation', async () => {
    await makeKindAuthorisationDb([makeKindAuthorisation()]);

    const [a, b] = await raceOnLockedRow('KindAuthorisation', () => sendKindAuthorisationExpiryWarnings(NOW));

    expect(a.attemptedCount + b.attemptedCount).toBe(1);
    expect(await notifications()).toHaveLength(1);
  });
});
