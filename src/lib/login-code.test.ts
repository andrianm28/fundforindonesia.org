import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, type Mock } from 'vitest';

/**
 * Login OTP: a 6-digit code mailed to an account's address. Stored only as a
 * keyed HMAC, one-use, short-lived, dead after too many wrong guesses, bound
 * to the address it was mailed to, and signing in ends the account's
 * other codes. The limits themselves, and what several live codes do to them,
 * are proven on a real Postgres in login-code-lockout-real-db.test.ts.
 */

// Against a real Postgres: what protects a code is which rows each statement
// touches, under a row lock and conditional updates.
const holder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/db', () => ({
  get db() {
    return holder.db;
  },
}));
vi.mock('@/lib/mail', () => ({ sendReportingFailure: vi.fn() }));

import { asc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Database } from '@/db';
import { insertWithContact, updateWithContact } from '@/db/contact-writes';
import * as relations from '@/db/relations';
import * as schema from '@/db/schema';
import { loginCode, user as userTable } from '@/db/schema';
import { blockedStatements } from '../../tests/support/lock-wait';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';
import {
  issueLoginCode,
  verifyLoginCode,
  hashLoginCode,
  LOGIN_CODE_TTL_MS,
  LOGIN_CODE_COOLDOWN_MS,
  LOGIN_CODE_SLOW_AFTER,
  LOGIN_CODE_SLOW_COOLDOWN_MS,
  LOGIN_CODE_MAX_ATTEMPTS,
} from './login-code';
import { sendReportingFailure } from '@/lib/mail';

const send = sendReportingFailure as unknown as Mock;

const NOW = new Date('2026-11-02T10:00:00Z');
const SECRET = 'test-secret';
const at = (ms: number) => new Date(NOW.getTime() + ms);

describe('the code hash', () => {
  it('a code hashed for one account does not verify for another', () => {
    expect(hashLoginCode('user-1', '123456', SECRET)).not.toBe(hashLoginCode('user-2', '123456', SECRET));
  });
});

