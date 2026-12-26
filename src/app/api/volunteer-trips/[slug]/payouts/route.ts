import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { and, asc, count, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import { db } from '@/db';
import { bankAccount, document, payout as payoutTable, volunteerTrip } from '@/db/schema';
import { transactionWithin } from '@/db/transaction-limits';
import { getServerSession } from '@/lib/auth';
import { refusalResponse, refuseUnlessFundraiser } from '@/lib/refusal-response';
import { requestPayout } from '@/lib/money/payouts';
import { MAX_PAYOUT_DESCRIPTION_LENGTH, MAX_PAYOUT_NOTE_LENGTH } from '@/lib/payout-limits';
import { releaseMaturedEscrow } from '@/lib/money/escrow';
import { tripBalance, tripEscrowBalance } from '@/lib/money/ledger';
import { currentSandboxStamp } from '@/lib/money/sandbox-mode';
import { tripWithdrawableBalance } from '@/lib/money/trip-payout-funds';

const requestPayoutSchema = z.object({
  bankAccountId: z.string().min(1, 'Rekening bank harus dipilih'),
  amount: z.number().int('Jumlah harus berupa bilangan bulat').min(1, 'Jumlah pencairan harus lebih dari 0'),
  description: z.string().min(1, 'Keterangan harus diisi').max(MAX_PAYOUT_DESCRIPTION_LENGTH, `Keterangan maksimal ${MAX_PAYOUT_DESCRIPTION_LENGTH} karakter`),
  // PKS Pasal 4.5: an additional note for the Admin; supporting papers are
  // uploaded as private Documents against the created Payout's id.
  note: z.string().max(MAX_PAYOUT_NOTE_LENGTH, `Catatan maksimal ${MAX_PAYOUT_NOTE_LENGTH} karakter`).optional(),
});

/** Prisma's defaults for an interactive transaction. */
const TRANSACTION_LIMITS = { maxWaitMs: 2_000, timeoutMs: 5_000 };

/**
 * POST /api/volunteer-trips/[slug]/payouts -- the owning Fundraiser requests
 * a payout of their Trip's withdrawable TRIP_BALANCE.
 *
 * Mirrors POST /api/campaigns/[slug]/payouts exactly, including the
 * escrow-release-at-the-top-of-the-request pattern. Any signed-in user may
 * ask; no Role is needed. The Capacity judgement below (only this Trip's
 * Fundraiser) is what stops one person from draining another's Trip.
 */
export async function POST(request: NextRequest, context: any) {
  const { slug } = await context.params;
  const session = await getServerSession();
  if (!session?.user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const userId = session.user.id as string;

  const body = await request.json().catch(() => null);
  const parsed = requestPayoutSchema.safeParse(body);
  if (!parsed.success) {
    const fieldErrors = parsed.error.flatten().fieldErrors;
    return NextResponse.json({ error: 'Validasi gagal', fieldErrors }, { status: 400 });
  }
  const { bankAccountId, amount, description, note } = parsed.data;

  const [trip] = await db
    .select({ id: volunteerTrip.id, fundraiserId: volunteerTrip.fundraiserId })
    .from(volunteerTrip)
    .where(eq(volunteerTrip.slug, slug));
  if (!trip) {
    return NextResponse.json({ error: 'Volunteer trip tidak ditemukan' }, { status: 404 });
  }
  const refusal = refuseUnlessFundraiser({ kind: 'trip', ownerId: trip.fundraiserId }, session.user);
  if (refusal) return refusal;

  try {
    // Two paths sweep matured holds: this one, for the requesting Trip
    // alone, and `runScheduledJobs` (src/lib/scheduled-jobs.ts), the
    // second, which sweeps every subject at once. Being callable is not
    // being called: nothing invokes the scheduled path until an owner
    // installs the scheduler (ticket 45), so today this request-time sweep
    // is the only one that moves money -- without it, a Trip's 7-day
    // escrow hold would still be in ESCROW_HOLD when its balance is
    // checked. The same reasoning the Campaign route documents.
    await releaseMaturedEscrow({ type: 'trip', id: trip.id });

    // Prisma's defaults for an interactive transaction.
    const payout = await transactionWithin(db, TRANSACTION_LIMITS, (tx) =>
      requestPayout(tx, {
        subject: { type: 'trip', tripId: trip.id },
        requestedById: userId,
        bankAccountId,
        amount,
        description,
        note,
      }),
    );

    return NextResponse.json(
      {
        id: payout.id,
        volunteerTripId: payout.volunteerTripId,
        bankAccountId: payout.bankAccountId,
        amount: payout.amount,
        description: payout.description,
        status: payout.status,
        createdAt: payout.createdAt,
      },
      { status: 201 },
    );
  } catch (error) {
    // Every refusal carries its own code and answers its own status.
    const refusal = refusalResponse(error);
    if (refusal) return refusal;
    console.error('Error requesting trip payout:', error);
    return NextResponse.json({ error: 'Gagal mengajukan pencairan' }, { status: 500 });
  }
}

/**
 * GET /api/volunteer-trips/[slug]/payouts -- the owning Fundraiser sees
 * their Trip's Escrow Hold (settled money still inside the 7-day dispute
 * window) versus its Trip Balance (actually withdrawable). First caller of
 * tripEscrowBalance/tripBalance -- no equivalent surface exists on the
 * Campaign side yet either (see lib/money/ledger.ts's own doc comment on
 * escrowBalance, which says outright nothing has surfaced it so far).
 * Only this Trip's Fundraiser may look; no Role is needed.
 */
export async function GET(_request: NextRequest, context: any) {
  const { slug } = await context.params;
  const session = await getServerSession();
  if (!session?.user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const [trip] = await db
    .select({ id: volunteerTrip.id, fundraiserId: volunteerTrip.fundraiserId })
    .from(volunteerTrip)
    .where(eq(volunteerTrip.slug, slug));
  if (!trip) {
    return NextResponse.json({ error: 'Volunteer trip tidak ditemukan' }, { status: 404 });
  }
  const refusal = refuseUnlessFundraiser({ kind: 'trip', ownerId: trip.fundraiserId }, session.user);
  if (refusal) return refusal;

  // `withdrawable` is what a Payout may ask for now (ticket 49): the Trip
  // Balance less the part still in a Batch that has not completed, which a
  // Volunteer can still have refunded.
  // The mode in force (ticket 94): test money while the beta marker is on, real
  // money otherwise, and the answer says which so the screen can label it UJI.
  const sandbox = currentSandboxStamp();
  const { escrowHold, tripBalanceAmount, withdrawable } = await transactionWithin(db, TRANSACTION_LIMITS, async (tx) => ({
    escrowHold: await tripEscrowBalance(tx, trip.id, sandbox),
    tripBalanceAmount: await tripBalance(tx, trip.id, sandbox),
    withdrawable: await tripWithdrawableBalance(tx, trip.id, sandbox),
  }));

  // Every status, so the Fundraiser sees where each request stands. Scoped to
  // this Trip and to the mode in force.
  const payouts = await db.query.payout.findMany({
    where: and(eq(payoutTable.volunteerTripId, trip.id), eq(payoutTable.sandbox, sandbox)),
    columns: {
      id: true,
      amount: true,
      description: true,
      status: true,
      // PKS Pasal 4.5: the Fundraiser's own note, why an Admin sent it back
      // (shown while REVISION_REQUESTED), and the papers attached so far (never
      // a storage path: papers open through GET /api/documents/[id]).
      supportingNote: true,
      revisionReason: true,
      createdAt: true,
      approvedAt: true,
      completedAt: true,
    },
    with: {
      documents: {
        columns: { id: true, label: true, contentType: true, sizeBytes: true, uploadedAt: true },
        orderBy: asc(document.uploadedAt),
      },
    },
    orderBy: desc(payoutTable.createdAt),
  });

  // The picker offers exactly what requestPayout accepts: this person's own
  // VERIFIED accounts. The account NUMBER is never selected (ADR 0012): only
  // the bank code and the account name leave the server.
  const userId = session.user.id as string;
  const bankAccounts = await db
    .select({ id: bankAccount.id, bankCode: bankAccount.bankCode, accountName: bankAccount.accountName })
    .from(bankAccount)
    .where(and(eq(bankAccount.ownerId, userId), isNotNull(bankAccount.verifiedAt)))
    .orderBy(asc(bankAccount.createdAt));
  // Ticket 17: tells "never added one" from "added one that is pending or was
  // rejected". Asked only when the picker is otherwise empty.
  const hasUnverifiedBankAccount =
    bankAccounts.length === 0
      ? (
          await db
            .select({ total: count() })
            .from(bankAccount)
            .where(and(eq(bankAccount.ownerId, userId), isNull(bankAccount.verifiedAt)))
        )[0]!.total > 0
      : false;

  return NextResponse.json({
    escrowHold,
    tripBalance: tripBalanceAmount,
    withdrawable,
    sandbox,
    payouts,
    bankAccounts,
    hasUnverifiedBankAccount,
  });
}
