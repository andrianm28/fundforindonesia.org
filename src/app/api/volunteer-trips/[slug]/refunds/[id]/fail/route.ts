import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { payment, refund as refundTable, registration, volunteerBatch, volunteerTrip } from '@/db/schema';
import { getServerSession } from '@/lib/auth';
import { withAssignmentCheck } from '@/lib/withAssignmentCheck';
import { Assignment } from '@/generated/prisma/client';
import { refusalResponse } from '@/lib/refusal-response';
import { failRefund } from '@/lib/money/refunds';

type RouteContext = { params: Promise<{ slug: string; id: string }> };

// Type-checked only: whether the reason is blank or over length is
// failRefund's own question.
const bodySchema = z.object({ reason: z.string() });

/**
 * PATCH /api/volunteer-trips/[slug]/refunds/[id]/fail -- an Admin marks an APPROVED Refund as failed (the Donor could not be paid) and the money returns from REFUND_CLEARING to the account it came from
 * (ticket 49). withAssignmentCheck gates on the assignment only, so
 * getServerSession is called again to learn who acts: failRefund refuses
 * the Admin who approved the Refund, and this Volunteer Trip's own Fundraiser, under the subject lock.
 * Answers 409 (INVALID_REFUND_STATUS) for any other status, a second action,
 * or a lost race, with nothing written.
 */
export const PATCH = withAssignmentCheck(Assignment.ADMIN, async (request: NextRequest, context: RouteContext) => {
  const { slug, id } = await context.params;
  const session = await getServerSession();
  const actorId = session!.user!.id as string;

  const body = await request.json().catch(() => null);
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    const fieldErrors = parsed.error.flatten().fieldErrors;
    return NextResponse.json({ error: 'Validasi gagal', fieldErrors }, { status: 400 });
  }

  const [trip] = await db.select({ id: volunteerTrip.id }).from(volunteerTrip).where(eq(volunteerTrip.slug, slug));
  if (!trip) {
    return NextResponse.json({ error: 'Volunteer trip tidak ditemukan' }, { status: 404 });
  }

  const [refund] = await db
    .select({ tripId: volunteerBatch.tripId })
    .from(refundTable)
    .innerJoin(payment, eq(payment.id, refundTable.paymentId))
    .leftJoin(registration, eq(registration.id, payment.registrationId))
    .leftJoin(volunteerBatch, eq(volunteerBatch.id, registration.batchId))
    .where(eq(refundTable.id, id));
  if (!refund || refund.tripId !== trip.id) {
    return NextResponse.json({ error: 'Refund tidak ditemukan' }, { status: 404 });
  }

  try {
    const updated = await failRefund(db, { refundId: id, failedById: actorId, reason: parsed.data.reason });

    return NextResponse.json({
      id: updated.id,
      paymentId: updated.paymentId,
      amount: updated.amount,
      status: updated.status,
      failedById: updated.failedById,
      failedAt: updated.failedAt,
    });
  } catch (error) {
    const refusal = refusalResponse(error);
    if (refusal) return refusal;
    console.error('Error failing refund:', error);
    return NextResponse.json({ error: 'Gagal menandai refund gagal' }, { status: 500 });
  }
});
