import { and, count, desc, eq, exists, inArray, sum } from 'drizzle-orm';
import type { DrizzleReader } from '@/db/reader';
import { campaign, donation, payment } from '@/db/schema';
import { countedPaymentCondition } from '@/lib/money/counted-payment';

/**
 * Totals shown to the people who gave and to the people who raise (PKS 3.8
 * and 3.9). Only settled Donations count: `paymentStatus` "confirmed", the
 * PAID of CONTEXT.md. Pending and failed ones never reach a number here.
 */

const SETTLED = 'confirmed';

/**
 * Settled Donations with a Payment that counts (counted-payment.ts): the same
 * rule for the Donor's view and the Fundraiser's, so the two never disagree
 * about a sandbox Donation.
 */
function settledAndCounted(db: DrizzleReader) {
  return and(
    eq(donation.paymentStatus, SETTLED),
    exists(
      db
        .select({ id: payment.id })
        .from(payment)
        .where(and(eq(payment.donationId, donation.id), countedPaymentCondition())),
    ),
  );
}

export type SupportedCampaign = {
  slug: string;
  title: string;
  coverImage: string;
  totalAmount: number;
  donationCount: number;
};

/**
 * "Kampanye yang Anda dukung": one row per Campaign the Donor has a settled
 * Donation on, biggest total first. This is the Donor's own view of their own
 * giving, so anonymity (which only hides them from others) does not apply.
 */
export async function supportedCampaignsForDonor(db: DrizzleReader, donorId: string): Promise<SupportedCampaign[]> {
  const groups = await db
    .select({ campaignId: donation.campaignId, totalAmount: sum(donation.amount), donationCount: count() })
    .from(donation)
    .where(and(eq(donation.donorId, donorId), settledAndCounted(db)))
    .groupBy(donation.campaignId);
  if (groups.length === 0) return [];

  const campaigns = await db
    .select({ id: campaign.id, slug: campaign.slug, title: campaign.title, coverImage: campaign.coverImage })
    .from(campaign)
    .where(inArray(campaign.id, groups.map((g) => g.campaignId)));
  const byId = new Map(campaigns.map((c) => [c.id, c]));

  return groups
    .flatMap((g) => {
      const found = byId.get(g.campaignId);
      if (!found) return [];
      return [
        {
          slug: found.slug,
          title: found.title,
          coverImage: found.coverImage,
          // Postgres sums into a bigint, which arrives as text.
          totalAmount: Number(g.totalAmount ?? 0),
          donationCount: g.donationCount,
        },
      ];
    })
    .sort((a, b) => b.totalAmount - a.totalAmount);
}

export type FundraiserIncome = {
  total: number;
  perCampaign: Array<{ campaignId: string; slug: string; title: string; totalAmount: number; donationCount: number }>;
};

/**
 * The Fundraiser's incoming money: settled Donations per own Campaign and in
 * all. A Donation whose Payment was stamped sandbox is test money and is left
 * out, as everywhere else real figures are published (counted-payment.ts).
 */
export async function incomeSummaryForFundraiser(db: DrizzleReader, creatorId: string): Promise<FundraiserIncome> {
  const campaigns = await db
    .select({ id: campaign.id, slug: campaign.slug, title: campaign.title })
    .from(campaign)
    .where(eq(campaign.creatorId, creatorId))
    .orderBy(desc(campaign.createdAt));
  if (campaigns.length === 0) return { total: 0, perCampaign: [] };

  const groups = await db
    .select({ campaignId: donation.campaignId, totalAmount: sum(donation.amount), donationCount: count() })
    .from(donation)
    .where(and(inArray(donation.campaignId, campaigns.map((c) => c.id)), settledAndCounted(db)))
    .groupBy(donation.campaignId);
  const byCampaign = new Map(groups.map((g) => [g.campaignId, g]));

  const perCampaign = campaigns.map((c) => ({
    campaignId: c.id,
    slug: c.slug,
    title: c.title,
    // Postgres sums into a bigint, which arrives as text.
    totalAmount: Number(byCampaign.get(c.id)?.totalAmount ?? 0),
    donationCount: byCampaign.get(c.id)?.donationCount ?? 0,
  }));
  return { total: perCampaign.reduce((total, c) => total + c.totalAmount, 0), perCampaign };
}
