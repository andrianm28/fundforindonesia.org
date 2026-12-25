// @vitest-environment node
import { createHash, randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Database } from '@/db';
import { insertWithContact } from '@/db/contact-writes';
import { emailVerificationToken, user as userTable } from '@/db/schema';
import { blockedStatements } from '../../../tests/support/lock-wait';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';

/**
 * prd-compliance 23: confirming an email is a transaction, against a REAL
 * Postgres, because the guarantees are row-level (`UPDATE ... "usedAt" IS NULL`
 * and the rollback of the token spend) that a JS mock would only mirror:
 *   - one link opened twice at once confirms exactly once;
 *   - `emailVerifiedAt` is not written, and the token not spent, when any step
 *     of the confirmation fails.
 * Same setup as volunteer-registration-concurrency.test.ts: a throwaway
 * database migrated by replaying every migration, and a visible skip when
 * TEST_DATABASE_URL is unset.
 */

const NOW = new Date('2026-10-02T10:00:00Z');

const holder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/db', () => ({
  get db() {
    return holder.db;
  },
}));
vi.mock('@/lib/mail', () => ({ sendReportingFailure: vi.fn() }));

describe.skipIf(!TEST_DATABASE_URL)('Email confirmation -- against real Postgres (prd-compliance 23)', () => {
  if (!TEST_DATABASE_URL) {
    console.warn(
      '[email verification concurrency] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing. ' +
        "CI's `test` job sets it; ci/local.sh's `local_database` helper does too.",
    );
  }

  let real: RealDrizzleDb;
  let db: Database;
  let confirmEmailVerification: typeof import('@/lib/email-verification').confirmEmailVerification;

  beforeAll(async () => {
    useFieldKeys();
    real = await createRealDrizzleDb('email_verification');
    db = real.db;
    holder.db = db;
    ({ confirmEmailVerification } = await import('@/lib/email-verification'));
  }, 120_000);

  afterAll(async () => {
    await real?.drop();
  }, 60_000);

  let counter = 0;

  /** A fresh unverified User and a live token for its current address. */
  async function makeUserWithToken(tokenEmailHmac?: string) {
    const n = counter++;
    const id = `u-${process.pid}-${n}`;
    // Sealed with the real keys: the claim that follows a confirmation reads
    // the address back, so a placeholder ciphertext would not decrypt.
    const account = await insertWithContact(db, 'user', { id, name: 'Test', email: `${id}@test.com` });
    const token = randomBytes(32).toString('base64url');
    const [row] = await db
      .insert(emailVerificationToken)
      .values({
        userId: id,
        tokenHash: createHash('sha256').update(token).digest('hex'),
        emailHmac: tokenEmailHmac ?? account.emailHmac,
        expiresAt: new Date(NOW.getTime() + 60_000),
      })
      .returning({ id: emailVerificationToken.id });
    return { id, token, tokenId: row!.id };
  }

  const verifiedAt = async (id: string) =>
    (await db.select({ at: userTable.emailVerifiedAt }).from(userTable).where(eq(userTable.id, id)))[0]!.at;
  const usedAt = async (tokenId: string) =>
    (await db.select({ at: emailVerificationToken.usedAt }).from(emailVerificationToken).where(eq(emailVerificationToken.id, tokenId)))[0]!.at;

  it('confirms exactly once when one link is opened several times at once', async () => {
    const { id, token, tokenId } = await makeUserWithToken();

    const results = await Promise.all(Array.from({ length: 8 }, () => confirmEmailVerification(token, NOW)));

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toHaveLength(7);
    expect(await verifiedAt(id)).toEqual(NOW);
    expect(await usedAt(tokenId)).toEqual(NOW);
  });

  it('writes nothing, and leaves the token unspent, when the address changed since issue', async () => {
    const { id, token, tokenId } = await makeUserWithToken('hmac-of-an-older-address');

    expect(await confirmEmailVerification(token, NOW)).toEqual({ ok: false });

    expect(await verifiedAt(id)).toBeNull();
    expect(await usedAt(tokenId)).toBeNull();
  });

  it('rolls the token spend back when the verification write itself fails', async () => {
    const { id, token, tokenId } = await makeUserWithToken();
    await db.execute(sql`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated failure after the token was spent'; END $$`);
    await db.execute(sql`CREATE TRIGGER refuse_user BEFORE UPDATE ON "User" FOR EACH ROW EXECUTE FUNCTION refuse()`);
    try {
      const failure = await confirmEmailVerification(token, NOW).catch((error: unknown) => error);
      expect((failure as { cause?: Error }).cause?.message).toContain('simulated failure');
    } finally {
      await db.execute(sql`DROP TRIGGER refuse_user ON "User"`);
      await db.execute(sql`DROP FUNCTION refuse`);
    }

    expect(await verifiedAt(id)).toBeNull();
    expect(await usedAt(tokenId)).toBeNull();
    // Nothing was burned: the same link still works afterwards.
    expect(await confirmEmailVerification(token, NOW)).toMatchObject({ ok: true });
  });

  it('waits for a spend in flight and loses to it, rather than confirming twice', async () => {
    const { id, token, tokenId } = await makeUserWithToken();
    const held = await real.pool.connect();
    try {
      await held.query('BEGIN');
      await held.query(`UPDATE "EmailVerificationToken" SET "usedAt" = now() WHERE id = $1`, [tokenId]);
      const command = confirmEmailVerification(token, NOW);

      const [waiting] = await blockedStatements(real.pool, 1, command);
      expect(waiting).toMatch(/update "EmailVerificationToken"/i);
      await held.query('COMMIT');
      expect(await command).toEqual({ ok: false });
      expect(await verifiedAt(id)).toBeNull();
    } finally {
      held.release(true);
    }
  });
});
