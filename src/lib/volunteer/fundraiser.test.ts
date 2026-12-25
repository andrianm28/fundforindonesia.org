import { beforeEach, describe, it, expect } from 'vitest';
import { setUpVolunteerReadDb, TEST_DATABASE_URL } from '../../../tests/support/volunteer-read-world';
import { volunteerTripStatusChange } from '@/db/schema';
import { getFundraiserTripDetail, listFundraiserTrips } from './fundraiser';

const NOW = new Date('2026-12-10T00:00:00Z');

const world = setUpVolunteerReadDb('volunteer_fundraiser');

type Change = { id: string; action: 'SUBMISSION_REJECTED' | 'SUBMITTED'; reason: string; createdAt: Date };

/** A Rejected Trip `sumba` owned by `owner-1`, with one ended Batch and one confirmed Volunteer. */
async function tripRecord({ status = 'REJECTED' as 'REJECTED' | 'ACTIVE', changes = [] as Change[] } = {}) {
  await world.user('owner-1');
  await world.user('vol-budi', 'Budi');
  await world.trip({ slug: 'sumba', title: 'Mengajar di Sumba', destination: 'Sumba', status, fundraiserId: 'owner-1' });
  await world.batch({
    id: 'b1',
    startDate: new Date('2026-12-01T00:00:00Z'),
    endDate: new Date('2026-12-05T00:00:00Z'),
    maxQuota: 10,
    minQuota: 2,
  });
  await world.registration({ id: 'r1', batchId: 'b1', volunteerId: 'vol-budi' });
  const all: Change[] = [
    { id: 'c1', action: 'SUBMISSION_REJECTED', reason: 'Itinerary kurang jelas', createdAt: new Date('2026-11-02T00:00:00Z') },
    ...changes,
  ];
  for (const change of all) {
    await world.db().insert(volunteerTripStatusChange).values({
      tripId: 'trip-1',
      fromStatus: 'SUBMITTED',
      toStatus: 'REJECTED',
      capacity: 'VERIFIER',
      ...change,
    });
  }
  return world.db();
}

describe.skipIf(!TEST_DATABASE_URL)('getFundraiserTripDetail', () => {
  beforeEach(() => world.reset());

  it('returns the owner their Trip with the newest rejection reason while Rejected', async () => {
    const detail = await getFundraiserTripDetail(await tripRecord(), 'owner-1', 'sumba', NOW);
    expect(detail).toMatchObject({ slug: 'sumba', editable: true, rejectionReason: 'Itinerary kurang jelas' });
    expect(detail?.batches[0]).toMatchObject({ ended: true, roster: [{ id: 'r1', name: 'Budi', attended: false }] });
  });

  it('asks only for the newest SUBMISSION_REJECTED change', async () => {
    const db = await tripRecord({
      changes: [
        { id: 'c0', action: 'SUBMISSION_REJECTED', reason: 'Alasan lama', createdAt: new Date('2026-11-01T00:00:00Z') },
        { id: 'c2', action: 'SUBMITTED', reason: 'Bukan penolakan', createdAt: new Date('2026-11-03T00:00:00Z') },
      ],
    });
    const detail = await getFundraiserTripDetail(db, 'owner-1', 'sumba', NOW);
    expect(detail?.rejectionReason).toBe('Itinerary kurang jelas');
  });

  it('shows no reason once the Trip is no longer Rejected, and calls Active uneditable', async () => {
    const detail = await getFundraiserTripDetail(await tripRecord({ status: 'ACTIVE' }), 'owner-1', 'sumba', NOW);
    expect(detail).toMatchObject({ editable: false, rejectionReason: null });
  });

  it('answers null for a Trip owned by someone else, and for none', async () => {
    const db = await tripRecord();
    expect(await getFundraiserTripDetail(db, 'stranger', 'sumba', NOW)).toBeNull();
    expect(await getFundraiserTripDetail(db, 'owner-1', 'nope', NOW)).toBeNull();
  });

  it('marks a Batch not ended before its endDate', async () => {
    const early = new Date('2026-12-02T00:00:00Z');
    const detail = await getFundraiserTripDetail(await tripRecord(), 'owner-1', 'sumba', early);
    expect(detail?.batches[0].ended).toBe(false);
  });

  it('counts a seat for CONFIRMED and unexpired HOLD only, in the order they registered', async () => {
    const db = await tripRecord();
    const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 0, minute));
    await world.registration({ id: 'hold', batchId: 'b1', status: 'HOLD', holdExpiresAt: new Date(NOW.getTime() + 1), createdAt: at(1) });
    await world.registration({ id: 'lapsed', batchId: 'b1', status: 'HOLD', holdExpiresAt: NOW, createdAt: at(2) });
    await world.registration({ id: 'gone', batchId: 'b1', status: 'CANCELLED', createdAt: at(3) });
    await world.registration({ id: 'early', batchId: 'b1', volunteerId: 'vol-budi', createdAt: at(0) });

    const detail = await getFundraiserTripDetail(db, 'owner-1', 'sumba', NOW);

    expect(detail?.batches[0].seatsUsed).toBe(3);
    expect(detail?.batches[0].roster.map((r) => r.id)).toEqual(['early', 'r1']);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('listFundraiserTrips', () => {
  beforeEach(() => world.reset());

  it('lists only the caller\'s Trips, in every status, with their Batch count', async () => {
    await world.user('owner-1');
    await world.trip({ id: 'a', slug: 'a', title: 'A', destination: 'X', status: 'DRAFT', fundraiserId: 'owner-1' });
    await world.batch({ id: 'a1', tripId: 'a' });
    await world.batch({ id: 'a2', tripId: 'a' });
    await world.trip({ id: 'other', slug: 'other' });

    const list = await listFundraiserTrips(world.db(), 'owner-1');

    expect(list).toEqual([{ slug: 'a', title: 'A', destination: 'X', status: 'DRAFT', batchCount: 2 }]);
  });
});
