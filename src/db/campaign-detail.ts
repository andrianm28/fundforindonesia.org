import { and, count, desc, eq, notExists } from "drizzle-orm";
import type { DrizzleReader } from "./reader";
import { campaign, campaignStatusChange, donation, payment, verificationRequest, type kind } from "./schema";

type Kind = (typeof kind.enumValues)[number];

/**
 * What a reader takes of a Campaign's Collecting Entity for the permit and
 * Kind Authorisation rules (src/lib/collecting-entity.ts): the Drizzle form of
 * that module's `COLLECTING_ENTITY_SELECT`, which Prisma callers still use.
 */
export const COLLECTING_ENTITY_WITH = {
  partnerOrganisation: {
    columns: { id: true, name: true },
    with: {
      fundraisingPermits: { columns: { kinds: true, validFrom: true, validTo: true } },
      kindAuthorisations: { columns: { kind: true, validFrom: true, validTo: true } },
    },
  },
} as const;

type CollectingEntityRow<Permit, Authorisation> = {
  id: string;
  name: string;
  fundraisingPermits: Array<Permit & { kinds: Kind[] | null }>;
  kindAuthorisations: Authorisation[];
};

/** The row `COLLECTING_ENTITY_WITH` reads, in the shape the rules judge. */
export function toCollectingEntity<P, A>(row: CollectingEntityRow<P, A> | null) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    // Nullable in Postgres: a permit that names no Kind covers none.
    permits: row.fundraisingPermits.map((permit) => ({ ...permit, kinds: permit.kinds ?? [] })),
    kindAuthorisations: row.kindAuthorisations,
  };
}

/** What the page's metadata and the donate gate need of a Campaign, or null for an unknown slug. */
export async function campaignHeadline(db: DrizzleReader, slug: string) {
  const row = await db.query.campaign.findFirst({
    where: eq(campaign.slug, slug),
    columns: { title: true, description: true, coverImage: true, kind: true, lifecycleStatus: true, deadline: true },
  });
  return row ?? null;
}

/**
 * One Campaign as its public page and `GET /api/campaigns/[slug]` read it, or
 * null for an unknown slug. The whole row, verification-only columns included:
 * the caller names each field it publishes, and judges who may see the
 * Campaign at all.
 */
export async function campaignDetail(db: DrizzleReader, slug: string) {
  const row = await db.query.campaign.findFirst({
    where: eq(campaign.slug, slug),
    with: { user: { columns: { id: true, name: true, avatar: true } }, ...COLLECTING_ENTITY_WITH },
  });
  if (!row) return null;

  // Real Donations only (ticket 94): one paid with a beta (sandbox) Payment is a test.
  const [{ donationCount }] = await db
    .select({ donationCount: count() })
    .from(donation)
    .where(
      and(
        eq(donation.campaignId, row.id),
        eq(donation.paymentStatus, "confirmed"),
        notExists(
          db
            .select({ id: payment.id })
            .from(payment)
            .where(and(eq(payment.donationId, donation.id), eq(payment.sandbox, true))),
        ),
      ),
    );

  const { user: creator, partnerOrganisation, ...columns } = row;
  return {
    ...columns,
    galleryImages: columns.galleryImages ?? [],
    creator,
    collectingEntity: toCollectingEntity(partnerOrganisation),
    donationCount,
  };
}

/** The reason on the Campaign's latest SUSPENDED status change, or null when there is none. */
export async function latestSuspensionReason(db: DrizzleReader, campaignId: string): Promise<string | null> {
  const latest = await db.query.campaignStatusChange.findFirst({
    where: and(eq(campaignStatusChange.campaignId, campaignId), eq(campaignStatusChange.action, "SUSPENDED")),
    orderBy: desc(campaignStatusChange.createdAt),
    columns: { reason: true },
  });
  return latest?.reason ?? null;
}

/** The id of the Campaign's PENDING Verification Request, or null when it has none. */
export async function pendingVerificationRequestId(db: DrizzleReader, campaignId: string): Promise<string | null> {
  const pending = await db.query.verificationRequest.findFirst({
    where: and(eq(verificationRequest.campaignId, campaignId), eq(verificationRequest.outcome, "PENDING")),
    columns: { id: true },
  });
  return pending?.id ?? null;
}
