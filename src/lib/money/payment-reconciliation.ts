import { and, inArray, isNull, lt, or, type SQL } from 'drizzle-orm';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { isDrizzle, type DrizzleWriter } from '@/db/reader';
import { chargeWriteFailure, webhookEvent } from '@/db/schema';
import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import { PaymentStatus } from '@/generated/prisma/client';
import {
  WebhookEventNotFoundError,
  WebhookEventNotOpenError,
  WebhookResolutionInvalidError,
} from './errors';

/**
 * Ticket 52: money that reached the payment provider must never be silently
 * dropped. This module names what the webhook decided about an event
 * (`WebhookEvent.outcome`) and records charges the provider holds but this
 * database has no Payment for (`ChargeWriteFailure`).
 *
 * Server-only: it takes a Prisma client. Never import it from a client component.
 */

export const WEBHOOK_OUTCOME = {
  /** A PENDING Payment settled the ordinary way. */
  SETTLED: 'SETTLED',
  /**
   * `paid` arrived for a Payment already EXPIRED. The money is real, so it is
   * settled and ledgered like any Settlement; a Trip Fee whose seat is gone is
   * then refunded in full by `refundLateSettlement` (tickets 40/43).
   */
  PAID_AFTER_EXPIRED: 'PAID_AFTER_EXPIRED',
  /** As above, for a Payment already FAILED. */
  PAID_AFTER_FAILED: 'PAID_AFTER_FAILED',
  /** A second, distinct event lost the race to settle the same Payment. */
  LOST_RACE: 'LOST_RACE',
  /** `paid` whose gross differs from Payment.amount: nothing booked, an Admin looks. */
  AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
  /** A sibling Payment of the same Donation was PAID first: nothing booked, an Admin looks. */
  SIBLING_ALREADY_PAID: 'SIBLING_ALREADY_PAID',
  /** `paid` naming no Payment here (e.g. a ChargeWriteFailure): an Admin looks. */
  UNKNOWN_PAYMENT: 'UNKNOWN_PAYMENT',
  /**
   * A Trip Fee settled but its seat was gone and the automatic full refund
   * (`refundLateSettlement`) threw. The money is booked in the ledger and the
   * Volunteer is owed it back: an Admin searches this outcome. The stuck-refund
   * sweep (src/lib/volunteer/refund-sweep.ts) retries the same Payment on its
   * own; a row that stays here after a sweep round needs a manual Refund.
   */
  LATE_SETTLEMENT_REFUND_FAILED: 'LATE_SETTLEMENT_REFUND_FAILED',
  /** Anything else landing on a Payment that had already left PENDING; no money moved. */
  IGNORED_TERMINAL: 'IGNORED_TERMINAL',
} as const;

export type WebhookOutcome = (typeof WEBHOOK_OUTCOME)[keyof typeof WEBHOOK_OUTCOME];

/** Outcomes where money may sit at the provider with no booking: an Admin must act. */
export const WEBHOOK_OUTCOMES_NEEDING_REVIEW: readonly WebhookOutcome[] = [
  WEBHOOK_OUTCOME.AMOUNT_MISMATCH,
  WEBHOOK_OUTCOME.SIBLING_ALREADY_PAID,
  WEBHOOK_OUTCOME.UNKNOWN_PAYMENT,
  WEBHOOK_OUTCOME.LATE_SETTLEMENT_REFUND_FAILED,
];

/**
 * How long a received event may stay unfinished before it is an Admin's
 * problem. Handling one takes seconds; one still open after this failed (the
 * provider got a 500, or the event named a Payment of another provider or
 * merchant) and nothing here will pick it up again until it is redelivered.
 */
const UNFINISHED_EVENT_GRACE_MS = 15 * 60 * 1000;

/**
 * THE rule for which webhook events an Admin must look at, shared by the
 * reconciliation queue, the alert email and "tandai selesai", so none of the
 * three can miss an event another one shows. Not yet closed by an Admin, and
 * either decided with an outcome that needs review, or received and never
 * finished (`processedAt` null): the Donor may have paid and nothing says so.
 */
