import { and, asc, eq, exists, gte, lte } from "drizzle-orm";
import type { DrizzleReader } from "@/db/reader";
import { fundraisingPermit, partnerOrganisation } from "@/db/schema";

/**
 * The Mitra page's list (PRD section 3): the Partner Organisations that hold
 * a Fundraising Permit valid at `now`, by name. Only the id and the name are
 * read; the permit itself is on the public profile each one links to
 * (./organisation-profile.ts).
 */
export type PublicPartner = { id: string; name: string };

export async function listPartners(db: DrizzleReader, now: Date): Promise<PublicPartner[]> {
  const validPermit = db
    .select({ id: fundraisingPermit.id })
    .from(fundraisingPermit)
    .where(
      and(
        eq(fundraisingPermit.partnerOrganisationId, partnerOrganisation.id),
        lte(fundraisingPermit.validFrom, now),
        gte(fundraisingPermit.validTo, now)
      )
    );

  return db
    .select({ id: partnerOrganisation.id, name: partnerOrganisation.name })
    .from(partnerOrganisation)
    .where(exists(validPermit))
    .orderBy(asc(partnerOrganisation.name), asc(partnerOrganisation.id));
}
