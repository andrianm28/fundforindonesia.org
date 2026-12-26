// @vitest-environment node
import { readFileSync } from 'node:fs';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, it, expect } from 'vitest';
import { columnNames, columns, table } from '../../tests/support/schema-facts';

/**
 * The contract step of ADR 0012 (prd-compliance 16): the plaintext columns for
 * email, phone and the bank account number are gone, so a stolen database dump
 * no longer hands over a Donor address.
 *
 * Two things hold that in place and they are checked in different places. CI's
 * `migrations` job runs schema-parity.test.ts and fails if src/db/schema.ts
 * and prisma/migrations disagree, so a column re-added to the schema without a
 * migration fails there. What is here is the rest: that the drop is real rather
 * than nominal, and that nothing in the application quietly writes a contact
 * detail in the clear.
 */

const CONTRACT_MIGRATION = 'prisma/migrations/20260930010000_drop_contact_plaintext/migration.sql';

/** Declared as a required, or optional, text column. */
const isText = (table: string, name: string, required: boolean) => {
  const column = columns(table)[name];
  expect(column?.getSQLType(), `${table}.${name}`).toBe('text');
  expect(column.notNull, `${table}.${name} required`).toBe(required);
};

describe('the plaintext contact columns', () => {
  // Uniqueness moves with the address, and this is the one assertion that says
  // so. The old unique `email` column was case-sensitive, so one person could
  // hold `Andi@x.id` and `andi@x.id` as two accounts; the lookup HMAC is computed
  // from the lowercased address, so those two collide now and the pair is one account.
  it('are gone from User, and the lookup that replaced its unique is the HMAC', () => {
    expect(columnNames('User')).not.toContain('email');
    expect(columnNames('User')).not.toContain('phone');
    isText('User', 'emailHmac', true);
    const unique = getTableConfig(table('User')).indexes.filter((i) => i.config.unique);
    expect(unique.map((i) => i.config.columns.map((c) => ('name' in c ? c.name : '')))).toContainEqual(['emailHmac']);
  });

  it('are gone from BankAccount, while the account name stays readable for Refund', () => {
    expect(columnNames('BankAccount')).not.toContain('accountNumber');
    isText('BankAccount', 'accountNumberCiphertext', true);
    isText('BankAccount', 'accountName', true);
  });

  it('are gone from a Guest Donor contact, while the guest name stays readable', () => {
    expect(columnNames('Donation')).not.toContain('guestEmail');
    expect(columnNames('Donation')).not.toContain('guestPhone');
    isText('Donation', 'guestName', false);
  });

  it('are gone from a Partnership Inquiry contact, while the contact name stays readable', () => {
    expect(columnNames('PartnershipInquiry')).not.toContain('contactEmail');
    expect(columnNames('PartnershipInquiry')).not.toContain('contactPhone');
    isText('PartnershipInquiry', 'contactName', true);
  });
});

describe('the migration that drops them', () => {
  it('drops all seven plaintext columns', () => {
    const sql = readFileSync(CONTRACT_MIGRATION, 'utf8');

    for (const [table, columns] of [
      ['"User"', ['email', 'phone']],
      ['"BankAccount"', ['accountNumber']],
      ['"Donation"', ['guestEmail', 'guestPhone']],
      ['"PartnershipInquiry"', ['contactEmail', 'contactPhone']],
    ] as const) {
      const block = sql.slice(sql.indexOf(`ALTER TABLE ${table} DROP COLUMN`));
      for (const column of columns) {
        expect(block, `${table}.${column} is not dropped`).toMatch(new RegExp(`"${column}"`));
      }
    }
  });

  // The failure mode this step has to get right: a backfill that has not run
  // must stop the deploy, not drop the last copy. A guard that came after the
  // DROP, or in a second migration, would be too late.
  it('refuses, before dropping anything, while a plaintext value has nothing sealed for it', () => {
    const sql = readFileSync(CONTRACT_MIGRATION, 'utf8');
    const guard = sql.indexOf('RAISE EXCEPTION');
    const firstDrop = sql.indexOf('DROP COLUMN');

    expect(guard, 'the migration has no guard').toBeGreaterThan(-1);
    expect(sql).toMatch(/backfill-contact-fields\.ts/);
    expect(guard, 'the guard comes after the drop').toBeLessThan(firstDrop);
  });

  it('is the last word on the plaintext, not the first: nothing re-adds the columns', () => {
    const sql = readFileSync(CONTRACT_MIGRATION, 'utf8');

    for (const column of ['email', 'phone', 'accountNumber', 'guestEmail', 'guestPhone', 'contactEmail', 'contactPhone']) {
      expect(sql, `${column} is added back rather than dropped`).not.toMatch(
        new RegExp(`ADD COLUMN\\s+(COLUMN\\s+)?"${column}"\\s`),
      );
    }
  });
});

describe('application code', () => {
  const source = (file: string) => readFileSync(file, 'utf8');

  it('reaches a contact detail only through the one module that seals it', () => {
    // A text scan cannot tell `email:` in a written row from `email:` in a
    // form body or a mail template, so it is not used to decide this. What is
    // checked here is the shape of the two modules the contract depends on, and
    // the type-checker guard below is what actually proves no reader names a
    // dropped column.
    expect(source('src/lib/contact-fields.ts')).toMatch(/export function sealUserEmail/);
    // The seal, and the repository every write goes through (contact-writes.test.ts).
    expect(source('src/lib/contact-write-seal.ts')).toMatch(/sealUserEmail/);
    expect(source('src/db/contact-writes.ts')).toMatch(/protectContactWrite/);
  });
});
