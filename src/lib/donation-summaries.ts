import { and, count, desc, eq, exists, inArray, sum } from 'drizzle-orm';
import type { DrizzleReader } from '@/db/reader';
import { campaign, donation, payment } from '@/db/schema';
import type { PrismaClient } from '@/generated/prisma/client';
import { countedPaymentCondition, countedPaymentWhere } from '@/lib/money/counted-payment';

/**
 * Totals shown to the people who gave and to the people who raise (PKS 3.8
 * and 3.9). Only settled Donations count: `paymentStatus` "confirmed", the
 * PAID of CONTEXT.md. Pending and failed ones never reach a number here.
 */

type Db = Pick<PrismaClient, 'donation' | 'campaign'>;

const SETTLED = 'confirmed';

/**
 * The Donation must have a Payment that counts (counted-payment.ts):
 * the same rule for the Donor's view and the Fundraiser's, so the two never
 * disagree about a sandbox Donation.
 */
const COUNTED_PAID_PAYMENT = { some: countedPaymentWhere() };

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
export async function supportedCampaignsForDonor(db: Db, donorId: string): Promise<SupportedCampaign[]> {
  const groups = await db.donation.groupBy({
    by: ['campaignId'],
    where: { donorId, paymentStatus: SETTLED, payments: COUNTED_PAID_PAYMENT },
    _sum: { amount: true },
    _count: { _all: true },
  });
  if (groups.length === 0) return [];

  const campaigns = await db.campaign.findMany({
    where: { id: { in: groups.map((g) => g.campaignId) } },
    select: { id: true, slug: true, title: true, coverImage: true },
  });
  const byId = new Map(campaigns.map((c) => [c.id, c]));

  return groups
    .flatMap((g) => {
      const campaign = byId.get(g.campaignId);
      if (!campaign) return [];
      return [
        {
          slug: campaign.slug,
          title: campaign.title,
          coverImage: campaign.coverImage,
          totalAmount: g._sum.amount ?? 0,
          donationCount: g._count._all,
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
    .where(
      and(
        inArray(donation.campaignId, campaigns.map((c) => c.id)),
        eq(donation.paymentStatus, SETTLED),
        exists(
          db
            .select({ id: payment.id })
            .from(payment)
            .where(and(eq(payment.donationId, donation.id), countedPaymentCondition())),
        ),
      ),
    )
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
