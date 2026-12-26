// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { asc, sql } from 'drizzle-orm';
import { mkdtemp, readdir, readFile, rm, stat } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  absoluteStoragePath,
  canReadDocument,
  documentChecklistItems,
  listCampaignDocuments,
  partnerOrganisationDocuments,
  payoutDocuments,
  documentRoot,
  DocumentRefusedError,
  MAX_DOCUMENT_SIZE,
  newStoragePath,
  readDocument,
  sniffDocumentType,
  uploadDocument,
  validateDocumentFile,
} from './documents';
import type { Database } from '@/db';
import {
  bankAccount,
  campaign,
  document,
  partnerOrganisation,
  payout,
  user,
  verificationChecklistItem,
  verificationRequest,
} from '@/db/schema';
import { sealBankAccountNumber, sealUserEmail } from '@/lib/contact-fields';
import { blockedStatements } from '../../tests/support/lock-wait';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';

/**
 * Ticket 64: the private document store. The ACL is the point of the ticket,
 * so every role is asked about both kinds of document, against a real Postgres
 * (drizzle-migration 04B); the storage half runs against a real temporary
 * directory, because "the bytes are where the row
 * says, and nowhere public" is a property of the filesystem.
 */

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const HTML = new TextEncoder().encode('<html><script>alert(1)</script></html>');

type Row = Record<string, unknown>;

let world: RealDrizzleDb;

/** Every user a row or a viewer names. */
const USERS = ['fundraiser', 'org-account', 'verifier-a', 'verifier-b', 'admin', 'donor', 'stranger', 'other-fundraiser', 'someone', 'someone-else', 'v'];

/** A real database holding exactly the rows each test seeds. */
async function seeded(seed: {
  campaigns?: Row[];
  requests?: Row[];
  organisations?: Row[];
  items?: Row[];
  payouts?: Row[];
}): Promise<Database> {
  await world.db.execute(
    sql`TRUNCATE "Document", "VerificationRequest", "Payout", "BankAccount", "Campaign", "PartnerOrganisation", "VerificationChecklistItem" CASCADE`,
  );
  for (const c of seed.campaigns ?? []) {
    await world.db.insert(campaign).values({
      slug: c.id as string, title: 't', description: 'd', story: 's', coverImage: '/c.jpg', targetAmount: 1, category: 'bencana',
      ...c,
    } as typeof campaign.$inferInsert);
  }
  for (const r of seed.requests ?? []) {
    await world.db.insert(verificationRequest).values({ checklist: [], isFirst: true, ...r } as typeof verificationRequest.$inferInsert);
  }
  for (const o of seed.organisations ?? []) {
    await world.db.insert(partnerOrganisation).values({ name: 'Yayasan', registeredById: 'verifier-a', ...o } as typeof partnerOrganisation.$inferInsert);
  }
  for (const [position, i] of (seed.items ?? []).entries()) {
    await world.db.insert(verificationChecklistItem).values({ position, ...i } as typeof verificationChecklistItem.$inferInsert);
  }
  if (seed.payouts?.length) {
    await world.db.insert(bankAccount).values({
      id: 'bank-1', ownerId: 'fundraiser', bankCode: 'BCA', accountName: 'F', ...sealBankAccountNumber('1234567890'),
    });
    for (const p of seed.payouts) {
      await world.db.insert(payout).values({ bankAccountId: 'bank-1', amount: 1000, description: 'd', ...p } as typeof payout.$inferInsert);
    }
  }
  return world.db;
}

const documents = () => world.db.select().from(document).orderBy(asc(document.id));

const CAMPAIGN = { id: 'c1', creatorId: 'fundraiser', kind: 'DONATION', lifecycleStatus: 'DRAFT' };
const ITEM = { id: 'identitas-fundraiser', label: 'KTP Fundraiser', active: true, requiresDocument: true, kind: null };
const ORG = { id: 'org1', fundraiserId: 'org-account' };

const PAYOUT = { id: 'p1', requestedById: 'fundraiser', status: 'DRAFT' };
const payoutDoc = { uploadedById: 'fundraiser', campaignId: null, partnerOrganisationId: null, payoutId: 'p1' };
const campaignDoc = { uploadedById: 'fundraiser', campaignId: 'c1', partnerOrganisationId: null };
const orgDoc = { uploadedById: 'verifier-a', campaignId: null, partnerOrganisationId: 'org1' };

const viewer = (id: string, ...assignments: string[]) => ({ id, assignments: assignments as never });

