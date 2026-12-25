import { and, eq, type AnyColumn, type SQL } from 'drizzle-orm';
import type { DrizzleReader } from '@/db/reader';
import { registration } from '@/db/schema';
import type { RegistrationStatus } from '@/generated/prisma/client';
import { tripFeeRefundAmount } from './refunds';
import { liveRegistrationCondition } from './trip';
import { safePaymentLink } from '@/lib/payments/payment-link';

/**
 * What a Volunteer sees of one of their own Registrations (ticket 36): its
 * status, the Trip and Batch, the Refunds on its Trip Fee, and the amount a
 * cancel would refund RIGHT NOW. Read-only; no status is written here.
 */
export type RegistrationView = {
  id: string;
  /** A HOLD whose window has passed reads EXPIRED, as the catalog counts it. */
  status: RegistrationStatus;
  holdExpiresAt: Date;
  trip: { slug: string; title: string; destination: string };
  batch: { startDate: Date; endDate: Date };
  tripFee: number;
  paidAmount: number | null;
  /** What cancelRegistration would refund as of `now`: 0 for a HOLD or inside the no-refund window. */
  cancelRefundAmount: number;
  refunds: { id: string; amount: number; status: string }[];
  /**
   * How to finish paying a live HOLD ("Lanjutkan pembayaran"), from the
   * instructions stored on its Payment; null whenever there is nothing to
   * resume (not a live HOLD, no stored instructions, Payment expired or not
   * pending).
   */
  paymentInstructions: { redirectUrl: string | null; vaNumber: string | null } | null;
  /** The public Sertifikat Keikutsertaan code, once issued. */
  certificateCode: string | null;
};

const REGISTRATION_COLUMNS = { id: true, volunteerId: true, status: true, holdExpiresAt: true, attended: true } as const;

const REGISTRATION_WITH = {
  volunteerCertificates: { columns: { code: true } },
  volunteerBatch: {
    columns: { status: true, startDate: true, endDate: true },
    with: { volunteerTrip: { columns: { slug: true, title: true, destination: true, tripFeeAmount: true } } },
  },
  // At most one: Payment.registrationId is unique.
  payments: {
    columns: { amount: true, status: true, expiresAt: true, redirectUrl: true, vaNumber: true },
    with: {
      refunds: {
        columns: { id: true, amount: true, status: true },
        orderBy: (refund: { createdAt: AnyColumn }, { asc }: { asc: (column: AnyColumn) => SQL }) =>
          asc(refund.createdAt),
      },
    },
  },
} as const;

function findRegistrations(db: DrizzleReader, where: SQL) {
  return db.query.registration.findMany({
    where,
    orderBy: (row, { desc }) => desc(row.createdAt),
    columns: REGISTRATION_COLUMNS,
    with: REGISTRATION_WITH,
  });
}

type RegistrationRowForView = Awaited<ReturnType<typeof findRegistrations>>[number];

function toView(r: RegistrationRowForView, now: Date): RegistrationView {
  const status: RegistrationStatus = r.status === 'HOLD' && r.holdExpiresAt <= now ? 'EXPIRED' : r.status;
  const payment = r.payments[0] ?? null;
  const batch = r.volunteerBatch;
  const trip = batch.volunteerTrip;
  const paidAmount = payment && payment.status === 'PAID' ? payment.amount : null;
  const cancelRefundAmount =
    r.status === 'CONFIRMED' && paidAmount !== null
      ? tripFeeRefundAmount({ departureDate: batch.startDate, now, paidAmount })
      : 0;

  const resumable =
    status === 'HOLD' &&
    payment !== null &&
    payment.status === 'PENDING' &&
    (payment.expiresAt === null || payment.expiresAt > now);
  const redirectUrl = resumable ? safePaymentLink(payment.redirectUrl) : null;
  const vaNumber = resumable ? payment.vaNumber : null;

  return {
    id: r.id,
    status,
    holdExpiresAt: r.holdExpiresAt,
    trip: { slug: trip.slug, title: trip.title, destination: trip.destination },
    batch: { startDate: batch.startDate, endDate: batch.endDate },
    tripFee: trip.tripFeeAmount,
    paidAmount,
    cancelRefundAmount,
    refunds: payment?.refunds ?? [],
    paymentInstructions: redirectUrl || vaNumber ? { redirectUrl, vaNumber } : null,
    certificateCode: r.volunteerCertificates[0]?.code ?? null,
  };
}

export async function getVolunteerRegistration(
  db: DrizzleReader,
  params: { registrationId: string; userId: string; now: Date },
): Promise<RegistrationView | null> {
  const { registrationId, userId, now } = params;
  const [r] = await findRegistrations(db, eq(registration.id, registrationId));
  // Someone else's Registration is indistinguishable from a missing one.
  if (!r || r.volunteerId !== userId) return null;
  return toView(r, now);
}

/** A Trip the Volunteer took part in, for "Catatan kontribusi": no impact figures, there is no source for them. */
export type CompletedTrip = { registrationId: string; title: string; destination: string; startDate: Date; endDate: Date };

/**
 * The signed-in Volunteer's dashboard (ticket 37): every Registration of
 * theirs, newest first, plus the Trips they completed (attended a CONFIRMED
 * Registration on a COMPLETED Batch). Scoped by `volunteerId` in the query.
 */
export async function listVolunteerRegistrations(
  db: DrizzleReader,
  params: { userId: string; now: Date },
): Promise<{ registrations: RegistrationView[]; completed: CompletedTrip[] }> {
  const { userId, now } = params;
  const rows = await findRegistrations(db, eq(registration.volunteerId, userId));
  return {
    registrations: rows.map((r) => toView(r, now)),
    completed: rows
      .filter((r) => r.status === 'CONFIRMED' && r.attended && r.volunteerBatch.status === 'COMPLETED')
      .map((r) => ({
        registrationId: r.id,
        title: r.volunteerBatch.volunteerTrip.title,
        destination: r.volunteerBatch.volunteerTrip.destination,
        startDate: r.volunteerBatch.startDate,
        endDate: r.volunteerBatch.endDate,
      })),
  };
}

/**
 * The Volunteer's own Registration on this Batch that still occupies a seat
 * (CONFIRMED, or a HOLD whose window has not passed), or null. holdRegistration
 * refuses a second one with AlreadyRegisteredError; the summary page uses this
 * to point at the existing one instead of offering a button that ends there.
 */
export async function findOwnLiveRegistration(
  db: DrizzleReader,
  params: { batchId: string; userId: string; now: Date },
): Promise<{ id: string; status: 'HOLD' | 'CONFIRMED' } | null> {
  const { batchId, userId, now } = params;
  const [found] = await db
    .select({ id: registration.id, status: registration.status })
    .from(registration)
    .where(
      and(
        eq(registration.batchId, batchId),
        eq(registration.volunteerId, userId),
        liveRegistrationCondition(registration, now),
      ),
    )
    .limit(1);
  return found && (found.status === 'HOLD' || found.status === 'CONFIRMED') ? { id: found.id, status: found.status } : null;
}
