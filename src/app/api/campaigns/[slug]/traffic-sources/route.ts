import { NextRequest, NextResponse } from 'next/server';
import { and, count, eq, notExists } from 'drizzle-orm';
import { db } from '@/db';
import { campaign as campaignTable, donation, payment } from '@/db/schema';
import { getServerSession } from '@/lib/auth';
import { refuseUnlessFundraiserOrAdmin } from '@/lib/refusal-response';
import { effectiveStatus } from '@/lib/campaign-lifecycle';
import { mayViewCampaign } from '@/lib/campaign-visibility';
import { campaignNotFound } from '@/lib/campaign-visibility-route';

// Rendered per request: the answer depends on who asks (getServerSession),
// same as every other owner-only sub-resource of /api/campaigns/[slug].
export const dynamic = 'force-dynamic';

/**
 * GET /api/campaigns/[slug]/traffic-sources (ticket 24, "Traffic Source on
 * Donation"): "Counts per link are visible to the Fundraiser." Which shared
 * link produced Donations is not public campaign content the way the
 * donations list is, so this asks two questions in order: first the
 * Campaign visibility rule everyone else's GET consults (an unapproved
 * Campaign does not exist for anyone but its Fundraiser, Verifiers and
 * Admins -- campaignNotFound() either way, so a stranger cannot tell a
 * missing slug from one they may not see), then, only once the Campaign is
 * visible at all, the stricter owner-or-admin rule this analytics data
 * actually needs (a Verifier who may view an unapproved Campaign is not
 * thereby its Fundraiser).
 */
export async function GET(_request: NextRequest, context: { params: Promise<{ slug: string }> }) {
  try {
    const { slug } = await context.params;

    const [campaign] = await db
      .select({
        id: campaignTable.id,
        creatorId: campaignTable.creatorId,
        lifecycleStatus: campaignTable.lifecycleStatus,
        deadline: campaignTable.deadline,
      })
      .from(campaignTable)
      .where(eq(campaignTable.slug, slug));
    if (!campaign) return campaignNotFound();

    const session = await getServerSession();
    const status = effectiveStatus(campaign, new Date());
    if (!mayViewCampaign({ status, fundraiserId: campaign.creatorId }, session?.user)) {
      return campaignNotFound();
    }

    const refusal = refuseUnlessFundraiserOrAdmin(
      { kind: 'campaign', ownerId: campaign.creatorId },
      session?.user ?? {},
    );
    if (refusal) return refusal;

    const sources = await db
      .select({ source: donation.trafficSource, count: count() })
      .from(donation)
      // Real Donations only, the same rule as the headline count in
      // campaigns/[slug]/route.ts: a beta (sandbox) Payment is a test (PAY-06).
      .where(
        and(
          eq(donation.campaignId, campaign.id),
          eq(donation.paymentStatus, 'confirmed'),
          notExists(
            db
              .select({ id: payment.id })
              .from(payment)
              .where(and(eq(payment.donationId, donation.id), eq(payment.sandbox, true))),
          ),
        ),
      )
      .groupBy(donation.trafficSource);

    return NextResponse.json({ sources });
  } catch (error) {
    console.error('Error fetching traffic sources:', error);
    return NextResponse.json(
      { code: 'INTERNAL_ERROR', message: 'Terjadi kesalahan server', status: 500 },
      { status: 500 },
    );
  }
}
