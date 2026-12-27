// @vitest-environment jsdom
import { randomBytes } from 'node:crypto';
import { cleanup, render, screen, within } from '@testing-library/react';
import { asc, eq, sql } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  payment,
  paymentProviderSetting,
  registration,
  volunteerBatch,
  volunteerTrip,
  volunteerTripStatusChange,
} from '@/db/schema';
import { signRegistrationResultToken } from '@/lib/money/registration-result-token';
import { addUser } from '../../../tests/support/moderation-world';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';

/**
 * The Volunteer Trip routes and pages that read and write outside the command
 * module, on a real Postgres: whose rows each one takes and exactly which
 * fields leave it. Every row a condition must exclude is a decoy.
 */
const { holder, delegate, session } = vi.hoisted(() => ({
  holder: { world: null as unknown },
  delegate: (from: () => object) => new Proxy({}, { get: (_target, key) => Reflect.get(from(), key) }),
  session: { user: null as { id: string; assignments: string[] } | null },
}));

vi.mock('@/db', () => ({ db: delegate(() => (holder.world as { db: object }).db) }));
vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn(async () => (session.user ? { user: session.user } : null)) }));
vi.mock('@/lib/rate-limit-guard', () => ({ guardRoute: vi.fn(async () => null) }));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
  useRouter: () => ({ refresh: vi.fn() }),
}));

import { GET as listTrips, POST as createTrip } from '../api/volunteer-trips/route';
import { GET as getTrip, PATCH as patchTrip } from '../api/volunteer-trips/[slug]/route';
import { POST as register } from '../api/volunteer-trips/[slug]/batches/[id]/registrations/route';
import { GET as getMine } from '../api/registrations/mine/route';
import { GET as getQueue } from '../api/moderasi/volunteer-trips/route';
import AdminVolunteerTripsPage from '../admin/volunteer-trips/page';
import ModerasiVolunteerTripsPage from '../moderasi/volunteer-trips/page';
import ModerasiVolunteerTripPage from '../moderasi/volunteer-trips/[id]/page';
import RegistrationResultPage from './hasil/[token]/page';

