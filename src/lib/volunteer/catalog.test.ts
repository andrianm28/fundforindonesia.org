import { beforeEach, describe, it, expect } from 'vitest';
import { setUpVolunteerReadDb, TEST_DATABASE_URL } from '../../../tests/support/volunteer-read-world';
import { getTripDetail, listCatalogTrips } from './catalog';

/**
 * The public Volunteer Trip catalog and detail read (ticket 33). Seats left
 * count HOLD (unexpired) and CONFIRMED Registrations against maxQuota, the
 * same occupancy holdRegistration enforces.
 */

const NOW = new Date('2026-10-01T00:00:00Z');
const FUTURE_DEADLINE = new Date('2026-11-20T00:00:00Z');
const PAST_DEADLINE = new Date('2026-09-20T00:00:00Z');

const world = setUpVolunteerReadDb('volunteer_catalog');

type Seed = {
  trips?: Parameters<typeof world.trip>[0][];
  batches?: Parameters<typeof world.batch>[0][];
  registrations?: Parameters<typeof world.registration>[0][];
};

async function seeded({ trips = [], batches = [], registrations = [] }: Seed) {
  for (const t of trips) await world.trip(t);
  for (const b of batches) await world.batch(b);
  for (const r of registrations) await world.registration(r);
  return world.db();
}

describe.skipIf(!TEST_DATABASE_URL)('listCatalogTrips', () => {
  beforeEach(() => world.reset());

  it('lists an ACTIVE Trip with an OPEN Batch before its deadline, with the nearest Batch start', async () => {
    const db = await seeded({
      trips: [{}],
      batches: [
        { id: 'late', startDate: new Date('2027-02-01T00:00:00Z'), registrationDeadline: FUTURE_DEADLINE },
        { id: 'near', startDate: new Date('2026-12-01T00:00:00Z'), registrationDeadline: FUTURE_DEADLINE },
      ],
    });

    const cards = await listCatalogTrips(db, NOW);

    expect(cards).toEqual([
      {
        slug: 'mengajar-di-pulau-terpencil',
        title: 'Mengajar di Pulau Terpencil',
        destination: 'Pulau Sebatik',
        coverImage: 'https://example.com/cover.jpg',
        tripFeeAmount: 2_500_000,
        nearestBatchStart: new Date('2026-12-01T00:00:00Z'),
      },
    ]);
  });

  it.each(['DRAFT', 'SUBMITTED', 'REJECTED', 'SUSPENDED', 'CANCELLED'] as const)('leaves out a %s Trip', async (status) => {
    const db = await seeded({ trips: [{ status }], batches: [{ registrationDeadline: FUTURE_DEADLINE }] });

    expect(await listCatalogTrips(db, NOW)).toEqual([]);
  });

  it('leaves out an ACTIVE Trip whose only Batches are past their deadline or not OPEN', async () => {
    const db = await seeded({
      trips: [{}],
      batches: [
        { id: 'past', registrationDeadline: PAST_DEADLINE },
        { id: 'closed', status: 'CANCELLED', registrationDeadline: FUTURE_DEADLINE },
      ],
    });

    expect(await listCatalogTrips(db, NOW)).toEqual([]);
  });

  it('ignores a past-deadline Batch when choosing the nearest start', async () => {
    const db = await seeded({
      trips: [{}],
      batches: [
        { id: 'past', startDate: new Date('2026-10-10T00:00:00Z'), registrationDeadline: PAST_DEADLINE },
        { id: 'ok', startDate: new Date('2027-01-10T00:00:00Z'), registrationDeadline: FUTURE_DEADLINE },
      ],
    });

    const [card] = await listCatalogTrips(db, NOW);

    expect(card.nearestBatchStart).toEqual(new Date('2027-01-10T00:00:00Z'));
  });
});

describe.skipIf(!TEST_DATABASE_URL)('getTripDetail', () => {
  beforeEach(() => world.reset());

  it('answers null for a Trip that is not ACTIVE, and for an unknown slug', async () => {
    const db = await seeded({ trips: [{ status: 'SUBMITTED' }], batches: [{}] });

    expect(await getTripDetail(db, 'mengajar-di-pulau-terpencil', NOW)).toBeNull();
    expect(await getTripDetail(db, 'tidak-ada', NOW)).toBeNull();
  });

  it("returns the Trip with each OPEN Batch's seats left, deadline and whether it takes Registrations", async () => {
    const db = await seeded({
      trips: [{}],
      batches: [
        { id: 'b1', maxQuota: 3, registrationDeadline: FUTURE_DEADLINE },
        {
          id: 'full',
          maxQuota: 1,
          startDate: new Date('2027-01-01T00:00:00Z'),
          registrationDeadline: FUTURE_DEADLINE,
        },
        { id: 'lapsed', startDate: new Date('2027-02-01T00:00:00Z'), registrationDeadline: PAST_DEADLINE },
        { id: 'cancelled', status: 'CANCELLED', registrationDeadline: FUTURE_DEADLINE },
      ],
      registrations: [
        { id: 'r1', batchId: 'b1', status: 'CONFIRMED' },
        { id: 'r2', batchId: 'b1', status: 'HOLD', holdExpiresAt: new Date('2026-10-01T00:10:00Z') },
        // A HOLD past its window frees its seat, as expireLapsedHolds does.
        { id: 'r3', batchId: 'b1', status: 'HOLD', holdExpiresAt: new Date('2026-09-30T00:00:00Z') },
        { id: 'r4', batchId: 'b1', status: 'CANCELLED' },
        { id: 'r5', batchId: 'full', status: 'CONFIRMED' },
      ],
    });

    const detail = await getTripDetail(db, 'mengajar-di-pulau-terpencil', NOW);

    expect(detail).toMatchObject({
      slug: 'mengajar-di-pulau-terpencil',
      destination: 'Pulau Sebatik',
      itinerary: 'Hari 1: tiba. Hari 2-6: mengajar. Hari 7: pulang.',
      story: 'Cerita perjalanan.',
      tripFeeAmount: 2_500_000,
    });
    expect(detail!.batches.map((b) => ({ id: b.id, seatsLeft: b.seatsLeft, availability: b.availability }))).toEqual([
      { id: 'b1', seatsLeft: 1, availability: 'OPEN' },
      { id: 'full', seatsLeft: 0, availability: 'FULL' },
      { id: 'lapsed', seatsLeft: 20, availability: 'CLOSED' },
    ]);
    expect(detail!.batches[0]).toMatchObject({ registrationDeadline: FUTURE_DEADLINE, maxQuota: 3 });
  });
});
