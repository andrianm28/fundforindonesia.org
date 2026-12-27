import { NextRequest, NextResponse } from 'next/server';
import { and, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import { db } from '@/db';
import { campaign as campaignTable, user } from '@/db/schema';
import { CampaignStatus, type Kind } from '@/generated/prisma/client';
import { z } from 'zod';
import { coverImageSchema } from '@/lib/cover-image';
import { prisma } from '@/lib/prisma';
import { withCountedCollectedAmount } from '@/lib/money/counted-payment';
import { getServerSession } from '@/lib/auth';
import { listableCampaignWhere } from '@/lib/subject-guard';
import { deadlineRequiredMessage, exceedsMaxDuration, KINDS, MAX_DURATION_MESSAGE, missingRequiredDeadline, parseKind } from '@/lib/campaign-kind';
import { organisationOfDrizzle, requireDonationOnlyForIndividual, resolveCollectingEntity } from '@/lib/collecting-entity-guard';
import { refusalResponse } from '@/lib/refusal-response';
import { categoryExists, UNKNOWN_CATEGORY_MESSAGE } from '@/lib/categories';
import { campaignLocationSchema } from '@/lib/campaign-location';
import { parseCampaignSort, rankByCountedProgress } from '@/lib/campaign-sort';
import { galleryImagesSchema } from '@/lib/campaign-gallery';
import { zakatSwitchedOn } from '@/lib/operations';

const createCampaignSchema = z.object({
  title: z.string().min(1, "Judul harus diisi").max(200, "Judul maksimal 200 karakter"),
  description: z.string().min(1, "Deskripsi harus diisi"),
  story: z.string().min(1, "Cerita campaign harus diisi"),
  coverImage: coverImageSchema,
  // Up to six more images beside the cover (PKS pasal 3.3).
  galleryImages: galleryImagesSchema.optional(),
  targetAmount: z.number().positive("Target donasi harus lebih dari 0"),
  category: z.string().min(1, "Kategori harus dipilih"),
  // ZAKAT parses here and is refused below unless the zakat module is ON (ADR 0028).
  kind: z.enum([...KINDS, 'ZAKAT'], { message: "Kind harus dipilih" }),
  deadline: z.string().datetime().optional(),
  // beneficiaryName comes with the location fields (campaignLocationSchema).
  // The sponsoring Partner Organisation an individual Fundraiser picks; an
  // organisation's linked account always gets its own (ADR 0010).
  collectingEntityId: z.string().min(1).optional(),
}).extend(campaignLocationSchema.shape).superRefine((body, ctx) => {
  // Every Kind but wakaf needs a deadline (CONTEXT.md, Campaign).
  if (missingRequiredDeadline(body)) {
    ctx.addIssue({
      code: 'custom',
      message: deadlineRequiredMessage(body.kind),
      path: ['deadline'],
    });
  }
  // At most 12 months from now, wakaf excepted (C12).
  if (exceedsMaxDuration(body, new Date())) {
    ctx.addIssue({ code: 'custom', message: MAX_DURATION_MESSAGE, path: ['deadline'] });
  }
});

function generateSlug(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .trim();

  const suffix = Math.random().toString(36).substring(2, 8);
  return `${base}-${suffix}`;
}

// The columns the public list carries, named one by one so that a new column is
// public only by being added here. What only the Verifier and the Fundraiser see
// (PKS pasal 3.2, 3.4: beneficiaryRelationship, rejectionFinal) is not among them.
// Nor are beneficiaryName (only for duplicate hints, CONTEXT.md, Campaign), the
// Fundraiser's account id, or when the deadline reminder went out.
const PUBLIC_COLUMNS = {
  id: campaignTable.id,
  slug: campaignTable.slug,
  title: campaignTable.title,
  description: campaignTable.description,
  story: campaignTable.story,
  coverImage: campaignTable.coverImage,
  galleryImages: campaignTable.galleryImages,
  targetAmount: campaignTable.targetAmount,
  collectedAmount: campaignTable.collectedAmount,
  category: campaignTable.category,
  kind: campaignTable.kind,
  lifecycleStatus: campaignTable.lifecycleStatus,
  isUrgent: campaignTable.isUrgent,
  isDemo: campaignTable.isDemo,
  deadline: campaignTable.deadline,
  createdAt: campaignTable.createdAt,
  updatedAt: campaignTable.updatedAt,
  collectingEntityId: campaignTable.collectingEntityId,
  location: campaignTable.location,
  province: campaignTable.province,
  regency: campaignTable.regency,
  beneficiaryDescription: campaignTable.beneficiaryDescription,
  beneficiaryCount: campaignTable.beneficiaryCount,
};

/** The public list's rows, every public column with the Fundraiser's name. Callers add filter, order and page. */
function publicCampaigns() {
  return db
    .select({ ...PUBLIC_COLUMNS, creator: { name: user.name } })
    .from(campaignTable)
    .innerJoin(user, eq(user.id, campaignTable.creatorId))
    .$dynamic();
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);

    const category = searchParams.get('category');
    const kindParam = searchParams.get('kind');
    const search = searchParams.get('search');
    const urgent = searchParams.get('urgent');
    // Text that is no number falls back to the default: Drizzle drops a NaN
    // LIMIT without an error, which would answer with every row.
    const page = Math.max(1, parseInt(searchParams.get('page') ?? '', 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(searchParams.get('limit') ?? '', 10) || 12));

    const skip = (page - 1) * limit;

    // The catalogue order (PKS 3.7); an unknown one is refused rather than
    // silently falling back, so a typo in a client is seen.
    const sort = parseCampaignSort(searchParams.get('sort'));
    if (!sort) {
      return NextResponse.json({ error: 'Urutan tidak dikenal' }, { status: 400 });
    }

    // Only effectively Active Campaigns are listed (CONTEXT.md, Campaign
    // Status); a `?status=` in the query is ignored.
    const listable = await listableCampaignWhere(db, new Date());

    let kind: Kind | null = null;
    if (kindParam) {
      kind = parseKind(kindParam);
      if (!kind) {
        return NextResponse.json({ error: 'Kind tidak dikenal' }, { status: 400 });
      }
    }

    const where = and(
      listable,
      category ? eq(campaignTable.category, category) : undefined,
      kind ? eq(campaignTable.kind, kind) : undefined,
      urgent === 'true' ? eq(campaignTable.isUrgent, true) : undefined,
      search
        ? or(ilike(campaignTable.title, `%${search}%`), ilike(campaignTable.description, `%${search}%`))
        : undefined,
    );

    let campaigns;
    let total: number;

    if (sort === 'hampir-tercapai' || sort === 'terbanyak') {
      // These two depend on money, and the stored counter still holds beta
      // (sandbox) Payments, so the order is settled on the counted figure
      // (counted-payment.ts) over a slim read of every listed Campaign, and
      // only the requested page is then read in full.
      const slim = await withCountedCollectedAmount(
        db,
        await db
          .select({
            id: campaignTable.id,
            collectedAmount: campaignTable.collectedAmount,
            targetAmount: campaignTable.targetAmount,
            createdAt: campaignTable.createdAt,
          })
          .from(campaignTable)
          .where(where),
      );
      total = slim.length;
      const pageIds = rankByCountedProgress(slim, sort)
        .slice(skip, skip + limit)
        .map((c) => c.id);
      const rows = await publicCampaigns().where(inArray(campaignTable.id, pageIds));
      const byId = new Map(rows.map((r) => [r.id, r]));
      campaigns = pageIds.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
    } else {
      // terbaru and segera-berakhir are plain column orders; the second reads
      // the existing (lifecycleStatus, deadline) index, wakaf (no deadline) last.
      const orderBy =
        sort === 'segera-berakhir'
          ? [sql`${campaignTable.deadline} asc nulls last`, desc(campaignTable.createdAt)]
          : [desc(campaignTable.createdAt)];
      [campaigns, total] = await Promise.all([
        publicCampaigns()
          .where(where)
          .orderBy(...orderBy)
          .limit(limit)
          .offset(skip),
        db.$count(campaignTable, where),
      ]);
    }

    const totalPages = Math.ceil(total / limit);

    // Progress as the public may see it: sandbox (beta) Payments
    // are taken back out of the stored counter (counted-payment.ts).
    const counted = await withCountedCollectedAmount(db, campaigns);

    const response = NextResponse.json({
      // A list column may be NULL in Postgres; Prisma read that as empty too.
      campaigns: counted.map((c) => ({ ...c, galleryImages: c.galleryImages ?? [] })),
      total,
      page,
      limit,
      totalPages,
    });

    response.headers.set(
      'Cache-Control',
      'public, s-maxage=60, stale-while-revalidate=300'
    );

    return response;
  } catch (error) {
    console.error('Error fetching campaigns:', error);
    return NextResponse.json(
      { error: 'Failed to fetch campaigns' },
      { status: 500 }
    );
  }
}

