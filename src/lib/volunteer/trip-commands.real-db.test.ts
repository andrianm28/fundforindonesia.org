// @vitest-environment node
import { asc, eq, sql } from 'drizzle-orm';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  identityVerification,
  notification,
  registration,
  user,
  volunteerBatch,
  volunteerCertificate,
  volunteerTrip,
  volunteerTripStatusChange,
} from '@/db/schema';
import { PrismaClient } from '@/generated/prisma/client';
import { SameAdminLiftError } from '@/lib/campaign-lifecycle-errors';
import { lockAndLoad, lockAndLoadTripDrizzle } from '@/lib/subject-guard';
import {
  AlreadyRegisteredError,
  BatchFullError,
  BatchNotFoundError,
  BatchNotOpenError,
  CertificateNameMissingError,
  HoldLimitReachedError,
  RegistrationNotCancellableError,
  TripNotSubmittedError,
  TripNotSuspendableError,
  TripNotSuspendedError,
} from '@/lib/volunteer-trip-errors';
import {
  cancelBatch,
  cancelRegistration,
  completeBatch,
  createBatch,
  decideTripSubmission,
  editBatch,
  holdRegistration,
  liftTripSuspension,
  lockBatch,
  lockLiveRegistrations,
  submitTrip,
  suspendTrip,
  writeOpenBatch,
} from './trip';
import { blockedStatements } from '../../../tests/support/lock-wait';
import { addUser } from '../../../tests/support/moderation-world';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';

/**
 * The Volunteer Trip commands on a real Postgres: what each writes, what it
 * leaves alone, and what two of them at once do. Every row a condition must
 * exclude is a decoy that stays exactly as it was.
 */
