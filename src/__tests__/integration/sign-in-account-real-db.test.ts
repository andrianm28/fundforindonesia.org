// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { PrismaPg } from '@prisma/adapter-pg';
import type { Database } from '@/db';
import { insertWithContact } from '@/db/contact-writes';
import {
  campaign,
  identityVerification,
  notification,
  user,
  userAssignment,
  userConsent,
} from '@/db/schema';
import { LEGAL_DOCS_VERSION } from '@/lib/site-identity';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';

/**
 * Sign-in and account reads and writes against a real Postgres
 * (drizzle-migration 05): what a mocked client would only echo back -- the
 * assignments read fresh on every request, the shape of the account export,
 * the notification routes' filters and paging, and the helpers that still have
 * a Prisma twin agreeing with their Drizzle one.
 */

const holder = vi.hoisted(() => ({ db: undefined as unknown }));
const session = vi.hoisted(() => ({ userId: 'u1' }));
vi.mock('@/db', () => ({
  get db() {
    return holder.db;
  },
}));
vi.mock('@/lib/auth', async (original) => ({
  ...(await original<typeof import('@/lib/auth')>()),
  getServerSession: async () => ({ user: { id: session.userId, assignments: [] } }),
}));
vi.mock('@/lib/rate-limit-guard', () => ({ guardRoute: async () => null }));

