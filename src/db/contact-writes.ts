import { and, eq, or, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { Database } from "./index";
import { bankAccount, donation, partnershipInquiry, user } from "./schema";
import { loadKeys, protectContactWrite, type ContactModel } from "@/lib/contact-write-seal";

/**
 * The Drizzle repository for the four tables that hold a contact detail
 * (ADR 0012, drizzle-migration 02): User, BankAccount, Donation and
 * PartnershipInquiry.
 *
 * Prisma had a client hook (src/lib/field-protection.ts) that sealed whatever
 * plaintext a write carried. Drizzle has no such hook, so this module is the
 * boundary instead: a caller hands it the plaintext (`email`, `phone`,
 * `accountNumber`, `guestEmail`, `guestPhone`, `contactEmail`,
 * `contactPhone`) and it writes only the sealed columns, through the same
 * seal the Prisma hook uses (src/lib/contact-write-seal.ts). The sealed
 * columns themselves cannot be passed in: the input types leave them out, so
 * a caller cannot hand-roll a ciphertext under the wrong AAD either.
 *
 * Writes that go around this module are refused by
 * src/db/contact-writes.test.ts, which scans for `.insert(user)` and friends
 * anywhere else in src/.
 *
 * `exec` is the database or a transaction, so a write can join the caller's
 * transaction exactly as a Prisma `tx.user.create` did.
 */

const TABLES = { user, bankAccount, donation, partnershipInquiry } as const;
type Tables = typeof TABLES;

/** The plaintext each table accepts in place of its sealed columns. */
type Plaintext = {
  user: { email?: string; phone?: string | null };
  bankAccount: { accountNumber?: string };
  donation: { guestEmail?: string | null; guestPhone?: string | null };
  partnershipInquiry: { contactEmail?: string; contactPhone?: string | null };
};

/** The sealed columns, which only the seal may write. */
type SealedColumns = {
  user: "emailHmac" | "emailHmacKeyId" | "emailCiphertext" | "emailKeyId" | "phoneCiphertext" | "phoneKeyId";
  bankAccount: "accountNumberCiphertext" | "accountNumberKeyId";
  donation:
    | "guestEmailHmac"
    | "guestEmailHmacKeyId"
    | "guestEmailCiphertext"
    | "guestEmailKeyId"
    | "guestPhoneCiphertext"
    | "guestPhoneKeyId";
  partnershipInquiry:
    | "contactEmailHmac"
    | "contactEmailHmacKeyId"
    | "contactEmailCiphertext"
    | "contactEmailKeyId"
    | "contactPhoneCiphertext"
    | "contactPhoneKeyId";
};

export type ContactInsert<M extends ContactModel> = Omit<Tables[M]["$inferInsert"], SealedColumns[M]> & Plaintext[M];
export type ContactUpdate<M extends ContactModel> = Partial<ContactInsert<M>>;
export type ContactRow<M extends ContactModel> = Tables[M]["$inferSelect"];

/** The database or a transaction on it. */
export type Executor = Pick<Database, "insert" | "update">;

function seal<M extends ContactModel>(model: M, values: object): Record<string, unknown> {
  return protectContactWrite(loadKeys(), model, values as Record<string, unknown>);
}

/** Insert one row, sealing its contact details, and return the stored row. */
export async function insertWithContact<M extends ContactModel>(
  exec: Executor,
  model: M,
  values: ContactInsert<M>,
): Promise<ContactRow<M>> {
  const table = TABLES[model];
  const rows = (await exec
    .insert(table)
    .values(seal(model, values) as never)
    .returning()) as ContactRow<M>[];
  return rows[0]!;
}

/**
 * updateWithContact for a caller that only wants some columns back, so a write
 * does not pull a password hash or a ciphertext into memory for nothing.
 */
export async function updateWithContactReturning<M extends ContactModel, F extends Record<string, PgColumn>>(
  exec: Executor,
  model: M,
  where: SQL | undefined,
  values: ContactUpdate<M>,
  returning: F,
): Promise<{ [K in keyof F]: F[K]["_"]["notNull"] extends true ? F[K]["_"]["data"] : F[K]["_"]["data"] | null }[]> {
  if (!where) throw new Error(`updateWithContact(${model}) needs a where clause`);
  const table = TABLES[model];
  return (await exec
    .update(table)
    .set(seal(model, values) as never)
    .where(where)
    .returning(returning)) as never;
}

/** Update the rows `where` selects, sealing any contact detail, and return them. */
export async function updateWithContact<M extends ContactModel>(
  exec: Executor,
  model: M,
  where: SQL | undefined,
  values: ContactUpdate<M>,
): Promise<ContactRow<M>[]> {
  if (!where) throw new Error(`updateWithContact(${model}) needs a where clause`);
  const table = TABLES[model];
  return (await exec
    .update(table)
    .set(seal(model, values) as never)
    .where(where)
    .returning()) as unknown as ContactRow<M>[];
}

/**
 * A `lookup*` filter from src/lib/contact-fields.ts (`{ OR: [{ hmac, keyId }] }`,
 * one branch per HMAC key still in rotation) as a Drizzle condition on the
 * model's table. The HMAC is the only way to find a row by an address: no scan
 * over decrypted values, which is what the scheme exists to prevent.
 */
export function whereLookup(model: ContactModel, filter: { OR: Record<string, unknown>[] }): SQL {
  const table = TABLES[model] as unknown as Record<string, Parameters<typeof eq>[0]>;
  const branches = filter.OR.map((branch) =>
    and(...Object.entries(branch).map(([column, value]) => eq(table[column]!, value))),
  );
  const condition = or(...branches);
  if (!condition) throw new Error(`whereLookup(${model}) was given no lookup branch`);
  return condition;
}
