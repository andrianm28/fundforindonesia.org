import type { SmtpConfig } from './smtp-mailer';

/**
 * How the Mailer is configured, read from the environment. Apart from the
 * registry (./index.ts) so the boot check (src/lib/env-check.ts) can apply the
 * same rules without loading the transport or the database.
 */

/**
 * Raised when the Mailer cannot be built because it is not configured. Loud
 * on purpose: a platform that silently sends nothing tells a Fundraiser
 * nothing, and nobody notices until they ask.
 */
export class MailerNotConfiguredError extends Error {
  constructor(problem: string) {
    super(`${problem}. The Mailer refuses to run unconfigured rather than send nothing.`);
    this.name = 'MailerNotConfiguredError';
  }
}

/** An empty value counts as unset, as a key with no value in a .env file does. */
function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) throw new MailerNotConfiguredError(`${key} is not set`);
  return value;
}

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

/** Never echoes the value: this text reaches the boot log, and a value in the wrong variable may be the password. */
function smtpPort(): number {
  const raw = requireEnv('SMTP_PORT');
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new MailerNotConfiguredError('SMTP_PORT must be a port number');
  }
  return port;
}

/** Exactly "true" or "false"; unset means TLS from the start on 465 (smtps) and STARTTLS elsewhere. */
function smtpSecure(port: number): boolean {
  const raw = process.env.SMTP_SECURE;
  if (!raw) return port === 465;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new MailerNotConfiguredError('SMTP_SECURE must be "true" or "false"');
}

/** The provider MAIL_PROVIDER names; unset, the mock in development and tests and SMTP in production. */
export function requestedMailProvider(): string {
  return process.env.MAIL_PROVIDER || (isProduction() ? 'smtp' : 'mock');
}

export function assertMockAllowed(): void {
  if (isProduction()) {
    throw new MailerNotConfiguredError(
      'MAIL_PROVIDER=mock is refused in production, where it would deliver nothing',
    );
  }
}

export function smtpConfigFromEnv(): SmtpConfig {
  const port = smtpPort();
  return {
    host: requireEnv('SMTP_HOST'),
    port,
    secure: smtpSecure(port),
    user: requireEnv('SMTP_USER'),
    password: requireEnv('SMTP_PASSWORD'),
    from: requireEnv('MAIL_FROM'),
  };
}
