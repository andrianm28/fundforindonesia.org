// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { PrismaPg } from '@prisma/adapter-pg';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  absoluteStoragePath,
  canReadDocument,
  DocumentRefusedError,
  readDocument,
  uploadInquiryProposal,
} from './documents';
import { PrismaClient } from '@/generated/prisma/client';
import { insertWithContact } from '@/db/contact-writes';
import { document, program, user } from '@/db/schema';
import { sealUserEmail } from '@/lib/contact-fields';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';

/**
 * pks-pemenuhan/17 (PKS Pasal 3.6): the proposal PDF of a Partnership Inquiry
 * is a private Document, the fourth kind. A company on the public form has no
 * account, so it has no uploader; a Tim CSR member does. Either way the file is
 * sealed at rest and only an Admin (and a member's own upload) can open it.
 */

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x31, 0x32]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

describe.skipIf(!TEST_DATABASE_URL)('Partnership Inquiry proposals -- against real Postgres', () => {
if (!TEST_DATABASE_URL) {
  console.warn('[inquiry proposal] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
}

let world: RealDrizzleDb;
/** The upload still writes through Prisma (drizzle-migration 05); the reads are Drizzle's. */
let prisma: PrismaClient;

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  useFieldKeys();
  world = await createRealDrizzleDb('inquiry_proposal');
  prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: world.pool.options.connectionString }) });
  await world.db.insert(user).values(
    ['admin-1', 'member-1'].map((id) => ({ id, name: id, ...sealUserEmail(`${id}@example.test`) })),
  );
  await world.db.insert(program).values({
    id: 'prog-1', slug: 'p', title: 'p', sector: 'EDUCATION', problem: 'p', beneficiaries: 'b', location: 'l',
    activities: 'a', budget: 1, timeline: 't',
  });
  await insertWithContact(world.db, 'partnershipInquiry', {
    id: 'inq-1', programId: 'prog-1', companyName: 'PT', contactName: 'N', needs: 'n', contactEmail: 'n@example.test',
  });
}, 120_000);

afterAll(async () => {
  await prisma?.$disconnect();
  await world?.drop();
}, 60_000);

const documents = () => world.db.select().from(document);

let root: string;
beforeEach(async () => {
  await world.db.execute(sql`TRUNCATE "Document"`);
  root = await mkdtemp(join(tmpdir(), 'inquiry-proposal-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const file = (bytes: Uint8Array, declaredType: string) => ({ bytes, declaredType, size: bytes.byteLength });

describe('uploadInquiryProposal', () => {
  it('stores a public company proposal as a private Document owned by the Inquiry, with no uploader', async () => {
        const summary = await uploadInquiryProposal(prisma, {
      inquiryId: 'inq-1',
      uploadedById: null,
      file: file(PDF, 'application/pdf'),
      root,
    });

    expect(summary).toEqual(expect.objectContaining({ contentType: 'application/pdf', label: 'Proposal kolaborasi' }));
    expect((await documents())[0]).toEqual(
      expect.objectContaining({
        partnershipInquiryId: 'inq-1',
        uploadedById: null,
        campaignId: null,
        partnerOrganisationId: null,
        payoutId: null,
      }),
    );
  });

  it('seals the bytes at rest and gives them back only through readDocument', async () => {
        const summary = await uploadInquiryProposal(prisma, {
      inquiryId: 'inq-1',
      uploadedById: null,
      file: file(PDF, 'application/pdf'),
      root,
    });

    const onDisk = await readFile(absoluteStoragePath(root, (await documents())[0]!.storagePath)!);
    expect(Buffer.from(onDisk).includes(Buffer.from(PDF))).toBe(false);

    const read = await readDocument(world.db, {
      documentId: summary.id,
      viewer: { id: 'admin-1', assignments: ['ADMIN'] as never },
      root,
    });
    expect(Array.from(read!.bytes)).toEqual(Array.from(PDF));
  });

  it('accepts a PDF only: an image, or bytes that are not the declared PDF, are refused', async () => {
        await expect(
      uploadInquiryProposal(prisma, { inquiryId: 'inq-1', uploadedById: null, file: file(PNG, 'image/png'), root }),
    ).rejects.toMatchObject({ status: 415 });
    await expect(
      uploadInquiryProposal(prisma, { inquiryId: 'inq-1', uploadedById: null, file: file(PNG, 'application/pdf'), root }),
    ).rejects.toBeInstanceOf(DocumentRefusedError);
    expect(await documents()).toEqual([]);
  });

  it('refuses an Inquiry that does not exist and writes nothing', async () => {
        await expect(
      uploadInquiryProposal(prisma, {
        inquiryId: 'nope',
        uploadedById: null,
        file: file(PDF, 'application/pdf'),
        root,
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await documents()).toEqual([]);
  });

  it('is not stored at all when document storage is not configured', async () => {
        await expect(
      uploadInquiryProposal(prisma, {
        inquiryId: 'inq-1',
        uploadedById: null,
        file: file(PDF, 'application/pdf'),
        root: null,
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(await documents()).toEqual([]);
  });
});

describe('who may open a proposal', () => {
  const proposal = { uploadedById: 'member-1', campaignId: null, partnerOrganisationId: null, partnershipInquiryId: 'inq-1' };
  it('lets an Admin and the uploading Tim CSR member read it', async () => {
    expect(await canReadDocument(world.db, proposal, { id: 'admin-1', assignments: ['ADMIN'] as never })).toBe(true);
    expect(await canReadDocument(world.db, proposal, { id: 'member-1', assignments: [] as never })).toBe(true);
  });

  it('keeps it from a Verifier, another account, and a public upload from everyone but an Admin', async () => {
    expect(await canReadDocument(world.db, proposal, { id: 'v-1', assignments: ['VERIFIER'] as never })).toBe(false);
    expect(await canReadDocument(world.db, proposal, { id: 'other', assignments: [] as never })).toBe(false);
    const anonymous = { ...proposal, uploadedById: null };
    expect(await canReadDocument(world.db, anonymous, { id: 'member-1', assignments: [] as never })).toBe(false);
    expect(await canReadDocument(world.db, anonymous, { id: 'admin-1', assignments: ['ADMIN'] as never })).toBe(true);
  });
});
});
