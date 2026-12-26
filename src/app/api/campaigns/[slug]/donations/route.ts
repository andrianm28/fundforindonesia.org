import { NextRequest, NextResponse } from 'next/server';
import { and, count, desc, eq, notExists } from 'drizzle-orm';
import { db } from '@/db';
import { donation, payment, user } from '@/db/schema';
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
    const { searchParams } = new URL(request.url);

    // Text that is no number falls back to the default: Drizzle drops a NaN
    // LIMIT without an error, which would answer with every row.
    const page = Math.max(1, parseInt(searchParams.get('page') ?? '', 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(searchParams.get('limit') ?? '', 10) || 10));
    const skip = (page - 1) * limit;

    // An unapproved Campaign is private to its Fundraiser, Verifiers and
    // Admins; anyone else gets the same 404 as a slug that never existed.
    const campaign = await findViewableCampaign(slug);
    if (!campaign) return campaignNotFound();

    const where = and(
      eq(donation.campaignId, campaign.id),
      eq(donation.paymentStatus, 'confirmed'),
      // Real Donations only, the same rule as the headline count in
      // ../route.ts: one paid with a beta (sandbox) Payment is a test and
      // stays off the public list and out of `total` after go-live (PAY-06).
      notExists(
        db
          .select({ id: payment.id })
          .from(payment)
          .where(and(eq(payment.donationId, donation.id), eq(payment.sandbox, true))),
      ),
    );

    const [donations, [{ total }]] = await Promise.all([
      db
        .select({
          id: donation.id,
          amount: donation.amount,
          isAnonymous: donation.isAnonymous,
          message: donation.message,
          createdAt: donation.createdAt,
          donor: { name: user.name },
          // A Guest Donor (CONTEXT.md, Guest Donor) has no `donor` relation
          // at all, so without this every guest showed as "Anonim" here
          // whether or not they actually chose anonymity (prd-compliance
          // 18). guestEmail/guestPhone are never selected: this list is
          // public, and a name is the only guest detail meant to be shown.
          guestName: donation.guestName,
        })
        .from(donation)
        .leftJoin(user, eq(user.id, donation.donorId))
        .where(where)
        .orderBy(desc(donation.createdAt))
        .limit(limit)
        .offset(skip),
      db.select({ total: count() }).from(donation).where(where),
    ]);

    // Map donations to include donor name or "Anonim". A registered Donor's
    // name comes from `donor`; a Guest Donor's (no account, so no `donor`
    // relation at all) comes from `guestName` instead -- both hidden alike
    // behind isAnonymous.
    const mappedDonations = donations.map((donation) => ({
      id: donation.id,
      amount: donation.amount,
      donorName: donation.isAnonymous ? 'Anonim' : (donation.donor?.name || donation.guestName || 'Anonim'),
      message: donation.message,
      createdAt: donation.createdAt,
    }));

    return campaign.respond({
      donations: mappedDonations,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    });
  } catch (error) {
    console.error('Error fetching campaign donations:', error);
    return NextResponse.json(
      { code: 'INTERNAL_ERROR', message: 'Terjadi kesalahan server', status: 500 },
      { status: 500 }
    );
  }
}
