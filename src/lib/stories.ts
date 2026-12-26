import { count, desc, eq } from "drizzle-orm";
import type { DrizzleReader } from "@/db/reader";
import { campaign, campaignUpdate } from "@/db/schema";
import { isUpdateImageUrl } from "./campaign-update-images";
import { feedCampaignWhere } from "./subject-guard";

/**
 * The Stories page's feed (PRD section 3): the Campaign Updates (CONTEXT.md,
 * Campaign Update) of every Campaign a public feed may name, newest first.
 *
 * A Demo Campaign's update is invented, and this page presents what it lists
 * as real, so it stays out even while the catalogue shows Demo Campaigns.
 */

export const STORIES_PER_PAGE = 12;

export type Story = {
  id: string;
  title: string;
  content: string;
  images: string[];
  createdAt: Date;
  campaign: { slug: string; title: string };
};

/** `page` counts from 1 and must be a positive whole number. */
export async function listStories(
  db: DrizzleReader,
  { page, now }: { page: number; now: Date }
): Promise<{ stories: Story[]; totalPages: number }> {
  const where = await feedCampaignWhere(db, now, { includeDemo: false });

  const [rows, [{ total }]] = await Promise.all([
    db
      .select({
        id: campaignUpdate.id,
        title: campaignUpdate.title,
        content: campaignUpdate.content,
        images: campaignUpdate.images,
        createdAt: campaignUpdate.createdAt,
        campaign: { slug: campaign.slug, title: campaign.title },
      })
      .from(campaignUpdate)
      .innerJoin(campaign, eq(campaign.id, campaignUpdate.campaignId))
      .where(where)
      // The id breaks ties, so a story cannot repeat on or fall between pages.
      .orderBy(desc(campaignUpdate.createdAt), desc(campaignUpdate.id))
      .limit(STORIES_PER_PAGE)
      .offset((page - 1) * STORIES_PER_PAGE),
    db
      .select({ total: count() })
      .from(campaignUpdate)
      .innerJoin(campaign, eq(campaign.id, campaignUpdate.campaignId))
      .where(where),
  ]);

  return {
    stories: rows.map((row) => ({ ...row, images: (row.images ?? []).filter(isUpdateImageUrl) })),
    totalPages: Math.ceil(total / STORIES_PER_PAGE),
  };
}
