import { NextResponse } from 'next/server';
import { Assignment } from '@/generated/prisma/client';
import { withHiddenAssignmentCheck } from '@/lib/withAssignmentCheck';
import { desc, eq } from 'drizzle-orm';
import { db } from '@/db';
import { campaign, campaignAuditMarker, donationReviewMarker } from '@/db/schema';
import {
  activeCampaignCountsByFundraiserDrizzle,
  fundraisersExemptFromActiveLimitDrizzle,
  resolveAbuseThresholdsDrizzle,
} from '@/lib/abuse-thresholds';

/**
 * How many rows each marker list carries. This is a screen an Admin opens, not
 * a report: the full history of markers is the database's job (and an audit's),
 * and an unbounded list would grow for as long as the platform runs.
 */
const LIST_LIMIT = 100;

/**
 * GET /api/admin/scrutiny: what the anti-penyalahgunaan limits have actually
 * caught (prd-compliance 38, PRD §"Anti penyalahgunaan").
 *
 * Three lists and the limits themselves:
 *   - `auditMarkers`: Campaigns whose Cumulative Gross passed the audit limit
 *     (CONTEXT.md, Penanda Audit), with the Gross and the limit they passed;
 *   - `donationReviewMarkers`: single Donations flagged for an Admin
 *     (Penanda Donasi), newest first;
 *   - `fundraisersAtActiveLimit`: Fundraisers already running as many Active
 *     Campaigns as the limit allows, which is the list an Admin chases a Usage
 *     Report on once Usage Reports exist (prd-compliance 29).
 *
 * A read and nothing else. Every one of these rows was written by the System
 * at Settlement (src/lib/scrutiny.ts) or by a Verifier's decision; this route
 * cannot mark, dismiss, block or reverse any of them, so opening it changes
 * no Campaign. The limits come from the same resolver the settlement and the
 * approval path read, so the numbers on screen are the numbers in force.
 *
 * ADMIN only.
 */
export const GET = withHiddenAssignmentCheck(Assignment.ADMIN, async () => {
  const now = new Date();
  const [thresholds, auditMarkers, donationReviewMarkers, activeCounts] = await Promise.all([
    resolveAbuseThresholdsDrizzle(db),
    db
      .select({
        id: campaignAuditMarker.id,
        campaignId: campaignAuditMarker.campaignId,
        title: campaign.title,
        slug: campaign.slug,
        cumulativeGross: campaignAuditMarker.cumulativeGross,
        threshold: campaignAuditMarker.threshold,
        placedAt: campaignAuditMarker.placedAt,
      })
      .from(campaignAuditMarker)
      .innerJoin(campaign, eq(campaign.id, campaignAuditMarker.campaignId))
      .orderBy(desc(campaignAuditMarker.placedAt))
      .limit(LIST_LIMIT),
    db
      .select({
        id: donationReviewMarker.id,
        donationId: donationReviewMarker.donationId,
        campaignId: donationReviewMarker.campaignId,
        title: campaign.title,
        slug: campaign.slug,
        amount: donationReviewMarker.amount,
        threshold: donationReviewMarker.threshold,
        flaggedAt: donationReviewMarker.flaggedAt,
      })
      .from(donationReviewMarker)
      .innerJoin(campaign, eq(campaign.id, donationReviewMarker.campaignId))
      .orderBy(desc(donationReviewMarker.flaggedAt))
      .limit(LIST_LIMIT),
    activeCampaignCountsByFundraiserDrizzle(db, { now }),
  ]);

  // A Fundraiser past their first Usage Report is no longer limited, so they are not "at" it.
  const exempt = await fundraisersExemptFromActiveLimitDrizzle(
    db,
    [...activeCounts.entries()].filter(([, n]) => n >= thresholds.activeCampaignsPerFundraiser).map(([id]) => id)
  );

  return NextResponse.json({
    thresholds,
    // Said out loud rather than left to be discovered: each list is the most
    // recent LIST_LIMIT and nothing more. A marker older than that is still on
    // the record and still in the audit, it is just not on this screen.
    truncatedTo: LIST_LIMIT,
    auditMarkers,
    donationReviewMarkers,
    fundraisersAtActiveLimit: [...activeCounts.entries()]
      .filter(([id, activeCampaigns]) => !exempt.has(id) && activeCampaigns >= thresholds.activeCampaignsPerFundraiser)
      .map(([fundraiserId, activeCampaigns]) => ({ fundraiserId, activeCampaigns }))
      .sort((a, b) => b.activeCampaigns - a.activeCampaigns || a.fundraiserId.localeCompare(b.fundraiserId)),
  });
});
