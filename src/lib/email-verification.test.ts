import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, type Mock } from 'vitest';
import { createHash } from 'node:crypto';

/**
 * An account proves it owns its address by opening a link sent to it
 * (prd-compliance 23). The link is the only proof: the request is for the
 * signed-in account's OWN address (so it cannot be pointed at someone else's
 * inbox or used to ask whether an address has history), the token is stored
 * hashed, one-use and short-lived, and it confirms the address it was issued
 * for and no later one.
 */

// Against a real Postgres: what protects a confirmation is which rows each
// statement touches, and that both writes roll back together.
const holder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/db', () => ({
  get db() {
    return holder.db;
  },
}));
vi.mock('@/lib/mail', () => ({ sendReportingFailure: vi.fn() }));
vi.mock('@/lib/guest-donation-claim', () => ({ claimGuestDonations: vi.fn() }));

import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Database } from '@/db';
import { insertWithContact, updateWithContact } from '@/db/contact-writes';
import * as relations from '@/db/relations';
import * as schema from '@/db/schema';
import { emailVerificationToken, user as userTable } from '@/db/schema';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';
import { confirmEmailVerification, requestEmailVerification } from './email-verification';
import { sendReportingFailure } from '@/lib/mail';
import { claimGuestDonations } from '@/lib/guest-donation-claim';

const send = sendReportingFailure as unknown as Mock;
const claim = claimGuestDonations as unknown as Mock;

const NOW = new Date('2026-10-02T10:00:00Z');

