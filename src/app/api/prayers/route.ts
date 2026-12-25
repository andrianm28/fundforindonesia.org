import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { feedCampaignWhere } from '@/lib/subject-guard';
import { Prisma } from '@/generated/prisma/client';
import { publicPrayerWhere } from '@/lib/prayer-moderation';

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);

    const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10));
    const limit = Math.min(50, Math.max(1, parseInt(searchParams.get('limit') || '10', 10)));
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
    // settled, is never listed (publicPrayerWhere).
    const where: Prisma.PrayerWhereInput = {
      ...publicPrayerWhere(),
      ...(campaignSlug
        ? { campaign: { slug: campaignSlug } }
        : { campaign: await feedCampaignWhere(prisma, new Date()) }),
    };

    const [prayers, total] = await Promise.all([
      prisma.prayer.findMany({
        where,
        include: {
          user: {
            select: {
              name: true,
              avatar: true,
            },
          },
          campaign: {
            select: {
              slug: true,
              title: true,
            },
          },
          donation: {
            select: {
              isAnonymous: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      prisma.prayer.count({ where }),
    ]);

    const mappedPrayers = prayers.map((prayer) => ({
      id: prayer.id,
      text: prayer.text,
      amiinCount: prayer.amiinCount,
      createdAt: prayer.createdAt,
      donorName: prayer.donation.isAnonymous
        ? 'Anonim'
        : prayer.user?.name || 'Anonim',
      donorAvatar: prayer.donation.isAnonymous
        ? null
        : prayer.user?.avatar || null,
      campaignSlug: prayer.campaign.slug,
      campaignTitle: prayer.campaign.title,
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
