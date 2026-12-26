// @vitest-environment node
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { refund, registration, volunteerBatch, volunteerTrip } from '@/db/schema';
import { confirmRegistration, expireRegistrationHold } from './trip';
import { addUser } from '../../../tests/support/moderation-world';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';

/**
 * The two Registration writes a Settlement makes, inside its own transaction,
 * on a real Postgres. Every Registration beside the one named is a decoy that
 * must be left exactly as it was.
 */
const NOW = new Date('2026-09-30T10:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;

type Status = 'HOLD' | 'CONFIRMED' | 'CANCELLED' | 'EXPIRED';

describe.skipIf(!TEST_DATABASE_URL)('Trip Fee Settlement and the Registration -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[trip settlement] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('trip_settlement');
    for (const id of ['fundraiser', 'volunteer']) await addUser(world.db, id, id);
  }, 120_000);
  afterAll(async () => {
    await world?.drop();
  }, 60_000);
  beforeEach(async () => {
    await world.db.execute(sql`TRUNCATE "VolunteerTrip" CASCADE`);
  });

  async function seed(
    status: Status,
    options: { batchStatus?: 'OPEN' | 'COMPLETED' | 'CANCELLED'; tripStatus?: 'ACTIVE' | 'SUSPENDED' } = {},
  ) {
    await world.db.insert(volunteerTrip).values({
      id: 'trip-1',
      slug: 'trip-1',
      title: 'T',
      description: 'd',
      story: 's',
      coverImage: '/c.jpg',
      destination: 'x',
      itinerary: 'i',
      tripFeeAmount: 500_000,
      status: options.tripStatus ?? 'ACTIVE',
      fundraiserId: 'fundraiser',
    });
    const batch = (id: string, batchStatus: 'OPEN' | 'COMPLETED' | 'CANCELLED') => ({
      id,
      tripId: 'trip-1',
      startDate: new Date(NOW.getTime() + 30 * DAY_MS),
      endDate: new Date(NOW.getTime() + 33 * DAY_MS),
      registrationDeadline: new Date(NOW.getTime() + 20 * DAY_MS),
      minQuota: 1,
      maxQuota: 10,
      status: batchStatus,
    });
    await world.db
      .insert(volunteerBatch)
      .values([batch('batch-1', options.batchStatus ?? 'OPEN'), batch('batch-other', 'OPEN')]);
    const seat = (id: string, batchId: string, seatStatus: Status) => ({
      id,
      batchId,
      volunteerId: 'volunteer',
      status: seatStatus,
      holdExpiresAt: new Date(NOW.getTime() + 1_000),
      updatedAt: NOW,
    });
    await world.db.insert(registration).values([
      seat('registration-1', 'batch-1', status),
      seat('decoy-same-batch', 'batch-1', 'HOLD'),
      seat('decoy-other-batch', 'batch-other', 'HOLD'),
    ]);
  }

  const confirm = () => world.db.transaction((tx) => confirmRegistration(tx, { registrationId: 'registration-1' }));
  const expire = () => world.db.transaction((tx) => expireRegistrationHold(tx, { registrationId: 'registration-1' }));
  const rows = () =>
    world.db
      .select({ id: registration.id, status: registration.status, updatedAt: registration.updatedAt })
      .from(registration)
      .orderBy(asc(registration.id));
  const statusOfOne = async () => (await rows()).find((r) => r.id === 'registration-1')!.status;
  const decoys = async () => (await rows()).filter((r) => r.id !== 'registration-1');
  const untouched = [
    { id: 'decoy-other-batch', status: 'HOLD', updatedAt: NOW },
    { id: 'decoy-same-batch', status: 'HOLD', updatedAt: NOW },
  ];

  it.each([
    ['HOLD', 'confirmed', 'CONFIRMED'],
    ['CANCELLED', 'cancelled', 'CANCELLED'],
    ['EXPIRED', 'lapsed', 'EXPIRED'],
  ] as const)('confirms a %s Registration as %s, leaving it %s', async (from, outcome, after) => {
    await seed(from);

    expect(await confirm()).toEqual({ outcome });
    expect(await statusOfOne()).toBe(after);
    expect(await decoys()).toEqual(untouched);
  });

  it.each([
    ['COMPLETED', 'lapsed', 'EXPIRED'],
    ['CANCELLED', 'cancelled', 'CANCELLED'],
  ] as const)(
    'does not confirm a HOLD left on a %s Batch: outcome %s, so the money is refunded in full',
    async (batchStatus, outcome, finalStatus) => {
      await seed('HOLD', { batchStatus });

      expect(await confirm()).toEqual({ outcome });
      expect(await statusOfOne()).toBe(finalStatus);
      expect(await decoys()).toEqual(untouched);
    },
  );

  it('answers lapsed for a Registration that is not there', async () => {
    await seed('HOLD');
    const result = await world.db.transaction((tx) => confirmRegistration(tx, { registrationId: 'nope' }));
    expect(result).toEqual({ outcome: 'lapsed' });
    expect(await decoys()).toEqual(untouched);
  });

  it.each([
    ['HOLD', 'EXPIRED'],
    ['CANCELLED', 'CANCELLED'],
    ['CONFIRMED', 'CONFIRMED'],
  ] as const)('expiring the hold leaves a %s Registration %s', async (from, to) => {
    await seed(from);

    await expire();

    expect(await statusOfOne()).toBe(to);
    expect(await decoys()).toEqual(untouched);
  });

  it('takes no lock of its own: it confirms while another session holds the Trip row', async () => {
    await seed('HOLD');
    const other = await world.pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(`SELECT id FROM "VolunteerTrip" WHERE id = 'trip-1' FOR UPDATE`);
      expect(await confirm()).toEqual({ outcome: 'confirmed' });
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
  });

  // Owner decision 2026-09-29: a Suspension has no automatic effect on a
  // Registration that already exists.
  it('still confirms the seat, or expires the hold, while the Trip is Suspended, with no Refund', async () => {
    await seed('HOLD', { tripStatus: 'SUSPENDED' });

    expect(await confirm()).toEqual({ outcome: 'confirmed' });
    await world.db.update(registration).set({ status: 'HOLD' }).where(eq(registration.id, 'registration-1'));
    await expire();

    expect(await statusOfOne()).toBe('EXPIRED');
    expect(await world.db.select().from(refund)).toEqual([]);
    const [trip] = await world.db.select({ status: volunteerTrip.status }).from(volunteerTrip);
    expect(trip!.status).toBe('SUSPENDED');
  });
});
