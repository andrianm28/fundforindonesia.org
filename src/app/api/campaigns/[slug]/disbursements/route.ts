import { isBetaSandbox } from '@/lib/deploy-environment';
import { NextRequest, NextResponse } from 'next/server';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '@/db';
import { payout, usageReport } from '@/db/schema';
import { campaignNotFound, findViewableCampaign } from '@/lib/campaign-visibility-route';

// Rendered per request: an unapproved Campaign's answer depends on who asks
// (findViewableCampaign reads the session), which a statically cached route
// cannot do.
export const dynamic = 'force-dynamic';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await params;

    // An unapproved Campaign is private to its Fundraiser, Verifiers and
    // Admins; anyone else gets the same 404 as a slug that never existed.
    const campaign = await findViewableCampaign(slug);
    if (!campaign) return campaignNotFound();

    // Only COMPLETED payouts are a public record of money that has actually
    // moved -- a draft or pending payout is not something this page can
    // answer questions about, so it is filtered out here rather than left to
    // the client to hide.
    //
    // Never proofImage: despite its name it holds the bank reference and the
    // Admin's own note on the transfer (src/lib/payout-proof.ts).
    //
    // usageReport carries only the report's public fields (ticket 22; PRD
    // FFI-07a: "tampil publik ... sejak dikirim"). Never submittedById or
    // disputedById: those name a person, and this route answers to anyone,
    // signed in or not.
    const payouts = await db
      .select({
        id: payout.id,
        amount: payout.amount,
        description: payout.description,
        createdAt: payout.createdAt,
        sandbox: payout.sandbox,
        usageReport: {
          id: usageReport.id,
          narrative: usageReport.narrative,
          lineItems: usageReport.lineItems,
          beneficiaryCount: usageReport.beneficiaryCount,
          photos: usageReport.photos,
          createdAt: usageReport.createdAt,
          disputedAt: usageReport.disputedAt,
          disputedReason: usageReport.disputedReason,
        },
      })
      .from(payout)
      // At most one report per Payout (unique `payoutId`), so no row repeats.
      .leftJoin(usageReport, eq(usageReport.payoutId, payout.id))
      // Real disbursements only, except while the beta marker is on, when the
      // simulated ones show too, each flagged `sandbox` so the page marks it UJI
      // (ticket 94). Once the marker is gone they are left out for good.
      .where(
        and(
          eq(payout.campaignId, campaign.id),
          eq(payout.status, 'COMPLETED'),
          isBetaSandbox() ? undefined : eq(payout.sandbox, false),
        ),
      )
      .orderBy(desc(payout.createdAt));

    return campaign.respond({
      disbursements: payouts.map((row) => ({
        ...row,
        // A list column may be NULL in Postgres; it reads as empty.
        usageReport: row.usageReport && { ...row.usageReport, photos: row.usageReport.photos ?? [] },
      })),
    });
  } catch (error) {
    console.error('Error fetching campaign disbursements:', error);
    return NextResponse.json(
      { code: 'INTERNAL_ERROR', message: 'Terjadi kesalahan server', status: 500 },
      { status: 500 }
    );
  }
}