const at = (day: number) => new Date(Date.UTC(2026, 0, day));
const later = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);
const request = (path: string, method = 'GET', body?: unknown) =>
  new NextRequest(`http://localhost:3000${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
  });
const params = <T,>(value: T) => ({ params: Promise.resolve(value) });
const as = (id: string, ...assignments: string[]) => {
  session.user = { id, assignments };
};

describe.skipIf(!TEST_DATABASE_URL)('Volunteer Trip routes and pages -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[trip surfaces] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('trip_surfaces');
    holder.world = world;
    for (const id of ['fundraiser', 'admin', 'admin2', 'v1', 'v2']) await addUser(world.db, id, `Nama ${id}`);
  }, 120_000);
  afterAll(async () => {
    await world?.drop();
  }, 60_000);
  beforeEach(async () => {
    session.user = null;
    await world.db.execute(sql`TRUNCATE "Payment", "VolunteerTrip", "PaymentProviderSetting", "ChargeWriteFailure" CASCADE`);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
  });

  async function trip(id: string, over: Partial<typeof volunteerTrip.$inferInsert> = {}) {
    await world.db.insert(volunteerTrip).values({
      id,
      slug: id,
      title: `Judul ${id}`,
      description: `Deskripsi ${id}`,
      story: 'Cerita',
      coverImage: '/uploads/a.jpg',
      destination: `Tujuan ${id}`,
      itinerary: 'Jadwal',
      tripFeeAmount: 500_000,
      status: 'ACTIVE',
      fundraiserId: 'fundraiser',
      createdAt: at(1),
      updatedAt: at(1),
      ...over,
    });
  }

  async function batch(id: string, tripId: string, over: Partial<typeof volunteerBatch.$inferInsert> = {}) {
    await world.db.insert(volunteerBatch).values({
      id,
      tripId,
      startDate: later(30),
      endDate: later(33),
      registrationDeadline: later(20),
      maxQuota: 5,
      minQuota: 1,
      ...over,
    });
  }

  async function seat(id: string, batchId: string, volunteerId: string, over: Partial<typeof registration.$inferInsert> = {}) {
    await world.db
      .insert(registration)
      .values({ id, batchId, volunteerId, status: 'CONFIRMED', holdExpiresAt: at(9), createdAt: at(2), ...over });
  }

  async function paid(registrationId: string, over: Partial<typeof payment.$inferInsert> = {}) {
    await world.db.insert(payment).values({
      id: `pay-${registrationId}`,
      registrationId,
      provider: 'mock',
      method: 'qris_redirect',
      providerRef: `ref-${registrationId}`,
      amount: 500_000,
      status: 'PAID',
      paidAt: at(3),
      ...over,
    });
  }

  const trips = () => world.db.select().from(volunteerTrip).orderBy(asc(volunteerTrip.id));
  const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
  const publicCard = (id: string, createdAt: Date) => ({
    id,
    slug: id,
    title: `Judul ${id}`,
    description: `Deskripsi ${id}`,
    coverImage: '/uploads/a.jpg',
    destination: `Tujuan ${id}`,
    tripFeeAmount: 500_000,
    createdAt: createdAt.toISOString(),
  });

  it('lists only Published Trips, newest first, with the public fields alone, a page at a time', async () => {
    await trip('old', { createdAt: at(1) });
    await trip('new', { createdAt: at(3) });
    for (const status of ['DRAFT', 'SUBMITTED', 'REJECTED', 'SUSPENDED', 'CANCELLED', 'COMPLETED'] as const) {
      await trip(status, { status, createdAt: at(9) });
    }
    const list = async (query: string) => (await listTrips(request(`/api/volunteer-trips${query}`))).json();

    expect(await list('?status=DRAFT')).toEqual({
      trips: [publicCard('new', at(3)), publicCard('old', at(1))],
      total: 2,
      page: 1,
      limit: 12,
      totalPages: 1,
    });
    expect(await list('?limit=1&page=2')).toEqual({
      trips: [publicCard('old', at(1))],
      total: 2,
      page: 2,
      limit: 1,
      totalPages: 2,
    });
    expect((await list('?limit=500')).limit).toBe(50);
    expect((await listTrips(request('/api/volunteer-trips?limit=abc'))).status).toBe(500);
    expect((await listTrips(request('/api/volunteer-trips?page=abc'))).status).toBe(500);
  });

  it('writes a new Trip as a DRAFT of the caller and answers with the whole row', async () => {
    as('v1');
    const body = {
      title: 'Ke Flores',
      description: 'd',
      story: 's',
      coverImage: '/uploads/a.jpg',
      destination: 'Flores',
      itinerary: 'i',
      tripFeeAmount: 750_000,
      status: 'ACTIVE',
    };
    const response = await createTrip(request('/api/volunteer-trips', 'POST', body));

    expect(response.status).toBe(201);
    const [row] = await trips();
    expect(await response.json()).toEqual(json(row));
    expect(row).toMatchObject({ ...body, status: 'DRAFT', fundraiserId: 'v1', createdAt: expect.any(Date) });
    expect(row!.slug).toMatch(/^ke-flores-[a-z0-9]+$/);
  });

  it('shows one Published Trip with its OPEN Batches and the seats left, and no other Trip', async () => {
    await trip('t1');
    await trip('t2');
    await trip('hidden', { status: 'SUSPENDED' });
    await batch('later', 't1', { startDate: later(40), endDate: later(43) });
    await batch('soon', 't1', { maxQuota: 3 });
    await batch('closed', 't1', { status: 'CANCELLED' });
    await batch('foreign', 't2');
    await seat('a', 'soon', 'v1');
    await seat('b', 'soon', 'v2', { status: 'HOLD' });
    await seat('c', 'soon', 'admin', { status: 'CANCELLED' });
    await seat('d', 'soon', 'admin2', { status: 'EXPIRED' });
    await seat('e', 'foreign', 'v1');
    const get = (slug: string) => getTrip(request(`/api/volunteer-trips/${slug}`), params({ slug }));
    const rows = await world.db.select().from(volunteerBatch).where(eq(volunteerBatch.tripId, 't1'));
    const open = (id: string, remainingQuota: number) => {
      const { tripId, startDate, endDate, registrationDeadline, maxQuota, status } = rows.find((b) => b.id === id)!;
      const row = { id, tripId, startDate, endDate, registrationDeadline, maxQuota, status };
      return { ...(json(row) as object), remainingQuota };
    };

    expect(await (await get('t1')).json()).toEqual({
      trip: {
        ...publicCard('t1', at(1)),
        story: 'Cerita',
        itinerary: 'Jadwal',
        status: 'ACTIVE',
        batches: [open('soon', 1), open('later', 5)],
      },
    });
    expect((await get('hidden')).status).toBe(404);
    expect((await get('nope')).status).toBe(404);
  });

  it('edits only that Trip, only while editable, and writes nothing for an empty edit', async () => {
    await trip('t1', { status: 'DRAFT' });
    await trip('t2', { status: 'DRAFT' });
    await trip('live');
    const patch = (slug: string, body: unknown) =>
      patchTrip(request(`/api/volunteer-trips/${slug}`, 'PATCH', body), params({ slug }));
    const before = await trips();
    as('fundraiser');

    const empty = await patch('t1', {});
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ trip: json(before[1]) });
    expect((await patch('live', {})).status).toBe(400);
    expect((await patch('live', { title: 'x' })).status).toBe(400);
    expect((await patch('nope', { title: 'x' })).status).toBe(404);
    expect(await trips()).toEqual(before);

    const edited = await patch('t1', { title: 'Baru' });
    const [live, t1, t2] = await trips();
    expect(await edited.json()).toEqual({ trip: json(t1) });
    expect(t1).toMatchObject({ title: 'Baru', description: 'Deskripsi t1' });
    expect(t1!.updatedAt.getTime()).toBeGreaterThan(at(1).getTime());
    expect([live, t2]).toEqual([before[0], before[2]]);

    as('v1');
    expect((await patch('t1', { title: 'x' })).status).toBe(403);
  });

  it('gives a Volunteer their own Registrations alone, newest first, with exactly these fields', async () => {
    await trip('t1');
    await batch('b1', 't1', { status: 'COMPLETED', startDate: at(10), endDate: at(12) });
    await batch('b2', 't1', { startDate: at(20), endDate: at(22) });
    await seat('done', 'b1', 'v1', { createdAt: at(2) });
    await seat('held', 'b2', 'v1', { status: 'HOLD', createdAt: at(4) });
    await seat('others', 'b2', 'v2', { createdAt: at(9) });
    await paid('done');
    await paid('others');
    const mine = async (query = '') => (await getMine(request(`/api/registrations/mine${query}`))).json();
    const item = (id: string, over: object) => ({
      id,
      holdExpiresAt: at(9).toISOString(),
      ...over,
    });
    const onTrip = { title: 'Judul t1', slug: 't1', coverImage: '/uploads/a.jpg' };
    const done = item('done', {
      status: 'CONFIRMED',
      createdAt: at(2).toISOString(),
      batch: { id: 'b1', startDate: at(10).toISOString(), endDate: at(12).toISOString(), status: 'COMPLETED', trip: onTrip },
      payment: { amount: 500_000, method: 'qris_redirect', status: 'PAID' },
      isCompletedParticipation: true,
    });
    const held = item('held', {
      status: 'HOLD',
      createdAt: at(4).toISOString(),
      batch: { id: 'b2', startDate: at(20).toISOString(), endDate: at(22).toISOString(), status: 'OPEN', trip: onTrip },
      payment: null,
      isCompletedParticipation: false,
    });

    as('v1');
    expect(await mine()).toEqual({ registrations: [held, done], total: 2, page: 1, limit: 10, totalPages: 1 });
    expect(await mine('?page=2&limit=1')).toEqual({ registrations: [done], total: 2, page: 2, limit: 1, totalPages: 2 });
  });

  it('records the Payment of a new hold, and the charge when that write fails', async () => {
    vi.stubEnv('NEXT_PUBLIC_VOLUNTEER_ENABLED', 'true');
    vi.stubEnv('PAYMENT_PROVIDER', 'mock');
    vi.stubEnv('MOCK_MIDTRANS_SERVER_KEY', randomBytes(16).toString('hex'));
    vi.stubEnv('NEXT_PUBLIC_DONATIONS_ENABLED', 'true');
    await trip('t1');
    await trip('t2');
    await batch('b1', 't1');
    await world.db.insert(paymentProviderSetting).values({
      provider: 'mock',
      methods: ['qris_redirect'],
      setById: 'admin',
      setAt: at(1),
    });
    const post = (volunteer: string, slug = 't1') => {
      as(volunteer);
      return register(
        request(`/api/volunteer-trips/${slug}/batches/b1/registrations`, 'POST', { paymentMethod: 'qris' }),
        params({ slug, id: 'b1' }),
      );
    };

    const response = await post('v1');
    expect(response.status).toBe(201);
    const { registrationId } = (await response.json()) as { registrationId: string };
    const [written] = await world.db.select().from(payment);
    expect(written).toMatchObject({
      registrationId,
      donationId: null,
      provider: 'mock',
      merchantEntity: 'YAYASAN',
      method: 'qris_redirect',
      providerRef: registrationId,
      amount: 500_000,
      providerFee: 0,
      platformFee: 0,
      status: 'PENDING',
      sandbox: false,
      escrowHoldDays: 7,
      vaNumber: null,
      createdAt: expect.any(Date),
      updatedAt: expect.any(Date),
    });
    expect((await post('v2', 'nope')).status).toBe(404);

    await world.db.execute(sql`ALTER TABLE "Payment" ADD CONSTRAINT no_rows CHECK (false) NOT VALID`);
    try {
      expect((await post('v2')).status).toBe(503);
    } finally {
      await world.db.execute(sql`ALTER TABLE "Payment" DROP CONSTRAINT no_rows`);
    }
    const failures = await world.db.execute(sql`SELECT "subjectType", amount FROM "ChargeWriteFailure"`);
    expect(failures.rows).toEqual([{ subjectType: 'registration', amount: 500_000 }]);
  });

  it("opens the token's own Registration on the result page, and nobody else's", async () => {
    await trip('t1');
    await trip('t2', { tripFeeAmount: 900_000 });
    await batch('b1', 't1');
    await batch('b2', 't2');
    await seat('other', 'b1', 'v2');
    await seat('mine', 'b2', 'v1');
    await paid('other', { amount: 111_000 });
    await paid('mine', { amount: 222_000 });

    render(
      await RegistrationResultPage({
        ...params({ token: signRegistrationResultToken('mine', Date.now()) }),
        searchParams: Promise.resolve({}),
      }),
    );

    expect(screen.getByText('Judul t2')).toBeDefined();
    expect(screen.getByText(/222\.000/)).toBeDefined();
    expect(screen.getByText('ref-mine')).toBeDefined();
    expect(document.body.textContent).not.toMatch(/Judul t1|111\.000|ref-other|Nama v/);
  });

  it('queues only Submitted Trips for a Verifier, oldest first', async () => {
    await trip('newer', { status: 'SUBMITTED', createdAt: at(5) });
    await trip('older', { status: 'SUBMITTED', createdAt: at(2) });
    await trip('draft', { status: 'DRAFT' });
    await trip('live');
    const all = await trips();
    const get = () => getQueue(request('/api/moderasi/volunteer-trips'));

    as('admin', 'VERIFIER');
    expect(await (await get()).json()).toEqual({
      trips: json(['older', 'newer'].map((id) => all.find((t) => t.id === id))),
    });
    render(await ModerasiVolunteerTripsPage());
    const links = screen.getAllByRole('link');
    expect(links.map((l) => l.getAttribute('href'))).toEqual([
      '/moderasi/volunteer-trips/older',
      '/moderasi/volunteer-trips/newer',
    ]);
    expect(links[0]!.textContent).toContain('Nama fundraiser');

    as('v1');
    expect((await get()).status).toBe(404);
  });

  it('shows a Verifier that Trip with its own Batches in date order', async () => {
    await trip('t1', { status: 'SUBMITTED' });
    await trip('t2', { status: 'SUBMITTED' });
    await batch('late', 't1', { minQuota: 3, maxQuota: 30 });
    await world.db.update(volunteerBatch).set({ startDate: later(60) }).where(eq(volunteerBatch.id, 'late'));
    await batch('early', 't1', { minQuota: 2, maxQuota: 20 });
    await batch('foreign', 't2', { minQuota: 4, maxQuota: 40 });
    as('admin', 'VERIFIER');

    render(await ModerasiVolunteerTripPage(params({ id: 't1' })));

    expect(screen.getByRole('heading', { name: 'Judul t1' })).toBeDefined();
    expect(screen.getByText('Fundraiser: Nama fundraiser')).toBeDefined();
    expect(screen.getAllByText(/kuota/).map((p) => p.textContent!.match(/kuota.*/)![0])).toEqual([
      'kuota 2 sampai 20',
      'kuota 3 sampai 30',
    ]);
    await expect(ModerasiVolunteerTripPage(params({ id: 'nope' }))).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('lists the Active and the Suspended Trips of the Admin page oldest first', async () => {
    for (const [id, day, status] of [
      ['a-mid', 5, 'ACTIVE'],
      ['s-mid', 6, 'SUSPENDED'],
      ['a-new', 8, 'ACTIVE'],
      ['s-new', 9, 'SUSPENDED'],
      ['a-old', 2, 'ACTIVE'],
      ['s-old', 3, 'SUSPENDED'],
    ] as const) {
      await trip(id, { status, createdAt: at(day) });
    }
    as('admin', 'ADMIN');

    render(await AdminVolunteerTripsPage());

    const titles = (table: HTMLElement) =>
      within(table)
        .getAllByRole('row')
        .slice(1)
        .map((row) => within(row).getAllByRole('cell')[0]!.textContent);
    const [active, suspended] = screen.getAllByRole('table');
    expect(titles(active!)).toEqual(['Judul a-old', 'Judul a-mid', 'Judul a-new']);
    expect(titles(suspended!)).toEqual(['Judul s-old', 'Judul s-mid', 'Judul s-new']);
  });

  it("splits Active from Suspended Trips for an Admin and reads each Suspension's latest imposer", async () => {
    await trip('live', { title: 'Aktif A' });
    await trip('mine', { title: 'Tangguh Saya', status: 'SUSPENDED' });
    await trip('theirs', { title: 'Tangguh Lain', status: 'SUSPENDED' });
    await trip('draft', { title: 'Draf', status: 'DRAFT' });
    const log = (tripId: string, actorId: string, day: number, action: 'SUSPENDED' | 'SUSPENSION_LIFTED' = 'SUSPENDED') =>
      world.db.insert(volunteerTripStatusChange).values({
        tripId,
        actorId,
        action,
        fromStatus: 'ACTIVE',
        toStatus: 'SUSPENDED',
        capacity: 'ADMIN',
        createdAt: at(day),
      });
    await log('mine', 'admin2', 1);
    await log('mine', 'admin', 2);
    await log('mine', 'admin2', 3, 'SUSPENSION_LIFTED');
    await log('theirs', 'admin', 1);
    await log('theirs', 'admin2', 2);
    as('admin', 'ADMIN');

    render(await AdminVolunteerTripsPage());

    const [active, suspended] = screen.getAllByRole('table');
    expect(within(active!).getByText('Aktif A')).toBeDefined();
    expect(within(active!).queryByText(/Tangguh (Saya|Lain)|Draf/)).toBeNull();
    const row = (title: string) => within(suspended!).getByText(title).closest('tr')!;
    expect(within(row('Tangguh Saya')).queryByRole('button')).toBeNull();
    expect(within(row('Tangguh Lain')).getByRole('button', { name: /cabut penangguhan/i })).toBeDefined();
    expect(within(suspended!).queryByText(/Aktif A|Draf/)).toBeNull();
  });
});
