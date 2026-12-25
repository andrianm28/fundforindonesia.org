import { NextRequest, NextResponse } from 'next/server';
import { and, count, desc, eq } from 'drizzle-orm';
import { db } from '@/db';
import { campaign, donation, prayer, user } from '@/db/schema';
import { feedCampaignWhere } from '@/lib/subject-guard';
import { publicPrayerCondition } from '@/lib/prayer-moderation';

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);

    // Text that is no number falls back to the default: Drizzle drops a NaN
    // LIMIT without an error, which would answer with every row.
    const page = Math.max(1, parseInt(searchParams.get('page') ?? '', 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(searchParams.get('limit') ?? '', 10) || 10));
    const campaignSlug = searchParams.get('campaignSlug');

    const skip = (page - 1) * limit;

    // Build where clause - optionally filter by campaign slug
    //
    // Asked for one Campaign by slug, this answers about that Campaign alone,
    // Demo or not: its own page is still open, and the badge there says
    // plainly what it is. Asked for the whole platform, it names a Campaign
    // to a visitor and links them to it, so it names only a Campaign they may
    // be sent to (feedCampaignWhere).
    //
    // Either way a hidden or deleted Prayer, or one whose Donation has not
    // settled, is never listed (publicPrayerCondition).
    const where = and(
      publicPrayerCondition(),
      campaignSlug ? eq(campaign.slug, campaignSlug) : await feedCampaignWhere(db, new Date()),
    );

    const [prayers, [{ total }]] = await Promise.all([
      db
        .select({
          id: prayer.id,
          text: prayer.text,
          amiinCount: prayer.amiinCount,
          createdAt: prayer.createdAt,
          user: { name: user.name, avatar: user.avatar },
          campaign: { slug: campaign.slug, title: campaign.title },
          donation: { isAnonymous: donation.isAnonymous },
        })
        .from(prayer)
        .innerJoin(campaign, eq(campaign.id, prayer.campaignId))
        .innerJoin(donation, eq(donation.id, prayer.donationId))
        .leftJoin(user, eq(user.id, prayer.userId))
        .where(where)
        .orderBy(desc(prayer.createdAt))
        .limit(limit)
        .offset(skip),
      db
        .select({ total: count() })
        .from(prayer)
        .innerJoin(campaign, eq(campaign.id, prayer.campaignId))
        .where(where),
    ]);

    const mappedPrayers = prayers.map((row) => ({
      id: row.id,
      text: row.text,
      amiinCount: row.amiinCount,
      createdAt: row.createdAt,
      donorName: row.donation.isAnonymous
        ? 'Anonim'
        : row.user?.name || 'Anonim',
      donorAvatar: row.donation.isAnonymous
        ? null
        : row.user?.avatar || null,
      campaignSlug: row.campaign.slug,
      campaignTitle: row.campaign.title,
    }));

    const totalPages = Math.ceil(total / limit);

    const response = NextResponse.json({
      prayers: mappedPrayers,
      total,
      page,
      limit,
      totalPages,
    });

    // No stale-while-revalidate: a Prayer a moderator hides or deletes must be
    // gone from here within s-maxage (60 s), not served stale for minutes more.
    response.headers.set('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=0');

    return response;
  } catch (error) {
    console.error('Error fetching prayers:', error);
    return NextResponse.json(
      { error: 'Failed to fetch prayers' },
      { status: 500 }
    );
  }
}