describe.skipIf(!TEST_DATABASE_URL)('email confirmation -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[email verification] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let real: RealDrizzleDb;
  let db: Database;
  const statements: string[] = [];

  beforeAll(async () => {
    useFieldKeys();
    real = await createRealDrizzleDb('email_verification_unit');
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
    send.mockResolvedValue(true);
    claim.mockResolvedValue({ claimed: 0 });
    await db.execute(sql`TRUNCATE "User" CASCADE`);
    await insertWithContact(db, 'user', { id: 'user-1', name: 'Sari', email: 'sari@example.test' });
    statements.length = 0;
  });

  const account = async () => (await db.select().from(userTable).where(eq(userTable.id, 'user-1')))[0]!;
  const tokens = () => db.select().from(emailVerificationToken);

  describe('requestEmailVerification', () => {
    it('emails the account its own address a link whose token is stored only as a hash', async () => {
      expect(await requestEmailVerification('user-1', NOW)).toEqual({ status: 'sent' });

      const message = send.mock.calls[0][0] as { to: string; text: string };
      expect(message.to).toBe('sari@example.test');
      const token = /token=([\w-]+)/.exec(message.text)![1]!;
      const [stored] = await tokens();
      expect(stored!.tokenHash).toBe(createHash('sha256').update(token).digest('hex'));
      expect(JSON.stringify(stored)).not.toContain(token);
      expect(stored!.userId).toBe('user-1');
      expect(stored!.emailHmac).toBe((await account()).emailHmac);
      expect(stored!.expiresAt).toEqual(new Date('2026-10-03T10:00:00Z'));
    });

    it('sends nothing to an account that is already verified, nor to one that is gone', async () => {
      await updateWithContact(db, 'user', eq(userTable.id, 'user-1'), { emailVerifiedAt: NOW });

      expect(await requestEmailVerification('user-1', NOW)).toEqual({ status: 'already-verified' });
      expect(await requestEmailVerification('nobody', NOW)).toEqual({ status: 'not-found' });
      expect(send).not.toHaveBeenCalled();
      expect(await tokens()).toEqual([]);
    });

    it('refuses a second link inside the cooldown, so the inbox cannot be hammered', async () => {
      await db.insert(emailVerificationToken).values({
        userId: 'user-1',
        tokenHash: 'earlier',
        emailHmac: (await account()).emailHmac,
        createdAt: new Date('2026-10-02T09:59:30Z'),
        expiresAt: NOW,
      });

      expect(await requestEmailVerification('user-1', NOW)).toEqual({ status: 'too-soon' });
      expect(send).not.toHaveBeenCalled();
      expect(await tokens()).toHaveLength(1);
    });

    it('does not burn the cooldown when the mail is not delivered', async () => {
      send.mockResolvedValue(false);

      expect(await requestEmailVerification('user-1', NOW)).toEqual({ status: 'send-failed' });
      expect(await tokens()).toEqual([]);
    });
  });

  describe('confirmEmailVerification', () => {
    const rawToken = 'T'.repeat(43);
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');

    async function seedToken(overrides: Partial<typeof emailVerificationToken.$inferInsert> = {}) {
      await db.insert(emailVerificationToken).values({
        id: 'tok-row',
        userId: 'user-1',
        tokenHash,
        emailHmac: (await account()).emailHmac,
        expiresAt: new Date('2026-10-03T10:00:00Z'),
        ...overrides,
      });
    }

    it('spends the token and marks the address verified in one transaction, then claims the guest history', async () => {
      await seedToken();
      claim.mockResolvedValue({ claimed: 3 });

      expect(await confirmEmailVerification(rawToken, NOW)).toEqual({ ok: true, claimed: 3 });

      expect((await tokens())[0]!.usedAt).toEqual(NOW);
      expect((await account()).emailVerifiedAt).toEqual(NOW);
      expect(claim).toHaveBeenCalledWith('user-1');
    });

    it.each([
      ['unknown', { tokenHash: 'another' }],
      ['already used', { usedAt: new Date('2026-10-02T09:00:00Z') }],
      ['expired', { expiresAt: new Date('2026-10-02T09:59:59Z') }],
      ['expiring this very instant', { expiresAt: NOW }],
    ])('refuses a %s token and changes nothing', async (_label, overrides) => {
      await seedToken(overrides);
      const before = await tokens();

      expect(await confirmEmailVerification(rawToken, NOW)).toEqual({ ok: false });
      expect(await tokens()).toEqual(before);
      expect((await account()).emailVerifiedAt).toBeNull();
      expect(claim).not.toHaveBeenCalled();
    });

    it('refuses when the address changed since issue: the user write matches no row, so the spend rolls back', async () => {
      await seedToken({ emailHmac: 'hmac-of-an-older-address' });

      expect(await confirmEmailVerification(rawToken, NOW)).toEqual({ ok: false });
      expect((await tokens())[0]!.usedAt).toBeNull();
      expect((await account()).emailVerifiedAt).toBeNull();
      expect(claim).not.toHaveBeenCalled();
    });

    it('loses the race cleanly when the token was spent between read and write, and never touches the user', async () => {
      await seedToken();
      holder.db = new Proxy(db, {
        get(target, key, receiver) {
          if (key !== 'transaction') return Reflect.get(target, key, receiver);
          return async (run: Parameters<Database['transaction']>[0]) => {
            await db.update(emailVerificationToken).set({ usedAt: new Date('2026-10-02T09:59:00Z') });
            return target.transaction(run);
          };
        },
      });
      try {
        expect(await confirmEmailVerification(rawToken, NOW)).toEqual({ ok: false });
      } finally {
        holder.db = db;
      }
      expect((await account()).emailVerifiedAt).toBeNull();
      expect(claim).not.toHaveBeenCalled();
    });

    it('lets an unexpected failure through instead of reporting it as a bad token, and claims nothing', async () => {
      await seedToken();
      await db.execute(sql`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'connection lost'; END $$`);
      await db.execute(sql`CREATE TRIGGER refuse_user BEFORE UPDATE ON "User" FOR EACH ROW EXECUTE FUNCTION refuse()`);
      try {
        const failure = await confirmEmailVerification(rawToken, NOW).catch((error: unknown) => error);
        expect((failure as { cause?: Error }).cause?.message).toContain('connection lost');
      } finally {
        await db.execute(sql`DROP TRIGGER refuse_user ON "User"`);
        await db.execute(sql`DROP FUNCTION refuse`);
      }
      expect((await tokens())[0]!.usedAt).toBeNull();
      expect(claim).not.toHaveBeenCalled();
    });

    it.each(['', 'short', 'T'.repeat(42), 'T'.repeat(44), `${'T'.repeat(42)}!`])(
      'refuses the malformed token %j without touching the database',
      async (bad) => {
        expect(await confirmEmailVerification(bad, NOW)).toEqual({ ok: false });
        expect(statements).toEqual([]);
      },
    );
  });
});
