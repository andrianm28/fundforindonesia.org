import { eq } from "drizzle-orm";
import { COLLECTING_ENTITY_WITH, toCollectingEntity } from "./campaign-detail";
import type { DrizzleReader } from "./reader";
import { campaign } from "./schema";

/**
 * What a money route reads of a Campaign before it charges: the fields the
 * donation gates judge (RETRY_CAMPAIGN_SELECT's set), Collecting Entity included.
 */
export const CHECKOUT_CAMPAIGN = {
  columns: { id: true, lifecycleStatus: true, deadline: true, title: true, isDemo: true, kind: true, category: true },
  with: COLLECTING_ENTITY_WITH,
} as const;

type Row = {
  partnerOrganisation: Parameters<typeof toCollectingEntity<PermitRow, AuthorisationRow>>[0];
};
type Kind = (typeof campaign.kind.enumValues)[number];
type PermitRow = { kinds: Kind[] | null; validFrom: Date; validTo: Date };
type AuthorisationRow = { kind: Kind; validFrom: Date; validTo: Date };

/** A `CHECKOUT_CAMPAIGN` row in the shape the gates judge. */
export function toCheckoutCampaign<T extends Row>({ partnerOrganisation, ...columns }: T) {
  return { ...columns, collectingEntity: toCollectingEntity(partnerOrganisation) };
}

/** The Campaign a charge would be for, or null for an unknown id. */
export async function checkoutCampaign(db: DrizzleReader, campaignId: string) {
  const row = await db.query.campaign.findFirst({ where: eq(campaign.id, campaignId), ...CHECKOUT_CAMPAIGN });
  return row ? toCheckoutCampaign(row) : null;
}