export function webhookEventNeedsReviewWhere(now: Date) {
  return {
    resolvedAt: null,
    OR: [
      { outcome: { in: [...WEBHOOK_OUTCOMES_NEEDING_REVIEW] } },
      { processedAt: null, receivedAt: { lt: new Date(now.getTime() - UNFINISHED_EVENT_GRACE_MS) } },
    ],
  } satisfies Prisma.WebhookEventWhereInput;
}

/**
 * The Drizzle twin of webhookEventNeedsReviewWhere, for the Admin alert
 * (src/lib/failed-notifications.ts). The Prisma one goes with
 * drizzle-migration 07, which moves this module; until then the two must
 * select the same rows.
 */
export function webhookEventNeedsReviewCondition(now: Date): SQL {
  return and(
    isNull(webhookEvent.resolvedAt),
    or(
      inArray(webhookEvent.outcome, [...WEBHOOK_OUTCOMES_NEEDING_REVIEW]),
      and(
        isNull(webhookEvent.processedAt),
        lt(webhookEvent.receivedAt, new Date(now.getTime() - UNFINISHED_EVENT_GRACE_MS)),
      ),
    ),
  )!;
}

const MAX_SANITIZED_ERROR_LENGTH = 200;

/**
 * An error reduced to what is safe to log or store: its name, an optional code,
 * and a message with emails, bearer tokens, `key=value` secrets, URL query
 * strings and long opaque strings masked. Provider and database errors can echo
 * request bodies, so the raw object or message must never be logged or stored.
 */
