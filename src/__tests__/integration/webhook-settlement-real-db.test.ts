// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import { appDrizzleOver } from '../../../tests/support/real-drizzle-db';
import { endPool } from '../../../tests/support/end-pool';

/**
 * POST /api/webhooks/[provider] settling a Payment, against a REAL Postgres.
 *
 * Why this file exists: commit 4e55f3b spread `SELECT_DONATION_GUEST_EMAIL`
 * (two scalars) into a Prisma `include`, which Prisma rejects at validation
 * time, so every webhook answered 500 and no Payment ever reached PAID. The
 * mock-Prisma tests (donation-flow.test.ts and the route's own) return
 * whatever they are told and never validate a query, so they could not see it.
 * Only a real client validates the shape of `include`.
 *
 * The route is called end to end with a validly signed MockPaymentProvider
 * `settlement` event for (a) a Donation by an account holder, (b) a Guest
 * Donation whose email exists only as a ciphertext (ADR 0012), and (c) a Trip
 * Fee Registration. Ticket 51 adds the provider-match rule: an event verified
 * by one provider is refused, and leaves the Payment alone, when the Payment
 * was charged through another. Skipped visibly, not passed, when TEST_DATABASE_URL is
 * unset.
 */

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const MIGRATIONS_DIR = 'prisma/migrations';
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const SERVER_KEY = 'test-mock-server-key';

function databaseUrlFor(database: string): string {
  const [base] = DATABASE_URL!.split('?');
  return `${base.substring(0, base.lastIndexOf('/') + 1)}${database}`;
}

type SentMail = { to: string };
const sentMail: SentMail[] = [];

