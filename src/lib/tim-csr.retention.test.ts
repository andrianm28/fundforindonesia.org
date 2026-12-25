// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import type { Database } from '@/db';
import { insertWithContact } from '@/db/contact-writes';
import * as relations from '@/db/relations';
import * as schema from '@/db/schema';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';
import { anonymiseExpiredCompanies } from './tim-csr';

/**
 * Retention of Partnership Inquiry contact data (decision 2026-10-04 (d),
 * pks-pemenuhan/17 review): when an Inquiry's person is anonymised its
 * proposal PDF goes too (the bytes; the Document row stays, "documents are
 * never deleted"), and an Inquiry filed on the public form, which belongs to
 * no company, follows the same two-year period from the day it was filed.
 *
 * Against a real Postgres (drizzle-migration 04): the statements run through
 * Drizzle, and every one of them is recorded.
 */

const NOW = new Date('2026-11-09T00:00:00Z');
const OLD = new Date('2020-01-01T00:00:00Z');
const RECENT = new Date('2026-06-01T00:00:00Z');
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x31]);

type Inquiry = { id: string; companyId: string | null; createdAt: Date; contactAnonymisedAt: Date | null };
type Doc = { id: string; partnershipInquiryId: string | null; storagePath: string };

const PATH_A = `aa/${'a'.repeat(64)}`;
const PATH_B = `bb/${'b'.repeat(64)}`;
const PATH_C = `cc/${'c'.repeat(64)}`;
const PATH_D = `dd/${'d'.repeat(64)}`;

let real: RealDrizzleDb;
let db: Database;
const statements: string[] = [];

beforeAll(async () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[tim csr retention] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
    return;
  }
  useFieldKeys();
  real = await createRealDrizzleDb('csr_retention');
  db = drizzle({
    client: real.pool,
    schema: { ...schema, ...relations },
    logger: { logQuery: (query) => statements.push(query) },
  }) as Database;
  // The database refuses such a path itself; dropped so that a row CAN name one
  // and the module's own refusal is what is tested.
  await real.pool.query(`ALTER TABLE "Document" DROP CONSTRAINT IF EXISTS "Document_storagePath_relative"`);
}, 120_000);

afterAll(async () => {
  await real?.drop();
});

async function makeDb(seed: {
  companies: Array<{ id: string; createdAt: Date; anonymisedAt: Date | null }>;
  inquiries: Inquiry[];
  documents: Doc[];
}) {
  await db.execute(sql`TRUNCATE "Company", "Program", "PartnershipInquiry", "Document", "User" CASCADE`);
  statements.length = 0;
  await db.insert(schema.program).values({
    id: 'program',
    slug: 'program',
    title: 'Program',
    sector: 'HEALTH',
    problem: 'Masalah',
    beneficiaries: '200 anak',
    location: 'Kupang',
    activities: 'Klinik',
    budget: 1,
    timeline: '2027',
  });
  for (const c of seed.companies) {
    await db.insert(schema.company).values({ ...c, name: c.id, emailDomain: `${c.id}.co.id` });
  }
  for (const inquiry of seed.inquiries) {
    await insertWithContact(db, 'partnershipInquiry', {
      ...inquiry,
      programId: 'program',
      companyName: 'PT',
      contactName: 'Orang',
      needs: 'n',
      contactEmail: `${inquiry.id}@example.org`,
    });
  }
  for (const d of seed.documents) {
    await db.insert(schema.document).values({
      ...d,
      label: 'Proposal',
      contentType: 'application/pdf',
      sizeBytes: PDF.length,
    });
  }
  statements.length = 0;
  return {
    async documentCount() {
      return (await db.select().from(schema.document)).length;
    },
    /** The Inquiries this run stamped: anonymised, at the run's own time. */
    async anonymisedAt(now: Date) {
      const rows = await db.select().from(schema.partnershipInquiry);
      return rows.filter((r) => r.contactAnonymisedAt?.getTime() === now.getTime()).map((r) => r.id);
    },
    async inquiry(id: string) {
      return (await db.select().from(schema.partnershipInquiry)).find((r) => r.id === id)!;
    },
  };
}

