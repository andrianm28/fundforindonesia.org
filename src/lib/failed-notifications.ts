import { randomUUID } from 'node:crypto';
import { and, asc, count, eq, gte, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { db } from '@/db';
import {
  adminAlertThrottle,
  chargeWriteFailure,
  failedNotification,
  user,
  userAssignment,
  webhookEvent,
} from '@/db/schema';
import { readUserEmail, requireFieldKeys } from '@/lib/contact-fields';
import { BlockedRecipientError, errorText, getMailer, type Mailer, type MailMessage } from '@/lib/mail';
import { escapeHtml } from '@/lib/mail/escape-html';
import {
  backoffAfterFailure,
  MAX_NOTIFICATION_ATTEMPTS,
  payloadAad,
} from '@/lib/mail/failed-queue';
import { NotificationNotFoundError, NotificationNotResendableError } from '@/lib/money/errors';
import { webhookEventNeedsReviewCondition } from '@/lib/money/payment-reconciliation';
import { publicUrl } from '@/lib/public-url';

export { MAX_NOTIFICATION_ATTEMPTS };

/**
 * The failed notification queue's runner side (PKS Pasal 8(2); the write side
 * is ./mail/failed-queue.ts, called by sendReportingFailure): retry with
 * backoff, the Admin's resend, the Admin's list, and the throttled email to the
 * Admins when something piles up.
 *
 * CONCURRENCY. Every send starts with a claim: one UPDATE that sets
 * `claimedUntil` on rows chosen by `FOR UPDATE SKIP LOCKED`, so two runners (two
 * containers, a cron overlapping a slow run, an Admin pressing resend during a
 * run) never hold the same row, and a send is never repeated because two
 * processes both read PENDING. The lease lapses on its own, so a runner that
 * dies mid-send does not strand the row; the worst case after a crash is one
 * repeated email, which is the right side to err on for a notification.
 *
 * Every result write is guarded the same way: an UPDATE where the row is
 * still claimable (PENDING or DEAD) AND `claimToken` is the token this runner's
 * claim set. A runner whose lease lapsed while it was stuck mid-send finds a
 * newer claim's token (or a SENT row) there, its write matches nothing, and it
 * cannot turn a SENT row back into PENDING (which would send a third time) or
 * overwrite the newer runner's outcome.
 *
 * Retention: SENT clears the sealed payload; the phase deletes SENT rows after
 * 30 days and DEAD rows after 90.
 *
 * Nothing here logs a body or an address: errors go through errorText, rows
 * are named by id.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** How long a claim holds a row; longer than any one SMTP send. */
const LEASE_MS = 10 * MINUTE;

/** Rows one run takes, so a backlog cannot make a 15-minute job run for an hour. */
const RETRY_BATCH = 50;

/**
 * Trouble older than this no longer starts an Admin email by itself: it is
 * still on the screens, but an unattended item must not mail every hour for a
 * week.
 */
const ALERT_WINDOW_MS = 24 * HOUR;

/** Unsent rows that count as "piling up" even though none is DEAD yet. */
const PENDING_PILE_UP = 10;

const ALERT_INTERVAL_MS = HOUR;

const DAY = 24 * HOUR;

/** SENT rows have nothing left to retry; they are kept this long for the Admin's questions, then deleted. */
const SENT_RETENTION_MS = 30 * DAY;

/** DEAD rows wait for an Admin this long (counted from the first failure), then are deleted. */
const DEAD_RETENTION_MS = 90 * DAY;

/**
 * SUPERSEDED: this runner's claim was replaced while it was sending (its lease
 * lapsed), so its outcome was not recorded; whoever holds the row now decides it.
 */
export type NotificationOutcome = 'SENT' | 'FAILED' | 'SUPERSEDED';

export interface NotificationRetryResult {
  attemptedCount: number;
  sentCount: number;
  failedCount: number;
}

type Claimed = { id: string };

// A Date inside `sql` must go through its column's encoder (sql.param): handed
// to `pg` as it is, it is written in the process's local time, and these
// columns are `timestamp without time zone` holding UTC.

/** One claim: the rows taken and the token that proves they are still ours. */
interface Claim {
  ids: string[];
  token: string;
}

/** Marks due PENDING rows as held by this runner, atomically, and returns their ids. */
async function claimDue(now: Date, limit: number): Promise<Claim> {
  const leaseEnd = new Date(now.getTime() + LEASE_MS);
  const token = randomUUID();
  const nowParam = sql.param(now, failedNotification.nextAttemptAt);
  const { rows } = await db.execute<Claimed>(sql`
    UPDATE "FailedNotification"
    SET "claimedUntil" = ${sql.param(leaseEnd, failedNotification.claimedUntil)}, "claimToken" = ${token}
    WHERE "id" IN (
      SELECT "id" FROM "FailedNotification"
      WHERE "status" = 'PENDING'
        AND "nextAttemptAt" <= ${nowParam}
        AND ("claimedUntil" IS NULL OR "claimedUntil" <= ${nowParam})
      ORDER BY "nextAttemptAt" ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING "id"`);
  return { ids: rows.map((r) => r.id), token };
}

/** Marks one PENDING or DEAD row as held and returns the token, or null when it is sent or someone holds it. */
async function claimOne(id: string, now: Date): Promise<string | null> {
  const leaseEnd = new Date(now.getTime() + LEASE_MS);
  const token = randomUUID();
  const { rows } = await db.execute<Claimed>(sql`
    UPDATE "FailedNotification"
    SET "claimedUntil" = ${sql.param(leaseEnd, failedNotification.claimedUntil)}, "claimToken" = ${token}
    WHERE "id" = ${id}
      AND "status" IN ('PENDING', 'DEAD')
      AND ("claimedUntil" IS NULL OR "claimedUntil" <= ${sql.param(now, failedNotification.claimedUntil)})
    RETURNING "id"`);
  return rows.length === 1 ? token : null;
}

/**
 * Sends one claimed row and records the result, only if the claim is still
 * ours (see the header). Never throws on a send problem: an unreadable payload
 * or an unbuildable Mailer is a failed attempt like a refused one, so a bad row
 * cannot stop the rest of the batch.
 */
async function attempt(
  id: string,
  token: string,
  now: Date,
  mailer: Mailer | undefined,
  retriedById: string | null,
): Promise<NotificationOutcome> {
  const [row] = await db.select().from(failedNotification).where(eq(failedNotification.id, id)).limit(1);
  if (!row) throw new Error(`FailedNotification ${id} is gone`);
  const stillOurs = and(
    eq(failedNotification.id, id),
    eq(failedNotification.claimToken, token),
    inArray(failedNotification.status, ['PENDING', 'DEAD']),
  );
  try {
    if (row.payloadCiphertext === null || row.payloadKeyId === null) throw new Error('the sealed message is gone');
    const message = JSON.parse(
      requireFieldKeys().decrypt(payloadAad(id), { ciphertext: row.payloadCiphertext, keyId: row.payloadKeyId }),
    ) as MailMessage;
    await (mailer ?? getMailer()).send(message);
  } catch (error) {
    // A recipient on a blocked domain would be refused on every retry: the row
    // goes DEAD now instead of after the backoff (./mail/blocked-recipients.ts).
    const blocked = error instanceof BlockedRecipientError;
    const attempts = blocked ? Math.max(row.attempts + 1, MAX_NOTIFICATION_ATTEMPTS) : row.attempts + 1;
    const dead = attempts >= MAX_NOTIFICATION_ATTEMPTS;
    console.error(
      JSON.stringify({
        event: blocked ? 'mail_recipient_blocked' : 'mail_retry_failed',
        mail: row.kind,
        notificationId: id,
        attempts,
        dead,
        error: errorText(error),
      }),
    );
    const written = await db
      .update(failedNotification)
      .set({
        attempts,
        status: dead ? 'DEAD' : 'PENDING',
        lastError: errorText(error).slice(0, 500),
        nextAttemptAt: new Date(now.getTime() + backoffAfterFailure(attempts)),
        claimedUntil: null,
        claimToken: null,
        ...(retriedById ? { lastRetriedById: retriedById } : {}),
      })
      .where(stillOurs)
      .returning({ id: failedNotification.id });
    return written.length === 1 ? 'FAILED' : superseded(id);
  }
  const written = await db
    .update(failedNotification)
    .set({
      status: 'SENT',
      sentAt: now,
      claimedUntil: null,
      claimToken: null,
      // A delivered message is not kept (data minimisation).
      payloadCiphertext: null,
      payloadKeyId: null,
      ...(retriedById ? { lastRetriedById: retriedById } : {}),
    })
    .where(stillOurs)
    .returning({ id: failedNotification.id });
  return written.length === 1 ? 'SENT' : superseded(id);
}

function superseded(id: string): NotificationOutcome {
  console.error(JSON.stringify({ event: 'mail_retry_superseded', notificationId: id }));
  return 'SUPERSEDED';
}

/**
 * The scheduled retry: every PENDING row whose time has come, oldest first, up
 * to RETRY_BATCH. Success marks it SENT; failure backs off and counts, and the
 * MAX_NOTIFICATION_ATTEMPTS-th failure marks it DEAD, after which only an
 * Admin's resend tries it again.
 */
export async function retryDueNotifications(now: Date = new Date(), mailer?: Mailer): Promise<NotificationRetryResult> {
  const { ids, token } = await claimDue(now, RETRY_BATCH);
  const result: NotificationRetryResult = { attemptedCount: ids.length, sentCount: 0, failedCount: 0 };
  for (const id of ids) {
    try {
      const outcome = await attempt(id, token, now, mailer, null);
      if (outcome === 'SENT') result.sentCount++;
      else if (outcome === 'FAILED') result.failedCount++;
    } catch (error) {
      // The row could not even be read or written back (database trouble).
      // Its lease lapses by itself; the others in the batch still get their turn.
      result.failedCount++;
      console.error(JSON.stringify({ event: 'mail_retry_bookkeeping_failed', notificationId: id, error: errorText(error) }));
    }
  }
  return result;
}

/**
 * An Admin's "kirim ulang": tries the row now, whether it is PENDING or DEAD,
 * and records who pressed it. A row already SENT, or held by a runner or by
 * another Admin at this moment, is refused rather than sent twice.
 */
export async function resendFailedNotification(
  id: string,
  actorId: string,
  now: Date = new Date(),
  mailer?: Mailer,
): Promise<NotificationOutcome> {
  const token = await claimOne(id, now);
  if (!token) {
    const [exists] = await db
      .select({ id: failedNotification.id })
      .from(failedNotification)
      .where(eq(failedNotification.id, id))
      .limit(1);
    throw exists ? new NotificationNotResendableError(id) : new NotificationNotFoundError(id);
  }
  const outcome = await attempt(id, token, now, mailer, actorId);
  // Our lease lapsed mid-send and someone else took the row: same answer as
  // pressing the button on a row another runner holds.
  if (outcome === 'SUPERSEDED') throw new NotificationNotResendableError(id);
  return outcome;
}

async function countRows(table: PgTable, where: SQL): Promise<number> {
  const [row] = await db.select({ value: count() }).from(table).where(where);
  return row?.value ?? 0;
}

const isPending = () => eq(failedNotification.status, 'PENDING');
const isDead = () => eq(failedNotification.status, 'DEAD');

/**
 * What /admin/notifikasi-gagal shows: unsent rows, oldest first, with the
 * counts the page headlines. Never the payload or the recipient: an Admin
 * finds the person through the ids in `context`.
 */
export async function listFailedNotifications() {
  const [rows, pending, dead] = await Promise.all([
    db
      .select({
        id: failedNotification.id,
        kind: failedNotification.kind,
        context: failedNotification.context,
        status: failedNotification.status,
        attempts: failedNotification.attempts,
        lastError: failedNotification.lastError,
        nextAttemptAt: failedNotification.nextAttemptAt,
        createdAt: failedNotification.createdAt,
        lastRetriedById: failedNotification.lastRetriedById,
      })
      .from(failedNotification)
      .where(inArray(failedNotification.status, ['PENDING', 'DEAD']))
      .orderBy(asc(failedNotification.createdAt))
      .limit(200),
    countRows(failedNotification, isPending()),
    countRows(failedNotification, isDead()),
  ]);
  return { rows, counts: { pending, dead } };
}

export type FailedNotificationList = Awaited<ReturnType<typeof listFailedNotifications>>;

/** The addresses of everyone holding ADMIN; one unreadable address skips that Admin only. */
async function adminEmails(): Promise<string[]> {
  const assignments = await db
    .select({ emailCiphertext: user.emailCiphertext, emailKeyId: user.emailKeyId })
    .from(userAssignment)
    .innerJoin(user, eq(user.id, userAssignment.userId))
    .where(eq(userAssignment.assignment, 'ADMIN'));
  const emails: string[] = [];
  for (const admin of assignments) {
    try {
      const email = readUserEmail(admin);
      if (email) emails.push(email);
    } catch {
      // An address sealed under a key that is gone: nothing to send to.
    }
  }
  return emails;
}

/**
 * One short email to every Admin about one kind of trouble, at most once an
 * hour per `kind` (PKS pemenuhan 05). The slot is taken first with a single
 * guarded upsert, so concurrent runners cannot both send; if nobody could be
 * reached the slot is given back, so the next run tries again instead of
 * staying silent for an hour. The text carries counts and a link, never a
 * name, an address or a provider event id. Returns whether it was sent.
 */
export async function sendAdminAlert(
  kind: string,
  subject: string,
  text: string,
  now: Date = new Date(),
  options: { mailer?: Mailer; recipients?: string[] } = {},
): Promise<boolean> {
  const recipients = options.recipients ?? (await adminEmails());
  if (recipients.length === 0) return false;

  const earliest = new Date(now.getTime() - ALERT_INTERVAL_MS);
  const claimed = await db.execute<{ kind: string }>(sql`
    INSERT INTO "AdminAlertThrottle" ("kind", "lastSentAt")
    VALUES (${kind}, ${sql.param(now, adminAlertThrottle.lastSentAt)})
    ON CONFLICT ("kind") DO UPDATE SET "lastSentAt" = EXCLUDED."lastSentAt"
    WHERE "AdminAlertThrottle"."lastSentAt" <= ${sql.param(earliest, adminAlertThrottle.lastSentAt)}
    RETURNING "kind"`);
  if (claimed.rows.length === 0) return false;

  let delivered = 0;
  try {
    const mailer = options.mailer ?? getMailer();
    const html = `<p>${escapeHtml(text).replace(/\n/g, '<br>')}</p>`;
    for (const to of recipients) {
      try {
        await mailer.send({ to, subject, text, html });
        delivered++;
      } catch (error) {
        const event = error instanceof BlockedRecipientError ? 'mail_recipient_blocked' : 'admin_alert_send_failed';
        console.error(JSON.stringify({ event, alert: kind, error: errorText(error) }));
      }
    }
  } catch (error) {
    console.error(JSON.stringify({ event: 'admin_alert_not_configured', alert: kind, error: errorText(error) }));
  }
  if (delivered === 0) {
    await db
      .delete(adminAlertThrottle)
      .where(and(eq(adminAlertThrottle.kind, kind), eq(adminAlertThrottle.lastSentAt, now)));
    return false;
  }
  return true;
}

export interface NotificationQueuePhaseResult extends NotificationRetryResult {
  /** The alert kinds that actually went out in this run. */
  alertsSent: string[];
  /** Rows deleted by the retention sweep (SENT after 30 days, DEAD after 90). */
  purgedCount: number;
}

/** Deletes rows past retention; a delivered message's payload is already gone, a DEAD one's goes with the row. */
async function purgeExpired(now: Date): Promise<number> {
  const deleted = await db
    .delete(failedNotification)
    .where(
      and(
        or(
          and(
            eq(failedNotification.status, 'SENT'),
            lt(failedNotification.sentAt, new Date(now.getTime() - SENT_RETENTION_MS)),
          ),
          and(isDead(), lt(failedNotification.createdAt, new Date(now.getTime() - DEAD_RETENTION_MS))),
        ),
        // Never a row a runner or an Admin resend holds right now.
        or(isNull(failedNotification.claimedUntil), lt(failedNotification.claimedUntil, now)),
      ),
    )
    .returning({ id: failedNotification.id });
  return deleted.length;
}

/**
 * The scheduled-jobs phase (src/lib/scheduled-jobs.ts): retry what is due, then
 * tell the Admins at most once an hour per kind if
 *  - `notification_queue`: a notification is DEAD (or PENDING rows pile up), or
 *  - `webhook_review`: a webhook event needing review (unfinished ones
 *    included), or a charge with no Payment, arrived in the last day and nobody has closed it.
 * Also deletes rows past retention (purgeExpired).
 * Sent from this phase rather than from the webhook handler, so the handler's
 * hot path is untouched and the delay is one job interval (15 minutes).
 */
export async function runNotificationQueuePhase(
  now: Date = new Date(),
  mailer?: Mailer,
  options: { recipients?: string[] } = {},
): Promise<NotificationQueuePhaseResult> {
  const retry = await retryDueNotifications(now, mailer);
  const purgedCount = await purgeExpired(now);
  const since = new Date(now.getTime() - ALERT_WINDOW_MS);
  const alertsSent: string[] = [];
  const alert = { mailer, recipients: options.recipients };

  const [deadRecent, pending, deadTotal, webhookRecent, chargeRecent, webhookTotal, chargeTotal] = await Promise.all([
    countRows(failedNotification, and(isDead(), gte(failedNotification.createdAt, since))!),
    countRows(failedNotification, isPending()),
    countRows(failedNotification, isDead()),
    countRows(webhookEvent, and(webhookEventNeedsReviewCondition(now), gte(webhookEvent.receivedAt, since))!),
    countRows(chargeWriteFailure, and(isNull(chargeWriteFailure.resolvedAt), gte(chargeWriteFailure.createdAt, since))!),
    countRows(webhookEvent, webhookEventNeedsReviewCondition(now)),
    countRows(chargeWriteFailure, isNull(chargeWriteFailure.resolvedAt)),
  ]);

  if (deadRecent > 0 || pending >= PENDING_PILE_UP) {
    const text = [
      'Antrean notifikasi gagal butuh perhatian.',
      `Gagal permanen (menunggu kirim ulang): ${deadTotal}. Masih dicoba ulang: ${pending}.`,
      `Buka ${publicUrl('/admin/notifikasi-gagal')} untuk melihat dan mengirim ulang.`,
    ].join('\n');
    if (await sendAdminAlert('notification_queue', 'Notifikasi gagal menumpuk', text, now, alert)) {
      alertsSent.push('notification_queue');
    }
  }
  if (webhookRecent + chargeRecent > 0) {
    const text = [
      'Ada webhook atau charge pembayaran yang perlu ditinjau Admin.',
      `Event webhook belum selesai: ${webhookTotal}. Charge tanpa Payment belum selesai: ${chargeTotal}.`,
      `Buka ${publicUrl('/admin/reconciliation')} dan ikuti runbook rekonsiliasi pembayaran.`,
    ].join('\n');
    if (await sendAdminAlert('webhook_review', 'Webhook pembayaran perlu ditinjau', text, now, alert)) {
      alertsSent.push('webhook_review');
    }
  }
  return { ...retry, alertsSent, purgedCount };
}
