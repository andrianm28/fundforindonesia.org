import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  addChecklistItem,
  ChecklistItemNotFoundError,
  editChecklistItem,
  InvalidChecklistChangeError,
  listChecklistItems,
  moveChecklistItem,
} from './verification-checklist';
import { submitCampaign } from './campaign-lifecycle';
import { PrismaClient } from '@/generated/prisma/client';
import { campaign, fundraisingPermit, partnerOrganisation, verificationRequest } from '@/db/schema';
import { checklistItemRow } from '../../tests/support/in-memory-campaign-db';
import { checklistAudits, checklistItems, seedChecklist, seedUser } from '../../tests/support/checklist-world';
import { blockedStatements } from '../../tests/support/lock-wait';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';

/**
 * The Admin's checklist editor (verification-request 04): items are added,
 * reworded, reordered, marked required or optional, and deactivated or
 * reactivated, never deleted, and every change leaves an audit row with the
 * actor, the time, and the item before and after. Run against a real Postgres
 * (drizzle-migration 04B), since the locks are part of the rules: assertions
 * are about the rows left behind.
 */
const NOW = new Date('2026-09-26T12:00:00Z');
const admin = 'admin-1';

const SEEDED = [
  checklistItemRow({ id: 'identitas-fundraiser', label: 'KTP Fundraiser', position: 1 }),
  checklistItemRow({ id: 'rencana-anggaran', label: 'Rencana anggaran', position: 2 }),
  checklistItemRow({ id: 'bukti-masalah', label: 'Bukti masalah', position: 3 }),
];