const NOW = new Date('2026-09-30T10:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const OLD = new Date('2020-01-01T00:00:00Z');
const at = (days: number) => new Date(NOW.getTime() + days * DAY);

const verifier = { userId: 'verifier', assignments: ['VERIFIER' as const] };
const admin = { userId: 'admin', assignments: ['ADMIN' as const] };
const admin2 = { userId: 'admin2', assignments: ['ADMIN' as const] };
const fundraiser = { userId: 'fundraiser', assignments: [] };

describe.skipIf(!TEST_DATABASE_URL)('Volunteer Trip commands -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[trip commands] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;
  let prisma: PrismaClient;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('trip_commands');
    prisma = new PrismaClient({ adapter: new PrismaPg(world.pool) });
    for (const id of ['fundraiser', 'other', 'verifier', 'admin', 'admin2']) await addUser(world.db, id, id);
    for (let i = 1; i <= 6; i++) await addUser(world.db, `v${i}`, `Volunteer ${i}`);
    await addUser(world.db, 'blank', '  ');
  }, 120_000);
  afterAll(async () => {
    await prisma?.$disconnect();
    await world?.drop();
  }, 60_000);
  beforeEach(async () => {
    await world.db.execute(
      sql`TRUNCATE "VolunteerCertificate", "VolunteerTripStatusChange", "VolunteerTrip", "Notification", "IdentityVerification" CASCADE`,
    );
  });

  async function trip(id: string, over: Partial<typeof volunteerTrip.$inferInsert> = {}) {
    await world.db.insert(volunteerTrip).values({
      id,
      slug: id,
      title: `Title ${id}`,
      description: 'd',
      story: 's',
      coverImage: '/c.jpg',
      destination: `Destination ${id}`,
      itinerary: 'i',
      tripFeeAmount: 500_000,
      status: 'ACTIVE',
      fundraiserId: 'fundraiser',
      updatedAt: OLD,
      ...over,
    });
  }

  async function batch(id: string, tripId: string, over: Partial<typeof volunteerBatch.$inferInsert> = {}) {
    await world.db.insert(volunteerBatch).values({
      id,
      tripId,
      startDate: at(30),
      endDate: at(33),
      registrationDeadline: at(20),
      maxQuota: 5,
      minQuota: 1,
      updatedAt: OLD,
      ...over,
    });
  }

  async function seat(
    id: string,
    batchId: string,
    volunteerId: string,
    status: 'HOLD' | 'CONFIRMED' | 'CANCELLED' | 'EXPIRED',
    over: Partial<typeof registration.$inferInsert> = {},
  ) {
    await world.db
      .insert(registration)
      .values({ id, batchId, volunteerId, status, holdExpiresAt: at(1), updatedAt: OLD, ...over });
  }

  const trips = () => world.db.select().from(volunteerTrip).orderBy(asc(volunteerTrip.id));
  const batches = () => world.db.select().from(volunteerBatch).orderBy(asc(volunteerBatch.id));
  const seats = () => world.db.select().from(registration).orderBy(asc(registration.id));
  const seatStatuses = async () => Object.fromEntries((await seats()).map((r) => [r.id, r.status]));
  const logs = () =>
    world.db.select().from(volunteerTripStatusChange).orderBy(asc(volunteerTripStatusChange.createdAt));
  const notes = () => world.db.select().from(notification);
  const settled = async <T>(calls: Promise<T>[]) => {
    const results = await Promise.allSettled(calls);
    return {
      won: results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : [])),
      lost: results.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : [])),
    };
  };

  /**
   * Starts `calls` while a second session holds the row, and lets it go once
   * all of them are waiting. What they wait on must be the lock itself: without
   * FOR UPDATE they would only block later, at their own write.
   */
  async function whileRowHeld<T>(table: 'VolunteerTrip' | 'VolunteerBatch', id: string, calls: () => Promise<T>[]) {
    const holder = await world.pool.connect();
    let started: Promise<T>[] = [];
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT id FROM "${table}" WHERE id = $1 FOR UPDATE`, [id]);
      started = calls();
      const outcome = settled(started);
      const waiting = await blockedStatements(world.pool, started.length, Promise.race(started));
      expect(waiting).toHaveLength(started.length);
      for (const statement of waiting) {
        expect(statement).toMatch(new RegExp(`FROM "${table}" WHERE [^;]* FOR UPDATE`));
      }
      await holder.query('COMMIT');
      return await outcome;
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await Promise.allSettled(started);
    }
  }

  it('writes a submission with its edits and log, and leaves every other Trip as it was', async () => {
    await trip('t1', { status: 'DRAFT' });
    await trip('t2', { status: 'DRAFT' });
    const [, decoy] = await trips();

    const { trip: result } = await submitTrip(world.db, {
      tripId: 't1',
      actor: fundraiser,
      edits: { title: 'New', description: undefined },
      now: NOW,
    });

    const [written, untouched] = await trips();
    expect(result).toEqual(written);
    expect(written).toMatchObject({ status: 'SUBMITTED', title: 'New', description: 'd' });
    expect(written!.updatedAt.getTime()).toBeGreaterThan(OLD.getTime());
    expect(untouched).toEqual(decoy);
    expect(await logs()).toEqual([
      {
        id: expect.any(String),
        tripId: 't1',
        action: 'SUBMITTED',
        fromStatus: 'DRAFT',
        toStatus: 'SUBMITTED',
        actorId: 'fundraiser',
        capacity: 'FUNDRAISER',
        reason: null,
        createdAt: NOW,
      },
    ]);
  });

  it('lets only one of two Verifiers decide a Trip, writing one log, one notification and one identity row', async () => {
    await trip('t1', { status: 'SUBMITTED' });

    const { won, lost } = await whileRowHeld<unknown>('VolunteerTrip', 't1', () => [
      decideTripSubmission(world.db, { tripId: 't1', actor: verifier, decision: 'approve', now: NOW }),
      decideTripSubmission(world.db, { tripId: 't1', actor: verifier, decision: 'reject', reason: 'no', now: NOW }),
    ]);

    expect(won).toHaveLength(1);
    expect(lost).toEqual([expect.any(TripNotSubmittedError)]);
    const [after] = await trips();
    expect(await logs()).toHaveLength(1);
    expect(await notes()).toEqual([
      expect.objectContaining({ userId: 'fundraiser', link: '/volunteer-trip/t1', isRead: false }),
    ]);
    expect(await world.db.select().from(identityVerification)).toHaveLength(after!.status === 'ACTIVE' ? 1 : 0);
  });

  it('keeps the first identity record when a later Trip of the same Fundraiser is approved', async () => {
    await trip('t1', { status: 'SUBMITTED' });
    await trip('t2', { status: 'SUBMITTED' });
    await decideTripSubmission(world.db, { tripId: 't1', actor: verifier, decision: 'approve', now: NOW });
    await decideTripSubmission(world.db, { tripId: 't2', actor: verifier, decision: 'approve', now: at(1) });

    expect(await world.db.select().from(identityVerification)).toEqual([
      expect.objectContaining({ userId: 'fundraiser', verifierId: 'verifier', verifiedAt: NOW }),
    ]);
  });

  it('writes nothing when the notification cannot be written', async () => {
    await trip('t1', { status: 'SUBMITTED' });
    await world.db.execute(sql`ALTER TABLE "Notification" ADD CONSTRAINT no_rows CHECK (false)`);
    try {
      await expect(
        decideTripSubmission(world.db, { tripId: 't1', actor: verifier, decision: 'approve', now: NOW }),
      ).rejects.toThrow();
    } finally {
      await world.db.execute(sql`ALTER TABLE "Notification" DROP CONSTRAINT no_rows`);
    }

    expect((await trips())[0]).toMatchObject({ status: 'SUBMITTED', updatedAt: OLD });
    expect(await logs()).toEqual([]);
    expect(await world.db.select().from(identityVerification)).toEqual([]);
  });

  it('suspends once when two Admins act at once', async () => {
    await trip('t1');
    const { won, lost } = await whileRowHeld('VolunteerTrip', 't1', () => [
      suspendTrip(world.db, { tripId: 't1', actor: admin, reason: 'a', now: NOW }),
      suspendTrip(world.db, { tripId: 't1', actor: admin2, reason: 'b', now: NOW }),
    ]);
    expect(won).toHaveLength(1);
    expect(lost).toEqual([expect.any(TripNotSuspendableError)]);
    expect(await logs()).toHaveLength(1);
    expect(await notes()).toHaveLength(1);
  });

  it('reads the newest SUSPENDED row of that Trip alone when lifting', async () => {
    await trip('t1', { status: 'SUSPENDED' });
    await trip('t2', { status: 'SUSPENDED' });
    const log = (
      tripId: string,
      action: 'SUSPENDED' | 'SUSPENSION_LIFTED',
      actorId: string,
      createdAt: Date,
      fromStatus: 'ACTIVE' | 'DRAFT' = 'ACTIVE',
    ) =>
      world.db
        .insert(volunteerTripStatusChange)
        .values({ tripId, action, actorId, createdAt, fromStatus, toStatus: 'SUSPENDED', capacity: 'ADMIN' });
    await log('t1', 'SUSPENDED', 'admin2', at(-9), 'DRAFT'); // older
    await log('t1', 'SUSPENDED', 'admin', at(-3)); // the one to read
    await log('t1', 'SUSPENSION_LIFTED', 'admin2', at(-2), 'DRAFT'); // newer, another action
    await log('t2', 'SUSPENDED', 'admin2', at(-1), 'DRAFT'); // newer, another Trip

    await expect(liftTripSuspension(world.db, { tripId: 't1', actor: admin, reason: 'r', now: NOW })).rejects.toThrow(
      SameAdminLiftError,
    );
    const { won, lost } = await settled([
      liftTripSuspension(world.db, { tripId: 't1', actor: admin2, reason: 'r', now: NOW }),
      liftTripSuspension(world.db, { tripId: 't1', actor: admin2, reason: 'r', now: NOW }),
    ]);

    expect(won).toHaveLength(1);
    expect(lost).toEqual([expect.any(TripNotSuspendedError)]);
    expect((await trips()).map((t) => t.status)).toEqual(['ACTIVE', 'SUSPENDED']);
  });

  it('refuses to overwrite a status written between the read under the lock and the cancel', async () => {
    await trip('t1');
    await batch('b1', 't1');
    await seat('r1', 'b1', 'v1', 'HOLD');
    // No second session can write past the Registration lock, so the writer
    // that skipped it is put inside the command's own transaction.
    const interleaved = {
      transaction: (run: (tx: unknown) => Promise<unknown>) =>
        world.db.transaction((tx) => {
          const read = tx.query.registration.findFirst.bind(tx.query.registration);
          tx.query.registration.findFirst = (async (config: Parameters<typeof read>[0]) => {
            const row = await read(config);
            if (config?.with && 'payments' in config.with) {
              await tx.update(registration).set({ status: 'EXPIRED' }).where(eq(registration.id, 'r1'));
            }
            return row;
          }) as unknown as typeof tx.query.registration.findFirst;
          return run(tx);
        }),
    };

    await expect(
      cancelRegistration(interleaved as never, { registrationId: 'r1', actor: { userId: 'v1' }, now: NOW }),
    ).rejects.toThrow(RegistrationNotCancellableError);
  });

  it('adds an OPEN Batch with the given fields and returns the row it wrote', async () => {
    await trip('t1');
    const { batch: added } = await createBatch(world.db, {
      tripId: 't1',
      actor: fundraiser,
      fields: { startDate: at(30), endDate: at(33), registrationDeadline: at(20), maxQuota: 4, minQuota: 2 },
      now: NOW,
    });
    expect(await batches()).toEqual([added]);
    expect(added).toMatchObject({ tripId: 't1', status: 'OPEN', maxQuota: 4, minQuota: 2, createdAt: expect.any(Date) });
  });

  it('waits for the Batch row before judging an edit', async () => {
    await trip('t1');
    await batch('b1', 't1');
    const { won } = await whileRowHeld('VolunteerBatch', 'b1', () => [
      editBatch(world.db, { tripId: 't1', batchId: 'b1', actor: fundraiser, edits: { maxQuota: 4 }, now: NOW }),
    ]);
    expect(won).toHaveLength(1);
  });

  it('locks no Batch of another Trip, through either command', async () => {
    await trip('t1');
    await trip('t2');
    await batch('b2', 't2');
    const params = { tripId: 't1', batchId: 'b2', actor: fundraiser, now: NOW };

    await expect(editBatch(world.db, { ...params, edits: { maxQuota: 9 } })).rejects.toThrow(BatchNotFoundError);
    await expect(cancelBatch(world.db, params)).rejects.toThrow(BatchNotFoundError);
    expect((await batches())[0]).toMatchObject({ status: 'OPEN', maxQuota: 5, updatedAt: OLD });
  });

  it('writes nothing, not even updatedAt, for an edit that changes nothing', async () => {
    await trip('t1');
    await batch('b1', 't1');
    const before = await batches();

    const { batch: result } = await editBatch(world.db, {
      tripId: 't1',
      batchId: 'b1',
      actor: fundraiser,
      edits: { maxQuota: undefined },
      now: NOW,
    });

    expect(await batches()).toEqual(before);
    expect(result).toEqual(before[0]);
  });

  it('counts only that Batch\'s live seats when judging an edit', async () => {
    await trip('t1');
    await batch('b1', 't1', { maxQuota: 5 });
    await batch('b2', 't1');
    await seat('confirmed', 'b1', 'v1', 'CONFIRMED', { holdExpiresAt: at(-1) });
    await seat('held', 'b1', 'v2', 'HOLD');
    await seat('lapsed', 'b1', 'v3', 'HOLD', { holdExpiresAt: NOW });
    await seat('cancelled', 'b1', 'v4', 'CANCELLED');
    await seat('elsewhere', 'b2', 'v5', 'CONFIRMED');
    await seat('elsewhere-lapsed', 'b2', 'v6', 'HOLD', { holdExpiresAt: at(-1) });
    const edit = (maxQuota: number) =>
      editBatch(world.db, { tripId: 't1', batchId: 'b1', actor: fundraiser, edits: { maxQuota }, now: NOW });

    await expect(edit(1)).rejects.toThrow('kursi terpakai (2)');
    await edit(2);
    expect(await seatStatuses()).toEqual({
      cancelled: 'CANCELLED',
      confirmed: 'CONFIRMED',
      elsewhere: 'CONFIRMED',
      'elsewhere-lapsed': 'HOLD',
      held: 'HOLD',
      lapsed: 'EXPIRED',
    });
    await expect(
      editBatch(world.db, { tripId: 't1', batchId: 'b1', actor: fundraiser, edits: { minQuota: 2 }, now: NOW }),
    ).rejects.toThrow('CONFIRMED (1)');
  });

  it('never oversells the last seat against a hold that has just lapsed', async () => {
    await trip('t1');
    await batch('b1', 't1', { maxQuota: 1 });
    await seat('stale', 'b1', 'v1', 'HOLD', { holdExpiresAt: NOW });

    const { won, lost } = await settled(
      ['v2', 'v3', 'v4', 'v5', 'v6'].map((volunteerId) =>
        holdRegistration(world.db, { tripId: 't1', batchId: 'b1', volunteerId, now: NOW }),
      ),
    );

    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(4);
    for (const error of lost) expect(error).toBeInstanceOf(BatchFullError);
    const live = (await seats()).filter((r) => r.status === 'HOLD');
    expect(live).toHaveLength(1);
    expect((await seatStatuses()).stale).toBe('EXPIRED');
  });

  it('counts only the seats of this Batch, this Volunteer and unlapsed holds, and writes the hold', async () => {
    await trip('t1');
    await batch('b1', 't1', { maxQuota: 2 });
    await batch('b2', 't1');
    await batch('b3', 't1');
    await seat('cancelled', 'b1', 'v1', 'CANCELLED');
    await seat('expired', 'b1', 'v2', 'EXPIRED');
    await seat('other-batch', 'b2', 'v1', 'CONFIRMED');
    await seat('own-paid', 'b3', 'v1', 'CONFIRMED');
    await seat('own-lapsed', 'b3', 'v1', 'HOLD', { holdExpiresAt: NOW });
    await seat('own-live', 'b2', 'v1', 'HOLD');
    await seat('others-live', 'b2', 'v3', 'HOLD');
    await seat('others-live-2', 'b3', 'v3', 'HOLD');
    await seat('taken', 'b1', 'v4', 'CONFIRMED');

    const { registration: held, tripFeeAmount } = await holdRegistration(world.db, {
      tripId: 't1',
      batchId: 'b1',
      volunteerId: 'v1',
      now: NOW,
    });

    expect(tripFeeAmount).toBe(500_000);
    expect(held).toMatchObject({ volunteerId: 'v1', batchId: 'b1', status: 'HOLD', attended: false });
    expect(held.holdExpiresAt).toEqual(new Date(NOW.getTime() + 30 * 60 * 1000));
    expect((await seats()).find((r) => r.id === held.id)).toEqual(held);
    // Lapsed holds of other Batches are not this hold's business.
    expect((await seatStatuses())['own-lapsed']).toBe('HOLD');
    await expect(
      holdRegistration(world.db, { tripId: 't1', batchId: 'b3', volunteerId: 'v1', now: NOW }),
    ).rejects.toThrow(AlreadyRegisteredError);
    await expect(
      holdRegistration(world.db, { tripId: 't1', batchId: 'b1', volunteerId: 'v5', now: NOW }),
    ).rejects.toThrow(BatchFullError);
    await batch('b4', 't1');
    await expect(
      holdRegistration(world.db, { tripId: 't1', batchId: 'b4', volunteerId: 'v1', now: NOW }),
    ).rejects.toThrow(HoldLimitReachedError);
  });

  it('gives one Volunteer one seat when they ask many times at once', async () => {
    await trip('t1');
    await batch('b1', 't1');
    const { won, lost } = await settled(
      Array.from({ length: 4 }, () =>
        holdRegistration(world.db, { tripId: 't1', batchId: 'b1', volunteerId: 'v1', now: NOW }),
      ),
    );
    expect(won).toHaveLength(1);
    for (const error of lost) expect(error).toBeInstanceOf(AlreadyRegisteredError);
    expect(await seats()).toHaveLength(1);
  });

  it('completes a Batch: attendance, lapsed holds and one certificate, once, for that Batch only', async () => {
    await trip('t1');
    await batch('b1', 't1', { startDate: at(-5), endDate: at(-1), registrationDeadline: at(-9) });
    await batch('b2', 't1');
    await seat('came', 'b1', 'v1', 'CONFIRMED');
    await seat('absent', 'b1', 'v2', 'CONFIRMED');
    await seat('held', 'b1', 'v3', 'HOLD');
    await seat('left', 'b1', 'v4', 'CANCELLED');
    await seat('elsewhere', 'b2', 'v5', 'CONFIRMED');
    await seat('elsewhere-held', 'b2', 'v6', 'HOLD');
    const params = { tripId: 't1', batchId: 'b1', actor: fundraiser, now: NOW };

    await expect(completeBatch(world.db, { ...params, attendedRegistrationIds: ['elsewhere'] })).rejects.toThrow(
      'CONFIRMED pada Batch ini',
    );
    const { won, lost } = await settled([
      completeBatch(world.db, { ...params, attendedRegistrationIds: ['came', 'came'] }),
      completeBatch(world.db, { ...params, attendedRegistrationIds: ['came'] }),
    ]);

    expect(won).toHaveLength(1);
    expect(lost).toEqual([expect.any(BatchNotOpenError)]);
    expect((await batches()).map((b) => b.status)).toEqual(['COMPLETED', 'OPEN']);
    expect((await seats()).map((r) => [r.id, r.status, r.attended])).toEqual([
      ['absent', 'CONFIRMED', false],
      ['came', 'CONFIRMED', true],
      ['elsewhere', 'CONFIRMED', false],
      ['elsewhere-held', 'HOLD', false],
      ['held', 'EXPIRED', false],
      ['left', 'CANCELLED', false],
    ]);
    expect(await world.db.select().from(volunteerCertificate)).toEqual([
      {
        id: expect.any(String),
        registrationId: 'came',
        code: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
        volunteerName: 'Volunteer 1',
        tripTitle: 'Title t1',
        destination: 'Destination t1',
        batchStartDate: at(-5),
        batchEndDate: at(-1),
        organizerName: 'fundraiser',
        issuedAt: NOW,
      },
    ]);
  });

  it('leaves the Batch OPEN and unmarked when a certificate cannot be issued', async () => {
    await trip('t1');
    await batch('b1', 't1', { startDate: at(-5), endDate: at(-1), registrationDeadline: at(-9) });
    await seat('nameless', 'b1', 'blank', 'CONFIRMED');
    await seat('held', 'b1', 'v1', 'HOLD');
    const before = [await batches(), await seats()];

    await expect(
      completeBatch(world.db, {
        tripId: 't1',
        batchId: 'b1',
        actor: fundraiser,
        attendedRegistrationIds: ['nameless'],
        now: NOW,
      }),
    ).rejects.toThrow(CertificateNameMissingError);

    expect([await batches(), await seats()]).toEqual(before);
    expect(await world.db.select().from(volunteerCertificate)).toEqual([]);
    expect((await world.db.select({ id: user.id }).from(user).where(eq(user.id, 'blank'))).length).toBe(1);
  });

  it('never both completes and cancels a Batch, one on each client', async () => {
    for (let round = 0; round < 4; round++) {
      await trip(`t${round}`);
      await batch(`b${round}`, `t${round}`, { startDate: at(-5), endDate: at(-1), registrationDeadline: at(-9), minQuota: 3 });
      await seat(`r${round}`, `b${round}`, 'v1', 'HOLD');
      const params = { tripId: `t${round}`, batchId: `b${round}`, actor: fundraiser, now: NOW };
      const { won, lost } = await settled<unknown>([
        completeBatch(world.db, { ...params, attendedRegistrationIds: [] }),
        cancelBatch(world.db, params),
      ]);
      expect(won).toHaveLength(1);
      expect(lost).toEqual([expect.any(BatchNotOpenError)]);
    }
  });

  it('locks and reads a Trip', async () => {
    await trip('t1', { status: 'SUSPENDED' });
    await trip('t2');
    const state = { kind: 'trip', id: 't1', ownerId: 'fundraiser', isDemo: false, effectiveStatus: 'SUSPENDED' };
    expect(await world.db.transaction((tx) => lockAndLoadTripDrizzle(tx, 't1'))).toEqual(state);
    expect(await world.db.transaction((tx) => lockAndLoad(tx, { type: 'trip', tripId: 't1' }, NOW))).toEqual(state);
    expect(await world.db.transaction((tx) => lockAndLoadTripDrizzle(tx, 'none'))).toBeNull();
  });

  describe('the Batch and Registration locks', () => {
    const lockedT1 = { id: 't1' } as Parameters<typeof lockBatch>[1];
    /** What the work returns (or throws) and the rows it leaves. */
    async function outcome(work: (tx: Parameters<typeof lockBatch>[0]) => Promise<unknown>) {
      const returned = await world.db.transaction((tx) => work(tx)).catch((error: unknown) => error);
      return { returned, rows: await batches() };
    }

    beforeEach(async () => {
      // A fixed clock, so updatedAt compares exactly.
      vi.useFakeTimers({ toFake: ['Date'], now: NOW });
      await trip('t1');
      await trip('t2');
      await batch('b1', 't1', { createdAt: OLD });
      await batch('b2', 't2', { createdAt: OLD });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('locks and reads the same Batch, and none of another Trip', async () => {
      const own = await outcome((tx) => lockBatch(tx, lockedT1, 'b1'));
      expect(own.returned).toEqual(own.rows[0]);
      const other = await outcome((tx) => lockBatch(tx, lockedT1, 'b2'));
      expect(other.returned).toBeInstanceOf(BatchNotFoundError);
    });

    it.each([
      ['a quota', { maxQuota: 9 }],
      ['a status', { status: 'CANCELLED' as const }],
      ['nothing', {}],
    ])('writes %s the same to an OPEN Batch', async (_, data) => {
      const [open, decoy] = await batches();
      const { returned, rows } = await outcome((tx) => writeOpenBatch(tx, open!, data));

      const updatedAt = Object.keys(data).length === 0 ? OLD : NOW;
      expect(rows).toEqual([{ ...open, ...data, updatedAt }, decoy]);
      expect(returned).toEqual(rows[0]);
    });

    it('refuses the same way to write a Batch that is no longer OPEN', async () => {
      const [open] = await batches();
      await world.db.update(volunteerBatch).set({ status: 'COMPLETED' }).where(eq(volunteerBatch.id, 'b1'));
      const before = await batches();

      const { returned, rows } = await outcome((tx) => writeOpenBatch(tx, open!, { maxQuota: 9 }));

      expect(returned).toBeInstanceOf(BatchNotOpenError);
      expect(rows).toEqual(before);
    });

    it('locks the same live Registrations of that Batch, in id order', async () => {
      await seat('z-held', 'b1', 'v1', 'HOLD');
      await seat('a-paid', 'b1', 'v2', 'CONFIRMED');
      await seat('cancelled', 'b1', 'v3', 'CANCELLED');
      await seat('expired', 'b1', 'v4', 'EXPIRED');
      await seat('elsewhere', 'b2', 'v5', 'CONFIRMED');

      const { returned } = await outcome((tx) => lockLiveRegistrations(tx, 'b1'));

      expect(returned).toEqual([
        { id: 'a-paid', status: 'CONFIRMED' },
        { id: 'z-held', status: 'HOLD' },
      ]);
    });
  });
});