describe.skipIf(!TEST_DATABASE_URL)('sign-in and account -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[sign-in account] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let real: RealDrizzleDb;
  let db: Database;

  beforeAll(async () => {
    useFieldKeys();
    real = await createRealDrizzleDb('sign_in_account');
    db = real.db;
    holder.db = db;
  }, 120_000);

  afterAll(async () => {
    await real?.drop();
  }, 60_000);

  beforeEach(async () => {
    session.userId = 'u1';
    await db.execute(sql`TRUNCATE "User" CASCADE`);
    await insertWithContact(db, 'user', {
      id: 'u1',
      name: 'Budi',
      email: 'budi@example.test',
      phone: '6281200000000',
      createdAt: new Date('2026-01-01T00:00:00Z'),
    });
    await insertWithContact(db, 'user', { id: 'u2', name: 'Lain', email: 'lain@example.test' });
  });

  it('reads the assignments from the database on every request, and grants none to a Google session', async () => {
    const { authOptions } = await import('@/lib/auth');
    const jwt = (token: Record<string, unknown>) =>
      authOptions.callbacks!.jwt!({ token, account: null } as never);
    const signIn = () =>
      authOptions.callbacks!.signIn!({ user: { id: 'u1' }, account: { provider: 'google' } } as never);
    const token = { id: 'u1', amr: 'email-otp' };

    expect((await jwt({ ...token })).assignments).toEqual([]);
    expect(await signIn()).toBe(true);
    await db.insert(userAssignment).values([
      { userId: 'u1', assignment: 'ADMIN' },
      { userId: 'u2', assignment: 'VERIFIER' },
    ]);
    expect((await jwt({ ...token })).assignments).toEqual(['ADMIN']);
    expect((await jwt({ id: 'u1', amr: 'google' })).assignments).toEqual([]);
    expect(await signIn()).toBe('/login?error=OperatorCodeOnly');
    await db.delete(userAssignment).where(eq(userAssignment.userId, 'u1'));
    expect((await jwt({ ...token })).assignments).toEqual([]);
  });

  it('exports the account, its Donations and Campaigns under the same names, newest first', async () => {
    await db.insert(userConsent).values([
      { userId: 'u1', document: 'PRIVACY', version: 'v2', acceptedAt: new Date('2026-03-02T00:00:00Z') },
      { userId: 'u1', document: 'TERMS', version: 'v1', acceptedAt: new Date('2026-03-01T00:00:00Z') },
    ]);
    await db.insert(userAssignment).values({ userId: 'u1', assignment: 'VERIFIER', assignedAt: new Date('2026-02-01T00:00:00Z') });
    for (const [id, creatorId, day] of [['c-old', 'u1', '01'], ['c-new', 'u1', '02'], ['c-other', 'u2', '03']] as const) {
      await db.insert(campaign).values({
        id,
        slug: id,
        title: id,
        description: 'd',
        story: 's',
        coverImage: 'x',
        targetAmount: 1000,
        category: 'kesehatan',
        creatorId,
        createdAt: new Date(`2026-04-${day}T00:00:00Z`),
      });
    }
    for (const [id, donorId, day] of [['d-old', 'u1', '01'], ['d-new', 'u1', '02'], ['d-other', 'u2', '03']] as const) {
      await insertWithContact(db, 'donation', {
        id,
        donorId,
        amount: 50_000,
        paymentMethod: 'qris',
        campaignId: 'c-other',
        createdAt: new Date(`2026-05-${day}T00:00:00Z`),
      });
    }
    const { GET } = await import('@/app/api/account/export/route');

    const body = await (await GET()).json();

    expect(Object.keys(body)).toEqual(['diekspor', 'profil', 'donasi', 'kampanye', 'penugasan', 'persetujuan']);
    expect(body.profil).toEqual({
      id: 'u1',
      name: 'Budi',
      email: 'budi@example.test',
      phone: '6281200000000',
      avatar: null,
      emailVerifiedAt: null,
      profileType: 'INDIVIDUAL',
      donationBalance: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(body.donasi.map((d: { id: string }) => d.id)).toEqual(['d-new', 'd-old']);
    expect(JSON.stringify(body.donasi[0])).toBe(
      JSON.stringify({
        id: 'd-new',
        amount: 50_000,
        isAnonymous: false,
        paymentMethod: 'qris',
        paymentStatus: 'pending',
        message: null,
        createdAt: '2026-05-02T00:00:00.000Z',
        campaign: { title: 'c-other', slug: 'c-other' },
      }),
    );
    expect(body.kampanye.map((c: { id: string }) => c.id)).toEqual(['c-new', 'c-old']);
    expect(Object.keys(body.kampanye[0])).toEqual([
      'id', 'slug', 'title', 'description', 'story', 'category', 'kind', 'lifecycleStatus', 'targetAmount',
      'collectedAmount', 'deadline', 'location', 'province', 'regency', 'beneficiaryName',
      'beneficiaryDescription', 'beneficiaryCount', 'beneficiaryRelationship', 'createdAt',
    ]);
    expect(body.kampanye[0]).toMatchObject({ kind: 'DONATION', deadline: null, createdAt: '2026-04-02T00:00:00.000Z' });
    expect(body.penugasan).toEqual([{ assignment: 'VERIFIER', assignedAt: '2026-02-01T00:00:00.000Z' }]);
    expect(body.persetujuan).toEqual([
      { document: 'TERMS', version: 'v1', acceptedAt: '2026-03-01T00:00:00.000Z' },
      { document: 'PRIVACY', version: 'v2', acceptedAt: '2026-03-02T00:00:00.000Z' },
    ]);
  });

  it('registers an account and its consent together, or neither', async () => {
    const { POST } = await import('@/app/api/auth/register/route');
    const { NextRequest } = await import('next/server');
    const register = (email: string) =>
      POST(
        new NextRequest('http://localhost/api/auth/register', {
          method: 'POST',
          body: JSON.stringify({ name: 'Baru', email, whatsapp: '081234567890', acceptTerms: true, acceptPrivacy: true }),
        }),
      );
    const accounts = async () => (await db.select({ id: user.id }).from(user)).length;
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await db.execute(sql`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no consent'; END $$`);
    await db.execute(sql`CREATE TRIGGER refuse_consent BEFORE INSERT ON "UserConsent" FOR EACH ROW EXECUTE FUNCTION refuse()`);
    try {
      expect((await register('baru@example.test')).status).toBe(500);
      expect(await accounts()).toBe(2);
    } finally {
      await db.execute(sql`DROP TRIGGER refuse_consent ON "UserConsent"`);
      await db.execute(sql`DROP FUNCTION refuse`);
    }

    const res = await register('baru@example.test');
    expect(res.status).toBe(201);
    const { user: created } = await res.json();
    expect(await db.select().from(userConsent).where(eq(userConsent.userId, created.id))).toHaveLength(2);
    const [row] = await db.select().from(user).where(eq(user.id, created.id));
    expect(row).toMatchObject({ password: null, emailVerifiedAt: null, profileType: 'INDIVIDUAL' });
    expect((await register('BARU@example.test')).status).toBe(409);
    vi.mocked(console.error).mockRestore();
  });

  it('asks again for consent until both documents are accepted at the current version, and records them once', async () => {
    const { GET, POST } = await import('@/app/api/user/consent/route');
    const accept = () =>
      POST(new Request('http://localhost/api/user/consent', { method: 'POST', body: '{"acceptTerms":true,"acceptPrivacy":true}' }));
    await db.insert(userConsent).values({ userId: 'u1', document: 'TERMS', version: 'an-older-version' });

    expect(await (await GET()).json()).toEqual({ pending: true });
    await Promise.all([accept(), accept()]);
    expect((await accept()).status).toBe(200);
    expect(await (await GET()).json()).toEqual({ pending: false });
    const rows = await db.select().from(userConsent).where(eq(userConsent.version, LEGAL_DOCS_VERSION));
    expect(rows).toHaveLength(2);
  });

  it('pages, counts and marks only the caller notifications', async () => {
    const list = await import('@/app/api/notifications/route');
    const read = await import('@/app/api/notifications/read/route');
    const unread = await import('@/app/api/notifications/unread-count/route');
    const { NextRequest } = await import('next/server');
    for (const [id, userId, day] of [['n1', 'u1', '01'], ['n2', 'u1', '02'], ['n3', 'u1', '03'], ['n9', 'u2', '04']] as const) {
      await db.insert(notification).values({ id, userId, type: 't', title: id, message: 'm', createdAt: new Date(`2026-06-${day}T00:00:00Z`) });
    }
    const get = (query: string) => list.GET(new NextRequest(`http://localhost/api/notifications${query}`));
    const mark = (body?: string) => read.PATCH(new NextRequest('http://localhost/api/notifications/read', { method: 'PATCH', body }));

    const page = await (await get('?page=2&limit=2')).json();
    expect(page).toMatchObject({ total: 3, page: 2, limit: 2, totalPages: 2 });
    expect(page.notifications).toEqual([
      { id: 'n1', type: 't', title: 'n1', message: 'm', isRead: false, link: null, createdAt: '2026-06-01T00:00:00.000Z' },
    ]);
    // An unreadable page or limit is an error, never an unlimited read.
    await expect(get('?limit=abc')).rejects.toThrow();
    await expect(get('?page=abc')).rejects.toThrow();

    await expect(mark('{"notificationIds":"n1"}')).rejects.toThrow();
    await expect(mark('{"notificationIds":[1]}')).rejects.toThrow();
    expect(await (await mark('{"notificationIds":["n1","n9"]}')).json()).toEqual({ updatedCount: 1 });
    expect(await (await unread.GET()).json()).toEqual({ count: 2 });
    expect(await (await mark()).json()).toEqual({ updatedCount: 2 });
    session.userId = 'u2';
    expect(await (await unread.GET()).json()).toEqual({ count: 1 });
  });

  it('keeps the Prisma and Drizzle twins of identity verification and consent in agreement', async () => {
    const { PrismaClient } = await import('@/generated/prisma/client');
    const { recordIdentityVerification, recordIdentityVerificationDrizzle } = await import('@/lib/identity-verification');
    const { recordConsent, recordConsentDrizzle } = await import('@/lib/consent');
    const prisma = new PrismaClient({ adapter: new PrismaPg(real.pool) });
    const at = new Date('2026-07-01T00:00:00Z');
    const written = async (userId: string) =>
      db
        .select({ verifierId: identityVerification.verifierId, verifiedAt: identityVerification.verifiedAt, note: identityVerification.note })
        .from(identityVerification)
        .where(eq(identityVerification.userId, userId));
    const consents = async (userId: string) =>
      db
        .select({ document: userConsent.document, version: userConsent.version, acceptedAt: userConsent.acceptedAt })
        .from(userConsent)
        .where(eq(userConsent.userId, userId))
        .orderBy(userConsent.document);

    const params = { verifierId: 'u1', verifiedAt: at };
    expect(await prisma.$transaction((tx) => recordIdentityVerification(tx, { ...params, userId: 'u1' }))).toBe(true);
    expect(await db.transaction((tx) => recordIdentityVerificationDrizzle(tx, { ...params, userId: 'u2' }))).toBe(true);
    expect(await written('u2')).toEqual(await written('u1'));
    // A later approval is a no-op for either, whichever wrote first.
    expect(await db.transaction((tx) => recordIdentityVerificationDrizzle(tx, { ...params, userId: 'u1' }))).toBe(false);
    expect(await prisma.$transaction((tx) => recordIdentityVerification(tx, { ...params, userId: 'u2' }))).toBe(false);

    await recordConsent(prisma, 'u1', at);
    await recordConsentDrizzle(db, 'u2', at);
    expect(await consents('u2')).toEqual(await consents('u1'));
    await recordConsentDrizzle(db, 'u1', at);
    await recordConsent(prisma, 'u2', at);
    expect(await consents('u1')).toHaveLength(2);
    await prisma.$disconnect();
  });
});
