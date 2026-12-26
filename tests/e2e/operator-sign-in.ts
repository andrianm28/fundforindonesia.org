import { randomInt } from 'node:crypto';
import { expect, type Page } from '@playwright/test';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../../src/db';
import { updateWithContactReturning, whereLookup } from '../../src/db/contact-writes';
import { loginCode, user as userTable } from '../../src/db/schema';
import { lookupUserEmail } from '../../src/lib/contact-fields';
import { hashLoginCode } from '../../src/lib/login-code-hash';

/**
 * Signs an Admin or Verifier in the only way the app allows them: by mailed
 * code. There is no mailbox in
 * CI, so the helper plays the mail's part: it writes a fresh code for the
 * account straight into the throwaway database, hashed exactly as the server
 * checks it, and then signs in through NextAuth's own `email-otp` endpoint.
 * Everything after the code (verification, spending it, the session) is the
 * real path.
 *
 * Throwaway databases only, like the seed (tests/e2e/seed-e2e.ts).
 */

function throwawayDb(): typeof db {
  if (process.env.E2E_THROWAWAY_DATABASE !== '1') {
    throw new Error('operator-sign-in refuses to run without E2E_THROWAWAY_DATABASE=1 (throwaway databases only).');
  }
  const host = new URL(process.env.DATABASE_URL ?? 'postgresql://unset').hostname;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) {
    throw new Error(`operator-sign-in refuses DATABASE_URL host ${JSON.stringify(host)}: local databases only.`);
  }
  return db;
}

export async function signInByCode(page: Page, email: string): Promise<void> {
  const client = throwawayDb();
  const [user] = await client
    .select({ id: userTable.id, emailHmac: userTable.emailHmac })
    .from(userTable)
    .where(whereLookup('user', lookupUserEmail(email)))
    .limit(1);
  if (!user) throw new Error(`no seeded account for ${email}`);

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const now = new Date();
  await client.transaction(async (tx) => {
    await tx.update(loginCode).set({ usedAt: now }).where(and(eq(loginCode.userId, user.id), isNull(loginCode.usedAt)));
    await tx.insert(loginCode).values({
      userId: user.id,
      codeHash: hashLoginCode(user.id, code),
      emailHmac: user.emailHmac,
      expiresAt: new Date(now.getTime() + 10 * 60 * 1000),
      createdAt: now,
    });
  });

  const { csrfToken } = await (await page.request.get('/api/auth/csrf')).json();
  const signedIn = await page.request.post('/api/auth/callback/email-otp', {
    form: { csrfToken, email, code, json: 'true' },
  });
  expect(signedIn.ok()).toBe(true);
  const session = await (await page.request.get('/api/auth/session')).json();
  expect(session.user?.email).toBe(email);
}

/**
 * Signing in by code verifies the address (src/lib/login-code.ts), so an
 * account can no longer be both signed in and unverified through the sign-in
 * itself. It still happens to a session from before codes (a password session
 * of an unverified account outlives the deploy), and the guards for it stay.
 * This puts the account back to unverified after the sign-in, so a spec can
 * stand in for that session.
 */
export async function markEmailUnverified(email: string): Promise<void> {
  const updated = await updateWithContactReturning(
    throwawayDb(),
    'user',
    whereLookup('user', lookupUserEmail(email)),
    { emailVerifiedAt: null },
    { id: userTable.id },
  );
  if (updated.length !== 1) throw new Error(`no seeded account for ${email}`);
}
