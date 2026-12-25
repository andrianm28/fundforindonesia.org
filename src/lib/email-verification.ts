import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { db } from '@/db';
import { updateWithContactReturning } from '@/db/contact-writes';
import { emailVerificationToken, user as userTable } from '@/db/schema';
import { sendReportingFailure } from '@/lib/mail';
import { emailVerificationEmail } from '@/lib/mail/email-verification';
import { readUserEmail } from '@/lib/contact-fields';
import { claimGuestDonations } from '@/lib/guest-donation-claim';
import { publicUrl } from '@/lib/public-url';

/**
 * An account proves it owns its email address by opening a link sent to it
 * (prd-compliance 23). Only then may it claim a Guest Donor's history under
 * that address (src/lib/guest-donation-claim.ts).
 *
 * This link is not the only proof: a sign-in by mailed code also proves the
 * address (src/lib/login-code.ts; ADR 0026). The password reset that once did
 * the same is gone (owner, 9 Nov 2026).
 *
 * Why it is shaped this way:
 *
 * - **The request is for the signed-in account's own address**, read from its
 *   own row. There is no field to type an address into, so the endpoint cannot
 *   be aimed at someone else's inbox, and it cannot be used to ask whether an
 *   address has history: the answer to "send me a link" is the same whether or
 *   not any guest Donation matches.
 * - **The token is random, stored as a SHA-256, one-use and short-lived.** A
 *   dump of the table holds nothing that can be replayed.
 * - **A token confirms the address it was issued for.** It carries the
 *   account's email HMAC at issue time; if the address changed since, it no
 *   longer confirms anything.
 * - **A cooldown per account** stands in for a rate limiter (PR #161's
 *   src/lib/rate-limit.ts is not merged and this does not depend on it), the
 *   same way the Receipt resend route does.
 */

const TOKEN_BYTES = 32;
export const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
export const EMAIL_VERIFICATION_COOLDOWN_MS = 60_000;

export type RequestEmailVerificationResult =
  | { status: 'sent' }
  | { status: 'already-verified' }
  | { status: 'too-soon' }
  | { status: 'send-failed' }
  | { status: 'not-found' };

/** base64url of TOKEN_BYTES random bytes: 43 characters, no padding. */
export const TOKEN_LENGTH = Math.ceil((TOKEN_BYTES * 4) / 3);
const TOKEN_PATTERN = new RegExp(`^[A-Za-z0-9_-]{${TOKEN_LENGTH}}$`);

class ConfirmRefused extends Error {}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function requestEmailVerification(
  userId: string,
  now: Date = new Date(),
): Promise<RequestEmailVerificationResult> {
  const [account] = await db
    .select({
      id: userTable.id,
      name: userTable.name,
      emailHmac: userTable.emailHmac,
      emailVerifiedAt: userTable.emailVerifiedAt,
      emailCiphertext: userTable.emailCiphertext,
      emailKeyId: userTable.emailKeyId,
    })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .limit(1);
  if (!account) return { status: 'not-found' };
  if (account.emailVerifiedAt) return { status: 'already-verified' };

  const [latest] = await db
    .select({ createdAt: emailVerificationToken.createdAt })
    .from(emailVerificationToken)
    .where(eq(emailVerificationToken.userId, userId))
    .orderBy(desc(emailVerificationToken.createdAt))
    .limit(1);
  if (latest && now.getTime() - latest.createdAt.getTime() < EMAIL_VERIFICATION_COOLDOWN_MS) {
    return { status: 'too-soon' };
  }

  const to = readUserEmail(account);
  if (!to) return { status: 'send-failed' };

  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  const [row] = await db
    .insert(emailVerificationToken)
    .values({
      userId,
      tokenHash: hashToken(token),
      emailHmac: account.emailHmac,
      createdAt: new Date(),
      expiresAt: new Date(now.getTime() + EMAIL_VERIFICATION_TTL_MS),
    })
    .returning({ id: emailVerificationToken.id });

  const delivered = await sendReportingFailure(
    emailVerificationEmail({
      to,
      name: account.name,
      confirmUrl: publicUrl(`/akun/verifikasi-email?token=${token}`),
    }),
    { mail: 'email_verification', userId },
  );
  if (!delivered) {
    // A message that never left must not burn the cooldown, nor leave a live
    // token nobody holds.
    const removed = await db
      .delete(emailVerificationToken)
      .where(eq(emailVerificationToken.id, row.id))
      .returning({ id: emailVerificationToken.id });
    if (removed.length === 0) throw new Error('verification token to remove was not found');
    return { status: 'send-failed' };
  }
  return { status: 'sent' };
}

export type ConfirmEmailVerificationResult = { ok: true; claimed: number } | { ok: false };

/**
 * Spends a token. Every refusal is the same `{ ok: false }` -- unknown,
 * spent, expired, or issued for an address the account no longer has -- so a
 * caller learns nothing by guessing.
 */
export async function confirmEmailVerification(
  token: string,
  now: Date = new Date(),
): Promise<ConfirmEmailVerificationResult> {
  if (!TOKEN_PATTERN.test(token)) return { ok: false };

  const [row] = await db
    .select({
      id: emailVerificationToken.id,
      userId: emailVerificationToken.userId,
      emailHmac: emailVerificationToken.emailHmac,
      usedAt: emailVerificationToken.usedAt,
      expiresAt: emailVerificationToken.expiresAt,
    })
    .from(emailVerificationToken)
    .where(eq(emailVerificationToken.tokenHash, hashToken(token)))
    .limit(1);
  if (!row || row.usedAt || row.expiresAt.getTime() <= now.getTime()) return { ok: false };

  // One transaction: the token is spent and the address marked verified
  // together or not at all. Both writes carry their guard in the where, so of
  // two concurrent opens of one link exactly one updates a row, and an address
  // changed since issue (emailHmac no longer the token's) updates none. Any
  // refusal throws to roll the other write back, and every refusal is the same
  // `{ ok: false }`.
  try {
    await db.transaction(async (tx) => {
      const spent = await tx
        .update(emailVerificationToken)
        .set({ usedAt: now })
        .where(
          and(
            eq(emailVerificationToken.id, row.id),
            isNull(emailVerificationToken.usedAt),
            gt(emailVerificationToken.expiresAt, now),
          ),
        )
        .returning({ id: emailVerificationToken.id });
      if (spent.length !== 1) throw new ConfirmRefused();

      const verified = await updateWithContactReturning(
        tx,
        'user',
        and(eq(userTable.id, row.userId), eq(userTable.emailHmac, row.emailHmac)),
        { emailVerifiedAt: now },
        { id: userTable.id },
      );
      if (verified.length !== 1) throw new ConfirmRefused();
    });
  } catch (error) {
    if (error instanceof ConfirmRefused) return { ok: false };
    throw error;
  }

  const { claimed } = await claimGuestDonations(row.userId);
  return { ok: true, claimed };
}
