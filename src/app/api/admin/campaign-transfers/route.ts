import { NextRequest, NextResponse } from 'next/server';
import { Assignment } from '@/generated/prisma/client';
import { getServerSession } from '@/lib/auth';
import { withHiddenAssignmentCheck } from '@/lib/withAssignmentCheck';
import { db } from '@/db';
import { transactionWithin } from '@/db/transaction-limits';
import { domainErrorToHttp } from '@/lib/domain-errors';
import { requestCampaignTransfer } from '@/lib/money/campaign-transfers';

/**
 * POST /api/admin/campaign-transfers: one Admin asks for a Suspended zakat,
 * wakaf or hibah Campaign's money to move to another Campaign of the same Kind
 * (CONTEXT.md, Campaign Transfer; PRD §7.2).
 *
 *   { sourceId, targetId, reason }
 *
 * There is no `amount`: the transfer is always the whole withdrawable balance
 * of the source, computed by the server under lock.
 *
 * The route records and stops: a different Admin decides on
 * /api/admin/campaign-transfers/[id]/decision, so nothing moves on one
 * person's word. The Kind rules, the Suspension check and the balance check
 * are the service layer's, not this route's, so a hand-built request meets the
 * same refusals a screen would.
 *
 * ADMIN only, through the ADMIN assignment alone, like Manual Contribution.
 */
export const POST = withHiddenAssignmentCheck(Assignment.ADMIN, async (req: NextRequest) => {
  const session = await getServerSession();
  const actorId = session!.user.id as string;

  const parsed = await req.json().catch(() => undefined);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return NextResponse.json({ error: 'Body permintaan harus berupa objek JSON.' }, { status: 400 });
  }
  const body = parsed as Record<string, unknown>;

  try {
    const transfer = await transactionWithin(db, { maxWaitMs: 2_000, timeoutMs: 5_000 }, (tx) =>
      requestCampaignTransfer(tx, {
        sourceId: body.sourceId as string,
        targetId: body.targetId as string,
        reason: body.reason as string,
        requestedById: actorId,
      }),
    );
    return NextResponse.json({ transfer }, { status: 201 });
  } catch (error) {
    const refusal = domainErrorToHttp(error);
    if (refusal) return NextResponse.json(refusal.body, { status: refusal.status });
    throw error;
  }
});