export function sanitizeError(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  // Drizzle's own message is the statement and its values: the SQLSTATE, the
  // Postgres message and the constraint are on the cause (src/db/safeguards.ts).
  const source = error instanceof DrizzleQueryError ? error.cause : error;
  const { code: rawCode, constraint } =
    typeof source === 'object' && source !== null ? (source as { code?: unknown; constraint?: unknown }) : {};
  const code = typeof rawCode === 'string' || typeof rawCode === 'number' ? ` [${String(rawCode).slice(0, 40)}]` : '';
  const raw = source instanceof Error ? source.message : typeof source === 'string' ? source : '';
  const message = raw
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[email]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(token|secret|key|password|authorization|signature)(["']?\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1$2[redacted]')
    .replace(/(https?:\/\/[^\s?]+)\?\S*/gi, '$1?[redacted]')
    .replace(/\b[A-Za-z0-9_\-+/=]{24,}\b/g, '[redacted]')
    .slice(0, MAX_SANITIZED_ERROR_LENGTH);
  // A schema name, not a value: left unmasked, or the long ones would be.
  const violated = typeof constraint === 'string' ? ` (constraint ${constraint.slice(0, 63)})` : '';
  return `${name}${code}${message ? `: ${message}` : ''}${violated}`;
}

/**
 * The outcome label for a `paid` event landing on a Payment in `status`, or
 * null when that status is not one a late `paid` can settle (PENDING settles
 * normally; PAID/REFUNDED are already booked).
 */
export function lateSettlementOutcome(status: PaymentStatus): WebhookOutcome | null {
  if (status === PaymentStatus.EXPIRED) return WEBHOOK_OUTCOME.PAID_AFTER_EXPIRED;
  if (status === PaymentStatus.FAILED) return WEBHOOK_OUTCOME.PAID_AFTER_FAILED;
  return null;
}

export interface ChargeWriteFailureParams {
  provider: string;
  providerRef: string;
  subjectType: 'donation' | 'registration';
  subjectId: string;
  amount: number;
  error: unknown;
}

/**
 * Called when `provider.createCharge` succeeded and the Payment write did not.
 * Writes a ChargeWriteFailure row so the charge can be cancelled or refunded at
 * the provider. Never throws: it runs on a path that is already failing, and if
 * the database is the thing that is down, the structured log line is the record.
 */
export async function recordChargeWriteFailure(
  db: Pick<PrismaClient, 'chargeWriteFailure'> | DrizzleWriter,
  params: ChargeWriteFailureParams,
): Promise<void> {
  // Drizzle's error message is the whole statement; the refusal itself is its cause.
  const cause = params.error instanceof DrizzleQueryError ? (params.error.cause ?? params.error) : params.error;
  const errorMessage = sanitizeError(cause);
  console.error(
    `[reconciliation] CHARGE WITHOUT PAYMENT: provider=${params.provider} ref=${params.providerRef} ${params.subjectType}=${params.subjectId} amount=${params.amount} -- cancel or refund at the provider: ${errorMessage}`,
  );
  const row = {
    provider: params.provider,
    providerRef: params.providerRef,
    subjectType: params.subjectType,
    subjectId: params.subjectId,
    amount: params.amount,
    errorMessage,
  };
  try {
    if (isDrizzle(db)) await db.insert(chargeWriteFailure).values({ ...row, createdAt: new Date() });
    else await db.chargeWriteFailure.create({ data: row });
  } catch (err) {
    console.error(
      `[reconciliation] could not record the charge without a Payment (ref=${params.providerRef}); the line above is the only record: ${sanitizeError(err)}`,
    );
  }
}

/**
 * The Admin's work list for money that may sit at a provider with no booking
 * (ticket 63): webhook events that need review (webhookEventNeedsReviewWhere)
 * and unresolved ChargeWriteFailure rows, oldest first. Read-only, and the
 * webhook payload is left out on purpose: it can carry a Donor's details, and the
 * provider, outcome and event id are what an Admin matches in the dashboard.
 */
export async function listReconciliationQueue(
  db: Pick<PrismaClient, 'webhookEvent' | 'chargeWriteFailure'>,
  now: Date = new Date(),
) {
  const [webhookEvents, chargeWriteFailures] = await Promise.all([
    db.webhookEvent.findMany({
      where: webhookEventNeedsReviewWhere(now),
      orderBy: { receivedAt: 'asc' },
      select: { id: true, provider: true, providerEventId: true, outcome: true, receivedAt: true, processedAt: true },
    }),
    db.chargeWriteFailure.findMany({
      where: { resolvedAt: null },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        provider: true,
        providerRef: true,
        subjectType: true,
        amount: true,
        createdAt: true,
      },
    }),
  ]);
  return { webhookEvents, chargeWriteFailures };
}

export type ReconciliationQueue = Awaited<ReturnType<typeof listReconciliationQueue>>;

const MAX_RESOLUTION_NOTE_LENGTH = 1000;

/**
 * An Admin's "tandai selesai" on a webhook event in the review queue (PKS
 * pemenuhan 05; until now `resolvedAt` was set in SQL by the owner). Records
 * who closed it, when, and the note saying what was done at the provider. The
 * outcome is not touched: it stays what the handler decided, and the closing is
 * a separate fact beside it.
 *
 * The note is required: closing an item that may hold money at the provider
 * with no words is how it gets forgotten. The write is one guarded UPDATE
 * (needs review AND not yet closed), so two Admins pressing it at once
 * close it once and the second is told it is already closed. Closing moves no
 * money and posts nothing to the ledger.
 */
export async function resolveWebhookEvent(
  db: Pick<PrismaClient, 'webhookEvent'>,
  params: { eventId: string; actorId: string; note: string; now?: Date },
): Promise<void> {
  const note = typeof params.note === 'string' ? params.note.trim() : '';
  if (note === '') {
    throw new WebhookResolutionInvalidError('Catatan wajib diisi: tulis apa yang sudah dilakukan di dashboard penyedia.');
  }
  if (note.length > MAX_RESOLUTION_NOTE_LENGTH) {
    throw new WebhookResolutionInvalidError(`Catatan paling banyak ${MAX_RESOLUTION_NOTE_LENGTH} karakter.`);
  }
  const now = params.now ?? new Date();
  const closed = await db.webhookEvent.updateMany({
    where: { id: params.eventId, ...webhookEventNeedsReviewWhere(now) },
    data: { resolvedAt: now, resolvedById: params.actorId, resolutionNote: note },
  });
  if (closed.count === 1) return;
  const exists = await db.webhookEvent.findUnique({ where: { id: params.eventId }, select: { id: true } });
  throw exists ? new WebhookEventNotOpenError(params.eventId) : new WebhookEventNotFoundError(params.eventId);
}
