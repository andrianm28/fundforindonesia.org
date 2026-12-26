import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { campaign as campaignTable } from '@/db/schema';
import { transactionWithin } from '@/db/transaction-limits';
import { getServerSession } from '@/lib/auth';
import { refusalResponse, refuseUnlessFundraiser } from '@/lib/refusal-response';
import { requestPayout } from '@/lib/money/payouts';
import { MAX_PAYOUT_DESCRIPTION_LENGTH, MAX_PAYOUT_NOTE_LENGTH } from '@/lib/payout-limits';
import { releaseMaturedEscrow } from '@/lib/money/escrow';

const requestPayoutSchema = z.object({
  bankAccountId: z.string().min(1, 'Rekening bank harus dipilih'),
  amount: z.number().int('Jumlah harus berupa bilangan bulat').min(1, 'Jumlah pencairan harus lebih dari 0'),
  description: z.string().min(1, 'Keterangan harus diisi').max(MAX_PAYOUT_DESCRIPTION_LENGTH, `Keterangan maksimal ${MAX_PAYOUT_DESCRIPTION_LENGTH} karakter`),
  // PKS Pasal 4.5: an additional note for the Admin; supporting papers are
  // uploaded as private Documents against the created Payout's id.
  note: z.string().max(MAX_PAYOUT_NOTE_LENGTH, `Catatan maksimal ${MAX_PAYOUT_NOTE_LENGTH} karakter`).optional(),
});

/**
 * POST /api/campaigns/[slug]/payouts -- campaign owner requests a payout.
 *
 * Any signed-in user may ask; no Role is needed. Ownership, asked of the
 * Capacity judgement below (only this Campaign's Fundraiser), is what stops
 * one person from draining another's Campaign, and requestPayout's own
 * checks refuse a Campaign whose status does not allow a payout.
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

  const [campaign] = await db
    .select({ id: campaignTable.id, creatorId: campaignTable.creatorId })
    .from(campaignTable)
    .where(eq(campaignTable.slug, slug));
  if (!campaign) {
    return NextResponse.json({ error: 'Campaign tidak ditemukan' }, { status: 404 });
  }
  const refusal = refuseUnlessFundraiser({ kind: 'campaign', ownerId: campaign.creatorId }, session.user);
  if (refusal) return refusal;

  try {
    // Release every matured escrow hold for this campaign before checking
    // whether it has enough to pay out. Two paths sweep matured holds: this
    // one, for the requesting Campaign alone, and `runScheduledJobs`
    // (src/lib/scheduled-jobs.ts), the second, which sweeps every subject
    // at once. Being callable is not being called: nothing invokes the
    // scheduled path until an owner installs the scheduler (ticket 45), so
    // today this request-time sweep is the only one that moves money --
    // without it, a settled donation would sit in ESCROW_HOLD forever and
    // campaignBalance() would never see it, no matter how long ago it
    // matured. It owns its own transactions (one per payment) and runs
    // before -- not inside -- requestPayout's transaction, so a release
    // that fails for one payment cannot roll back the request.
    await releaseMaturedEscrow({ type: 'campaign', id: campaign.id });

    // Prisma's defaults for an interactive transaction.
    const payout = await transactionWithin(db, { maxWaitMs: 2_000, timeoutMs: 5_000 }, (tx) =>
      requestPayout(tx, {
        subject: { type: 'campaign', campaignId: campaign.id },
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
        campaignId: payout.campaignId,
        bankAccountId: payout.bankAccountId,
        amount: payout.amount,
        description: payout.description,
        status: payout.status,
        createdAt: payout.createdAt,
      },
      { status: 201 },
    );
  } catch (error) {
    // Every refusal (Demo Campaign, Bank Account, balance, Campaign status)
    // carries its own code and answers its own status.
    const refusal = refusalResponse(error);
    if (refusal) return refusal;
    console.error('Error requesting payout:', error);
    return NextResponse.json({ error: 'Gagal mengajukan pencairan' }, { status: 500 });
  }
}
