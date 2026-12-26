import { randomInt, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { db } from '@/db';
import { updateWithContactReturning, whereLookup } from '@/db/contact-writes';
import { loginCode, user as userTable } from '@/db/schema';
import { hashLoginCode } from '@/lib/login-code-hash';
import { sendReportingFailure } from '@/lib/mail';
import { loginCodeEmail } from '@/lib/mail/login-code';
import { lookupUserEmail, readUserEmail } from '@/lib/contact-fields';

/**
 * Sign-in by a one-time code mailed to the account's address (login OTP).
 *
 * Why it is shaped this way:
 *
 * - **Only a keyed HMAC of the code is stored.** A 6-digit code has a million
 *   values, so a plain SHA-256 in a dump would fall to a loop in a second. The
 *   key is derived from NEXTAUTH_SECRET under its own domain, as the password
 *   reset token's is, and the account id is in the MAC, so one account's code
 *   says nothing about another's.
 * - **One-use, short-lived, few guesses.** A code lives
 *   {@link LOGIN_CODE_TTL_MS}, dies after {@link LOGIN_CODE_MAX_ATTEMPTS}
 *   guesses, and is spent by a conditional update, so of two concurrent
 *   sign-ins with one code exactly one wins. Signing in retires every other
 *   code of the account.
 * - **A stranger cannot lock the account out easily.** Anybody can ask for a
 *   code for any address, so a new code leaves the older ones alive until they
 *   expire, and the cooldown, even its slow step, is shorter than a code's
 *   life: whoever the slow cooldown refuses has an unexpired code in the inbox,
 *   which works unless its guesses were used up. A guess is counted against
 *   every live code, so several live codes do not give more guesses. What
 *   remains is in ADR 0026.
 * - **Bound to the address it was mailed to.** The code carries the account's
 *   email HMAC at issue; if the address changed since, it signs nobody in.
 * - **It proves the address.** A code typed back is the same proof the
 *   confirmation link gives, so a successful sign-in sets `emailVerifiedAt`
 *   when empty (the third writer; ADR 0020 names the other two), and clears a
 *   password the unproven account carried (see verifyLoginCode).
 * - **Every refusal is the same `null`.** Unknown address, no code, wrong,
 *   expired, used up or stale all look alike to the caller.
 *
 * Rate limits per client and per address live in the routes and in the
 * NextAuth provider; the cooldown here is per account, as in
 * src/lib/email-verification.ts. Server-only.
 */

export const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
export const LOGIN_CODE_COOLDOWN_MS = 60_000;
/** The cooldown once an account was mailed this many codes in the past hour without signing in. Keep it below the TTL. */
export const LOGIN_CODE_SLOW_AFTER = 5;
export const LOGIN_CODE_SLOW_COOLDOWN_MS = 5 * 60_000;
/** Per code, over all clients. Above what one client may guess in a window (src/lib/auth.ts), so one client cannot kill a code within one window. */
export const LOGIN_CODE_MAX_ATTEMPTS = 15;
export const LOGIN_CODE_LENGTH = 6;

export { hashLoginCode };

const CODE_PATTERN = new RegExp(`^\\d{${LOGIN_CODE_LENGTH}}$`);

/** Digits only: a code pasted as "123 456" or with a trailing newline still counts. */
export function normaliseLoginCode(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 32) return null;
  const digits = input.replace(/\s+/g, '');
  return CODE_PATTERN.test(digits) ? digits : null;
}

export type IssueLoginCodeResult =
  | { status: 'sent' }
  | { status: 'no-account' }
  | { status: 'too-soon' }
  | { status: 'send-failed' };

export async function issueLoginCode(email: string, now: Date = new Date(), secret?: string): Promise<IssueLoginCodeResult> {
  const [account] = await db
    .select({
      id: userTable.id,
      name: userTable.name,
      emailHmac: userTable.emailHmac,
      emailCiphertext: userTable.emailCiphertext,
      emailKeyId: userTable.emailKeyId,
    })
    .from(userTable)
    .where(whereLookup('user', lookupUserEmail(email)))
    .limit(1);
  if (!account) return { status: 'no-account' };

  const to = readUserEmail(account);
  if (!to) return { status: 'send-failed' };

  const code = String(randomInt(0, 10 ** LOGIN_CODE_LENGTH)).padStart(LOGIN_CODE_LENGTH, '0');
  const row = await db.transaction(async (tx) => {
    // One request at a time per account, or a burst would all read the same
    // last code and each mail another.
    await tx.execute(sql`SELECT id FROM "User" WHERE id = ${account.id} FOR UPDATE`);
    const recent = await tx
      .select({ createdAt: loginCode.createdAt, usedAt: loginCode.usedAt })
      .from(loginCode)
      .where(and(eq(loginCode.userId, account.id), gt(loginCode.createdAt, new Date(now.getTime() - 60 * 60_000))))
      .orderBy(desc(loginCode.createdAt))
      .limit(LOGIN_CODE_SLOW_AFTER);
    // Signing in spends every code of the account, and only its owner can do
    // that, so it also ends the slow step.
    const unanswered = recent.filter((sent) => !sent.usedAt).length;
    const cooldown = unanswered < LOGIN_CODE_SLOW_AFTER ? LOGIN_CODE_COOLDOWN_MS : LOGIN_CODE_SLOW_COOLDOWN_MS;
    if (recent.length > 0 && now.getTime() - recent[0].createdAt.getTime() < cooldown) return null;

    const [created] = await tx
      .insert(loginCode)
      .values({
        userId: account.id,
        codeHash: hashLoginCode(account.id, code, secret),
        emailHmac: account.emailHmac,
        createdAt: now,
        expiresAt: new Date(now.getTime() + LOGIN_CODE_TTL_MS),
      })
      .returning({ id: loginCode.id });
    return created;
  });
  if (!row) return { status: 'too-soon' };

  const delivered = await sendReportingFailure(
    loginCodeEmail({ to, name: account.name, code, ttlMinutes: LOGIN_CODE_TTL_MS / 60_000 }),
    { mail: 'login_code', userId: account.id },
  );
  if (!delivered) {
    // A code nobody received must not burn the cooldown.
    const removed = await db.delete(loginCode).where(eq(loginCode.id, row.id)).returning({ id: loginCode.id });
    if (removed.length === 0) throw new Error('login code to remove was not found');
    return { status: 'send-failed' };
  }
  return { status: 'sent' };
}