describe('sniffDocumentType', () => {
  it('recognises a PDF and the image types by their bytes', () => {
    expect(sniffDocumentType(PDF)).toBe('application/pdf');
    expect(sniffDocumentType(PNG)).toBe('image/png');
    expect(sniffDocumentType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
  });

  it('recognises nothing else: HTML, SVG, empty', () => {
    expect(sniffDocumentType(HTML)).toBeNull();
    expect(sniffDocumentType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniffDocumentType(new Uint8Array())).toBeNull();
  });
});

describe('validateDocumentFile', () => {
  it('accepts a PDF declared as one', () => {
    expect(validateDocumentFile({ bytes: PDF, declaredType: 'application/pdf', size: PDF.length })).toBe('application/pdf');
  });

  it('refuses HTML declared as a PDF (415): the declared type is only a claim', () => {
    expect(() => validateDocumentFile({ bytes: HTML, declaredType: 'application/pdf', size: HTML.length })).toThrow(
      expect.objectContaining({ status: 415 }),
    );
  });

  it('refuses a PNG declared as a PDF, and a type not on the list', () => {
    expect(() => validateDocumentFile({ bytes: PNG, declaredType: 'application/pdf', size: PNG.length })).toThrow(
      expect.objectContaining({ status: 415 }),
    );
    expect(() => validateDocumentFile({ bytes: HTML, declaredType: 'text/html', size: HTML.length })).toThrow(
      expect.objectContaining({ status: 415 }),
    );
  });

  it('refuses a file over 10MB (413) and an empty one (400)', () => {
    expect(() =>
      validateDocumentFile({ bytes: PDF, declaredType: 'application/pdf', size: MAX_DOCUMENT_SIZE + 1 }),
    ).toThrow(expect.objectContaining({ status: 413 }));
    expect(() => validateDocumentFile({ bytes: new Uint8Array(), declaredType: 'application/pdf', size: 0 })).toThrow(
      expect.objectContaining({ status: 400 }),
    );
  });
});

describe('storage paths', () => {
  it('are random, sharded, relative and extensionless', () => {
    const a = newStoragePath();
    expect(a).toMatch(/^[0-9a-f]{2}\/[0-9a-f]{64}$/);
    expect(a.slice(0, 2)).toBe(a.slice(3, 5));
    expect(newStoragePath()).not.toBe(a);
  });

  it('never resolve outside the root', () => {
    expect(absoluteStoragePath('/srv/docs', 'ab/' + 'ab'.repeat(32))).toBe('/srv/docs/ab/' + 'ab'.repeat(32));
    expect(absoluteStoragePath('/srv/docs', '../etc/passwd')).toBeNull();
    expect(absoluteStoragePath('/srv/docs', '/etc/passwd')).toBeNull();
    expect(absoluteStoragePath('/srv/docs', 'ab/../../x')).toBeNull();
  });

  it('live under PRIVATE_DOCUMENT_DIR; outside production a folder that is not public/; production without it has none', () => {
    expect(documentRoot({ PRIVATE_DOCUMENT_DIR: '/data/docs', NODE_ENV: 'production' } as never)).toBe('/data/docs');
    expect(documentRoot({ NODE_ENV: 'production' } as never)).toBeNull();
    const dev = documentRoot({ NODE_ENV: 'development' } as never)!;
    expect(dev).toBe(join(process.cwd(), 'storage', 'private-documents'));
    expect(dev).not.toContain(`${join('', 'public')}`);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('documents -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[documents] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('documents');
    await world.db.insert(user).values(USERS.map((id) => ({ id, name: id, ...sealUserEmail(`${id}@example.test`) })));
  }, 120_000);

  afterAll(async () => {
    await world?.drop();
  }, 60_000);

  describe('canReadDocument: who may open a Campaign document', () => {
    const db = (requests: Row[] = []) => seeded({ campaigns: [CAMPAIGN], requests });

    it('lets the uploader and the Campaign Fundraiser open it', async () => {
      expect(await canReadDocument(await db(), campaignDoc, viewer('fundraiser'))).toBe(true);
      expect(await canReadDocument(await db(), { ...campaignDoc, uploadedById: 'someone' }, viewer('fundraiser'))).toBe(true);
    });

    it('lets an Admin open it, request or no request', async () => {
      expect(await canReadDocument(await db(), campaignDoc, viewer('admin', 'ADMIN'))).toBe(true);
    });

    it('lets a Verifier open it while the Campaign has a Verification Request open', async () => {
      const conn = await db([{ id: 'vr1', campaignId: 'c1', outcome: 'PENDING', decidedById: null }]);
      expect(await canReadDocument(conn, campaignDoc, viewer('verifier-a', 'VERIFIER'))).toBe(true);
    });

    it('lets the Verifier who decided one of its requests open it afterwards, and no other Verifier', async () => {
      const conn = await db([{ id: 'vr1', campaignId: 'c1', outcome: 'REJECTED', decidedById: 'verifier-a' }]);
      expect(await canReadDocument(conn, campaignDoc, viewer('verifier-a', 'VERIFIER'))).toBe(true);
      expect(await canReadDocument(conn, campaignDoc, viewer('verifier-b', 'VERIFIER'))).toBe(false);
    });

    it('refuses a Verifier when nothing about the Campaign is with a Verifier', async () => {
      expect(await canReadDocument(await db(), campaignDoc, viewer('verifier-a', 'VERIFIER'))).toBe(false);
    });

    it('refuses any other signed-in user, even while a request is open', async () => {
      const conn = await db([{ id: 'vr1', campaignId: 'c1', outcome: 'PENDING', decidedById: null }]);
      expect(await canReadDocument(conn, campaignDoc, viewer('donor'))).toBe(false);
    });
  });

  describe("canReadDocument: who may open a Partner Organisation's document", () => {
    const db = () => seeded({ organisations: [ORG] });

    it('lets any Verifier, an Admin and the organisation account open it', async () => {
      expect(await canReadDocument(await db(), orgDoc, viewer('verifier-b', 'VERIFIER'))).toBe(true);
      expect(await canReadDocument(await db(), orgDoc, viewer('admin', 'ADMIN'))).toBe(true);
      expect(await canReadDocument(await db(), orgDoc, viewer('org-account'))).toBe(true);
    });

    it('refuses everyone else, a Fundraiser of a Campaign it collects included', async () => {
      expect(await canReadDocument(await db(), orgDoc, viewer('fundraiser'))).toBe(false);
    });
  });

  describe('uploadDocument and readDocument against a real directory', () => {
    let root: string;

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'ffi-docs-'));
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    const pdf = { bytes: PDF, declaredType: 'application/pdf', size: PDF.length };

    it("stores a Fundraiser's document for a checklist item, under a random name, readable back only through the ACL", async () => {
      const db = await seeded({ campaigns: [CAMPAIGN], items: [ITEM] });

      const summary = await uploadDocument(db, {
        actor: viewer('fundraiser'),
        file: pdf,
        target: { campaignId: 'c1', checklistItemId: 'identitas-fundraiser' },
        root,
      });

      expect(summary).toMatchObject({ label: 'KTP Fundraiser', checklistItemId: 'identitas-fundraiser', contentType: 'application/pdf', sizeBytes: PDF.length });
      expect(summary).not.toHaveProperty('storagePath');
      const row = (await documents())[0]!;
      expect(row.storagePath).toMatch(/^[0-9a-f]{2}\/[0-9a-f]{64}$/);
      expect(row).toMatchObject({ uploadedById: 'fundraiser', campaignId: 'c1', partnerOrganisationId: null });
      const written = join(root, row.storagePath);
      expect((await readFile(written)).subarray(0, 8).toString("latin1")).toBe("FFIDOC1\0"); // sealed at rest, see document-encryption.test.ts
      expect((await stat(written)).mode & 0o077).toBe(0);

      const mine = await readDocument(db, { documentId: row.id, viewer: viewer('fundraiser'), root });
      expect(mine?.contentType).toBe('application/pdf');
      expect(new Uint8Array(mine!.bytes)).toEqual(PDF);
      expect(await readDocument(db, { documentId: row.id, viewer: viewer('donor'), root })).toBeNull();
      expect(await readDocument(db, { documentId: 'nope', viewer: viewer('fundraiser'), root })).toBeNull();
    });

    it("answers a stranger's upload to someone else's Campaign as a missing Campaign, writing nothing", async () => {
      const db = await seeded({ campaigns: [CAMPAIGN], items: [ITEM] });

      await expect(
        uploadDocument(db, {
          actor: viewer('stranger', 'VERIFIER'),
          file: pdf,
          target: { campaignId: 'c1', checklistItemId: 'identitas-fundraiser' },
          root,
        }),
      ).rejects.toMatchObject({ status: 404 });
      expect(await documents()).toEqual([]);
      expect(await readdir(root)).toEqual([]);
    });

    it('refuses an item that needs no document, an inactive one, and one of another Kind', async () => {
      for (const item of [
        { ...ITEM, requiresDocument: false },
        { ...ITEM, active: false },
        { ...ITEM, kind: 'WAKAF' },
      ]) {
        const db = await seeded({ campaigns: [CAMPAIGN], items: [item] });
        await expect(
          uploadDocument(db, {
            actor: viewer('fundraiser'),
            file: pdf,
            target: { campaignId: 'c1', checklistItemId: item.id },
            root,
          }),
        ).rejects.toMatchObject({ status: 400 });
      }
    });

    it('refuses a closed Campaign (409)', async () => {
      const db = await seeded({ campaigns: [{ ...CAMPAIGN, lifecycleStatus: 'COMPLETED' }], items: [ITEM] });
      await expect(
        uploadDocument(db, {
          actor: viewer('fundraiser'),
          file: pdf,
          target: { campaignId: 'c1', checklistItemId: 'identitas-fundraiser' },
          root,
        }),
      ).rejects.toMatchObject({ status: 409 });
    });

    it("lets a Verifier record an organisation's document with a title, and refuses anyone else as a missing organisation", async () => {
      const db = await seeded({ organisations: [ORG] });

      const summary = await uploadDocument(db, {
        actor: viewer('verifier-a', 'VERIFIER'),
        file: pdf,
        target: { partnerOrganisationId: 'org1', label: '  Akta pendirian  ' },
        root,
      });
      expect(summary).toMatchObject({ label: 'Akta pendirian', checklistItemId: null });

      await expect(
        uploadDocument(db, {
          actor: viewer('org-account'),
          file: pdf,
          target: { partnerOrganisationId: 'org1', label: 'Akta' },
          root,
        }),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        uploadDocument(db, {
          actor: viewer('verifier-a', 'VERIFIER'),
          file: pdf,
          target: { partnerOrganisationId: 'org1', label: '   ' },
          root,
        }),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('removes the written file when the row cannot be recorded', async () => {
      const db = await seeded({ campaigns: [CAMPAIGN], items: [ITEM] });
      const failing = Object.assign(Object.create(db) as Database, {
        insert: () => {
          throw new Error('db down');
        },
      });

      await expect(
        uploadDocument(failing, {
          actor: viewer('fundraiser'),
          file: pdf,
          target: { campaignId: 'c1', checklistItemId: 'identitas-fundraiser' },
          root,
        }),
      ).rejects.toThrow('db down');
      const shards = await readdir(root);
      for (const shard of shards) expect(await readdir(join(root, shard))).toEqual([]);
    });

    it('refuses every upload with 503 when production has no document volume', async () => {
      const db = await seeded({ campaigns: [CAMPAIGN], items: [ITEM] });
      await expect(
        uploadDocument(db, {
          actor: viewer('fundraiser'),
          file: pdf,
          target: { campaignId: 'c1', checklistItemId: 'identitas-fundraiser' },
          root: null,
        }),
      ).rejects.toEqual(new DocumentRefusedError('Penyimpanan dokumen belum dikonfigurasi.', 503));
    });
  });

  describe('canReadDocument: a Payout supporting document (PKS Pasal 4.5)', () => {
    const db = () => seeded({ payouts: [PAYOUT] });

    it('is opened by its uploader and by the Fundraiser who requested the Payout', async () => {
      expect(await canReadDocument(await db(), payoutDoc, viewer('fundraiser'))).toBe(true);
      expect(await canReadDocument(await db(), { ...payoutDoc, uploadedById: 'someone' }, viewer('fundraiser'))).toBe(true);
    });

    it('is opened by an Admin', async () => {
      expect(await canReadDocument(await db(), payoutDoc, viewer('admin', 'ADMIN'))).toBe(true);
    });

    it('is refused to a Verifier, a Donor and another Fundraiser: owner and Admin only', async () => {
      expect(await canReadDocument(await db(), payoutDoc, viewer('verifier-a', 'VERIFIER'))).toBe(false);
      expect(await canReadDocument(await db(), payoutDoc, viewer('donor'))).toBe(false);
      expect(await canReadDocument(await db(), payoutDoc, viewer('other-fundraiser'))).toBe(false);
    });

    it('is refused when the Payout is gone', async () => {
      const empty = await seeded({});
      expect(await canReadDocument(empty, { ...payoutDoc, uploadedById: 'someone' }, viewer('fundraiser'))).toBe(false);
    });
  });

  describe('uploadDocument for a Payout (PKS Pasal 4.5)', () => {
    let root: string;
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'ffi-docs-'));
    });
    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });
    const pdf = { bytes: PDF, declaredType: 'application/pdf', size: PDF.length };

    it("stores the Payout's Fundraiser's paper with a title, owned by the Payout and no checklist item", async () => {
      const db = await seeded({ payouts: [PAYOUT] });

      const summary = await uploadDocument(db, {
        actor: viewer('fundraiser'),
        file: pdf,
        target: { payoutId: 'p1', label: '  Nota pembelian  ' },
        root,
      });

      expect(summary).toMatchObject({ label: 'Nota pembelian', checklistItemId: null });
      const row = (await documents())[0]!;
      expect(row).toMatchObject({ uploadedById: 'fundraiser', payoutId: 'p1', campaignId: null, partnerOrganisationId: null, checklistItemId: null });
      const mine = await readDocument(db, { documentId: row.id, viewer: viewer('fundraiser'), root });
      expect(new Uint8Array(mine!.bytes)).toEqual(PDF);
      const admin = await readDocument(db, { documentId: row.id, viewer: viewer('admin', 'ADMIN'), root });
      expect(admin).not.toBeNull();
      const verifier = await readDocument(db, { documentId: row.id, viewer: viewer('v', 'VERIFIER'), root });
      expect(verifier).toBeNull();
    });

    it('also takes papers while the Payout is awaiting revision', async () => {
      const db = await seeded({ payouts: [{ ...PAYOUT, status: 'REVISION_REQUESTED' }] });
      await expect(
        uploadDocument(db, { actor: viewer('fundraiser'), file: pdf, target: { payoutId: 'p1', label: 'RAB' }, root }),
      ).resolves.toMatchObject({ label: 'RAB' });
    });

    it("answers someone else's Payout, and an Admin's attempt, as a missing Payout, writing nothing", async () => {
      const db = await seeded({ payouts: [PAYOUT] });
      for (const actor of [viewer('stranger'), viewer('admin', 'ADMIN'), viewer('v', 'VERIFIER')]) {
        await expect(
          uploadDocument(db, { actor, file: pdf, target: { payoutId: 'p1', label: 'RAB' }, root }),
        ).rejects.toMatchObject({ status: 404 });
      }
      expect(await documents()).toEqual([]);
      expect(await readdir(root)).toEqual([]);
    });

    it.each(['APPROVED', 'COMPLETED', 'REJECTED', 'FAILED'])('refuses a Payout that is %s (409): the papers were judged already', async (status) => {
      const db = await seeded({ payouts: [{ ...PAYOUT, status }] });
      await expect(
        uploadDocument(db, { actor: viewer('fundraiser'), file: pdf, target: { payoutId: 'p1', label: 'RAB' }, root }),
      ).rejects.toMatchObject({ status: 409 });
    });

    /**
     * Runs an upload while another transaction holds a change to the Payout: the
     * early check still reads the old row, so only the re-read under the row
     * lock can see the change.
     */
    async function uploadDuring(change: ReturnType<typeof sql>): Promise<void> {
      const db = await seeded({ payouts: [PAYOUT] });
      let commit!: () => void;
      const held = new Promise<void>((resolve) => (commit = resolve));
      let changed!: () => void;
      const applied = new Promise<void>((resolve) => (changed = resolve));
      const decision = db.transaction(async (tx) => {
        await tx.execute(change);
        changed();
        await held;
      });
      await applied;
      const upload = uploadDocument(db, { actor: viewer('fundraiser'), file: pdf, target: { payoutId: 'p1', label: 'RAB' }, root });
      upload.catch(() => undefined);
      try {
        expect(await blockedStatements(world.pool, 1, upload)).toEqual([expect.stringMatching(/FROM "Payout" WHERE id = \$1 FOR UPDATE/)]);
      } finally {
        commit();
        await decision;
      }
      await upload;
    }

    const noFiles = async () =>
      expect((await readdir(root, { recursive: true, withFileTypes: true })).filter((e) => e.isFile())).toEqual([]);

    it.each(['APPROVED', 'REJECTED'])(
      're-checks the Payout under its row lock when the paper is recorded: one %s in between takes no paper, and its file is removed',
      async (status) => {
        await expect(uploadDuring(sql`UPDATE "Payout" SET status = ${sql.raw(`'${status}'`)} WHERE id = 'p1'`)).rejects.toMatchObject({
          status: 409,
        });
        expect(await documents()).toEqual([]);
        await noFiles();
      },
    );

    it("re-checks the requester under the lock too: a Payout that is not the actor's answers as missing", async () => {
      await expect(uploadDuring(sql`UPDATE "Payout" SET "requestedById" = 'someone-else' WHERE id = 'p1'`)).rejects.toMatchObject({
        status: 404,
      });
      expect(await documents()).toEqual([]);
    });

    it('requires a title within the length limit', async () => {
      const db = await seeded({ payouts: [PAYOUT] });
      for (const label of ['   ', 'x'.repeat(121)]) {
        await expect(
          uploadDocument(db, { actor: viewer('fundraiser'), file: pdf, target: { payoutId: 'p1', label }, root }),
        ).rejects.toMatchObject({ status: 400 });
      }
    });
  });

  describe('the lists', () => {
    const paper = (id: string, uploadedAt: string, owner: Partial<typeof document.$inferInsert>) => ({
      id, label: id, contentType: 'application/pdf', sizeBytes: 1, storagePath: `ab/${id}`,
      uploadedAt: new Date(uploadedAt), uploadedById: 'fundraiser', ...owner,
    });

    it("list a Campaign's or a Payout's papers oldest first, never their storage path", async () => {
      const db = await seeded({ campaigns: [CAMPAIGN], items: [ITEM], payouts: [PAYOUT] });
      const forCampaign = { campaignId: 'c1', checklistItemId: ITEM.id };
      await db.insert(document).values([
        paper('later', '2026-10-02T00:00:00Z', forCampaign),
        paper('earlier', '2026-10-01T00:00:00Z', forCampaign),
        paper('payout', '2026-10-03T00:00:00Z', { payoutId: 'p1' }),
      ]);

      expect(await listCampaignDocuments(db, 'c1')).toEqual(
        ['earlier', 'later'].map((id, i) => ({
          id, label: id, checklistItemId: ITEM.id, contentType: 'application/pdf', sizeBytes: 1,
          uploadedAt: new Date(`2026-10-0${i + 1}T00:00:00Z`),
        })),
      );
      expect((await payoutDocuments(db, 'p1')).map((d) => d.id)).toEqual(['payout']);
    });

    it("list a Partner Organisation's own papers oldest first", async () => {
      const db = await seeded({ organisations: [ORG, { ...ORG, id: 'org-2', fundraiserId: 'other-fundraiser' }] });
      await db.insert(document).values([
        paper('later', '2026-10-02T00:00:00Z', { partnerOrganisationId: ORG.id as string }),
        paper('elsewhere', '2026-10-01T00:00:00Z', { partnerOrganisationId: 'org-2' }),
        paper('earlier', '2026-10-01T00:00:00Z', { partnerOrganisationId: ORG.id as string }),
      ]);

      expect((await partnerOrganisationDocuments(db, ORG.id as string)).map((d) => d.id)).toEqual(['earlier', 'later']);
    });

    it("offers only the active SUBMISSION items needing a document, for this Kind and this applicant, in position order", async () => {
      const needs = { requiresDocument: true, active: true, kind: null, applicant: null, required: true };
      const db = await seeded({
        organisations: [ORG],
        items: [
          { ...needs, id: 'any', label: 'any' },
          { ...needs, id: 'donation', label: 'donation', kind: 'DONATION', required: false },
          { ...needs, id: 'wakaf', label: 'wakaf', kind: 'WAKAF' },
          { ...needs, id: 'person', label: 'person', applicant: 'INDIVIDUAL' },
          { ...needs, id: 'org', label: 'org', applicant: 'ORGANISATION' },
          { ...needs, id: 'change', label: 'change', requestKinds: ['CHANGE'] },
          { ...needs, id: 'inactive', label: 'inactive', active: false },
          { ...needs, id: 'no-paper', label: 'no-paper', requiresDocument: false },
        ],
      });

      expect(await documentChecklistItems(db, 'DONATION', 'fundraiser')).toEqual([
        { id: 'any', label: 'any', required: true },
        { id: 'donation', label: 'donation', required: false },
        { id: 'person', label: 'person', required: true },
      ]);
      expect((await documentChecklistItems(db, 'DONATION', 'org-account')).map((i) => i.id)).toEqual(['any', 'donation', 'org']);
    });
  });

});
