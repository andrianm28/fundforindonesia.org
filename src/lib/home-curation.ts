import { and, asc, desc, eq, inArray, isNull, notInArray, type SQL } from 'drizzle-orm';
import type { Database } from '@/db';
import { campaignCards } from '@/db/campaign-cards';
import type { DrizzleReader } from '@/db/reader';
import { campaign, campaignFeature, donation, prayer, prayerHighlight, user } from '@/db/schema';
import { CampaignFeatureKind } from '@/generated/prisma/client';
import { publicPrayerCondition } from '@/lib/prayer-moderation';

/**
 * Admin curation of the home page (PKS pemenuhan 15, Pasal 3.7(5)-(6)).
 *
 * Three slots, each an ordered list the Admin sets as a whole:
 *   PILIHAN            "Pilihan Kami": Campaigns shown first in that section
 *   UNGGULAN_KATEGORI  "Unggulan kategori": per Category, the Campaigns marked
 *                      that belong to it (a Campaign is featured in its own
 *                      Category; nothing else to choose)
 *   Sorotan doa        Prayers shown in their own section above the Prayer Wall
 *
 * A mark is a wish, not a grant of visibility: the readers below pass the
 * mark through the same public rules as every other list (`listable` for
 * Campaigns, `publicPrayerCondition` for Prayers), so a marked Campaign that is
 * not Active, or a marked Prayer a moderator hid, never appears. Each mark
 * records who and when. When a slot has nothing visible marked the home page
 * keeps its automatic behaviour.
 */
export { CampaignFeatureKind };

/** The transaction the two writes run in. */
export type HomeCurationDb = Parameters<Parameters<Database['transaction']>[0]>[0];

/** OK; UNKNOWN_ID when an id names nothing (or, for a Prayer, a deleted one). Nothing is written then. */
export type CurationOutcome = 'OK' | 'UNKNOWN_ID';

const unique = (ids: string[]) => [...new Set(ids)];

/**
 * Replaces one Campaign slot with `campaignIds`, in that order. A Campaign
 * that stays marked keeps its original who and when (only its position
 * moves); a newly marked one records `actorId` and `now`. Run inside a
 * transaction.
 */
export async function setCampaignFeatures(
  db: HomeCurationDb,
  input: { kind: CampaignFeatureKind; campaignIds: string[]; actorId: string; now: Date },
): Promise<CurationOutcome> {
  const ids = unique(input.campaignIds);
  const found = await db.select({ id: campaign.id }).from(campaign).where(inArray(campaign.id, ids));
  if (found.length !== ids.length) return 'UNKNOWN_ID';

  await db
    .delete(campaignFeature)
    .where(and(eq(campaignFeature.kind, input.kind), notInArray(campaignFeature.campaignId, ids)));
  for (const [position, campaignId] of ids.entries()) {
    await db
      .insert(campaignFeature)
      .values({ campaignId, kind: input.kind, position, markedById: input.actorId, markedAt: input.now })
      .onConflictDoUpdate({ target: [campaignFeature.campaignId, campaignFeature.kind], set: { position } });
  }
  return 'OK';
}

/** The same for "Sorotan doa". A deleted Prayer cannot be marked; a hidden one can (it just does not show). */
export async function setPrayerHighlights(
  db: HomeCurationDb,
  input: { prayerIds: string[]; actorId: string; now: Date },
): Promise<CurationOutcome> {
  const ids = unique(input.prayerIds);
  const found = await db
    .select({ id: prayer.id })
    .from(prayer)
    .where(and(inArray(prayer.id, ids), isNull(prayer.deletedAt)));
  if (found.length !== ids.length) return 'UNKNOWN_ID';

  await db.delete(prayerHighlight).where(notInArray(prayerHighlight.prayerId, ids));
  for (const [position, prayerId] of ids.entries()) {
    await db
      .insert(prayerHighlight)
      .values({ prayerId, position, markedById: input.actorId, markedAt: input.now })
      .onConflictDoUpdate({ target: prayerHighlight.prayerId, set: { position } });
  }
  return 'OK';
}

/** What a Prayer on the home page carries; the page itself drops the Donor of an anonymous one. */
const PRAYER_ON_HOME = {
  id: prayer.id,
  text: prayer.text,
  amiinCount: prayer.amiinCount,
  donationId: prayer.donationId,
  campaignId: prayer.campaignId,
  userId: prayer.userId,
  createdAt: prayer.createdAt,
  user: { id: user.id, name: user.name, avatar: user.avatar },
  campaign: { id: campaign.id, slug: campaign.slug, title: campaign.title },
  donation: { isAnonymous: donation.isAnonymous },
};

/**
 * The marked Campaigns of one slot that the public may see (`listable` is the
 * home page's own visibility rule), in the Admin's order. Empty when none is
 * marked or none of them is visible, which is the caller's cue to fall back.
 */
