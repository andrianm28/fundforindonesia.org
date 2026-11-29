// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bankAccount, user } from './schema';
import { insertWithContact, updateWithContact, whereLookup, type Executor } from './contact-writes';
import {
  lookupUserEmail,
  readBankAccountNumber,
  readDonationGuestEmail,
  readInquiryContactPhone,
  readUserEmail,
  readUserPhone,
} from '@/lib/contact-fields';
import type { Database } from './index';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';

/**
 * The Drizzle repository for contact details (ADR 0012, drizzle-migration 02).
 * Prisma sealed in a client hook; Drizzle has none, so the repository is the
 * boundary, and the last block here keeps every Drizzle write to the four
 * tables going through it.
 */

/** An executor that records what would be written, for the tables whose parents are heavy to seed. */
function recordingExecutor() {
  const written: Record<string, unknown>[] = [];
  const chain = {
    values(values: Record<string, unknown>) {
      written.push(values);
      return { returning: async () => [values] };
    },
  };
  return { exec: { insert: () => chain } as unknown as Executor, written };
}

describe('the seal on a write', () => {
  beforeAll(() => useFieldKeys());

  it('stores a Guest Donor contact only sealed, with the lookup HMAC beside it', async () => {
    const { exec, written } = recordingExecutor();

    await insertWithContact(exec, 'donation', {
      amount: 10_000,
      paymentMethod: 'qris',
      campaignId: 'c1',
      guestName: 'Siti',
      guestEmail: 'siti@email.com',
      guestPhone: null,
    });

    const row = written[0]!;
    expect('guestEmail' in row).toBe(false);
    expect('guestPhone' in row).toBe(false);
    expect(row.guestEmailHmac).toBeTruthy();
    expect(row.guestPhoneCiphertext).toBeNull();
    expect(row.guestName).toBe('Siti');
    expect(readDonationGuestEmail(row as never)).toBe('siti@email.com');
  });

  it('seals a partnership inquiry contact the same way', async () => {
    const { exec, written } = recordingExecutor();

    await insertWithContact(exec, 'partnershipInquiry', {
      programId: 'p1',
      companyName: 'PT Contoh',
      contactName: 'Budi',
      needs: 'CSR',
      contactEmail: 'budi@contoh.co.id',
      contactPhone: '0812000111',
    });

    const row = written[0]!;
    expect('contactEmail' in row).toBe(false);
    expect('contactPhone' in row).toBe(false);
    expect(readInquiryContactPhone(row as never)).toBe('0812000111');
  });

  it('refuses a contact detail when field encryption is not configured', async () => {
    const saved = process.env.FIELD_ENCRYPTION_KEY;
    delete process.env.FIELD_ENCRYPTION_KEY;
    try {
      const { exec } = recordingExecutor();
      await expect(
        insertWithContact(exec, 'user', { name: 'Andi', email: 'andi@email.com' }),
      ).rejects.toThrow(/field encryption is not configured/);
    } finally {
      process.env.FIELD_ENCRYPTION_KEY = saved;
    }
  });

  it('refuses an update with no where clause', async () => {
    const { exec } = recordingExecutor();
    await expect(updateWithContact(exec, 'user', undefined, { name: 'x' })).rejects.toThrow(/needs a where/);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('the repository -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[contact writes real db] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let real: RealDrizzleDb;
  let db: Database;

  beforeAll(async () => {
    useFieldKeys();
    real = await createRealDrizzleDb('contact_writes');
    db = real.db;
  }, 120_000);

  afterAll(async () => {
    await real?.drop();
  }, 60_000);

  it('creates a User with a cuid, timestamps, and only the sealed address', async () => {
    const created = await insertWithContact(db, 'user', { name: 'Andi', email: 'Andi@Email.com', phone: '0812' });

    expect(created.id).toMatch(/^c[0-9a-z]{24}$/);
    expect(created.updatedAt).toBeInstanceOf(Date);
    expect(readUserEmail(created)).toBe('Andi@Email.com');
    expect(readUserPhone(created)).toBe('0812');

    const [found] = await db.select().from(user).where(whereLookup('user', lookupUserEmail('andi@email.com')));
    expect(found?.id).toBe(created.id);
  });

  it('re-seals on update and moves updatedAt', async () => {
    const created = await insertWithContact(db, 'user', { name: 'Budi', email: 'budi@email.com' });
    await new Promise((resolve) => setTimeout(resolve, 5));

    const [updated] = await updateWithContact(db, 'user', eq(user.id, created.id), { email: 'budi@baru.id', phone: null });

    expect(readUserEmail(updated!)).toBe('budi@baru.id');
    expect(updated!.phoneCiphertext).toBeNull();
    expect(updated!.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
    expect(await db.select().from(user).where(whereLookup('user', lookupUserEmail('budi@email.com')))).toHaveLength(0);
  });

  it('stores a bank account number sealed, inside the caller transaction', async () => {
    const owner = await insertWithContact(db, 'user', { name: 'Citra', email: 'citra@email.com' });

    await expect(
      db.transaction(async (tx) => {
        await insertWithContact(tx, 'bankAccount', {
          ownerId: owner.id,
          bankCode: 'BCA',
          accountName: 'Citra',
          accountNumber: '1234567890',
        });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await db.select().from(bankAccount)).toHaveLength(0);

    const stored = await insertWithContact(db, 'bankAccount', {
      ownerId: owner.id,
      bankCode: 'BCA',
      accountName: 'Citra',
      accountNumber: '1234567890',
    });
    expect(stored.accountNumberCiphertext).not.toContain('1234567890');
    expect(readBankAccountNumber(stored)).toBe('1234567890');
  });
});

/**
 * The boundary: in src/, a Drizzle `.insert(...)`/`.update(...)` on one of the
 * four tables happens only in src/db/contact-writes.ts. Without this, a later
 * ticket could write `db.insert(user).values({ ... })` with a hand-rolled
 * ciphertext, or with none, and nothing would notice.
 */
describe('Drizzle writes to the contact tables', () => {
  const TABLES = ['user', 'bankAccount', 'donation', 'partnershipInquiry'];
  const WRITE = new RegExp(String.raw`\.(insert|update)\(\s*(?:schema\.)?(${TABLES.join('|')})\s*\)`, 'g');
  const ALLOWED = new Set(['src/db/contact-writes.ts']);

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) return entry === 'generated' ? [] : sourceFiles(full);
      return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [full] : [];
    });
  }

  it('go only through the repository', () => {
    const offenders = sourceFiles('src')
      .filter((file) => !ALLOWED.has(file))
      .flatMap((file) => [...readFileSync(file, 'utf8').matchAll(WRITE)].map((match) => `${file}: ${match[0]}`));

    expect(offenders).toEqual([]);
  });

  it('would catch one', () => {
    // The pattern is checked against the shapes a call site would take, so the
    // guard cannot pass only because it matches nothing (spec rule 5).
    for (const sample of ['tx.insert(user)', 'db.update(schema.bankAccount)', 'db.insert( donation )']) {
      expect(sample.match(WRITE), sample).not.toBeNull();
    }
    expect('db.insert(userAssignment)'.match(WRITE)).toBeNull();
  });
});
