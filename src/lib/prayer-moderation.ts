import { and, eq, exists, isNull, notExists, type SQL } from 'drizzle-orm';
import { QueryBuilder } from 'drizzle-orm/pg-core';
import { donation, payment, prayer } from '@/db/schema';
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
 * Prisma (Aamiin and the Admin's curation screen, until those move); nobody writes `hidden: false` themselves. A Prayer is public when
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
 * Each change is one guarded `updateMany`, so two moderators racing cannot
 * overwrite each other's record: hiding only touches a Prayer that is not yet
 * hidden (the first moderator and time stay), showing only one that is, and
 * nothing touches a deleted one. When the guard matches nothing the Prayer is
 * read once to say why.
 */
export async function moderatePrayer(
  db: Pick<Prisma.TransactionClient, 'prayer'>,
  input: { prayerId: string; action: PrayerModerationAction; actorId: string; now: Date },
): Promise<PrayerModerationOutcome> {
  const { prayerId, action, actorId, now } = input;
  // Survives 'show', which clears the hide record: who moderated last, and when.
  const trace = { lastModeratedAt: now, lastModeratedById: actorId };

  const changed =
    action === 'hide'
      ? await db.prayer.updateMany({
          where: { id: prayerId, deletedAt: null, hidden: false },
          data: { hidden: true, hiddenAt: now, hiddenById: actorId, ...trace },
        })
      : action === 'show'
        ? await db.prayer.updateMany({
            where: { id: prayerId, deletedAt: null, hidden: true },
            data: { hidden: false, hiddenAt: null, hiddenById: null, ...trace },
          })
        : await db.prayer.updateMany({
            where: { id: prayerId, deletedAt: null },
            data: { deletedAt: now, deletedById: actorId, ...trace },
          });
  if (changed.count > 0) return 'OK';

  const existing = await db.prayer.findUnique({ where: { id: prayerId }, select: { id: true, deletedAt: true } });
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
  db: Pick<Prisma.TransactionClient, 'prayer' | 'user'>,
  input: { filter: PrayerModerationFilter; page: number; limit: number },
): Promise<{ prayers: PrayerForModeration[]; total: number }> {
  const where: Prisma.PrayerWhereInput = { deletedAt: null, hidden: input.filter === 'hidden' };
  const [rows, total] = await Promise.all([
    db.prayer.findMany({
      where,
      select: {
        id: true,
        text: true,
        amiinCount: true,
        createdAt: true,
        hidden: true,
        hiddenAt: true,
        hiddenById: true,
        campaign: { select: { slug: true, title: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip: (input.page - 1) * input.limit,
      take: input.limit,
    }),
    db.prayer.count({ where }),
  ]);

  const moderatorIds = [...new Set(rows.flatMap((r) => (r.hiddenById ? [r.hiddenById] : [])))];
  const moderators = moderatorIds.length
    ? await db.user.findMany({ where: { id: { in: moderatorIds } }, select: { id: true, name: true } })
    : [];
  const nameOf = new Map(moderators.map((m) => [m.id, m.name]));

  return {
    total,
    prayers: rows.map((r) => ({
      id: r.id,
      text: r.text,
      amiinCount: r.amiinCount,
      createdAt: r.createdAt,
      campaignSlug: r.campaign.slug,
      campaignTitle: r.campaign.title,
      hidden: r.hidden,
      hiddenAt: r.hiddenAt,
      hiddenByName: r.hiddenById ? (nameOf.get(r.hiddenById) ?? null) : null,
    })),
  };
}