export async function loadFeaturedCampaigns(db: DrizzleReader, kind: CampaignFeatureKind, listable: SQL) {
  const marks = await db
    .select({ campaignId: campaignFeature.campaignId })
    .from(campaignFeature)
    .where(eq(campaignFeature.kind, kind))
    .orderBy(asc(campaignFeature.position), asc(campaignFeature.markedAt));
  if (marks.length === 0) return [];
  const marked = inArray(
    campaign.id,
    marks.map((m) => m.campaignId),
  );
  const rows = await campaignCards(db, and(listable, marked)!);
  const order = new Map(marks.map((m, i) => [m.campaignId, i]));
  return [...rows].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

/** The marked Prayers the public may see (the public Prayer rule plus the Campaign filter), in the Admin's order. */
export async function loadHighlightedPrayers(db: DrizzleReader, prayerCampaign: SQL | undefined) {
  return db
    .select(PRAYER_ON_HOME)
    .from(prayerHighlight)
    .innerJoin(prayer, eq(prayer.id, prayerHighlight.prayerId))
    .innerJoin(campaign, eq(campaign.id, prayer.campaignId))
    .innerJoin(donation, eq(donation.id, prayer.donationId))
    .leftJoin(user, eq(user.id, prayer.userId))
    .where(and(publicPrayerCondition(), prayerCampaign))
    .orderBy(asc(prayerHighlight.position), asc(prayerHighlight.markedAt));
}

/** The home page's Prayer Wall: the newest public Prayers whose Campaign the public lists may name. */
export async function loadRecentPrayers(db: DrizzleReader, prayerCampaign: SQL | undefined, limit: number) {
  return db
    .select(PRAYER_ON_HOME)
    .from(prayer)
    .innerJoin(campaign, eq(campaign.id, prayer.campaignId))
    .innerJoin(donation, eq(donation.id, prayer.donationId))
    .leftJoin(user, eq(user.id, prayer.userId))
    .where(and(publicPrayerCondition(), prayerCampaign))
    .orderBy(desc(prayer.createdAt))
    .limit(limit);
}

export interface CuratedCampaign {
  id: string;
  slug: string;
  title: string;
  category: string;
  /** Stored lifecycle status; the Admin sees it to know a mark may not show yet. */
  status: string;
  position: number;
  markedByName: string | null;
  markedAt: Date;
}

export interface CuratedPrayer {
  id: string;
  text: string;
  hidden: boolean;
  campaignTitle: string;
  position: number;
  markedByName: string | null;
  markedAt: Date;
}

export interface CurationOverview {
  pilihan: CuratedCampaign[];
  unggulan: CuratedCampaign[];
  sorotan: CuratedPrayer[];
}

/**
 * What the Admin screen shows: every mark of every slot in its order, with the
 * Campaign or Prayer it names and who marked it (by name; null when the
 * account is gone). Unlike the public readers it does not filter by
 * visibility: the Admin sees a mark even while its Campaign is not Active.
 */
export async function listCuration(db: DrizzleReader): Promise<CurationOverview> {
  const [features, highlights] = await Promise.all([
    db.query.campaignFeature.findMany({
      orderBy: (row, { asc }) => [asc(row.position), asc(row.markedAt)],
      with: { campaign: { columns: { id: true, slug: true, title: true, category: true, lifecycleStatus: true } } },
    }),
    db.query.prayerHighlight.findMany({
      orderBy: (row, { asc }) => [asc(row.position), asc(row.markedAt)],
      with: {
        prayer: { columns: { id: true, text: true, hidden: true }, with: { campaign: { columns: { title: true } } } },
      },
    }),
  ]);

  const actorIds = [...new Set([...features, ...highlights].map((m) => m.markedById))];
  const actors = actorIds.length
    ? await db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, actorIds))
    : [];
  const nameOf = new Map(actors.map((a) => [a.id, a.name]));

  const campaignRow = (f: (typeof features)[number]): CuratedCampaign => ({
    id: f.campaign.id,
    slug: f.campaign.slug,
    title: f.campaign.title,
    category: f.campaign.category,
    status: f.campaign.lifecycleStatus,
    position: f.position,
    markedByName: nameOf.get(f.markedById) ?? null,
    markedAt: f.markedAt,
  });

  return {
    pilihan: features.filter((f) => f.kind === CampaignFeatureKind.PILIHAN).map(campaignRow),
    unggulan: features.filter((f) => f.kind === CampaignFeatureKind.UNGGULAN_KATEGORI).map(campaignRow),
    sorotan: highlights.map((h) => ({
      id: h.prayer.id,
      text: h.prayer.text,
      hidden: h.prayer.hidden,
      campaignTitle: h.prayer.campaign.title,
      position: h.position,
      markedByName: nameOf.get(h.markedById) ?? null,
      markedAt: h.markedAt,
    })),
  };
}
