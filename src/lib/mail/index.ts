import { MockMailer } from './mock-mailer';
import { SmtpMailer } from './smtp-mailer';
import { assertMockAllowed, requestedMailProvider, smtpConfigFromEnv } from './config';
import { recordFailedNotification } from './failed-queue';
import { BlockedRecipientError } from './blocked-recipients';
import type { Mailer, MailMessage } from './types';

export { MailerNotConfiguredError } from './config';
export { MockMailer } from './mock-mailer';
export { SmtpMailer } from './smtp-mailer';
export type { SmtpConfig, CreateTransport } from './smtp-mailer';
export type { Mailer, MailMessage } from './types';
export { BlockedRecipientError } from './blocked-recipients';

/** Raised for a MAIL_PROVIDER this build does not have; never falls back to another. */
export class UnknownMailerError extends Error {
  constructor(name: string) {
    super(`No Mailer named ${JSON.stringify(name)} is registered.`);
    this.name = 'UnknownMailerError';
  }
}

const BUILDERS: Record<string, () => Mailer> = {
  mock: () => {
    assertMockAllowed();
    return new MockMailer();
  },
  smtp: () => new SmtpMailer(smtpConfigFromEnv()),
};

export function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  // An SMTP refusal often quotes the recipient; an address never goes to a log.
  return text.replace(/[^\s<>"',;()]+@[^\s<>"',;()]+/g, '[email]');
}

/**
 * Sends a message whose failure must not undo what it reports: a decision
 * already committed stands whether or not the email arrives. Nothing here
 * throws, and nothing is swallowed either. Each failure is logged as one
 * JSON line naming the mail, the caller's context and the error, so an
 * operator can find it and resend:
 * - `mail_not_configured`: the Mailer could not be built (MAIL_PROVIDER or
 *   the SMTP_* variables are missing or wrong); nothing was attempted;
 * - `mail_send_failed`: the provider refused or never answered;
 * - `mail_recipient_blocked`: the recipient is on a blocked domain
 *   (./blocked-recipients.ts); it is not queued, since a retry would be
 *   refused the same way.
 * The recipient's address is left out of the log; the context names them
 * by id.
 *
 * Each failure is also written to the failed notification queue
 * (./failed-queue.ts; PKS Pasal 8(2)), where the scheduled jobs retry it with
 * backoff and an Admin can resend it at /admin/notifikasi-gagal. The queue
 * holds the message sealed, never in the clear.
 *
 * `mailer` is the configured one (getMailer) unless a test passes its own.
 * Returns whether the provider accepted the message.
 */
export async function sendReportingFailure(
  message: MailMessage,
  report: { mail: string } & Record<string, string>,
  mailer?: Mailer,
): Promise<boolean> {
  let resolved: Mailer;
  try {
    resolved = mailer ?? getMailer();
  } catch (error) {
    console.error(JSON.stringify({ event: 'mail_not_configured', ...report, error: errorText(error) }));
    await recordFailedNotification(message, report, errorText(error));
    return false;
  }
  try {
    await resolved.send(message);
    return true;
  } catch (error) {
    if (error instanceof BlockedRecipientError) {
      console.error(JSON.stringify({ event: 'mail_recipient_blocked', ...report, provider: resolved.name }));
      return false;
    }
    console.error(
      JSON.stringify({
        event: 'mail_send_failed',
        ...report,
        provider: resolved.name,
        error: errorText(error),
      }),
    );
    await recordFailedNotification(message, report, errorText(error));
    return false;
  }
}

/**
 * The Mailer the platform sends through, named by MAIL_PROVIDER. Unset, it
 * is the mock in development and tests and SMTP in production, so
 * production never falls back to a Mailer that delivers nothing: without
 * the SMTP_* variables and MAIL_FROM it throws MailerNotConfiguredError.
 */
export function getMailer(): Mailer {
  const requested = requestedMailProvider();
  const build = BUILDERS[requested.toLowerCase()];
  if (!build) throw new UnknownMailerError(requested);
  return build();
}