describe.skipIf(!DATABASE_URL)('payment webhook settlement -- against real Postgres', () => {
  if (!DATABASE_URL) {
    console.warn(
      '[webhook settlement real db] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing. ' +
        "CI's `test` job sets it; ci/local.sh's `local_database` helper does too.",
    );
  }

  const databaseName = `webhook_settlement_${process.pid}`;
  let prisma: PrismaClient;
  let appPool: import('pg').Pool | undefined;
  let appDb: import('@/db').Database | undefined;
  let webhook: typeof import('@/app/api/webhooks/[provider]/route').POST;
  let webhookForMerchant: typeof import('@/app/api/webhooks/[provider]/[merchant]/route').POST;
  let sealUserEmail: typeof import('@/lib/contact-fields').sealUserEmail;
  let sealDonationGuestEmail: typeof import('@/lib/contact-fields').sealDonationGuestEmail;
  let resend: typeof import('@/app/api/receipts/[token]/resend/route').POST;
  let provider: import('@/lib/payments').MockPaymentProvider;

  beforeAll(async () => {
    if (!DATABASE_URL) return;
    process.env.MOCK_MIDTRANS_SERVER_KEY = SERVER_KEY;
    process.env.FIELD_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    process.env.FIELD_ENCRYPTION_KEY_ID = 'enc-1';
    process.env.FIELD_HMAC_KEY = randomBytes(32).toString('base64');
    process.env.FIELD_HMAC_KEY_ID = 'hmac-1';

    const admin = new Client({ connectionString: DATABASE_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    await admin.end();

    const url = databaseUrlFor(databaseName);
    const migrator = new Client({ connectionString: url });
    await migrator.connect();
    try {
      const dirs = readdirSync(MIGRATIONS_DIR)
        .filter((d) => !d.startsWith('migration_lock'))
        .sort();
      for (const dir of dirs) await migrator.query(readFileSync(join(MIGRATIONS_DIR, dir, 'migration.sql'), 'utf8'));
    } finally {
      await migrator.end();
    }

    const adapter = new PrismaPg({ connectionString: url });
    const { PrismaClient: RealPrismaClient } = await import('@/generated/prisma/client');
    prisma = new RealPrismaClient({ adapter });

    // After the database exists, before anything resolving '@/lib/prisma' loads.
    vi.doMock('@/lib/prisma', () => ({ prisma, default: prisma }));
    const drizzled = appDrizzleOver(url);
    appPool = drizzled.pool;
    appDb = drizzled.db;
    vi.doMock('@/db', () => ({ db: drizzled.db, schema: drizzled.schema }));
    vi.doMock('@/lib/mail', async () => {
      const actual = await vi.importActual<typeof import('@/lib/mail')>('@/lib/mail');
      return {
        ...actual,
        sendReportingFailure: async (message: SentMail) => {
          sentMail.push(message);
          return true;
        },
      };
    });
    ({ POST: webhook } = await import('@/app/api/webhooks/[provider]/route'));
    ({ POST: webhookForMerchant } = await import('@/app/api/webhooks/[provider]/[merchant]/route'));
    ({ POST: resend } = await import('@/app/api/receipts/[token]/resend/route'));
    ({ sealUserEmail, sealDonationGuestEmail } = await import('@/lib/contact-fields'));
    const payments = await import('@/lib/payments');
    provider = new payments.MockPaymentProvider({ serverKey: SERVER_KEY });
  }, 120_000);

  afterAll(async () => {
    if (!DATABASE_URL) return;
    await prisma?.$disconnect();
    await endPool(appPool);
    const admin = new Client({ connectionString: DATABASE_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.end();
  }, 60_000);

  let counter = 0;
  const next = () => counter++;

  async function makeUser(email?: string): Promise<string> {
    const id = `u-${process.pid}-${next()}`;
    await prisma.user.create({
      data: { id, name: 'Test User', ...sealUserEmail(email ?? `${id}@example.test`) },
    });
    return id;
  }

  async function makeCampaign(): Promise<string> {
    const creatorId = await makeUser();
    const registrarId = await makeUser();
    const entity = await prisma.partnerOrganisation.create({
      data: { name: 'Yayasan Uji', fundraiserId: creatorId, registeredById: registrarId },
    });
    const id = `c-${process.pid}-${next()}`;
    await prisma.campaign.create({
      data: {
        id,
        slug: id,
        title: 'Kampanye Uji',
        description: 'd',
        story: 's',
        coverImage: 'https://example.com/c.jpg',
        targetAmount: 10_000_000,
        category: 'test',
        creatorId,
        lifecycleStatus: 'ACTIVE',
        collectingEntityId: entity.id,
      },
    });
    return id;
  }

  async function pendingDonationPayment(guest: boolean) {
    const campaignId = await makeCampaign();
    const n = next();
    const email = `${guest ? 'guest' : 'donor'}-${process.pid}-${n}@example.test`;
    const donorId = guest ? null : await makeUser(email);
    const donation = await prisma.donation.create({
      data: {
        amount: 100_000,
        paymentMethod: 'bank_transfer',
        campaignId,
        donorId,
        ...(guest ? { guestName: 'Tamu Uji', ...sealDonationGuestEmail(email) } : {}),
      },
    });
    const payment = await prisma.payment.create({
      data: {
        donationId: donation.id,
        provider: 'mock',
        method: 'bank_transfer',
        providerRef: `ref-${process.pid}-${n}`,
        amount: 100_000,
        status: 'PENDING',
      },
    });
    return { donation, payment, expectedEmail: email };
  }

  async function pendingTripFeePayment() {
    const fundraiserId = await makeUser();
    const volunteerId = await makeUser();
    const trip = await prisma.volunteerTrip.create({
      data: {
        slug: `trip-${process.pid}-${next()}`,
        title: 'T',
        description: 'd',
        story: 's',
        coverImage: 'https://example.com/c.jpg',
        destination: 'x',
        itinerary: 'i',
        tripFeeAmount: 500_000,
        status: 'ACTIVE',
        fundraiserId,
      },
    });
    const batch = await prisma.volunteerBatch.create({
      data: {
        tripId: trip.id,
        startDate: new Date(Date.now() + 30 * MS_PER_DAY),
        endDate: new Date(Date.now() + 33 * MS_PER_DAY),
        registrationDeadline: new Date(Date.now() + 25 * MS_PER_DAY),
        maxQuota: 5,
        minQuota: 1,
      },
    });
    const registration = await prisma.registration.create({
      data: { volunteerId, batchId: batch.id, status: 'HOLD', holdExpiresAt: new Date(Date.now() + 30 * 60 * 1000) },
    });
    const payment = await prisma.payment.create({
      data: {
        registrationId: registration.id,
        provider: 'mock',
        method: 'bank_transfer',
        providerRef: `ref-${process.pid}-${next()}`,
        amount: 500_000,
        status: 'PENDING',
      },
    });
    return { registration, payment };
  }

  async function deliverSettlement(
    providerRef: string,
    amount: number,
    providerEventId = `evt-${providerRef}`,
  ): Promise<Response> {
    const body = await provider.simulateWebhookPayload(providerRef, amount, 'settlement', providerEventId);
    const request = new NextRequest('http://localhost/api/webhooks/mock', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    });
    return webhook(request, { params: Promise.resolve({ provider: 'mock' }) });
  }

  // ADR 0027: the dedupe key is (provider, merchantEntity, providerEventId). Two
  // merchants are two accounts at the provider, so the same event id arriving on
  // each endpoint is two events, and both settle their own Payment.
  it('the same provider event id on two merchants is processed by both', async () => {
    const yayasan = await pendingDonationPayment(false);
    const badanUsaha = await pendingDonationPayment(false);
    await prisma.payment.update({ where: { id: badanUsaha.payment.id }, data: { merchantEntity: 'BADAN_USAHA' } });
    const sharedEventId = `evt-two-merchants-${process.pid}-${next()}`;

    const deliverTo = async (merchantSegment: string, providerRef: string) => {
      const body = await provider.simulateWebhookPayload(providerRef, 100_000, 'settlement', sharedEventId);
      return webhookForMerchant(
        new NextRequest(`http://localhost/api/webhooks/mock/${merchantSegment}`, {
          method: 'POST',
          body: JSON.stringify(body),
          headers: { 'Content-Type': 'application/json' },
        }),
        { params: Promise.resolve({ provider: 'mock', merchant: merchantSegment }) },
      );
    };

    expect((await deliverTo('yayasan', yayasan.payment.providerRef)).status).toBe(200);
    expect((await deliverTo('badan-usaha', badanUsaha.payment.providerRef)).status).toBe(200);

    expect((await prisma.payment.findUniqueOrThrow({ where: { id: yayasan.payment.id } })).status).toBe('PAID');
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: badanUsaha.payment.id } })).status).toBe('PAID');
    const events = await prisma.webhookEvent.findMany({ where: { providerEventId: sharedEventId } });
    expect(events.map((e) => e.merchantEntity).sort()).toEqual(['BADAN_USAHA', 'YAYASAN']);
    expect(events.every((e) => e.processedAt !== null)).toBe(true);
    // Each merchant's money is booked to its own pot.
    const entities = await prisma.ledgerEntry.findMany({
      where: { paymentId: badanUsaha.payment.id },
      select: { merchantEntity: true },
    });
    expect(entities.length).toBeGreaterThan(0);
    expect(entities.every((e) => e.merchantEntity === 'BADAN_USAHA')).toBe(true);
  });

  it('settles a Donation by an account holder: Payment PAID, Receipt created, Receipt email to the decrypted donor address', async () => {
    sentMail.length = 0;
    const { donation, payment, expectedEmail } = await pendingDonationPayment(false);

    const res = await deliverSettlement(payment.providerRef, 100_000);

    expect(res.status).toBe(200);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('PAID');
    expect((await prisma.donation.findUniqueOrThrow({ where: { id: donation.id } })).paymentStatus).toBe('confirmed');
    expect(await prisma.receipt.count({ where: { donationId: donation.id } })).toBe(1);
    expect(sentMail.map((m) => m.to)).toContain(expectedEmail);
  });

  it('settles a Guest Donation and addresses the Receipt to the guest email decrypted from its ciphertext', async () => {
    sentMail.length = 0;
    const { donation, payment, expectedEmail } = await pendingDonationPayment(true);

    const res = await deliverSettlement(payment.providerRef, 100_000);

    expect(res.status).toBe(200);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('PAID');
    expect(await prisma.receipt.count({ where: { donationId: donation.id } })).toBe(1);
    expect(sentMail.map((m) => m.to)).toContain(expectedEmail);
  });

  it('settles a Trip Fee: Payment PAID and Registration CONFIRMED', async () => {
    const { registration, payment } = await pendingTripFeePayment();

    const res = await deliverSettlement(payment.providerRef, 500_000);

    expect(res.status).toBe(200);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('PAID');
    expect((await prisma.registration.findUniqueOrThrow({ where: { id: registration.id } })).status).toBe('CONFIRMED');
  });

  // Ticket 51. The mock's signature is valid here -- the event is genuine for
  // /api/webhooks/mock -- but the Payment was charged through sumopod.
  it.each([
    { label: 'Donation', trip: false },
    { label: 'Trip Fee', trip: true },
  ])('refuses a mock-signed settlement for a sumopod $label Payment: 200, answered like an unknown ref, WebhookEvent kept unprocessed, nothing else written', async ({ trip }) => {
    sentMail.length = 0;
    const { payment } = trip ? await pendingTripFeePayment() : await pendingDonationPayment(false);
    await prisma.payment.update({ where: { id: payment.id }, data: { provider: 'sumopod' } });
    const before = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });

    const res = await deliverSettlement(payment.providerRef, payment.amount);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    const after = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(after.status).toBe('PENDING');
    expect(after.paidAt).toBeNull();
    expect(after.updatedAt).toEqual(before.updatedAt);
    expect(await prisma.ledgerEntry.count({ where: { paymentId: payment.id } })).toBe(0);
    expect(await prisma.receipt.count({ where: { donation: { payments: { some: { id: payment.id } } } } })).toBe(0);
    expect(sentMail).toHaveLength(0);
    const events = await prisma.webhookEvent.findMany({ where: { providerEventId: `evt-${payment.providerRef}` } });
    expect(events).toHaveLength(1);
    expect(events[0].provider).toBe('mock');
    expect(events[0].processedAt).toBeNull();
    if (trip) {
      const registrationId = (await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).registrationId!;
      expect((await prisma.registration.findUniqueOrThrow({ where: { id: registrationId } })).status).toBe('HOLD');
    }
  });

  it('a mock-signed settlement for a sumopod Payment stays refused on redelivery', async () => {
    const { payment } = await pendingDonationPayment(false);
    await prisma.payment.update({ where: { id: payment.id }, data: { provider: 'sumopod' } });

    expect((await deliverSettlement(payment.providerRef, 100_000)).status).toBe(200);
    expect((await deliverSettlement(payment.providerRef, 100_000)).status).toBe(200);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('PENDING');
  });

  it('a provider-mismatched event does not poison its id: a genuine event with the same providerEventId is still settled', async () => {
    const wrong = await pendingDonationPayment(false);
    await prisma.payment.update({ where: { id: wrong.payment.id }, data: { provider: 'sumopod' } });
    const right = await pendingDonationPayment(false);
    const sharedEventId = `evt-shared-${process.pid}-${right.payment.providerRef}`;

    expect((await deliverSettlement(wrong.payment.providerRef, 100_000, sharedEventId)).status).toBe(200);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: wrong.payment.id } })).status).toBe('PENDING');

    expect((await deliverSettlement(right.payment.providerRef, 100_000, sharedEventId)).status).toBe(200);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: right.payment.id } })).status).toBe('PAID');
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: wrong.payment.id } })).status).toBe('PENDING');
    const events = await prisma.webhookEvent.findMany({ where: { providerEventId: sharedEventId } });
    expect(events).toHaveLength(1);
    expect(events[0].processedAt).not.toBeNull();
  });

  it('an unfinished event an Admin closed is back in the queue when its redelivery still needs review', async () => {
    const { payment } = await pendingDonationPayment(false);
    const eventId = `evt-closed-${process.pid}-${payment.providerRef}`;
    await prisma.payment.update({ where: { id: payment.id }, data: { provider: 'sumopod' } });
    await deliverSettlement(payment.providerRef, 100_000, eventId); // refused, so left unfinished
    await prisma.webhookEvent.updateMany({
      where: { providerEventId: eventId },
      data: { resolvedAt: new Date(), resolutionNote: 'ditutup terlalu cepat' },
    });
    await prisma.payment.update({ where: { id: payment.id }, data: { provider: 'mock' } });

    await deliverSettlement(payment.providerRef, 99_000, eventId); // wrong amount: nothing is booked

    const { listReconciliationQueue } = await import('@/lib/money/payment-reconciliation');
    const queue = await listReconciliationQueue(appDb!);
    expect(queue.webhookEvents.filter((e) => e.providerEventId === eventId).map((e) => e.outcome)).toEqual([
      'AMOUNT_MISMATCH',
    ]);
  });

  // Idempotency: the provider retries. The same signed event delivered twice
  // answers 200 both times and changes nothing the second time.
  it.each([
    { label: 'account-holder Donation', guest: false },
    { label: 'Guest Donation', guest: true },
  ])('delivering the same settlement twice settles a $label once', async ({ guest }) => {
    sentMail.length = 0;
    const { donation, payment, expectedEmail } = await pendingDonationPayment(guest);

    const first = await deliverSettlement(payment.providerRef, 100_000);
    const afterFirst = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    const ledgerAfterFirst = await prisma.ledgerEntry.count({ where: { paymentId: payment.id } });
    const second = await deliverSettlement(payment.providerRef, 100_000);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const afterSecond = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(afterSecond.status).toBe('PAID');
    expect(afterSecond.paidAt).toEqual(afterFirst.paidAt);
    expect(afterSecond.updatedAt).toEqual(afterFirst.updatedAt);
    expect((await prisma.donation.findUniqueOrThrow({ where: { id: donation.id } })).paymentStatus).toBe('confirmed');
    expect(await prisma.receipt.count({ where: { donationId: donation.id } })).toBe(1);
    expect(ledgerAfterFirst).toBeGreaterThan(0);
    expect(await prisma.ledgerEntry.count({ where: { paymentId: payment.id } })).toBe(ledgerAfterFirst);
    expect(await prisma.webhookEvent.count({ where: { providerEventId: `evt-${payment.providerRef}` } })).toBe(1);
    expect(sentMail.filter((m) => m.to === expectedEmail)).toHaveLength(1);
  });

  it('delivering the same settlement twice settles a Trip Fee once', async () => {
    sentMail.length = 0;
    const { registration, payment } = await pendingTripFeePayment();

    const first = await deliverSettlement(payment.providerRef, 500_000);
    const ledgerAfterFirst = await prisma.ledgerEntry.count({ where: { paymentId: payment.id } });
    const mailAfterFirst = sentMail.length;
    const confirmedAt = (await prisma.registration.findUniqueOrThrow({ where: { id: registration.id } })).updatedAt;
    const second = await deliverSettlement(payment.providerRef, 500_000);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('PAID');
    const after = await prisma.registration.findUniqueOrThrow({ where: { id: registration.id } });
    expect(after.status).toBe('CONFIRMED');
    expect(after.updatedAt).toEqual(confirmedAt);
    expect(ledgerAfterFirst).toBeGreaterThan(0);
    expect(await prisma.ledgerEntry.count({ where: { paymentId: payment.id } })).toBe(ledgerAfterFirst);
    expect(await prisma.webhookEvent.count({ where: { providerEventId: `evt-${payment.providerRef}` } })).toBe(1);
    expect(sentMail).toHaveLength(mailAfterFirst);
  });

  // Trip Fee: the webhook sends NO email (only notifyRegistrationConfirmed's
  // in-app Notification; sendReportingFailure is reached only on the Donation
  // branch, for the Receipt). Pinned so a future Trip Fee email is a decision.
  it('first delivery for a Trip Fee sends one confirmation email and creates exactly one in-app confirmation', async () => {
    sentMail.length = 0;
    const { registration, payment } = await pendingTripFeePayment();

    const res = await deliverSettlement(payment.providerRef, 500_000);

    expect(res.status).toBe(200);
    expect(sentMail).toHaveLength(1);
    expect(
      await prisma.notification.count({ where: { userId: registration.volunteerId, type: 'registration_confirmed' } }),
    ).toBe(1);
  });

  // Two DIFFERENT events (distinct providerEventId) for one Payment: the
  // status-keyed updateMany lets only the first settle it.
  it('two different settlement events for one Donation Payment settle it once', async () => {
    sentMail.length = 0;
    const { donation, payment, expectedEmail } = await pendingDonationPayment(false);

    const first = await deliverSettlement(payment.providerRef, 100_000, `evt-a-${payment.providerRef}`);
    const ledgerAfterFirst = await prisma.ledgerEntry.count({ where: { paymentId: payment.id } });
    const second = await deliverSettlement(payment.providerRef, 100_000, `evt-b-${payment.providerRef}`);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('PAID');
    expect(await prisma.receipt.count({ where: { donationId: donation.id } })).toBe(1);
    expect(ledgerAfterFirst).toBeGreaterThan(0);
    expect(await prisma.ledgerEntry.count({ where: { paymentId: payment.id } })).toBe(ledgerAfterFirst);
    expect(await prisma.webhookEvent.count({ where: { providerEventId: { endsWith: payment.providerRef } } })).toBe(2);
    expect(sentMail.filter((m) => m.to === expectedEmail)).toHaveLength(1);
  });

  it('two different settlement events for one Trip Fee Payment confirm it once', async () => {
    sentMail.length = 0;
    const { registration, payment } = await pendingTripFeePayment();

    const first = await deliverSettlement(payment.providerRef, 500_000, `evt-a-${payment.providerRef}`);
    const ledgerAfterFirst = await prisma.ledgerEntry.count({ where: { paymentId: payment.id } });
    const second = await deliverSettlement(payment.providerRef, 500_000, `evt-b-${payment.providerRef}`);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect((await prisma.registration.findUniqueOrThrow({ where: { id: registration.id } })).status).toBe('CONFIRMED');
    expect(ledgerAfterFirst).toBeGreaterThan(0);
    expect(await prisma.ledgerEntry.count({ where: { paymentId: payment.id } })).toBe(ledgerAfterFirst);
    expect(
      await prisma.notification.count({ where: { userId: registration.volunteerId, type: 'registration_confirmed' } }),
    ).toBe(1);
    expect(sentMail).toHaveLength(1);
  });

  it('two deliveries of one event at once book a Donation once', async () => {
    const { donation, payment } = await pendingDonationPayment(false);
    await prisma.campaign.update({ where: { id: donation.campaignId }, data: { kind: 'WAKAF' } });

    const results = await Promise.all([
      deliverSettlement(payment.providerRef, 100_000),
      deliverSettlement(payment.providerRef, 100_000),
    ]);

    expect(results.map((r) => r.status)).toEqual([200, 200]);
    const legs = await prisma.ledgerEntry.findMany({ where: { paymentId: payment.id } });
    expect(legs).toHaveLength(2);
    expect(await prisma.receipt.count({ where: { donationId: donation.id } })).toBe(1);
    expect(await prisma.akadWakaf.count({ where: { donationId: donation.id } })).toBe(1);
    expect(await prisma.webhookEvent.count({ where: { providerEventId: `evt-${payment.providerRef}` } })).toBe(1);
    expect((await prisma.campaign.findUniqueOrThrow({ where: { id: donation.campaignId } })).collectedAmount).toBe(100_000);
  });

  it('two deliveries of one event at once confirm a Trip Fee once', async () => {
    const { registration, payment } = await pendingTripFeePayment();

    const results = await Promise.all([
      deliverSettlement(payment.providerRef, 500_000),
      deliverSettlement(payment.providerRef, 500_000),
    ]);

    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await prisma.ledgerEntry.count({ where: { paymentId: payment.id } })).toBe(2);
    expect(await prisma.refund.count({ where: { paymentId: payment.id } })).toBe(0);
    expect((await prisma.registration.findUniqueOrThrow({ where: { id: registration.id } })).status).toBe('CONFIRMED');
    expect(
      await prisma.notification.count({ where: { userId: registration.volunteerId, type: 'registration_confirmed' } }),
    ).toBe(1);
  });

  // The settlement is one transaction: whichever statement fails, none of what
  // came before it stays. A failure on the ledger claim comes after the Payment,
  // the Donation, the Receipt and the Akad Wakaf are written; a failure on the
  // Campaign counter comes after the ledger legs too.
  it.each(['ledger claim', 'campaign counter'] as const)(
    'a settlement that fails at the %s leaves nothing behind, and a later delivery settles it',
    async (failure) => {
      sentMail.length = 0;
      const { donation, payment } = await pendingDonationPayment(false);
      await prisma.campaign.update({ where: { id: donation.campaignId }, data: { kind: 'WAKAF' } });
      const eventId = `evt-${payment.providerRef}`;
      const transactionId = `webhook:mock:${eventId}`;
      if (failure === 'ledger claim') {
        const { postTransaction, paymentSettledLegs } = await import('@/lib/money/ledger');
        await appDb!.transaction((tx) => postTransaction(
          tx,
          paymentSettledLegs({ subject: { type: 'campaign', campaignId: donation.campaignId }, grossAmount: 1, providerFee: 0 }),
          { sandbox: false, transactionId, merchantEntity: 'YAYASAN' },
        ));
      } else {
        await prisma.$executeRawUnsafe(
          `CREATE FUNCTION test_refuse_counter() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'counter refused for test'; END $$ LANGUAGE plpgsql`,
        );
        await prisma.$executeRawUnsafe(
          `CREATE TRIGGER test_refuse_counter BEFORE UPDATE ON "Campaign" FOR EACH ROW EXECUTE FUNCTION test_refuse_counter()`,
        );
      }
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const res = await deliverSettlement(payment.providerRef, 100_000);

      consoleErrorSpy.mockRestore();
      expect(res.status).toBe(500);
      const after = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
      expect(after).toMatchObject({ status: 'PENDING', paidAt: null, escrowReleaseAt: null });
      expect((await prisma.donation.findUniqueOrThrow({ where: { id: donation.id } })).paymentStatus).toBe('pending');
      expect(await prisma.receipt.count({ where: { donationId: donation.id } })).toBe(0);
      expect(await prisma.akadWakaf.count({ where: { donationId: donation.id } })).toBe(0);
      expect(await prisma.ledgerEntry.count({ where: { paymentId: payment.id } })).toBe(0);
      expect((await prisma.campaign.findUniqueOrThrow({ where: { id: donation.campaignId } })).collectedAmount).toBe(0);
      const event = await prisma.webhookEvent.findFirstOrThrow({ where: { providerEventId: eventId } });
      expect(event).toMatchObject({ processedAt: null, outcome: null });
      expect(sentMail).toHaveLength(0);

      // The claim is for good (a posted leg is never removed), so what settles
      // the Payment after it is the provider's next event, not this one again.
      if (failure === 'campaign counter') await prisma.$executeRawUnsafe(`DROP FUNCTION test_refuse_counter CASCADE`);
      const retryEventId = failure === 'ledger claim' ? `${eventId}-next` : eventId;
      expect((await deliverSettlement(payment.providerRef, 100_000, retryEventId)).status).toBe(200);
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('PAID');
      expect(await prisma.ledgerEntry.count({ where: { paymentId: payment.id } })).toBe(2);
    },
  );

  it('writes what a settlement says, to this Payment and its subject only', async () => {
    const bystander = await pendingDonationPayment(false);
    const { donation, payment } = await pendingDonationPayment(false);
    const startedAt = new Date();

    expect((await deliverSettlement(payment.providerRef, 100_000)).status).toBe(200);

    const after = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(after).toMatchObject({ status: 'PAID', providerFee: 0 });
    expect(after.paidAt).toBeInstanceOf(Date);
    expect(after.settledAt).toBeInstanceOf(Date);
    expect(after.escrowReleaseAt!.getTime() - after.settledAt!.getTime()).toBe(after.escrowHoldDays * MS_PER_DAY);
    expect(after.rawPayload).toMatchObject({ order_id: payment.providerRef });
    expect(after.updatedAt.getTime()).toBeGreaterThanOrEqual(startedAt.getTime());
    const receipt = await prisma.receipt.findUniqueOrThrow({ where: { donationId: donation.id } });
    expect(receipt.sentAt).toEqual(after.paidAt);
    expect(receipt.lastSentAt).toEqual(after.paidAt);
    const [notification] = await prisma.notification.findMany({ where: { userId: donation.donorId! } });
    expect(notification).toMatchObject({ type: 'donation_confirmed', isRead: false });
    expect(notification!.createdAt.getTime()).toBeGreaterThanOrEqual(startedAt.getTime());
    const event = await prisma.webhookEvent.findFirstOrThrow({ where: { providerEventId: `evt-${payment.providerRef}` } });
    expect(event.payload).toEqual(after.rawPayload);
    expect(event.receivedAt.getTime()).toBeGreaterThanOrEqual(startedAt.getTime());
    expect(event.processedAt).toBeInstanceOf(Date);

    expect(await prisma.payment.findUniqueOrThrow({ where: { id: bystander.payment.id } })).toEqual(bystander.payment);
    expect(await prisma.donation.findUniqueOrThrow({ where: { id: bystander.donation.id } })).toEqual(bystander.donation);
    expect((await prisma.campaign.findUniqueOrThrow({ where: { id: bystander.donation.campaignId } })).collectedAmount).toBe(0);
  });

  it('an expiry fails its own Donation and Payment only', async () => {
    const bystander = await pendingDonationPayment(false);
    const { donation, payment } = await pendingDonationPayment(false);
    const body = await provider.simulateWebhookPayload(payment.providerRef, 100_000, 'expire', `evt-x-${payment.providerRef}`);

    const res = await webhook(
      new NextRequest('http://localhost/api/webhooks/mock', {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json' },
      }),
      { params: Promise.resolve({ provider: 'mock' }) },
    );

    expect(res.status).toBe(200);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('EXPIRED');
    expect((await prisma.donation.findUniqueOrThrow({ where: { id: donation.id } })).paymentStatus).toBe('failed');
    expect(await prisma.ledgerEntry.count({ where: { paymentId: payment.id } })).toBe(0);
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: bystander.payment.id } })).toEqual(bystander.payment);
    expect(await prisma.donation.findUniqueOrThrow({ where: { id: bystander.donation.id } })).toEqual(bystander.donation);
  });

  it('a sandbox Payment posts sandbox legs and a live one does not', async () => {
    const sandbox = await pendingDonationPayment(false);
    await prisma.payment.update({ where: { id: sandbox.payment.id }, data: { sandbox: true } });
    const sandboxTrip = await pendingTripFeePayment();
    await prisma.payment.update({ where: { id: sandboxTrip.payment.id }, data: { sandbox: true } });
    const live = await pendingDonationPayment(false);

    await deliverSettlement(sandbox.payment.providerRef, 100_000);
    await deliverSettlement(sandboxTrip.payment.providerRef, 500_000);
    await deliverSettlement(live.payment.providerRef, 100_000);

    const flags = async (paymentId: string) =>
      (await prisma.ledgerEntry.findMany({ where: { paymentId } })).map((e) => e.sandbox);
    expect(await flags(sandbox.payment.id)).toEqual([true, true]);
    expect(await flags(sandboxTrip.payment.id)).toEqual([true, true]);
    expect(await flags(live.payment.id)).toEqual([false, false]);
  });

  it.each(['REFUNDED', 'PAID'] as const)('a paid event for a Payment already %s changes nothing', async (status) => {
    sentMail.length = 0;
    const { donation, payment } = await pendingDonationPayment(false);
    await prisma.payment.update({ where: { id: payment.id }, data: { status } });
    const before = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });

    expect((await deliverSettlement(payment.providerRef, 100_000)).status).toBe(200);

    expect(await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).toEqual(before);
    expect(await prisma.ledgerEntry.count({ where: { paymentId: payment.id } })).toBe(0);
    expect(await prisma.receipt.count({ where: { donationId: donation.id } })).toBe(0);
    expect(sentMail).toHaveLength(0);
    const event = await prisma.webhookEvent.findFirstOrThrow({ where: { providerEventId: `evt-${payment.providerRef}` } });
    expect(event.outcome).toBe('IGNORED_TERMINAL');
    expect(event.processedAt).toBeInstanceOf(Date);
  });

  it('an amount that disagrees books nothing and leaves the Payment PENDING', async () => {
    const { donation, payment } = await pendingDonationPayment(false);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect((await deliverSettlement(payment.providerRef, 90_000)).status).toBe(200);

    consoleErrorSpy.mockRestore();
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('PENDING');
    expect(await prisma.ledgerEntry.count({ where: { paymentId: payment.id } })).toBe(0);
    expect(await prisma.receipt.count({ where: { donationId: donation.id } })).toBe(0);
    const event = await prisma.webhookEvent.findFirstOrThrow({ where: { providerEventId: `evt-${payment.providerRef}` } });
    expect(event.outcome).toBe('AMOUNT_MISMATCH');
  });

  // A registered Donor's account address is where the Receipt goes; the
  // Donation carries no guest ciphertext at all.
  it('resends an account-holder Donation Receipt to the decrypted account email', async () => {
    const { donation, expectedEmail } = await pendingDonationPayment(false);
    const token = `tok-${process.pid}-${next()}`;
    await prisma.receipt.create({
      data: {
        donationId: donation.id,
        token,
        sentAt: new Date(Date.now() - 10 * 60 * 1000),
        lastSentAt: new Date(Date.now() - 10 * 60 * 1000),
      },
    });
    sentMail.length = 0;

    const res = await resend(new NextRequest(`http://localhost/api/receipts/${token}/resend`, { method: 'POST' }), {
      params: Promise.resolve({ token }),
    });

    expect(res.status).toBe(200);
    expect(sentMail.map((m) => m.to)).toEqual([expectedEmail]);
    expect((await prisma.receipt.findUniqueOrThrow({ where: { token } })).resendCount).toBe(1);
  });

  // The same spread sat in the Receipt resend route's `include` (4e55f3b).
  it('resends a Guest Donation Receipt to the guest email decrypted from its ciphertext', async () => {
    const { donation, expectedEmail } = await pendingDonationPayment(true);
    const token = `tok-${process.pid}-${next()}`;
    await prisma.receipt.create({
      data: {
        donationId: donation.id,
        token,
        sentAt: new Date(Date.now() - 10 * 60 * 1000),
        lastSentAt: new Date(Date.now() - 10 * 60 * 1000),
      },
    });
    sentMail.length = 0;

    const res = await resend(new NextRequest(`http://localhost/api/receipts/${token}/resend`, { method: 'POST' }), {
      params: Promise.resolve({ token }),
    });

    expect(res.status).toBe(200);
    expect(sentMail.map((m) => m.to)).toContain(expectedEmail);
  });

  /**
   * Runs `deliver` while a trigger on `table` runs `body` (PL/pgSQL), dropped
   * again whatever happens. `timing` is everything between CREATE and the
   * function call, with NAME where the trigger's name goes.
   */
  async function withTrigger(table: string, timing: string, body: string, deliver: () => Promise<Response>) {
    const name = `test_refuse_${next()}`;
    await prisma.$executeRawUnsafe(
      `CREATE FUNCTION ${name}() RETURNS trigger AS $$ BEGIN ${body}; END $$ LANGUAGE plpgsql`,
    );
    await prisma.$executeRawUnsafe(`CREATE ${timing.replace('NAME', name)} EXECUTE FUNCTION ${name}()`);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      return await deliver();
    } finally {
      quiet.mockRestore();
      await prisma.$executeRawUnsafe(`DROP TRIGGER ${name} ON "${table}"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION ${name}()`);
    }
  }

  const eventByProviderId = (providerEventId: string) =>
    prisma.webhookEvent.findFirstOrThrow({ where: { providerEventId } });

  it('an expiry whose commit fails leaves the event unfinished: its stamp rides the same transaction', async () => {
    const { payment } = await pendingDonationPayment(false);
    const eventId = `evt-expiry-rollback-${payment.providerRef}`;
    const body = await provider.simulateWebhookPayload(payment.providerRef, 100_000, 'expire', eventId);

    const res = await withTrigger(
      'Payment',
      'CONSTRAINT TRIGGER NAME AFTER UPDATE ON "Payment" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW',
      "RAISE EXCEPTION 'commit refused for test'",
      () =>
        webhook(new NextRequest('http://localhost/api/webhooks/mock', { method: 'POST', body: JSON.stringify(body) }), {
          params: Promise.resolve({ provider: 'mock' }),
        }),
    );

    expect(res.status).toBe(500);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('PENDING');
    expect((await eventByProviderId(eventId)).processedAt).toBeNull();
  });

  // A trigger that returns NULL makes the UPDATE match no row without an error.
  it('a settlement whose Donation update matches no row is rolled back whole', async () => {
    const { donation, payment } = await pendingDonationPayment(false);

    const res = await withTrigger(
      'Donation',
      'TRIGGER NAME BEFORE UPDATE ON "Donation" FOR EACH ROW',
      'RETURN NULL',
      () => deliverSettlement(payment.providerRef, 100_000),
    );

    expect(res.status).toBe(500);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('PENDING');
    expect(await prisma.receipt.count({ where: { donationId: donation.id } })).toBe(0);
    expect(await prisma.ledgerEntry.count({ where: { paymentId: payment.id } })).toBe(0);
    expect((await eventByProviderId(`evt-${payment.providerRef}`)).processedAt).toBeNull();
  });

  it('a settlement whose WebhookEvent stamp matches no row is rolled back whole', async () => {
    const { donation, payment } = await pendingDonationPayment(false);

    const res = await withTrigger(
      'WebhookEvent',
      'TRIGGER NAME BEFORE UPDATE ON "WebhookEvent" FOR EACH ROW',
      'RETURN NULL',
      () => deliverSettlement(payment.providerRef, 100_000),
    );

    expect(res.status).toBe(500);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('PENDING');
    expect(await prisma.receipt.count({ where: { donationId: donation.id } })).toBe(0);
    expect(await prisma.ledgerEntry.count({ where: { paymentId: payment.id } })).toBe(0);
  });
});
