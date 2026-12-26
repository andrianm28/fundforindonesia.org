import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { campaign as campaignTable, donation, payment as paymentTable } from '@/db/schema';
import { getServerSession } from '@/lib/auth';
import { withAssignmentCheck } from '@/lib/withAssignmentCheck';
import { Assignment } from '@/generated/prisma/client';
import { refusalResponse } from '@/lib/refusal-response';
import { createRefund, refundTransaction } from '@/lib/money/refunds';

const createRefundSchema = z.object({
  paymentId: z.string().min(1, 'Payment harus dipilih'),
  amount: z.number().int('Jumlah harus berupa bilangan bulat').min(1, 'Jumlah refund harus lebih dari 0'),
  reason: z.string().min(1, 'Alasan harus diisi').max(500, 'Alasan maksimal 500 karakter'),
});

/**
 * POST /api/campaigns/[slug]/refunds -- an Admin creates a Refund on behalf
 * of a Donor who cannot self-initiate one through the interface (PRD
 * ยง7.2). Admin-only on both ends, unlike Payout's Fundraiser-request +
 * Admin-approve shape.
 */
export const POST = withAssignmentCheck(Assignment.ADMIN, async (request: NextRequest, context: any) => {
  const { slug } = await context.params;
  const session = await getServerSession();
  const requestedById = session!.user!.id as string;

  const body = await request.json().catch(() => null);
  const parsed = createRefundSchema.safeParse(body);
  if (!parsed.success) {
    const fieldErrors = parsed.error.flatten().fieldErrors;
    return NextResponse.json({ error: 'Validasi gagal', fieldErrors }, { status: 400 });
  }
  const { paymentId, amount, reason } = parsed.data;

  const [campaign] = await db.select({ id: campaignTable.id }).from(campaignTable).where(eq(campaignTable.slug, slug));
  if (!campaign) {
    return NextResponse.json({ error: 'Campaign tidak ditemukan' }, { status: 404 });
  }

  const [payment] = await db
    .select({ id: paymentTable.id, campaignId: donation.campaignId })
    .from(paymentTable)
    .leftJoin(donation, eq(donation.id, paymentTable.donationId))
    .where(eq(paymentTable.id, paymentId));
  if (!payment || payment.campaignId !== campaign.id) {
    return NextResponse.json({ error: 'Payment tidak ditemukan untuk campaign ini' }, { status: 404 });
  }

  try {
    const refund = await refundTransaction(db, (tx) =>
      createRefund(tx, {
        subject: { type: 'campaign', campaignId: campaign.id },
        paymentId,
        amount,
        reason,
        requestedById,
      }),
    );

    return NextResponse.json(
      {
        id: refund.id,
        paymentId: refund.paymentId,
        amount: refund.amount,
        reason: refund.reason,
        status: refund.status,
        createdAt: refund.createdAt,
      },
      { status: 201 },
    );
  } catch (error) {
    // Every refusal carries its own code and answers its own status.
    const refusal = refusalResponse(error);
    if (refusal) return refusal;
    console.error('Error creating refund:', error);
    return NextResponse.json({ error: 'Gagal membuat refund' }, { status: 500 });
  }
});
