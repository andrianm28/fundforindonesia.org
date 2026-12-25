import { describe, it, expect } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { payment, refund, registration, volunteerCertificate } from '@/db/schema';
import { PrismaClient } from '@/generated/prisma/client';
import { liveRegistrationCondition, liveRegistrationWhere } from './trip';
import { setUpVolunteerReadDb, TEST_DATABASE_URL } from '../../../tests/support/volunteer-read-world';
import { findOwnLiveRegistration, getVolunteerRegistration, listVolunteerRegistrations } from './registration-view';

const NOW = new Date('2026-10-01T10:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

function row(over: Record<string, unknown> = {}) {
  return {
    id: 'reg-1',
    volunteerId: 'vol-1',
    status: 'CONFIRMED',
    holdExpiresAt: new Date(NOW.getTime() - DAY),
    batch: { startDate: new Date(NOW.getTime() + 20 * DAY), endDate: new Date(NOW.getTime() + 23 * DAY), trip: { slug: 't', title: 'Trip', destination: 'Sumba', tripFeeAmount: 500_000 } },
    payment: { amount: 500_000, status: 'PAID', refunds: [{ id: 'rf-1', amount: 100, status: 'REQUESTED' }] },
    ...over,
  };
}
const world = setUpVolunteerReadDb('volunteer_registration_view');

type Row = ReturnType<typeof row> & {
  attended?: boolean;
  certificate?: { code: string } | null;
  createdAt?: Date;
  batch: { status?: string };
};

/** Writes one Registration shaped as `row()` describes it, on a Batch of its own. */
async function store(r: Row) {
  const { trip } = r.batch;
  await world.batch({
    id: `batch-${r.id}`,
    startDate: r.batch.startDate,
    endDate: r.batch.endDate,
    status: (r.batch.status ?? 'OPEN') as 'OPEN',
  });
  await world.registration({
    id: r.id,
    batchId: `batch-${r.id}`,
    volunteerId: r.volunteerId,
    status: r.status as 'HOLD',
    holdExpiresAt: r.holdExpiresAt,
    attended: r.attended ?? false,
    ...(r.createdAt ? { createdAt: r.createdAt } : {}),
  });
  expect(trip).toEqual({ slug: 't', title: 'Trip', destination: 'Sumba', tripFeeAmount: 500_000 });
  if (r.certificate) {
    await world.db().insert(volunteerCertificate).values({
      registrationId: r.id,
      code: r.certificate.code,
      volunteerName: 'n',
      tripTitle: 't',
      destination: 'd',
      batchStartDate: r.batch.startDate,
      batchEndDate: r.batch.endDate,
      organizerName: 'o',
    });
  }
  if (r.payment) {
    const { refunds, ...values } = r.payment as Record<string, unknown> & { refunds: Record<string, unknown>[] };
    await world.db().insert(payment).values({
      id: `pay-${r.id}`,
      registrationId: r.id,
      provider: 'mock',
      method: 'qris_redirect',
      providerRef: `ref-${r.id}`,
      merchantEntity: 'YAYASAN',
      ...(values as { amount: number; status: 'PAID' }),
    });
    for (const item of refunds) {
      await world.db().insert(refund).values({
        paymentId: `pay-${r.id}`,
        reason: 'batal',
        requestedById: r.volunteerId,
        ...(item as { id: string; amount: number; status: 'REQUESTED' }),
      });
    }
  }
}

/** A database holding the Trip and these Registrations, and nothing else. */
async function db(...rows: Array<Row | null>) {
  await world.reset();
  await world.trip({ slug: 't', title: 'Trip', destination: 'Sumba', tripFeeAmount: 500_000 });
  for (const r of rows) if (r) await store(r);
  return world.db();
}

describe.skipIf(!TEST_DATABASE_URL)('getVolunteerRegistration', () => {
  it('returns null for someone else’s Registration, as if it did not exist', async () => {
    expect(await getVolunteerRegistration(await db(row()), { registrationId: 'reg-1', userId: 'other', now: NOW })).toBeNull();
    expect(await getVolunteerRegistration(await db(null), { registrationId: 'x', userId: 'vol-1', now: NOW })).toBeNull();
  });

  it('previews the tiered amount a cancel would refund now, from the paid Trip Fee', async () => {
    const view = await getVolunteerRegistration(await db(row()), { registrationId: 'reg-1', userId: 'vol-1', now: NOW });
    expect(view).toMatchObject({ status: 'CONFIRMED', cancelRefundAmount: 500_000, refunds: [{ id: 'rf-1', amount: 100, status: 'REQUESTED' }] });
    const half = row({ batch: { ...row().batch, startDate: new Date(NOW.getTime() + 5 * DAY) } });
    expect((await getVolunteerRegistration(await db(half), { registrationId: 'reg-1', userId: 'vol-1', now: NOW }))?.cancelRefundAmount).toBe(250_000);
    const none = row({ batch: { ...row().batch, startDate: new Date(NOW.getTime() + 2 * DAY) } });
    expect((await getVolunteerRegistration(await db(none), { registrationId: 'reg-1', userId: 'vol-1', now: NOW }))?.cancelRefundAmount).toBe(0);
  });

  it('shows a HOLD past its window as EXPIRED, and a live HOLD as nothing refundable', async () => {
    const lapsed = row({ status: 'HOLD', holdExpiresAt: NOW, payment: null });
    expect((await getVolunteerRegistration(await db(lapsed), { registrationId: 'reg-1', userId: 'vol-1', now: NOW }))?.status).toBe('EXPIRED');
    const live = row({ status: 'HOLD', holdExpiresAt: new Date(NOW.getTime() + 1000), payment: null });
    expect(await getVolunteerRegistration(await db(live), { registrationId: 'reg-1', userId: 'vol-1', now: NOW })).toMatchObject({
      status: 'HOLD',
      cancelRefundAmount: 0,
      paidAmount: null,
    });
  });
});

describe.skipIf(!TEST_DATABASE_URL)('payment instructions of a HOLD (ticket 37: Lanjutkan pembayaran)', () => {
  const later = new Date(NOW.getTime() + 20 * 60 * 1000);
  const live = (payment: Record<string, unknown> | null) =>
    row({
      status: 'HOLD',
      holdExpiresAt: later,
      payment: payment && { amount: 500_000, refunds: [], ...payment },
    });
  const view = async (r: Row) => getVolunteerRegistration(await db(r), { registrationId: 'reg-1', userId: 'vol-1', now: NOW });

  it('hands back the stored QRIS link of a live HOLD whose Payment is still PENDING', async () => {
    const v = await view(live({ status: 'PENDING', expiresAt: later, redirectUrl: 'https://pay.sumopod.com/abc', vaNumber: null }));
    expect(v?.paymentInstructions).toEqual({ redirectUrl: 'https://pay.sumopod.com/abc', vaNumber: null });
  });

  it('hands back a stored Virtual Account number too', async () => {
    const v = await view(live({ status: 'PENDING', expiresAt: later, redirectUrl: null, vaNumber: '8808123' }));
    expect(v?.paymentInstructions).toEqual({ redirectUrl: null, vaNumber: '8808123' });
  });

  it.each([
    ['no Payment was ever written', null],
    ['the Payment predates stored instructions', { status: 'PENDING', expiresAt: later, redirectUrl: null, vaNumber: null }],
    ['the Payment already expired', { status: 'PENDING', expiresAt: NOW, redirectUrl: 'https://pay.sumopod.com/abc', vaNumber: null }],
    ['the Payment failed', { status: 'FAILED', expiresAt: later, redirectUrl: 'https://pay.sumopod.com/abc', vaNumber: null }],
    ['the link is not http(s)', { status: 'PENDING', expiresAt: later, redirectUrl: 'javascript:alert(1)', vaNumber: null }],
    ['the link is plain http', { status: 'PENDING', expiresAt: later, redirectUrl: 'http://pay.sumopod.com/abc', vaNumber: null }],
    ['the link is on a foreign host', { status: 'PENDING', expiresAt: later, redirectUrl: 'https://evil.example/abc', vaNumber: null }],
  ])('offers nothing when %s', async (_, payment) => {
    expect((await view(live(payment)))?.paymentInstructions).toBeNull();
  });

  it('offers nothing once the seat hold lapsed, even with a stored link', async () => {
    const lapsed = row({
      status: 'HOLD',
      holdExpiresAt: NOW,
      payment: { amount: 1, status: 'PENDING', expiresAt: later, redirectUrl: 'https://pay.sumopod.com/abc', vaNumber: null, refunds: [] },
    });
    expect((await view(lapsed))?.paymentInstructions).toBeNull();
  });

  it('offers nothing on a CONFIRMED Registration', async () => {
    expect((await view(row()))?.paymentInstructions).toBeNull();
  });
});

describe.skipIf(!TEST_DATABASE_URL)('listVolunteerRegistrations (dashboard)', () => {
  const full = (over: Record<string, unknown> = {}) => ({
    ...row(),
    attended: false,
    certificate: null,
    batch: { ...row().batch, status: 'OPEN' },
    ...over,
  });
  const at = (day: number) => new Date(Date.UTC(2026, 8, day));

  it('asks only for the signed-in Volunteer’s own Registrations, newest first', async () => {
    const d = await db(
      full({ id: 'old', createdAt: at(1), payment: null }),
      full({ id: 'new', createdAt: at(3), payment: null }),
      full({ id: 'theirs', volunteerId: 'vol-2', createdAt: at(2), payment: null }),
    );
    const { registrations } = await listVolunteerRegistrations(d, { userId: 'vol-1', now: NOW });
    expect(registrations.map((r) => r.id)).toEqual(['new', 'old']);
  });

  it('carries status, refunds, the tiered cancel amount and the certificate code', async () => {
    const d = await db(full({ certificate: { code: 'abcdefghijklmnopqrstuv' } }));
    const { registrations } = await listVolunteerRegistrations(d, { userId: 'vol-1', now: NOW });
    expect(registrations).toEqual([
      expect.objectContaining({
        id: 'reg-1',
        status: 'CONFIRMED',
        cancelRefundAmount: 500_000,
        refunds: [{ id: 'rf-1', amount: 100, status: 'REQUESTED' }],
        certificateCode: 'abcdefghijklmnopqrstuv',
      }),
    ]);
  });

  it('lists as completed Trips only attended CONFIRMED Registrations on a COMPLETED Batch', async () => {
    const completedBatch = { ...row().batch, status: 'COMPLETED' };
    const done = full({ id: 'done', attended: true, batch: completedBatch, payment: null });
    const absent = full({ id: 'absent', attended: false, batch: completedBatch, payment: null });
    const open = full({ id: 'open', attended: false, payment: null });
    const cancelled = full({ id: 'x', status: 'CANCELLED', attended: true, batch: completedBatch, payment: null });
    const { completed } = await listVolunteerRegistrations(await db(done, absent, open, cancelled), {
      userId: 'vol-1',
      now: NOW,
    });
    expect(completed).toEqual([
      { registrationId: 'done', title: 'Trip', destination: 'Sumba', startDate: completedBatch.startDate, endDate: completedBatch.endDate },
    ]);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('findOwnLiveRegistration', () => {
  const find = async (...rows: Row[]) =>
    findOwnLiveRegistration(await db(...rows), { batchId: 'batch-reg-3', userId: 'vol-1', now: NOW });
  const seat = (over: Record<string, unknown> = {}) =>
    row({ id: 'reg-3', status: 'HOLD', holdExpiresAt: new Date(NOW.getTime() + 1), payment: null, ...over }) as Row;

  it('asks only for the Volunteer own CONFIRMED or unexpired HOLD on the Batch, and returns its id', async () => {
    expect(await find(seat())).toEqual({ id: 'reg-3', status: 'HOLD' });
    expect(await find(seat({ status: 'CONFIRMED', holdExpiresAt: NOW }))).toEqual({ id: 'reg-3', status: 'CONFIRMED' });
    expect(await find(seat({ holdExpiresAt: NOW }))).toBeNull();
    expect(await find(seat({ status: 'CANCELLED' }))).toBeNull();
    expect(await find(seat({ volunteerId: 'vol-2' }))).toBeNull();
    expect(await find(seat({ id: 'elsewhere' }))).toBeNull();
  });

  it('returns null when there is none', async () => {
    expect(await find()).toBeNull();
  });
});

describe.skipIf(!TEST_DATABASE_URL)('liveRegistrationCondition', () => {
  it('selects the same Registrations as the Prisma liveRegistrationWhere', async () => {
    await db();
    const seeds = [
      ['confirmed', 'CONFIRMED', NOW.getTime() - DAY],
      ['live', 'HOLD', NOW.getTime() + 1],
      ['boundary', 'HOLD', NOW.getTime()],
      ['cancelled', 'CANCELLED', NOW.getTime() + DAY],
      ['expired', 'EXPIRED', NOW.getTime() + DAY],
    ] as const;
    await world.batch();
    for (const [id, status, expires] of seeds) {
      await world.registration({ id, status, holdExpiresAt: new Date(expires) });
    }
    const prisma = new PrismaClient({ adapter: new PrismaPg(world.pool()) });
    try {
      const viaPrisma = await prisma.registration.findMany({ where: liveRegistrationWhere(NOW), select: { id: true } });
      const viaDrizzle = await world
        .db()
        .select({ id: registration.id })
        .from(registration)
        .where(liveRegistrationCondition(registration, NOW));

      expect(viaDrizzle.map((r) => r.id).sort()).toEqual(['confirmed', 'live']);
      expect(viaPrisma.map((r) => r.id).sort()).toEqual(['confirmed', 'live']);
    } finally {
      await prisma.$disconnect();
    }
  });
});
