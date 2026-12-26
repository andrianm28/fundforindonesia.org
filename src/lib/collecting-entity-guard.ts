import { eq } from "drizzle-orm";
import type { Database } from "@/db";
import { fundraisingPermit, kindAuthorisation, partnerOrganisation } from "@/db/schema";
import type { Kind, Prisma } from "@/generated/prisma/client";
import {
  CollectingEntityNotEligibleError,
  CollectingEntityRequiredError,
  FundraisingPermitRequiredError,
  IndividualFundraiserKindError,
  KindAuthorisationRequiredError,
  type OpeningStep,
} from "./campaign-lifecycle-errors";
import { holdsValidKindAuthorisation, holdsValidPermit, requiresKindAuthorisation } from "./collecting-entity";

/**
 * Which Partner Organisation may be a Campaign's Collecting Entity, and
 * whether it may open (CONTEXT.md, Collecting Entity, Fundraising Permit;
 * ADR 0010). Server-side: it reads Partner Organisations in the caller's
 * transaction or client. `organisationOf` takes a Prisma client and
 * `organisationOfDrizzle` a Drizzle one.
 *
 * - A Campaign created by an organisation's linked Fundraiser account always
 *   collects under that organisation.
 * - An individual Fundraiser picks one that accepts individual Campaigns;
 *   the Verifier confirms it by approving the Verification Request.
 * - Only a Partner Organisation can be named, so the Platform Operator,
 *   which is not one, never collects.
 */

type Db = Pick<Prisma.TransactionClient, "partnerOrganisation">;
type DrizzleDb = Pick<Database, "select">;

type Organisation = { id: string; name: string; fundraiserId: string; acceptsIndividualCampaigns: boolean };

/** The Partner Organisation this user's account acts for, if any. */
export async function organisationOf(db: Db, userId: string): Promise<Organisation | null> {
  return db.partnerOrganisation.findUnique({ where: { fundraiserId: userId } });
}

/** The Drizzle twin of `organisationOf`. */
export async function organisationOfDrizzle(db: DrizzleDb, userId: string): Promise<Organisation | null> {
  const [row] = await db.select().from(partnerOrganisation).where(eq(partnerOrganisation.fundraiserId, userId));
  return row ?? null;
}

/**
 * An individual Fundraiser (`own` is null, from `organisationOf`) may only
 * run Kind `donation` (CONTEXT.md, Kind Authorisation; ADR 0013): zakat,
 * wakaf and hibah need an institution a Verifier has vetted. The one check
 * shared by Campaign creation (POST /api/campaigns), an edit of Kind (PATCH
 * /api/campaigns/[slug]), and requireOpenable below (submission and
 * approval), so a Draft can never even be set to a Kind its Fundraiser may
 * not run.
 */
export function requireDonationOnlyForIndividual(own: Organisation | null, kind: Kind): void {
  if (!own && kind !== "DONATION") throw new IndividualFundraiserKindError(kind);
}

function notOwnOrganisation(own: Organisation): CollectingEntityNotEligibleError {
  return new CollectingEntityNotEligibleError(
    `Campaign dari akun ${own.name} selalu dihimpun atas nama ${own.name}.`
  );
}

function requireEligible(entity: Organisation, own: Organisation | null): void {
  if (own && entity.id !== own.id) throw notOwnOrganisation(own);
  if (!own && !entity.acceptsIndividualCampaigns) {
    throw new CollectingEntityNotEligibleError(
      `${entity.name} tidak menaungi Campaign Fundraiser perorangan. Pilih Partner Organisation lain.`
    );
  }
}

/**
 * The Collecting Entity a Campaign of `creatorId` gets when it is created or
 * edited with `requested` (an id, null to clear, or undefined for no choice):
 * the creator's own organisation whenever they act for one, else the
 * requested one once it is found eligible. Returns undefined when nothing is
 * requested and the creator acts for no organisation, so the caller leaves
 * the column as it is.
 */
export async function resolveCollectingEntity(
  db: DrizzleDb,
  creatorId: string,
  requested: string | null | undefined
): Promise<string | null | undefined> {
  const own = await organisationOfDrizzle(db, creatorId);
  if (own) {
    if (requested && requested !== own.id) throw notOwnOrganisation(own);
    return own.id;
  }
  if (requested === undefined || requested === null) return requested;
  const [entity] = await db.select().from(partnerOrganisation).where(eq(partnerOrganisation.id, requested));
  if (!entity) throw new CollectingEntityNotEligibleError("Partner Organisation tidak ditemukan.");
  requireEligible(entity, own);
  return entity.id;
}

/**
 * Refuses a Campaign that may not open: no Collecting Entity, one it may not
 * have, its Fundraiser is an individual running a Kind only a Partner
 * Organisation may (CONTEXT.md, Kind Authorisation), or its Collecting
 * Entity holds no Fundraising Permit or no Kind Authorisation valid at `now`
 * for its Kind. `step` words the permit and Kind Authorisation refusals for
 * submission or approval.
 */
export async function requireOpenable(
  db: DrizzleDb,
  campaign: { creatorId: string; kind: Kind; collectingEntityId: string | null },
  now: Date,
  step: OpeningStep
): Promise<void> {
  if (!campaign.collectingEntityId) throw new CollectingEntityRequiredError();
  const own = await organisationOfDrizzle(db, campaign.creatorId);
  requireDonationOnlyForIndividual(own, campaign.kind);
  const [entity] = await db
    .select()
    .from(partnerOrganisation)
    .where(eq(partnerOrganisation.id, campaign.collectingEntityId));
  if (!entity) throw new CollectingEntityRequiredError();
  requireEligible(entity, own);
  const permitRows = await db
    .select()
    .from(fundraisingPermit)
    .where(eq(fundraisingPermit.partnerOrganisationId, entity.id));
  // Nullable in Postgres: a permit that names no Kind covers none.
  const permits = permitRows.map((permit) => ({ ...permit, kinds: permit.kinds ?? [] }));
  const kindAuthorisations = await db
    .select()
    .from(kindAuthorisation)
    .where(eq(kindAuthorisation.partnerOrganisationId, entity.id));
  if (!holdsValidPermit({ permits }, campaign.kind, now)) {
    throw new FundraisingPermitRequiredError(entity.name, campaign.kind, step);
  }
  if (requiresKindAuthorisation(campaign.kind) && !holdsValidKindAuthorisation({ kindAuthorisations }, campaign.kind, now)) {
    throw new KindAuthorisationRequiredError(entity.name, campaign.kind, step);
  }
}