let root: string;
async function put(path: string) {
  const full = join(root, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, PDF);
}
async function exists(path: string) {
  return readFile(join(root, path)).then(
    () => true,
    () => false,
  );
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'retention-'));
  vi.stubEnv('PRIVATE_DOCUMENT_DIR', root);
  vi.stubEnv('NODE_ENV', 'test');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe.skipIf(!TEST_DATABASE_URL)('anonymiseExpiredCompanies: proposal documents', () => {
  it('erases the stored file of an expired company Inquiry, and nobody else files', async () => {
    await Promise.all([PATH_A, PATH_B].map(put));
    const state = await makeDb({
      companies: [
        { id: 'co-old', createdAt: OLD, anonymisedAt: null },
        { id: 'co-new', createdAt: RECENT, anonymisedAt: null },
      ],
      inquiries: [
        { id: 'inq-old', companyId: 'co-old', createdAt: OLD, contactAnonymisedAt: null },
        { id: 'inq-new', companyId: 'co-new', createdAt: RECENT, contactAnonymisedAt: null },
      ],
      documents: [
        { id: 'doc-old', partnershipInquiryId: 'inq-old', storagePath: PATH_A },
        { id: 'doc-new', partnershipInquiryId: 'inq-new', storagePath: PATH_B },
      ],
    });

    const result = await anonymiseExpiredCompanies(db, NOW);

    expect(result.anonymisedCount).toBe(1);
    expect(await exists(PATH_A)).toBe(false);
    expect(await exists(PATH_B)).toBe(true);
    // The Document row is never deleted.
    expect(await state.documentCount()).toBe(2);
    expect(await state.anonymisedAt(NOW)).toEqual(['inq-old']);
    // The raw wipe clears every contact column, and only a row not yet wiped.
    expect(await state.inquiry('inq-old')).toMatchObject({
      contactName: '[dianonimkan]',
      contactEmailHmac: 'anonymised:inq-old',
      contactEmailHmacKeyId: 'anonymised',
      contactEmailCiphertext: '',
      contactEmailKeyId: 'anonymised',
      contactPhoneCiphertext: null,
      contactPhoneKeyId: null,
      companyAddressCiphertext: null,
      companyAddressKeyId: null,
      companyNpwpCiphertext: null,
      companyNpwpKeyId: null,
    });
    const wipes = statements.filter((q) => q.includes('UPDATE "PartnershipInquiry"'));
    expect(wipes).toHaveLength(1);
    expect(wipes[0]).toContain('"contactAnonymisedAt" IS NULL');
    // The Company is locked before it is judged, and a lock may be waited on
    // as long as the transaction's Prisma timeout allowed.
    expect(statements.some((q) => q.includes('FROM "Company"') && q.includes('FOR UPDATE'))).toBe(true);
    expect(statements).toContain('set local lock_timeout = 30000');
  });

  it('is idempotent: a file already gone is not an error, and a second run changes nothing', async () => {
    await makeDb({
      companies: [{ id: 'co-old', createdAt: OLD, anonymisedAt: null }],
      inquiries: [{ id: 'inq-old', companyId: 'co-old', createdAt: OLD, contactAnonymisedAt: null }],
      documents: [{ id: 'doc-old', partnershipInquiryId: 'inq-old', storagePath: PATH_A }],
    });

    await expect(anonymiseExpiredCompanies(db, NOW)).resolves.toMatchObject({ anonymisedCount: 1 });
    await expect(anonymiseExpiredCompanies(db, NOW)).resolves.toMatchObject({ anonymisedCount: 0 });
  });

  it('never touches a path outside the store, even if a row names one', async () => {
    const outside = join(root, '..', 'retention-outside.txt');
    await writeFile(outside, 'keep');
    await makeDb({
      companies: [{ id: 'co-old', createdAt: OLD, anonymisedAt: null }],
      inquiries: [{ id: 'inq-old', companyId: 'co-old', createdAt: OLD, contactAnonymisedAt: null }],
      documents: [{ id: 'doc-old', partnershipInquiryId: 'inq-old', storagePath: '../retention-outside.txt' }],
    });

    await anonymiseExpiredCompanies(db, NOW);

    expect(await readFile(outside, 'utf8')).toBe('keep');
    await rm(outside, { force: true });
  });
});

describe.skipIf(!TEST_DATABASE_URL)('anonymiseExpiredCompanies: Inquiries from the public form (no company)', () => {
  it('anonymises one filed more than two years ago, with its proposal file, and keeps a recent one', async () => {
    await Promise.all([PATH_C, PATH_D].map(put));
    const state = await makeDb({
      companies: [],
      inquiries: [
        { id: 'pub-old', companyId: null, createdAt: OLD, contactAnonymisedAt: null },
        { id: 'pub-new', companyId: null, createdAt: RECENT, contactAnonymisedAt: null },
      ],
      documents: [
        { id: 'doc-c', partnershipInquiryId: 'pub-old', storagePath: PATH_C },
        { id: 'doc-d', partnershipInquiryId: 'pub-new', storagePath: PATH_D },
      ],
    });

    const result = await anonymiseExpiredCompanies(db, NOW);

    expect(await state.anonymisedAt(NOW)).toEqual(['pub-old']);
    expect(result.anonymisedInquiryCount).toBe(1);
    expect(await exists(PATH_C)).toBe(false);
    expect(await exists(PATH_D)).toBe(true);
  });

  it('uses the same cutoff as a company: two years minus a day is kept, two years plus a day is not', async () => {
    const filed = new Date('2024-11-10T00:00:00Z');
    const state = await makeDb({
      companies: [],
      inquiries: [{ id: 'pub', companyId: null, createdAt: filed, contactAnonymisedAt: null }],
      documents: [],
    });

    await anonymiseExpiredCompanies(db, NOW);
    expect((await state.inquiry('pub')).contactAnonymisedAt).toBeNull();

    const later = new Date('2026-11-12T00:00:00Z');
    await anonymiseExpiredCompanies(db, later);
    // The stamp is the run's own instant, in UTC, as Prisma wrote it.
    expect(await state.anonymisedAt(later)).toEqual(['pub']);
  });

  it('does not touch a public Inquiry that is already anonymised', async () => {
    const state = await makeDb({
      companies: [],
      inquiries: [{ id: 'pub', companyId: null, createdAt: OLD, contactAnonymisedAt: OLD }],
      documents: [],
    });

    const result = await anonymiseExpiredCompanies(db, NOW);

    expect(result.anonymisedInquiryCount).toBe(0);
    expect(await state.inquiry('pub')).toMatchObject({ contactName: 'Orang', contactAnonymisedAt: OLD });
  });
});