export type LoginCodeUser = { id: string; email: string; name: string; image: string | null };

class Refused extends Error {}

export async function verifyLoginCode(
  email: string,
  input: unknown,
  now: Date = new Date(),
  secret?: string,
): Promise<LoginCodeUser | null> {
  const code = normaliseLoginCode(input);
  if (!code || typeof email !== 'string' || email.trim() === '') return null;

  const [account] = await db
    .select({
      id: userTable.id,
      name: userTable.name,
      avatar: userTable.avatar,
      emailHmac: userTable.emailHmac,
      emailCiphertext: userTable.emailCiphertext,
      emailKeyId: userTable.emailKeyId,
    })
    .from(userTable)
    .where(whereLookup('user', lookupUserEmail(email)))
    .limit(1);
  if (!account) return null;

  // Each guess claims one attempt on every live code before it is compared, in
  // one conditional update, so concurrent guesses cannot all read the same
  // count and slip past the limit, and a guess is only ever compared with a
  // code it was counted against. The account's row is locked first: two
  // guesses updating the same codes in a different order would deadlock.
  const claimed = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM "User" WHERE id = ${account.id} FOR UPDATE`);
    return tx
      .update(loginCode)
      .set({ attempts: sql`${loginCode.attempts} + 1` })
      .where(
        and(
          eq(loginCode.userId, account.id),
          eq(loginCode.emailHmac, account.emailHmac),
          isNull(loginCode.usedAt),
          gt(loginCode.expiresAt, now),
          lt(loginCode.attempts, LOGIN_CODE_MAX_ATTEMPTS),
        ),
      )
      .returning({
        id: loginCode.id,
        codeHash: loginCode.codeHash,
        emailHmac: loginCode.emailHmac,
        attempts: loginCode.attempts,
      });
  });

  const given = Buffer.from(hashLoginCode(account.id, code, secret), 'hex');
  const row = claimed.find(({ codeHash }) => {
    const expected = Buffer.from(codeHash, 'hex');
    return expected.length === given.length && timingSafeEqual(expected, given);
  });
  if (!row) {
    // Several clients guessing at one account: worth a line an operator can find.
    if (claimed.some(({ attempts }) => attempts >= LOGIN_CODE_MAX_ATTEMPTS)) {
      console.warn(JSON.stringify({ event: 'login_code_guesses_exhausted', userId: account.id }));
    }
    return null;
  }

  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM "User" WHERE id = ${account.id} FOR UPDATE`);
      const spent = await tx
        .update(loginCode)
        .set({ usedAt: now })
        .where(and(eq(loginCode.id, row.id), isNull(loginCode.usedAt), gt(loginCode.expiresAt, now)))
        .returning({ id: loginCode.id });
      if (spent.length !== 1) throw new Refused();
      await tx
        .update(loginCode)
        .set({ usedAt: now })
        .where(and(eq(loginCode.userId, account.id), isNull(loginCode.usedAt)));
      // First proof of the address. A password set on an account that had
      // never proven its address was set by whoever typed the address, which
      // may not be its owner (pre-registration takeover), so it is cleared
      // here; clearing it also ends every session issued under it (the `pwf`
      // claim in src/lib/auth.ts). A verified account keeps its password.
      await updateWithContactReturning(
        tx,
        'user',
        and(eq(userTable.id, account.id), eq(userTable.emailHmac, row.emailHmac), isNull(userTable.emailVerifiedAt)),
        { emailVerifiedAt: now, passwordHash: null },
        { id: userTable.id },
      );
    });
  } catch (error) {
    if (error instanceof Refused) return null;
    throw error;
  }

  const address = readUserEmail(account);
  if (!address) return null;
  return { id: account.id, email: address, name: account.name, image: account.avatar ?? null };
}