// Anyone registered may create a Campaign (PRD FFI-04): no Role is asked
// for. It lands as a Draft; the Fundraiser submits it to a Verifier through
// POST /api/campaigns/[slug]/verification-requests, and the Verifier's
// approval is the gate.
export async function POST(request: NextRequest) {
  try {
    // 1. Get session: signing in is the only requirement
    const session = await getServerSession();
    if (!session?.user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // 2. Parse and validate request body
    const body = await request.json();
    const result = createCampaignSchema.safeParse(body);

    if (!result.success) {
      const fieldErrors = result.error.flatten().fieldErrors;
      return NextResponse.json(
        { error: 'Validasi gagal', fieldErrors },
        { status: 400 }
      );
    }

    const { title, description, story, coverImage, targetAmount, category, kind, deadline } = result.data;

    // Kind ZAKAT exists only while the module is switched on; before that it is
    // as unknown as any other word (ADR 0025, then 0028).
    if (kind === 'ZAKAT' && !(await zakatSwitchedOn(db))) {
      return NextResponse.json(
        { error: 'Validasi gagal', fieldErrors: { kind: ['Kind harus dipilih'] } },
        { status: 400 }
      );
    }
    const beneficiaryName = result.data.beneficiaryName ?? null;
    // Where it happens and who it helps (ticket 74): all optional, null when blank.
    const { province, regency, beneficiaryDescription, beneficiaryCount, beneficiaryRelationship } = result.data;

    // The Category must be one the Admin keeps in the Category table: a slug
    // with no row there files the Campaign under a Category page that 404s.
    if (!(await categoryExists(prisma, category))) {
      return NextResponse.json(
        { error: UNKNOWN_CATEGORY_MESSAGE, fieldErrors: { category: [UNKNOWN_CATEGORY_MESSAGE] } },
        { status: 400 }
      );
    }

    // An individual Fundraiser may only run Kind donation (CONTEXT.md, Kind
    // Authorisation; ADR 0013); zakat, wakaf and hibah need an institution.
    requireDonationOnlyForIndividual(await organisationOfDrizzle(db, session.user.id), kind);

    // The Collecting Entity it collects under (ADR 0010): the creator's own
    // organisation when their account acts for one, else the one they named,
    // if it accepts individual Campaigns. A Draft may name none yet;
    // submitting it to a Verifier requires one.
    const collectingEntityId = await resolveCollectingEntity(
      db,
      session.user.id,
      result.data.collectingEntityId
    );

    // 3. Generate unique slug
    const slug = generateSlug(title);

    // 4. Create campaign in database
    const now = new Date();
    const campaign = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(campaignTable)
        .values({
          slug,
          title,
          description,
          story,
          coverImage,
          galleryImages: result.data.galleryImages ?? [],
          targetAmount,
          category,
          kind,
          deadline: deadline ? new Date(deadline) : null,
          beneficiaryName,
          province: province ?? null,
          regency: regency ?? null,
          beneficiaryDescription: beneficiaryDescription ?? null,
          beneficiaryCount: beneficiaryCount ?? null,
          beneficiaryRelationship: beneficiaryRelationship ?? null,
          creatorId: session.user.id,
          collectingEntityId,
          // A new campaign is a Draft: visible only to its Fundraiser, and not
          // in the Verifier queue until they submit it, which opens its
          // Verification Request. Set explicitly rather than left to the schema
          // default, so publishing an unverified appeal for money can never
          // hinge on a default someone changes.
          lifecycleStatus: CampaignStatus.DRAFT,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      const [creator] = await tx.select({ name: user.name }).from(user).where(eq(user.id, session.user.id));
      return { ...created!, creator };
    });

    // 5. Return 201 with created campaign
    return NextResponse.json(campaign, { status: 201 });
  } catch (error) {
    const refusal = refusalResponse(error);
    if (refusal) return refusal;
    console.error('Error creating campaign:', error);
    return NextResponse.json(
      { error: 'Gagal membuat campaign' },
      { status: 500 }
    );
  }
}
