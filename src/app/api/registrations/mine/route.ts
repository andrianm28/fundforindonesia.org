import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getServerSession } from '@/lib/auth';
import { count, desc, eq } from 'drizzle-orm';
import { db } from '@/db';
import { registration as registrationTable } from '@/db/schema';

const MAX_PAGE = 10_000;
const MAX_LIMIT = 50;

const querySchema = z.object({
  page: z.preprocess(
    (val) => (val === '' ? undefined : val),
    z.coerce.number().int().min(1).max(MAX_PAGE).default(1),
  ),
  limit: z.preprocess(
    (val) => (val === '' ? undefined : val),
    z.coerce.number().int().min(1).transform((n) => Math.min(MAX_LIMIT, n)).default(10),
  ),
});

export async function GET(request: NextRequest) {
  const session = await getServerSession();

  if (!session?.user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const parsed = querySchema.safeParse({
    page: searchParams.get('page') ?? undefined,
    limit: searchParams.get('limit') ?? undefined,
  });
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Parameter page harus bilangan bulat 1-10000 dan limit bilangan bulat positif' },
      { status: 400 },
    );
  }
  const { page, limit } = parsed.data;
  const skip = (page - 1) * limit;

  const where = eq(registrationTable.volunteerId, session.user.id as string);

  const [registrations, [{ total }]] = await Promise.all([
    db.query.registration.findMany({
      where,
      orderBy: desc(registrationTable.createdAt),
      offset: skip,
      limit,
      columns: { id: true, status: true, holdExpiresAt: true, createdAt: true },
      with: {
        volunteerBatch: {
          columns: { id: true, startDate: true, endDate: true, status: true },
          with: { volunteerTrip: { columns: { title: true, slug: true, coverImage: true } } },
        },
        // At most one: Payment.registrationId is unique.
        payments: { columns: { amount: true, method: true, status: true } },
      },
    }),
    db.select({ total: count() }).from(registrationTable).where(where),
  ]);

  const totalPages = Math.ceil(total / limit);

  return NextResponse.json({
    registrations: registrations.map(({ volunteerBatch, payments, ...registration }) => {
      const { volunteerTrip, ...batch } = volunteerBatch;
      return {
        ...registration,
        batch: { ...batch, trip: volunteerTrip },
        payment: payments[0] ?? null,
        isCompletedParticipation: registration.status === 'CONFIRMED' && batch.status === 'COMPLETED',
      };
    }),
    total,
    page,
    limit,
    totalPages,
  });
}