describe.skipIf(!TEST_DATABASE_URL)('the verification checklist editor -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[checklist] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;
  let prisma: PrismaClient;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('checklist');
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: world.pool.options.connectionString }) });
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await world?.drop();
  }, 60_000);

  describe('addChecklistItem', () => {
    it('appends an active item after the last one and audits its creation', async () => {
      await seedChecklist(world, SEEDED);

      const item = await addChecklistItem(world.db, {
        actorId: admin,
        label: '  Surat keterangan RT  ',
        required: false,
        now: NOW,
      });

      expect(item).toMatchObject({ label: 'Surat keterangan RT', required: false, position: 4, active: true, kind: null, requiresDocument: false });
      expect((await checklistItems(world))).toHaveLength(4);
      expect((await checklistAudits(world))).toEqual([
        {
          id: expect.any(String),
          itemId: item.id,
          action: 'CREATED',
          before: null,
          after: { label: 'Surat keterangan RT', required: false, position: 4, active: true, kind: null, requiresDocument: false },
          actedById: admin,
          actedAt: NOW,
        },
      ]);
    });

    it('scopes a new item to one Kind when asked, leaving the general list alone', async () => {
      await seedChecklist(world, SEEDED);

      const item = await addChecklistItem(world.db, {
        actorId: admin,
        label: 'Dokumen lembaga amil',
        required: true,
        kind: 'WAKAF',
        now: NOW,
      });

      expect(item).toMatchObject({ kind: 'WAKAF', position: 4, active: true });
      expect((await checklistAudits(world))[0].after).toMatchObject({ kind: 'WAKAF', requiresDocument: false });
    });

    it('refuses an unknown Kind, writing nothing', async () => {
      await seedChecklist(world, SEEDED);

      await expect(
        addChecklistItem(world.db, { actorId: admin, label: 'Baru', required: true, kind: 'SEDEKAH', requiresDocument: false }),
      ).rejects.toBeInstanceOf(InvalidChecklistChangeError);
      expect((await checklistItems(world))).toEqual(SEEDED);
      expect((await checklistAudits(world))).toEqual([]);
    });
  });

  describe('editChecklistItem', () => {
    it('rewords an item and makes it optional, auditing the item before and after', async () => {
      await seedChecklist(world, SEEDED);

      const item = await editChecklistItem(world.db, {
        actorId: admin,
        itemId: 'rencana-anggaran',
        changes: { label: 'Rencana anggaran rinci', required: false },
        now: NOW,
      });

      expect(item).toEqual({ id: 'rencana-anggaran', label: 'Rencana anggaran rinci', required: false, position: 2, active: true, kind: null, requiresDocument: false, requestKinds: ['SUBMISSION', 'CHANGE', 'AMOUNT_REVIEW'], applicant: null });
      expect((await checklistAudits(world))).toEqual([
        {
          id: expect.any(String),
          itemId: 'rencana-anggaran',
          action: 'UPDATED',
          before: { label: 'Rencana anggaran', required: true, position: 2, active: true, kind: null, requiresDocument: false },
          after: { label: 'Rencana anggaran rinci', required: false, position: 2, active: true, kind: null, requiresDocument: false },
          actedById: admin,
          actedAt: NOW,
        },
      ]);
    });

    it('deactivates and reactivates an item, keeping the row, with one audit entry each', async () => {
      await seedChecklist(world, SEEDED);

      await editChecklistItem(world.db, { actorId: admin, itemId: 'bukti-masalah', changes: { active: false }, now: NOW });
      expect((await checklistItems(world)).find((i) => i.id === 'bukti-masalah')).toMatchObject({ active: false });

      await editChecklistItem(world.db, { actorId: admin, itemId: 'bukti-masalah', changes: { active: true }, now: NOW });
      expect((await checklistItems(world)).find((i) => i.id === 'bukti-masalah')).toMatchObject({ active: true });
      expect((await checklistItems(world))).toHaveLength(3);
      expect((await checklistAudits(world)).map((a) => [a.before, a.after].map((s) => (s as { active: boolean }).active))).toEqual([
        [true, false],
        [false, true],
      ]);
    });

    it('moves an item between Kinds, auditing the item before and after', async () => {
      await seedChecklist(world, [checklistItemRow({ id: 'wakaf-1', label: 'Draf akad wakaf', position: 1, kind: 'WAKAF', requiresDocument: false })]);

      const item = await editChecklistItem(world.db, {
        actorId: admin,
        itemId: 'wakaf-1',
        changes: { kind: null, requiresDocument: false },
        now: NOW,
      });

      expect(item).toMatchObject({ kind: null, requiresDocument: false });
      expect((await checklistAudits(world))).toEqual([
        {
          id: expect.any(String),
          itemId: 'wakaf-1',
          action: 'UPDATED',
          before: { label: 'Draf akad wakaf', required: true, position: 1, active: true, kind: 'WAKAF', requiresDocument: false },
          after: { label: 'Draf akad wakaf', required: true, position: 1, active: true, kind: null, requiresDocument: false },
          actedById: admin,
          actedAt: NOW,
        },
      ]);
    });

    it('lists only one Kind plus the general items when asked', async () => {
      await seedChecklist(world, [
          checklistItemRow({ id: 'general', position: 1, kind: null, requiresDocument: false }),
          checklistItemRow({ id: 'wakaf-1', position: 2, kind: 'WAKAF', requiresDocument: false }),
          checklistItemRow({ id: 'hibah-1', position: 3, kind: 'HIBAH', requiresDocument: false }),
      ]);

      expect((await listChecklistItems(world.db, { kind: 'WAKAF' })).map((i) => i.id)).toEqual([
        'general',
        'wakaf-1',
      ]);
      expect((await listChecklistItems(world.db)).map((i) => i.id)).toEqual([
        'general',
        'wakaf-1',
        'hibah-1',
      ]);
    });

    it('writes no audit entry when nothing actually changes', async () => {
      await seedChecklist(world, SEEDED);

      await editChecklistItem(world.db, { actorId: admin, itemId: 'bukti-masalah', changes: { label: 'Bukti masalah', required: true }, now: NOW });

      expect((await checklistAudits(world))).toEqual([]);
    });

    it('refuses an unknown item', async () => {
      await seedChecklist(world, SEEDED);

      await expect(
        editChecklistItem(world.db, { actorId: admin, itemId: 'nope', changes: { active: false }, now: NOW }),
      ).rejects.toBeInstanceOf(ChecklistItemNotFoundError);
    });

    it.each([
      ['a blank label', { label: '   ' }],
      ['a non-boolean required', { required: 'ya' }],
      ['a non-boolean active', { active: 1 }],
      ['no change at all', {}],
    ])('refuses %s, writing nothing', async (_name, changes) => {
      await seedChecklist(world, SEEDED);

      await expect(
        editChecklistItem(world.db, { actorId: admin, itemId: 'bukti-masalah', changes, now: NOW }),
      ).rejects.toBeInstanceOf(InvalidChecklistChangeError);
      expect((await checklistItems(world))).toEqual(SEEDED);
      expect((await checklistAudits(world))).toEqual([]);
    });
  });

  // hibah began as a copy of wakaf's documents (FFI-08b, ADR 0013) and
  // separating the two is the Admin's call in the panel, so the rows have to be
  // independent: reworking or retiring hibah's item must leave wakaf's
  // untouched, or "diverge later" would already have cost wakaf a document. The
  // fixture below is that copy as it stands after hibah's akad row was retired
  // (PRD §4: no Akad Wakaf for a hibah Campaign) — retiring a hibah row is an
  // ordinary edit, and the one thing it may not do is reach wakaf's copy.
  describe("diverging hibah's checklist from wakaf's (csr-and-hibah 11)", () => {
    const COPIED = [
      checklistItemRow({ id: 'wakaf-nazhir', label: 'Dokumen lembaga nazhir', position: 1, kind: 'WAKAF', requiresDocument: false }),
      checklistItemRow({ id: 'hibah-nazhir', label: 'Dokumen lembaga nazhir', position: 2, kind: 'HIBAH', requiresDocument: false }),
    ];

    it("rewords or retires one Kind's item without touching the other Kind's copy of it", async () => {
      await seedChecklist(world, structuredClone(COPIED));

      await editChecklistItem(world.db, {
        actorId: admin,
        itemId: 'hibah-nazhir',
        changes: { label: 'Dokumen penerima hibah', active: false },
        now: NOW,
      });

      expect((await checklistItems(world)).find((i) => i.id === 'hibah-nazhir')).toMatchObject({
        label: 'Dokumen penerima hibah',
        active: false,
        kind: 'HIBAH',
      });
      expect((await checklistItems(world)).find((i) => i.id === 'wakaf-nazhir')).toEqual(COPIED[0]);
      expect((await checklistAudits(world)).map((a) => a.itemId)).toEqual(['hibah-nazhir']);
    });

    it("adds a document to one Kind only, leaving the other Kind's checklist as it was", async () => {
      await seedChecklist(world, structuredClone(COPIED));

      await addChecklistItem(world.db, {
        actorId: admin,
        label: 'Dokumen penerima-manfaat',
        required: true,
        kind: 'HIBAH',
        now: NOW,
      });

      expect(await listChecklistItems(world.db, { kind: 'HIBAH' })).toMatchObject([
        { id: 'hibah-nazhir' },
        { label: 'Dokumen penerima-manfaat', kind: 'HIBAH', requiresDocument: false },
      ]);
      expect((await listChecklistItems(world.db, { kind: 'WAKAF' })).map((i) => i.id)).toEqual(['wakaf-nazhir']);
    });
  });

  describe('adding and moving lock the whole checklist', () => {
    // Both compute positions from every item. A row lock would lock nothing on
    // an empty checklist, letting two Admins adding the first item both take
    // position 1, so the lock is on the table.

    /** Runs `during` while another connection holds the table lock the commands take. */
    async function whileTableIsHeld(during: (release: () => Promise<void>) => Promise<void>) {
      const holder = await world.pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('LOCK TABLE "VerificationChecklistItem" IN SHARE ROW EXCLUSIVE MODE');
        await during(async () => void (await holder.query('COMMIT')));
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
    }

    it.each([
      ['adding', () => addChecklistItem(world.db, { actorId: admin, label: 'Baru', required: true })],
      ['moving', () => moveChecklistItem(world.db, { actorId: admin, itemId: 'bukti-masalah', direction: 'up' })],
    ])('%s takes the table lock', async (_name, command) => {
      await seedChecklist(world, SEEDED);

      await whileTableIsHeld(async (release) => {
        const running = command();
        // Waiting on the LOCK itself, before any row was read, not on a later write.
        expect(await blockedStatements(world.pool, 1, running)).toEqual([
          'LOCK TABLE "VerificationChecklistItem" IN SHARE ROW EXCLUSIVE MODE',
        ]);
        await release();
        await running;
      });
    });

    it('two Admins adding the first item at once take positions 1 and 2', async () => {
      await seedChecklist(world);

      await whileTableIsHeld(async (release) => {
        const both = Promise.all(
          ['Satu', 'Dua'].map((label) => addChecklistItem(world.db, { actorId: admin, label, required: true })),
        );
        expect(await blockedStatements(world.pool, 2, both)).toHaveLength(2);
        await release();
        await both;
      });

      expect((await checklistItems(world)).map((i) => i.position)).toEqual([1, 2]);
    });

    it("editing waits for a change to the same item, and audits the state it actually replaces", async () => {
      await seedChecklist(world, SEEDED);
      const holder = await world.pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(`UPDATE "VerificationChecklistItem" SET label = 'Diubah dulu' WHERE id = 'bukti-masalah'`);
        const edit = editChecklistItem(world.db, { actorId: admin, itemId: 'bukti-masalah', changes: { required: false } });
        expect(await blockedStatements(world.pool, 1, edit)).toEqual([
          expect.stringMatching(/FROM "VerificationChecklistItem" WHERE id = \$1 FOR UPDATE/),
        ]);
        await holder.query('COMMIT');
        await edit;
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }

      expect((await checklistAudits(world))[0]!.before).toMatchObject({ label: 'Diubah dulu', required: true });
    });
  });

  describe('moveChecklistItem', () => {
    it('swaps an item with its neighbour, auditing both position changes', async () => {
      await seedChecklist(world, SEEDED);

      await moveChecklistItem(world.db, { actorId: admin, itemId: 'bukti-masalah', direction: 'up', now: NOW });

      expect((await listChecklistItems(world.db)).map((i) => i.id)).toEqual([
        'identitas-fundraiser',
        'bukti-masalah',
        'rencana-anggaran',
      ]);
      expect((await checklistAudits(world)).map((a) => ({ itemId: a.itemId, action: a.action, before: a.before, after: a.after }))).toEqual([
        {
          itemId: 'bukti-masalah',
          action: 'UPDATED',
          before: { label: 'Bukti masalah', required: true, position: 3, active: true, kind: null, requiresDocument: false },
          after: { label: 'Bukti masalah', required: true, position: 2, active: true, kind: null, requiresDocument: false },
        },
        {
          itemId: 'rencana-anggaran',
          action: 'UPDATED',
          before: { label: 'Rencana anggaran', required: true, position: 2, active: true, kind: null, requiresDocument: false },
          after: { label: 'Rencana anggaran', required: true, position: 3, active: true, kind: null, requiresDocument: false },
        },
      ]);
    });

    it('moves past an inactive neighbour, since the editor lists inactive items in place too', async () => {
      await seedChecklist(world, [
          checklistItemRow({ id: 'a', position: 1 }),
          checklistItemRow({ id: 'b', position: 2, active: false }),
        ]);

      await moveChecklistItem(world.db, { actorId: admin, itemId: 'a', direction: 'down', now: NOW });

      expect((await listChecklistItems(world.db)).map((i) => i.id)).toEqual(['b', 'a']);
    });

    it.each([
      ['the first item up', 'identitas-fundraiser', 'up'],
      ['the last item down', 'bukti-masalah', 'down'],
    ] as const)('leaves the order alone moving %s, writing no audit entry', async (_name, itemId, direction) => {
      await seedChecklist(world, SEEDED);

      await moveChecklistItem(world.db, { actorId: admin, itemId, direction, now: NOW });

      expect((await checklistItems(world))).toEqual(SEEDED);
      expect((await checklistAudits(world))).toEqual([]);
    });

    it('refuses an unknown item and an unknown direction', async () => {
      await seedChecklist(world, SEEDED);

      await expect(
        moveChecklistItem(world.db, { actorId: admin, itemId: 'nope', direction: 'up', now: NOW }),
      ).rejects.toBeInstanceOf(ChecklistItemNotFoundError);
      await expect(
        moveChecklistItem(world.db, { actorId: admin, itemId: 'bukti-masalah', direction: 'sideways', now: NOW }),
      ).rejects.toBeInstanceOf(InvalidChecklistChangeError);
    });
  });

  describe('existing Verification Requests keep their snapshot', () => {
    it('survives rewording, reordering, making optional, deactivating and adding, whatever the outcome of the request; only the next request sees the edits', async () => {
      await seedChecklist(world, SEEDED);
      await seedUser(world, 'creator-1');
      await world.db.insert(partnerOrganisation).values({ id: 'partner-1', name: 'Yayasan Satu', fundraiserId: 'creator-1', registeredById: admin });
      await world.db.insert(fundraisingPermit).values({
        partnerOrganisationId: 'partner-1', number: '1', issuer: 'Dinsos', kinds: ['DONATION'],
        validFrom: new Date('2026-01-01T00:00:00Z'), validTo: new Date('2099-01-01T00:00:00Z'), recordedById: admin,
      });
      await world.db.insert(campaign).values(
        ['campaign-1', 'campaign-2'].map((id) => ({
          id, slug: id, title: id, description: 'd', story: 's', coverImage: '/c.jpg', targetAmount: 1_000_000,
          category: 'bencana', creatorId: 'creator-1', collectingEntityId: 'partner-1', deadline: new Date('2026-12-31T00:00:00Z'),
        })),
      );
      const requests = () => prisma.verificationRequest.findMany({ orderBy: { id: 'asc' } });
      const fundraiser = { userId: 'creator-1', assignments: [] };
      await submitCampaign(world.db, { campaignId: 'campaign-1', truthStatement: true, actor: fundraiser, now: NOW });
      const snapshotAtSubmission = [
        { id: 'identitas-fundraiser', label: 'KTP Fundraiser', required: true, position: 1, ticked: false, requiresDocument: false },
        { id: 'rencana-anggaran', label: 'Rencana anggaran', required: true, position: 2, ticked: false, requiresDocument: false },
        { id: 'bukti-masalah', label: 'Bukti masalah', required: true, position: 3, ticked: false, requiresDocument: false },
      ];
      expect((await requests())[0].checklist).toEqual(snapshotAtSubmission);
      // Requests in every other state, ticked by a Verifier, snapshotted from an older checklist.
      const decidedChecklist = [
        { id: 'rencana-anggaran', label: 'Rencana anggaran (lama)', required: true, position: 1, ticked: true },
        { id: 'bukti-masalah', label: 'Bukti masalah', required: false, position: 2, ticked: false },
      ];
      await world.db.insert(verificationRequest).values([
        { id: 'xx-rejected', campaignId: 'campaign-2', outcome: 'REJECTED', reason: 'Kurang RAB.', checklist: decidedChecklist, isFirst: true },
        { id: 'xx-withdrawn', campaignId: 'campaign-2', outcome: 'WITHDRAWN', checklist: decidedChecklist, isFirst: false },
      ]);
      const before = await requests();

      await editChecklistItem(world.db, { actorId: admin, itemId: 'rencana-anggaran', changes: { label: 'RAB rinci', required: false } });
      await editChecklistItem(world.db, { actorId: admin, itemId: 'identitas-fundraiser', changes: { active: false } });
      await moveChecklistItem(world.db, { actorId: admin, itemId: 'bukti-masalah', direction: 'up' });
      await addChecklistItem(world.db, { actorId: admin, label: 'Surat keterangan RT', required: true });

      expect((await requests())[0].checklist).toEqual(snapshotAtSubmission);
      expect(await requests()).toEqual(before);

      await submitCampaign(world.db, { campaignId: 'campaign-2', truthStatement: true, actor: fundraiser, now: NOW });
      expect((await requests()).find((r) => r.campaignId === 'campaign-2' && r.outcome === 'PENDING')!.checklist).toEqual([
        { id: 'bukti-masalah', label: 'Bukti masalah', required: true, position: 2, ticked: false, requiresDocument: false },
        { id: 'rencana-anggaran', label: 'RAB rinci', required: false, position: 3, ticked: false, requiresDocument: false },
        { id: expect.any(String), label: 'Surat keterangan RT', required: true, position: 4, ticked: false, requiresDocument: false },
      ]);
    });
  });
});
