import { eq, type SQL } from "drizzle-orm";
import type { DrizzleReader } from "./reader";
import { campaign, user } from "./schema";

/**
 * The Campaigns matching `where` with what a public card shows, the
 * Fundraiser's name included. A dynamic query: the caller adds its own order
 * and limit. `where` is required so that no list can be built without saying
 * which Campaigns it shows (subject-guard's `listableCampaignWhere`).
 */
export function campaignCards(db: DrizzleReader, where: SQL) {
  return db
    .select({
      id: campaign.id,
      slug: campaign.slug,
      title: campaign.title,
      coverImage: campaign.coverImage,
      collectedAmount: campaign.collectedAmount,
      targetAmount: campaign.targetAmount,
      category: campaign.category,
      deadline: campaign.deadline,
      isUrgent: campaign.isUrgent,
      isDemo: campaign.isDemo,
      creator: { name: user.name },
    })
    .from(campaign)
    .innerJoin(user, eq(user.id, campaign.creatorId))
    .where(where)
    .$dynamic();
}
