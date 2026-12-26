import { eq, inArray } from 'drizzle-orm';
import type { DrizzleReader } from '@/db/reader';
import { campaign, volunteerTrip } from '@/db/schema';

/**
 * A Payout names exactly one of a Campaign or a Volunteer Trip
 * (assertExactlyOnePayoutSubject, src/lib/money/payout-subject.ts), and
 * `Payout.volunteerTripId` carries no relation in the schema.
 * The Admin queue (src/app/admin/payouts/page.tsx) and the Admin detail page
 * (src/app/admin/payouts/[id]/page.tsx) both need a Payout's subject title
 * and slug, one to batch-resolve many rows and the other to resolve one;
 * this is the single place either lookup is written.
 */
export interface PayoutSubjectInfo {
  type: 'campaign' | 'trip';
  slug: string;
  title: string;
}

type SubjectRow = { campaignId: string | null; volunteerTripId: string | null };

/** The Map key both lookups below key their result by. */
export function payoutSubjectKey(payout: SubjectRow): string {
  return payout.campaignId ? `campaign:${payout.campaignId}` : `trip:${payout.volunteerTripId}`;
}

/** One Payout's subject, or null when the row it names no longer exists. */
export async function loadPayoutSubject(db: DrizzleReader, payout: SubjectRow): Promise<PayoutSubjectInfo | null> {
  if (payout.campaignId) {
    const [found] = await db
      .select({ slug: campaign.slug, title: campaign.title })
      .from(campaign)
      .where(eq(campaign.id, payout.campaignId));
    return found ? { type: 'campaign', slug: found.slug, title: found.title } : null;
  }
  const [trip] = await db
    .select({ slug: volunteerTrip.slug, title: volunteerTrip.title })
    .from(volunteerTrip)
    .where(eq(volunteerTrip.id, payout.volunteerTripId!));
  return trip ? { type: 'trip', slug: trip.slug, title: trip.title } : null;
}

/**
 * Many Payouts' subjects, batched into at most one Campaign query and one
 * Volunteer Trip query rather than one query per row, keyed by
 * `payoutSubjectKey` so a caller can look each Payout's own subject back up.
 */
export async function loadPayoutSubjects(
  db: DrizzleReader,
  payouts: SubjectRow[],
): Promise<Map<string, PayoutSubjectInfo>> {
  const campaignIds = [...new Set(payouts.map((p) => p.campaignId).filter((id): id is string => id != null))];
  const tripIds = [...new Set(payouts.map((p) => p.volunteerTripId).filter((id): id is string => id != null))];

  const [campaigns, trips] = await Promise.all([
    campaignIds.length > 0
      ? db
          .select({ id: campaign.id, slug: campaign.slug, title: campaign.title })
          .from(campaign)
          .where(inArray(campaign.id, campaignIds))
      : Promise.resolve([]),
    tripIds.length > 0
      ? db
          .select({ id: volunteerTrip.id, slug: volunteerTrip.slug, title: volunteerTrip.title })
          .from(volunteerTrip)
          .where(inArray(volunteerTrip.id, tripIds))
      : Promise.resolve([]),
  ]);

  const subjects = new Map<string, PayoutSubjectInfo>();
  for (const found of campaigns) {
    subjects.set(`campaign:${found.id}`, { type: 'campaign', slug: found.slug, title: found.title });
  }
  for (const trip of trips) {
    subjects.set(`trip:${trip.id}`, { type: 'trip', slug: trip.slug, title: trip.title });
  }
  return subjects;
}
