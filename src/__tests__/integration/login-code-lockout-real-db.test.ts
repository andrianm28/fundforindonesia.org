// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';

/**
 * The mailed code is the only way in for an Admin or Verifier (ADR 0026), so a
 * stranger who knows their address must not be able to keep them out by asking
 * for codes or guessing at them. Against a REAL Postgres, because the limits
 * hold through conditional updates and a row lock. Same setup as
 * public-prayer-rule-real-db.test.ts.
 */

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const MIGRATIONS_DIR = 'prisma/migrations';

function databaseUrlFor(database: string): string {
  const [base] = DATABASE_URL!.split('?');
  return `${base.substring(0, base.lastIndexOf('/') + 1)}${database}`;
}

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

describe.skipIf(!DATABASE_URL)('a stranger cannot lock an account out of its mailed codes -- against real Postgres', () => {
  if (!DATABASE_URL) {
    console.warn('[login code lockout] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  const databaseName = `login_code_lockout_${process.pid}`;
  let prisma: PrismaClient;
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
    const admin = new Client({ connectionString: DATABASE_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    await admin.end();

    const migrator = new Client({ connectionString: databaseUrlFor(databaseName) });
    await migrator.connect();
    for (const migration of readdirSync(MIGRATIONS_DIR).filter((name) => /^\d/.test(name)).sort()) {
      await migrator.query(readFileSync(join(MIGRATIONS_DIR, migration, 'migration.sql'), 'utf8'));
    }
    await migrator.end();

    vi.stubEnv('DATABASE_URL', databaseUrlFor(databaseName));
    const { PrismaClient: Prisma } = await import('@/generated/prisma/client');
    prisma = new Prisma({ adapter: new PrismaPg({ connectionString: databaseUrlFor(databaseName) }) });
    lib = await import('@/lib/login-code');
    const { sealUserEmail } = await import('@/lib/contact-fields');
    await prisma.user.create({ data: { id: 'admin-1', name: 'Dewi', ...sealUserEmail(EMAIL) } });
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await (await import('@/lib/prisma')).prisma.$disconnect();
    vi.unstubAllEnvs();
    const admin = new Client({ connectionString: DATABASE_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(async () => {
    mailed.length = 0;
    await prisma.loginCode.deleteMany();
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
    await prisma.loginCode.updateMany({ data: { emailHmac: 'an-older-address' } });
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
    const rows = await prisma.loginCode.findMany({ select: { attempts: true } });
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
      const live = await prisma.loginCode.count({ where: { usedAt: null, expiresAt: { gt: at(second) } } });
      expect(live).toBeGreaterThan(0);
    }

    expect(mailed.length).toBeLessThanOrEqual(16);
    expect(await signIn(mailed.at(-1)!, 3600)).toMatchObject({ id: 'admin-1' });
  });
});
