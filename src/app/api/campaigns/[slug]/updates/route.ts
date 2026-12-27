import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { count, desc, eq } from 'drizzle-orm';
import { db } from '@/db';
import { campaign as campaignTable, campaignUpdate } from '@/db/schema';
import { campaignNotFound, findViewableCampaign } from '@/lib/campaign-visibility-route';
import { getServerSession } from '@/lib/auth';
import { isPubliclyViewable } from '@/lib/campaign-visibility';
import { refuseUnlessFundraiser } from '@/lib/refusal-response';
import { isUploadedImagePath } from '@/lib/campaign-update-images';
import { notifyDonorsOfCampaignUpdate } from '@/lib/campaign-update-notify';

const createUpdateSchema = z.object({
  title: z.string().min(1, 'Judul harus diisi').max(200, 'Judul maksimal 200 karakter'),
  content: z.string().min(1, 'Konten harus diisi'),
  images: z
    .array(z.string().refine(isUploadedImagePath, 'Alamat gambar tidak valid'))
    .max(4, 'Maksimal 4 gambar')
    .optional()
    .default([]),
});

// Rendered per request: an unapproved Campaign's answer depends on who asks
// (findViewableCampaign reads the session), which a statically cached route
// cannot do.
export const dynamic = 'force-dynamic';

/** The columns an update is answered with. */
const UPDATE_COLUMNS = {
  id: campaignUpdate.id,
  title: campaignUpdate.title,
  content: campaignUpdate.content,
  images: campaignUpdate.images,
  createdAt: campaignUpdate.createdAt,
};

/** A list column may be NULL in Postgres; it reads as empty. */
const withImages = <T extends { images: string[] | null }>(row: T) => ({ ...row, images: row.images ?? [] });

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
    const requested = parseInt(searchParams.get('limit') || '10', 10);
    const limit = Math.min(50, Math.max(1, Number.isNaN(requested) ? 10 : requested));
    const skip = (page - 1) * limit;

    // An unapproved Campaign is private to its Fundraiser, Verifiers and
    // Admins; anyone else gets the same 404 as a slug that never existed.
    const campaign = await findViewableCampaign(slug);
    if (!campaign) return campaignNotFound();

    const [updates, [{ total }]] = await Promise.all([
      db
        .select(UPDATE_COLUMNS)
        .from(campaignUpdate)
        .where(eq(campaignUpdate.campaignId, campaign.id))
        .orderBy(desc(campaignUpdate.createdAt))
        .limit(limit)
        .offset(skip),
      db.select({ total: count() }).from(campaignUpdate).where(eq(campaignUpdate.campaignId, campaign.id)),
    ]);

    return campaign.respond({
      updates: updates.map(withImages),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    });
  } catch (error) {
    console.error('Error fetching campaign updates:', error);
    return NextResponse.json(
      { code: 'INTERNAL_ERROR', message: 'Terjadi kesalahan server', status: 500 },
      { status: 500 }
    );
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await params;

    // Check authentication
    const session = await getServerSession();
    if (!session?.user) {
      return NextResponse.json(
        { error: 'Anda harus login terlebih dahulu' },
        { status: 401 }
      );
    }

    // Resolve campaign by slug
    const [campaign] = await db
      .select({
        id: campaignTable.id,
        creatorId: campaignTable.creatorId,
        lifecycleStatus: campaignTable.lifecycleStatus,
      })
      .from(campaignTable)
      .where(eq(campaignTable.slug, slug));

    if (!campaign) {
      return campaignNotFound();
    }

    // Only the Campaign's Fundraiser posts its updates (CONTEXT.md, Capacity).
    const refusal = refuseUnlessFundraiser({ kind: 'campaign', ownerId: campaign.creatorId }, session.user);

    // Kabar Terbaru is a public record: not before the Campaign is approved.
    // Someone else's unapproved Campaign answers like a missing slug (as GET
    // does), so a signed-in stranger cannot tell a Draft's slug from none.
    if (!isPubliclyViewable(campaign.lifecycleStatus)) {
      if (refusal) return campaignNotFound();
      return NextResponse.json(
        {
          code: 'CAMPAIGN_NOT_PUBLIC',
          error: 'Kabar terbaru baru bisa diterbitkan setelah Campaign disetujui Verifier.',
        },
        { status: 409 }
      );
    }
    if (refusal) return refusal;

    // Validate request body
    const body = await request.json();
    const result = createUpdateSchema.safeParse(body);

    if (!result.success) {
      const fieldErrors = result.error.flatten().fieldErrors;
      return NextResponse.json(
        { error: 'Validasi gagal', fieldErrors },
        { status: 400 }
      );
    }

    const { title, content, images } = result.data;

    // Create campaign update
    const [created] = await db
      .insert(campaignUpdate)
      .values({ title, content, images, campaignId: campaign.id, createdAt: new Date() })
      .returning(UPDATE_COLUMNS);
    const update = withImages(created!);

    // Donors are told after the update is saved, and not waited for: a long
    // Donor list must not hold this request, and a failed email never undoes
    // the update (the notifier logs its own failures and never rejects).
    void notifyDonorsOfCampaignUpdate(db, { updateId: update.id });

    return NextResponse.json(update, { status: 201 });
  } catch (error) {
    console.error('Error creating campaign update:', error);
    return NextResponse.json(
      { code: 'INTERNAL_ERROR', message: 'Terjadi kesalahan server', status: 500 },
      { status: 500 }
    );
  }
}
