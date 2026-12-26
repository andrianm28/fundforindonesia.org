import { and, count, desc, eq, exists, inArray, isNull, notExists, type SQL } from 'drizzle-orm';
import { QueryBuilder } from 'drizzle-orm/pg-core';
import type { Database } from '@/db';
import { campaign, donation, payment, prayer, user } from '@/db/schema';
import type { Prisma } from '@/generated/prisma/client';

/**
 * Prayer (doa) moderation (PKS Pasal 3.7c). A Verifier or an Admin may hide a
 * Prayer, show it again, or delete it (a soft delete: the row stays, with who
 * and when). A hidden or deleted Prayer is out of every public list.
 */
export const PRAYER_MODERATION_ACTIONS = ['hide', 'show', 'delete'] as const;
export type PrayerModerationAction = (typeof PRAYER_MODERATION_ACTIONS)[number];

/**
 * THE public Prayer rule. Every reader that shows Prayers to visitors (the
 * Campaign page and Prayer Wall feeds, the home page, Aamiin) puts it in its
 * query, as `publicPrayerCondition()` in Drizzle or `publicPrayerWhere()` in
 * Prisma (the Admin's curation screen, until that moves); nobody writes `hidden: false` themselves. A Prayer is public when
 *  - no moderator hid or deleted it;
 *  - its Donation settled with real money. The row is written at checkout,
 *    before anything is paid (src/app/api/donations/route.ts), so the rule, not
 *    the row's existence, is what makes it a Donor's. A sandbox Payment does
 *    not count (src/lib/money/counted-payment.ts).
 *
 * Which Campaigns a platform-wide feed may name is a separate rule:
 * `feedCampaignWhere` in src/lib/subject-guard.ts.
 */
export function publicPrayerWhere() {
  return {
    hidden: false,
    deletedAt: null,
    donation: { paymentStatus: 'confirmed', payments: { none: { sandbox: true } } },
  } satisfies Prisma.PrayerWhereInput;
}

/**
 * The same rule as a Drizzle condition on the Prayer table. It looks the
 * Donation up itself, so a query need not join it for the rule to hold.
 */
export function publicPrayerCondition(): SQL {
  const query = new QueryBuilder();
  const sandboxPayment = query
    .select({ id: payment.id })
    .from(payment)
    .where(and(eq(payment.donationId, donation.id), eq(payment.sandbox, true)));
  const settledDonation = query
    .select({ id: donation.id })
    .from(donation)
    .where(and(eq(donation.id, prayer.donationId), eq(donation.paymentStatus, 'confirmed'), notExists(sandboxPayment)));
  return and(eq(prayer.hidden, false), isNull(prayer.deletedAt), exists(settledDonation))!;
}

/**
 * OK; NOT_FOUND (no such Prayer); GONE (already deleted, so nothing may change
 * it); UNCHANGED (already hidden / already visible: nothing to do, and the
 * record of the first moderation stays).
 */
export type PrayerModerationOutcome = 'OK' | 'NOT_FOUND' | 'GONE' | 'UNCHANGED';

/**
 * Each change is one guarded update, so two moderators racing cannot
 * overwrite each other's record: hiding only touches a Prayer that is not yet
 * hidden (the first moderator and time stay), showing only one that is, and
 * nothing touches a deleted one. When the guard matches nothing the Prayer is
 * read once to say why.
 */
export async function moderatePrayer(
  db: Pick<Database, 'select' | 'update'>,
  input: { prayerId: string; action: PrayerModerationAction; actorId: string; now: Date },
): Promise<PrayerModerationOutcome> {
  const { prayerId, action, actorId, now } = input;
  // Survives 'show', which clears the hide record: who moderated last, and when.
  const trace = { lastModeratedAt: now, lastModeratedById: actorId };
  const notDeleted = and(eq(prayer.id, prayerId), isNull(prayer.deletedAt));

  const change =
    action === 'hide'
      ? { where: and(notDeleted, eq(prayer.hidden, false)), data: { hidden: true, hiddenAt: now, hiddenById: actorId } }
      : action === 'show'
        ? { where: and(notDeleted, eq(prayer.hidden, true)), data: { hidden: false, hiddenAt: null, hiddenById: null } }
        : { where: notDeleted, data: { deletedAt: now, deletedById: actorId } };
  const changed = await db
    .update(prayer)
    .set({ ...change.data, ...trace })
    .where(change.where)
    .returning({ id: prayer.id });
  if (changed.length > 0) return 'OK';

  const [existing] = await db
    .select({ id: prayer.id, deletedAt: prayer.deletedAt })
    .from(prayer)
    .where(eq(prayer.id, prayerId))
    .limit(1);
  if (!existing) return 'NOT_FOUND';
  // Deleted: final. Otherwise the Prayer is already in the state asked for.
  return existing.deletedAt ? 'GONE' : 'UNCHANGED';
}

export type PrayerModerationFilter = 'visible' | 'hidden';

export interface PrayerForModeration {
  id: string;
  text: string;
  amiinCount: number;
  createdAt: Date;
  campaignSlug: string;
  campaignTitle: string;
  hidden: boolean;
  hiddenAt: Date | null;
  /** Who hid it, by name; null when it is not hidden or the account is gone. */
  hiddenByName: string | null;
}

/**
 * The moderators' list: Prayers that are not deleted, newest first, either the
 * visible ones or the hidden ones. The Donor is deliberately not part of it:
 * a moderator judges the text, and an anonymous Donor stays anonymous to them
 * as to everyone (ADR 0023). A deleted Prayer is kept as a record but no list
 * offers it again.
 */
export async function listPrayersForModeration(
  db: Pick<Database, 'select'>,
  input: { filter: PrayerModerationFilter; page: number; limit: number },
): Promise<{ prayers: PrayerForModeration[]; total: number }> {
  const where = and(isNull(prayer.deletedAt), eq(prayer.hidden, input.filter === 'hidden'));
  const [rows, [counted]] = await Promise.all([
    db
      .select({
        id: prayer.id,
        text: prayer.text,
        amiinCount: prayer.amiinCount,
        createdAt: prayer.createdAt,
        hidden: prayer.hidden,
        hiddenAt: prayer.hiddenAt,
        hiddenById: prayer.hiddenById,
        campaignSlug: campaign.slug,
        campaignTitle: campaign.title,
      })
      .from(prayer)
      .innerJoin(campaign, eq(campaign.id, prayer.campaignId))
      .where(where)
      .orderBy(desc(prayer.createdAt))
      .offset((input.page - 1) * input.limit)
      .limit(input.limit),
    db.select({ total: count() }).from(prayer).where(where),
  ]);

  const moderatorIds = [...new Set(rows.flatMap((r) => (r.hiddenById ? [r.hiddenById] : [])))];
  const moderators = moderatorIds.length
    ? await db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, moderatorIds))
    : [];
  const nameOf = new Map(moderators.map((m) => [m.id, m.name]));

  return {
    total: counted!.total,
    prayers: rows.map(({ hiddenById, ...r }) => ({
      ...r,
      hiddenByName: hiddenById ? (nameOf.get(hiddenById) ?? null) : null,
    })),
  };
}
