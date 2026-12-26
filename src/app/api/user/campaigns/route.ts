import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from '@/lib/auth';
import { and, count, desc, eq, inArray } from 'drizzle-orm';
import { db } from '@/db';
import { campaign as campaignTable, verificationRequest } from '@/db/schema';
import { withCountedCollectedAmount } from '@/lib/money/counted-payment';
import { incomeSummaryForFundraiser } from '@/lib/donation-summaries';
import { effectiveStatus } from '@/lib/campaign-lifecycle';
import { VerificationOutcome } from '@/generated/prisma/client';

export async function GET(request: NextRequest) {
  const session = await getServerSession();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const page = Math.max(1, parseInt(searchParams.get('page') ?? '') || 1);
  const limit = 10;
  const skip = (page - 1) * limit;

  const [storedRows, [{ total }]] = await Promise.all([
    db
      .select({
        id: campaignTable.id,
        slug: campaignTable.slug,
        title: campaignTable.title,
        coverImage: campaignTable.coverImage,
        collectedAmount: campaignTable.collectedAmount,
        targetAmount: campaignTable.targetAmount,
        lifecycleStatus: campaignTable.lifecycleStatus,
        // Whether a Rejected Campaign may be submitted again (PKS pasal 3.4).
        rejectionFinal: campaignTable.rejectionFinal,
        deadline: campaignTable.deadline,
        createdAt: campaignTable.createdAt,
      })
      .from(campaignTable)
      .where(eq(campaignTable.creatorId, session.user.id))
      .orderBy(desc(campaignTable.createdAt))
      .limit(limit)
      .offset(skip),
    db.select({ total: count() }).from(campaignTable).where(eq(campaignTable.creatorId, session.user.id)),
  ]);

  // The Fundraiser's own progress figure is real money only (ticket 94): the
  // stored counter also holds beta Payments, which are test money.
  const rows = await withCountedCollectedAmount(db, storedRows);

  // The request each Submitted Campaign waits on (at most one is PENDING per
  // Campaign), so the page can offer to withdraw it.
  const pending = await db
    .select({ id: verificationRequest.id, campaignId: verificationRequest.campaignId })
    .from(verificationRequest)
    .where(
      and(
        inArray(verificationRequest.campaignId, rows.map((row) => row.id)),
        eq(verificationRequest.outcome, VerificationOutcome.PENDING),
      ),
    );
  const pendingByCampaign = new Map(pending.map((request) => [request.campaignId, request.id]));

  // Effective, so an Active Campaign past its deadline reads as Expired
  // here just as on the public page.
  const now = new Date();
  const campaigns = rows.map(({ lifecycleStatus, deadline, ...campaign }) => ({
    ...campaign,
    lifecycleStatus: effectiveStatus({ lifecycleStatus, deadline }, now),
    pendingVerificationRequestId: pendingByCampaign.get(campaign.id) ?? null,
  }));

  // PKS 3.9: settled money in, per Campaign and in all (every Campaign of
  // this Fundraiser, not just this page).
  const income = await incomeSummaryForFundraiser(db, session.user.id);

  return NextResponse.json({
    campaigns,
    income,
    total,
    page,
    totalPages: Math.ceil(total / limit),
  });
}
