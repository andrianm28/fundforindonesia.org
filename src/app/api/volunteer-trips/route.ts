import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { coverImageSchema } from '@/lib/cover-image';
import { count, desc, eq } from 'drizzle-orm';
import { db } from '@/db';
import { volunteerTrip } from '@/db/schema';
import { getServerSession } from '@/lib/auth';
import { PUBLIC_TRIP_LIST_SELECT } from '@/lib/volunteer/trip-public';
import { tripFeeAmountSchema } from '@/lib/volunteer/trip';

const createVolunteerTripSchema = z.object({
  title: z.string().min(1, 'Judul harus diisi').max(200, 'Judul maksimal 200 karakter'),
  description: z.string().min(1, 'Deskripsi harus diisi'),
  story: z.string().min(1, 'Cerita trip harus diisi'),
  coverImage: coverImageSchema,
  destination: z.string().min(1, 'Destinasi harus diisi'),
  itinerary: z.string().min(1, 'Itinerary harus diisi'),
  tripFeeAmount: tripFeeAmountSchema,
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

// Anyone registered may create a Volunteer Trip (PRD FFI-04): no Role is
// asked for. The Verifier's approval, not who created it, decides whether it
// is published. The full row (including fundraiserId) goes back to the creator,
// who is its owner; the public GET never returns it.
export async function POST(request: NextRequest) {
  try {
    const session = await getServerSession();
    if (!session?.user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const result = createVolunteerTripSchema.safeParse(body);

    if (!result.success) {
      const fieldErrors = result.error.flatten().fieldErrors;
      return NextResponse.json({ error: 'Validasi gagal', fieldErrors }, { status: 400 });
    }

    const slug = generateSlug(result.data.title);

    const [trip] = await db
      .insert(volunteerTrip)
      .values({
        slug,
        ...result.data,
        fundraiserId: session.user.id,
        status: 'DRAFT',
        createdAt: new Date(),
      })
      .returning();

    return NextResponse.json(trip, { status: 201 });
  } catch (error) {
    console.error('Error creating volunteer trip:', error);
    return NextResponse.json({ error: 'Gagal membuat volunteer trip' }, { status: 500 });
  }
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10));
    const limit = Math.min(50, Math.max(1, parseInt(searchParams.get('limit') || '12', 10)));
    const skip = (page - 1) * limit;

    // Always ACTIVE, never a client-controllable status filter -- this route
    // is public and unauthenticated. A SUBMITTED or DRAFT Trip is only ever
    // visible through the Verifier-gated /api/moderasi/volunteer-trips queue.
    const where = eq(volunteerTrip.status, 'ACTIVE');
    // Drizzle silently drops a NaN LIMIT; an unreadable page or limit is a failed read.
    if (Number.isNaN(skip) || Number.isNaN(limit)) throw new Error('page and limit must be numbers');

    const [trips, [{ total }]] = await Promise.all([
      db.query.volunteerTrip.findMany({
        where,
        columns: PUBLIC_TRIP_LIST_SELECT,
        orderBy: desc(volunteerTrip.createdAt),
        offset: skip,
        limit,
      }),
      db.select({ total: count() }).from(volunteerTrip).where(where),
    ]);

    return NextResponse.json({
      trips,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    });
  } catch (error) {
    console.error('Error fetching volunteer trips:', error);
    return NextResponse.json({ error: 'Failed to fetch volunteer trips' }, { status: 500 });
  }
}
