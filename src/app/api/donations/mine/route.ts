import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "@/lib/auth";
import { count, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { donation as donationTable } from "@/db/schema";
import { claimGuestDonations } from "@/lib/guest-donation-claim";
import { supportedCampaignsForDonor } from "@/lib/donation-summaries";

export async function GET(request: NextRequest) {
  const session = await getServerSession();

  if (!session?.user) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401 }
    );
  }

  const { searchParams } = new URL(request.url);
  const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10));
  const limit = Math.min(50, Math.max(1, parseInt(searchParams.get("limit") || "10", 10)));
  const skip = (page - 1) * limit;

  // A Guest Donor's earlier gifts join this list only once the account's email
  // is confirmed by link (prd-compliance 23). Idempotent: with nothing new to
  // claim it writes nothing, and for an unverified account it reads one row.
  const { verified: emailVerified } = await claimGuestDonations(session.user.id);

  // Drizzle drops a LIMIT of NaN and would answer with every row, so a page or
  // limit that is not a number is an error.
  if (!Number.isSafeInteger(skip) || !Number.isSafeInteger(limit)) {
    throw new Error("page and limit must be numbers");
  }

  const [donations, [{ total }], supportedCampaigns] = await Promise.all([
    db.query.donation.findMany({
      where: eq(donationTable.donorId, session.user.id),
      orderBy: desc(donationTable.createdAt),
      offset: skip,
      limit,
      columns: {
        id: true,
        amount: true,
        paymentMethod: true,
        paymentStatus: true,
        isAnonymous: true,
        message: true,
        createdAt: true,
      },
      with: {
        campaign: { columns: { title: true, slug: true, coverImage: true } },
        // Only a settled Donation has one (CONTEXT.md, Receipt) -- none here
        // is how the dashboard knows there is no print page to link to yet.
        receipts: { columns: { token: true } },
        // Only a settled Donation on a `wakaf` Campaign has one (CONTEXT.md,
        // Akad Wakaf; ticket 22) -- none for every other Kind and for one
        // not yet settled.
        akadWakafs: { columns: { token: true } },
      },
    }),
    db.select({ total: count() }).from(donationTable).where(eq(donationTable.donorId, session.user.id)),
    // PKS 3.8: each Campaign once, with the total of settled Donations only.
    supportedCampaignsForDonor(db, session.user.id),
  ]);

  const totalPages = Math.ceil(total / limit);

  return NextResponse.json({
    donations: donations.map(({ receipts, akadWakafs, ...donation }) => ({
      ...donation,
      // At most one of each: both are unique per Donation.
      receiptToken: receipts[0]?.token ?? null,
      akadWakafToken: akadWakafs[0]?.token ?? null,
    })),
    total,
    emailVerified,
    supportedCampaigns,
    page,
    limit,
    totalPages,
  });
}
