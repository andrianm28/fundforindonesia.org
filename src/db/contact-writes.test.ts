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
  sealUserEmail,
} from '@/lib/contact-fields';
import { loadKeys, protectContactWrite, type ContactModel } from '@/lib/contact-write-seal';
import type { Database } from './index';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';

/**
 * The Drizzle repository for contact details (ADR 0012, drizzle-migration 02).
 * Drizzle has no client hook, so the repository is the boundary, and the last block here keeps every Drizzle write to the four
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

  it('treats an explicit undefined as not written, not as a sealed null', async () => {
    const { exec, written } = recordingExecutor();

    await insertWithContact(exec, 'user', { name: 'Andi', email: 'andi@email.com', phone: undefined });

    const row = written[0]!;
    expect('phone' in row).toBe(false);
    expect('phoneCiphertext' in row).toBe(false);
    expect(row.emailCiphertext).toBeTruthy();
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

describe('what the seal does with a row', () => {
  const seal = (model: ContactModel, data: Record<string, unknown>) => protectContactWrite(loadKeys(), model, data);

  it('drops a Donor account email and phone, and writes what the call-site seal writes', () => {
    const data = seal('user', { name: 'Andi', email: 'Andi@Email.com', phone: '0812' });
    const sealed = sealUserEmail('Andi@Email.com');

    expect(Object.keys(data).sort()).toEqual(
      ['emailCiphertext', 'emailHmac', 'emailHmacKeyId', 'emailKeyId', 'name', 'phoneCiphertext', 'phoneKeyId'],
    );
    expect([data.emailHmac, data.emailHmacKeyId, data.emailKeyId]).toEqual([sealed.emailHmac, sealed.emailHmacKeyId, sealed.emailKeyId]);
    expect(readUserEmail(data as { emailCiphertext: string; emailKeyId: string })).toBe('Andi@Email.com');
  });

  it('seals a Bank Account number and leaves the holder name readable', () => {
    const data = seal('bankAccount', { accountNumber: '1234567890', accountName: 'Andi' });

    expect(Object.keys(data).filter((name) => name.startsWith('account')).sort()).toEqual(
      ['accountName', 'accountNumberCiphertext', 'accountNumberKeyId'],
    );
    expect(data.accountName).toBe('Andi');
    expect(readBankAccountNumber(data as { accountNumberCiphertext: string; accountNumberKeyId: string })).toBe('1234567890');
  });

  it('clears the sealed columns when the detail is cleared, and leaves other writes alone', () => {
    expect(seal('user', { phone: null })).toEqual({ phoneCiphertext: null, phoneKeyId: null });
    expect(seal('user', { name: 'Andi' })).toEqual({ name: 'Andi' });
  });
});

/**
 * The boundary: in src/, a Drizzle `.insert(...)`/`.update(...)` on one of the
 * four tables happens only in src/db/contact-writes.ts. Without this, a later
 * ticket could write `db.insert(user).values({ ... })` with a hand-rolled
 * ciphertext, or with none, and nothing would notice.
 */
describe('Drizzle writes to the contact tables', () => {
  const TABLES = new Set(['user', 'bankAccount', 'donation', 'partnershipInquiry']);
  const ALLOWED = new Set(['src/db/contact-writes.ts']);

  /**
   * The local names a file gives the four tables: a named import from the
   * schema module (aliased or not), or a `const x = user` re-binding of one.
   */
  function tableNames(source: string): Set<string> {
    const names = new Set<string>();
    for (const match of source.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"](?:@\/db\/schema|\.\.?\/(?:[\w./]*\/)?schema)['"]/g)) {
      for (const spec of match[1]!.split(',')) {
        const [imported, local] = spec.trim().split(/\s+as\s+/);
        if (imported && TABLES.has(imported)) names.add((local ?? imported).trim());
      }
    }
    let grew = true;
    while (grew) {
      grew = false;
      for (const match of source.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*(\w+)\s*[;\n]/g)) {
        if (names.has(match[2]!) && !names.has(match[1]!)) {
          names.add(match[1]!);
          grew = true;
        }
      }
    }
    return names;
  }

  /** Every `.insert(x)` / `.update(x)` whose argument is one of the four tables. */
  function contactWrites(source: string): string[] {
    const names = tableNames(source);
    const writes = source.matchAll(
      /\.(?:insert|update)\(\s*(?:(\w+)|\w+\.(\w+)|\w+\[\s*['"](\w+)['"]\s*\])\s*(?:as\s+[^),]+)?,?\s*\)/g,
    );
    return [...writes]
      .filter(([, bare, member, indexed]) =>
        bare ? names.has(bare) : TABLES.has((member ?? indexed)!),
      )
      .map((match) => match[0]);
  }

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) return entry === 'generated' ? [] : sourceFiles(full);
      return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [full] : [];
    });
  }

  it('go only through the repository', () => {
    const offenders = ['src', 'scripts', 'prisma']
      .filter((dir) => {
        try {
          return statSync(dir).isDirectory();
        } catch {
          return false;
        }
      })
      .flatMap(sourceFiles)
      .filter((file) => !ALLOWED.has(file))
      .flatMap((file) => contactWrites(readFileSync(file, 'utf8')).map((write) => `${file}: ${write}`));

    expect(offenders).toEqual([]);
  });

  // The guard is checked against the shapes a call site would take, so it
  // cannot pass only because it matches nothing (spec rule 5).
  it.each([
    ['a plain import', `import { user } from '@/db/schema';\ntx.insert(user)`],
    ['an aliased import', `import { bankAccount as ba } from '@/db/schema';\ndb.update(ba)`],
    ['a re-binding', `import { donation } from '../db/schema';\nconst t = donation;\ndb.insert(t)`],
    ['a schema namespace', `db.update(schema.partnershipInquiry)`],
    ['an index into the schema', `db.insert(schema['user'])`],
    ['a cast and a trailing comma', `import { user } from '@/db/schema';\ndb.insert( user as never, )`],
  ])('catches %s', (_label, source) => {
    expect(contactWrites(source)).toHaveLength(1);
  });

  it('leaves other tables, and a local named like a table but not imported from the schema, alone', () => {
    expect(contactWrites(`import { userAssignment } from '@/db/schema';\ndb.insert(userAssignment)`)).toEqual([]);
    expect(contactWrites(`const user = buildRow();\ncache.update(user)`)).toEqual([]);
  });
});
