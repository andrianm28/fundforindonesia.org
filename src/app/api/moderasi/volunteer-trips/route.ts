import { withHiddenAssignmentCheck } from '@/lib/withAssignmentCheck';
import { Assignment } from '@/generated/prisma/client';
import { asc, eq } from 'drizzle-orm';
import { db } from '@/db';
import { volunteerTrip } from '@/db/schema';
import { NextRequest, NextResponse } from 'next/server';

export const GET = withHiddenAssignmentCheck(Assignment.VERIFIER, async (_req: NextRequest) => {
  const trips = await db
    .select()
    .from(volunteerTrip)
    .where(eq(volunteerTrip.status, 'SUBMITTED'))
    .orderBy(asc(volunteerTrip.createdAt));

  return NextResponse.json({ trips });
});