describe.skipIf(!TEST_DATABASE_URL)('login codes -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[login code] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let real: RealDrizzleDb;
  let db: Database;
  const statements: string[] = [];

  beforeAll(async () => {
    useFieldKeys();
    real = await createRealDrizzleDb('login_code');
    db = drizzle({
      client: real.pool,
      schema: { ...schema, ...relations },
      logger: { logQuery: (query) => statements.push(query) },
    }) as Database;
    holder.db = db;
  }, 120_000);

  afterAll(async () => {
    await real?.drop();
  }, 60_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    holder.db = db;
    send.mockResolvedValue(true);
    await db.execute(sql`TRUNCATE "User" CASCADE`);
    await insertWithContact(db, 'user', { id: 'user-1', name: 'Sari', email: 'sari@example.test' });
    statements.length = 0;
  });

  const account = async () => (await db.select().from(userTable).where(eq(userTable.id, 'user-1')))[0]!;
  const codes = () => db.select().from(loginCode).orderBy(asc(loginCode.id));
  const code = async (id: string) => (await db.select().from(loginCode).where(eq(loginCode.id, id)))[0]!;

  async function seedCode(id: string, value: string, overrides: Partial<typeof loginCode.$inferInsert> = {}) {
    await db.insert(loginCode).values({
      id,
      userId: 'user-1',
      codeHash: hashLoginCode('user-1', value, SECRET),
      emailHmac: (await account()).emailHmac,
      expiresAt: at(LOGIN_CODE_TTL_MS),
      createdAt: NOW,
      ...overrides,
    });
  }

  /** `holder.db` whose n-th transaction (from 1) runs `before` first: another request slipping in. */
  function between(n: number, before: () => Promise<unknown>) {
    let seen = 0;
    holder.db = new Proxy(db, {
      get(target, key, receiver) {
        if (key !== 'transaction') return Reflect.get(target, key, receiver);
        return async (run: Parameters<Database['transaction']>[0]) => {
          if (++seen === n) await before();
          return target.transaction(run);
        };
      },
    });
  }

  describe('issueLoginCode', () => {
    it('mails a 6-digit code to the account address and stores only its hash', async () => {
      const result = await issueLoginCode('Sari@Example.test', NOW, SECRET);

      expect(result).toEqual({ status: 'sent' });
      const message = send.mock.calls[0][0];
      expect(message.to).toBe('sari@example.test');
      const mailed = /\b(\d{6})\b/.exec(message.text)?.[1];
      expect(mailed).toMatch(/^\d{6}$/);
      const [stored] = await codes();
      expect(stored!.codeHash).toBe(hashLoginCode('user-1', mailed!, SECRET));
      expect(JSON.stringify(stored)).not.toContain(mailed);
      expect(stored!.emailHmac).toBe((await account()).emailHmac);
      expect(stored!.expiresAt).toEqual(at(LOGIN_CODE_TTL_MS));
      expect(stored!.createdAt).toEqual(NOW);
    });

    it('leaves the older codes alive, so a stranger asking for one does not break the code just mailed', async () => {
      await seedCode('older', '111111', { createdAt: at(-LOGIN_CODE_COOLDOWN_MS) });

      expect(await issueLoginCode('sari@example.test', NOW, SECRET)).toEqual({ status: 'sent' });

      expect((await code('older')).usedAt).toBeNull();
    });

    it('sends nothing for an address with no account', async () => {
      expect(await issueLoginCode('nobody@example.test', NOW, SECRET)).toEqual({ status: 'no-account' });
      expect(send).not.toHaveBeenCalled();
      expect(await codes()).toEqual([]);
    });

    it('refuses a second code inside the cooldown', async () => {
      await seedCode('last', '111111', { createdAt: at(-LOGIN_CODE_COOLDOWN_MS + 1000) });

      expect(await issueLoginCode('sari@example.test', NOW, SECRET)).toEqual({ status: 'too-soon' });
      expect(send).not.toHaveBeenCalled();
      expect(await codes()).toHaveLength(1);
    });

    it('waits longer between codes once many were mailed, but never as long as a code lives', async () => {
      for (let i = 0; i < LOGIN_CODE_SLOW_AFTER; i++) {
        await seedCode(`sent-${i}`, '111111', { createdAt: at(-LOGIN_CODE_COOLDOWN_MS - i) });
      }

      expect(await issueLoginCode('sari@example.test', NOW, SECRET)).toEqual({ status: 'too-soon' });
      expect(LOGIN_CODE_SLOW_COOLDOWN_MS).toBeLessThan(LOGIN_CODE_TTL_MS);
    });

    it('removes the code again when the mail did not leave', async () => {
      send.mockResolvedValue(false);

      expect(await issueLoginCode('sari@example.test', NOW, SECRET)).toEqual({ status: 'send-failed' });
      expect(await codes()).toEqual([]);
    });

    it('takes the account row lock before it reads the last code', async () => {
      const held = await real.pool.connect();
      try {
        await held.query('BEGIN');
        await held.query(`SELECT id FROM "User" WHERE id = 'user-1' FOR UPDATE`);
        const command = issueLoginCode('sari@example.test', NOW, SECRET);

        const [waiting] = await blockedStatements(real.pool, 1, command);
        expect(waiting).toMatch(/SELECT id FROM "User".*FOR UPDATE/);
        await held.query('ROLLBACK');
        expect(await command).toEqual({ status: 'sent' });
      } finally {
        held.release(true);
      }
    });
  });

  describe('verifyLoginCode', () => {
    /** A stored value to tell apart afterwards; nobody can sign in with it. */
    const storedHash = (label: string) => `hash:${label}`;

    it('signs in with the right code, spends it, and marks the address verified', async () => {
      await db.update(userTable).set({ passwordHash: storedHash('stranger') }).where(eq(userTable.id, 'user-1'));
      await seedCode('code-1', '123456');
      await seedCode('code-2', '222222');

      const user = await verifyLoginCode('sari@example.test', '123456', NOW, SECRET);

      expect(user).toEqual({ id: 'user-1', email: 'sari@example.test', name: 'Sari', image: null });
      expect((await code('code-1')).usedAt).toEqual(NOW);
      expect((await code('code-2')).usedAt).toEqual(NOW);
      const stored = await account();
      expect(stored.emailVerifiedAt).toEqual(NOW);
      expect(stored.passwordHash).toBeNull();
    });

    it('leaves the password and the confirmation time of an already verified account', async () => {
      const earlier = at(-1000);
      await updateWithContact(db, 'user', eq(userTable.id, 'user-1'), { emailVerifiedAt: earlier, passwordHash: storedHash('kept') });
      await seedCode('code-1', '123456');

      expect(await verifyLoginCode('sari@example.test', '123456', NOW, SECRET)).not.toBeNull();

      expect(await account()).toMatchObject({ emailVerifiedAt: earlier, passwordHash: storedHash('kept') });
    });

    it('accepts the code with surrounding spaces', async () => {
      await seedCode('code-1', '123456');

      expect(await verifyLoginCode('sari@example.test', ' 123 456 ', NOW, SECRET)).not.toBeNull();
    });

    it('claims an attempt on every code that may still be used before comparing, and refuses a wrong one', async () => {
      await seedCode('live', '123456');
      await seedCode('live-2', '222222');
      await seedCode('expired', '123456', { expiresAt: NOW });
      await seedCode('spent', '123456', { usedAt: at(-1) });
      await seedCode('used-up', '123456', { attempts: LOGIN_CODE_MAX_ATTEMPTS });
      await seedCode('old-address', '123456', { emailHmac: 'an-older-address' });

      expect(await verifyLoginCode('sari@example.test', '654321', NOW, SECRET)).toBeNull();

      expect(Object.fromEntries((await codes()).map((c) => [c.id, c.attempts]))).toEqual({
        live: 1,
        'live-2': 1,
        expired: 0,
        spent: 0,
        'used-up': LOGIN_CODE_MAX_ATTEMPTS,
        'old-address': 0,
      });
      expect((await code('live')).usedAt).toBeNull();
      expect((await account()).emailVerifiedAt).toBeNull();
    });

    it.each([
      ['expired', { expiresAt: NOW }],
      ['spent', { usedAt: at(-1) }],
      ['used up', { attempts: LOGIN_CODE_MAX_ATTEMPTS }],
      ['mailed to an address since changed', { emailHmac: 'an-older-address' }],
    ])('refuses the right code when it is %s', async (_label, overrides) => {
      await seedCode('code-1', '123456', overrides);

      expect(await verifyLoginCode('sari@example.test', '123456', NOW, SECRET)).toBeNull();
    });

    it('takes the last attempt, and no more', async () => {
      await seedCode('code-1', '123456', { attempts: LOGIN_CODE_MAX_ATTEMPTS - 1 });

      expect(await verifyLoginCode('sari@example.test', '123456', NOW, SECRET)).not.toBeNull();
    });

    it('does not lose a wrong guess made in parallel', async () => {
      await seedCode('code-1', '123456');

      await Promise.all(Array.from({ length: 6 }, () => verifyLoginCode('sari@example.test', '654321', NOW, SECRET)));

      expect((await code('code-1')).attempts).toBe(6);
    });

    it('signs in one of two concurrent right codes', async () => {
      await seedCode('code-1', '123456');

      const results = await Promise.all([1, 2].map(() => verifyLoginCode('sari@example.test', '123456', NOW, SECRET)));

      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it('tells the operator when the guesses on an account run out, without the address', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await seedCode('code-1', '123456', { attempts: LOGIN_CODE_MAX_ATTEMPTS - 1 });

      expect(await verifyLoginCode('sari@example.test', '654321', NOW, SECRET)).toBeNull();
      expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'login_code_guesses_exhausted', userId: 'user-1' }));
      warn.mockRestore();
    });

    it('refuses when a concurrent request spent the code first, and marks nothing', async () => {
      await seedCode('code-1', '123456');
      // The second transaction is the one that spends.
      between(2, () => db.update(loginCode).set({ usedAt: at(-1) }).where(eq(loginCode.id, 'code-1')));

      expect(await verifyLoginCode('sari@example.test', '123456', NOW, SECRET)).toBeNull();
      expect((await account()).emailVerifiedAt).toBeNull();
      expect((await code('code-1')).usedAt).toEqual(at(-1));
    });

    it('does not mark an address verified that changed between the guess and the spend', async () => {
      await seedCode('code-1', '123456');
      between(2, () => updateWithContact(db, 'user', eq(userTable.id, 'user-1'), { email: 'baru@example.test' }));

      await verifyLoginCode('sari@example.test', '123456', NOW, SECRET);

      expect((await account()).emailVerifiedAt).toBeNull();
    });

    it('takes the account row lock before it counts the guess', async () => {
      await seedCode('code-1', '123456');
      const held = await real.pool.connect();
      try {
        await held.query('BEGIN');
        await held.query(`SELECT id FROM "User" WHERE id = 'user-1' FOR UPDATE`);
        const command = verifyLoginCode('sari@example.test', '654321', NOW, SECRET);

        const [waiting] = await blockedStatements(real.pool, 1, command);
        expect(waiting).toMatch(/SELECT id FROM "User".*FOR UPDATE/);
        expect((await code('code-1')).attempts).toBe(0);
        await held.query('ROLLBACK');
        expect(await command).toBeNull();
        expect((await code('code-1')).attempts).toBe(1);
      } finally {
        held.release(true);
      }
    });

    it('compares expiry in UTC whatever the process time zone', async () => {
      const zone = process.env.TZ;
      process.env.TZ = 'Asia/Jakarta';
      try {
        await seedCode('code-1', '123456', { expiresAt: at(1000) });
        expect(await verifyLoginCode('sari@example.test', '123456', NOW, SECRET)).not.toBeNull();
        const { rows } = await real.pool.query(`SELECT "usedAt"::text AS used FROM "LoginCode" WHERE id = 'code-1'`);
        expect(rows[0].used).toBe('2026-11-02 10:00:00');
      } finally {
        process.env.TZ = zone;
      }
    });

    it('refuses malformed input without touching the database', async () => {
      expect(await verifyLoginCode('sari@example.test', '12345', NOW, SECRET)).toBeNull();
      expect(await verifyLoginCode('sari@example.test', 'abcdef', NOW, SECRET)).toBeNull();
      expect(statements).toEqual([]);
    });

    it('refuses an address with no account or no live code', async () => {
      expect(await verifyLoginCode('nobody@example.test', '123456', NOW, SECRET)).toBeNull();
      expect(await verifyLoginCode('sari@example.test', '123456', NOW, SECRET)).toBeNull();
    });
  });
});
