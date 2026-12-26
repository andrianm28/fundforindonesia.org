// @vitest-environment node
import { and, gt, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@/db';
import { insertWithContact } from '@/db/contact-writes';
import { loginCode } from '@/db/schema';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';

/**
 * The mailed code is the only way in for an Admin or Verifier (ADR 0026), so a
 * stranger who knows their address must not be able to keep them out by asking
 * for codes or guessing at them. Against a REAL Postgres, because the limits
 * hold through conditional updates and a row lock. Same setup as
 * public-prayer-rule-real-db.test.ts.
 */

const holder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/db', () => ({
  get db() {
    return holder.db;
  },
}));
const mailed = vi.hoisted(() => [] as string[]);
vi.mock('@/lib/mail', () => ({
  sendReportingFailure: async (message: { text: string }) => {
    mailed.push(/\b(\d{6})\b/.exec(message.text)![1]);
    return true;
  },
}));

const EMAIL = 'admin@example.test';
const SECRET = 'test-secret';
const START = new Date('2026-12-25T03:00:00Z');
const at = (seconds: number) => new Date(START.getTime() + seconds * 1000);

describe.skipIf(!TEST_DATABASE_URL)('a stranger cannot lock an account out of its mailed codes -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[login code lockout] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let real: RealDrizzleDb;
  let db: Database;
  let lib: typeof import('@/lib/login-code');

  const issue = (seconds: number) => lib.issueLoginCode(EMAIL, at(seconds), SECRET);
  const signIn = (code: string, seconds: number) => lib.verifyLoginCode(EMAIL, code, at(seconds), SECRET);
  /** A code that was never mailed. */
  const wrong = () => {
    let guess = 0;
    while (mailed.includes(String(guess).padStart(6, '0'))) guess++;
    return String(guess).padStart(6, '0');
  };

  beforeAll(async () => {
    useFieldKeys();
    real = await createRealDrizzleDb('login_code_lockout');
    db = real.db;
    holder.db = db;
    lib = await import('@/lib/login-code');
    await insertWithContact(db, 'user', { id: 'admin-1', name: 'Dewi', email: EMAIL });
  }, 120_000);

  afterAll(async () => {
    await real?.drop();
  });

  beforeEach(async () => {
    mailed.length = 0;
    await db.delete(loginCode);
  });

  it('a code still works after somebody else asked for a newer one', async () => {
    await issue(0);
    await issue(61);
    expect(mailed).toHaveLength(2);

    expect(await signIn(mailed[0], 90)).toMatchObject({ id: 'admin-1' });
  });

  it('signing in ends every other code of the account', async () => {
    await issue(0);
    await issue(61);

    expect(await signIn(mailed[1], 90)).not.toBeNull();
    expect(await signIn(mailed[0], 91)).toBeNull();
  });

  it('after signing in, the next code waits a minute, not the slow cooldown', async () => {
    for (let i = 0; i < 5; i++) await issue(i * 61);
    expect(await issue(5 * 61)).toEqual({ status: 'too-soon' });
    expect(await signIn(mailed[4], 310)).not.toBeNull();

    expect(await issue(320)).toEqual({ status: 'sent' });
  });

  it('one client spending its ten guesses does not kill the code', async () => {
    await issue(0);
    for (let i = 0; i < 10; i++) expect(await signIn(wrong(), 10)).toBeNull();

    expect(await signIn(mailed[0], 20)).toMatchObject({ id: 'admin-1' });
  });

  it('refuses a code past its life, a spent one, and one mailed to an address since changed', async () => {
    await issue(0);
    expect(await signIn(mailed[0], 600)).toBeNull();

    await issue(700);
    expect(await signIn(mailed[1], 710)).not.toBeNull();
    expect(await signIn(mailed[1], 711)).toBeNull();

    await issue(800);
    await db.update(loginCode).set({ emailHmac: 'an-older-address' });
    expect(await signIn(mailed[2], 810)).toBeNull();
  });

  it('of simultaneous sign-ins with one code, one wins', async () => {
    await issue(0);
    const results = await Promise.all(Array.from({ length: 8 }, () => signIn(mailed[0], 10)));

    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('a wrong guess counts against every live code, so more codes give no more guesses', async () => {
    await issue(0);
    await issue(61);
    await Promise.all(Array.from({ length: 40 }, () => signIn(wrong(), 90)));

    expect(await signIn(mailed[0], 91)).toBeNull();
    expect(await signIn(mailed[1], 91)).toBeNull();
    const rows = await db.select({ attempts: loginCode.attempts }).from(loginCode);
    expect(rows).toEqual([{ attempts: 15 }, { attempts: 15 }]);
  });

  it('mails one code however many requests arrive at once', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, () => issue(0)));

    expect(results.filter((r) => r.status === 'sent')).toHaveLength(1);
    expect(mailed).toHaveLength(1);
  });

  it('under a flood of requests there is always a live code, and at most 16 mails in an hour', async () => {
    for (let second = 0; second < 3600; second += 20) {
      await issue(second);
      const live = await db.$count(loginCode, and(isNull(loginCode.usedAt), gt(loginCode.expiresAt, at(second))));
      expect(live).toBeGreaterThan(0);
    }

    expect(mailed.length).toBeLessThanOrEqual(16);
    expect(await signIn(mailed.at(-1)!, 3600)).toMatchObject({ id: 'admin-1' });
  });
});
