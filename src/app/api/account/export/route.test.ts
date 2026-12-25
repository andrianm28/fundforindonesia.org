import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextResponse } from 'next/server';

vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn() }));
vi.mock('@/lib/rate-limit-guard', () => ({ guardRoute: vi.fn() }));
vi.mock('@/db', async () => ({ db: (await import('../../../../../tests/support/db-double')).dbDouble }));
vi.mock('@/lib/contact-fields', async () => {
  const actual = await vi.importActual<typeof import('@/lib/contact-fields')>('@/lib/contact-fields');
  return {
    ...actual,
    readUserEmail: vi.fn(() => 'budi@example.test'),
    readUserPhone: vi.fn(() => '081200000000'),
  };
});

import { GET } from './route';
import { getServerSession } from '@/lib/auth';
import { guardRoute } from '@/lib/rate-limit-guard';
import { campaign, donation, user } from '@/db/schema';
import { rendered, statements } from '../../../../../tests/support/db-double';

const session = vi.mocked(getServerSession);
const guard = vi.mocked(guardRoute);
const userFind = vi.fn();
const donationFind = vi.fn();
const campaignFind = vi.fn();

const USER_ROW = {
  id: 'u1',
  name: 'Budi',
  avatar: null,
  emailVerifiedAt: null,
  donationBalance: 0,
  profileType: 'ORGANISATION',
  userConsents: [{ document: 'TERMS', version: '2026-10-16', acceptedAt: new Date('2026-03-01T00:00:00Z') }],
  createdAt: new Date('2026-01-01T00:00:00Z'),
  userAssignments: [{ assignment: 'VERIFIER', assignedAt: new Date('2026-02-01T00:00:00Z') }],
  emailCiphertext: 'x',
  emailKeyId: 'k',
  phoneCiphertext: 'y',
  phoneKeyId: 'k',
};

beforeEach(() => {
  vi.clearAllMocks();
  guard.mockResolvedValue(null);
  session.mockResolvedValue({ user: { id: 'u1' }, expires: '2099-01-01' } as never);
  statements.findFirst.mockImplementation(async (_table, config) => userFind(config));
  statements.findMany.mockImplementation(async (table, config) =>
    table === 'donation' ? donationFind(config) : campaignFind(config),
  );
  userFind.mockResolvedValue(USER_ROW as never);
  donationFind.mockResolvedValue([{ id: 'd1', amount: 50000 }] as never);
  campaignFind.mockResolvedValue([{ id: 'c1', slug: 's', title: 'T' }] as never);
});

describe('GET /api/account/export (audit L5)', () => {
  it('refuses an unauthenticated caller with 401 and reads nothing', async () => {
    session.mockResolvedValue(null);

    const res = await GET();

    expect(res.status).toBe(401);
    expect(userFind).not.toHaveBeenCalled();
  });

  it('returns the rate limiter refusal untouched', async () => {
    guard.mockResolvedValue(NextResponse.json({ error: 'x' }, { status: 429 }));

    const res = await GET();

    expect(res.status).toBe(429);
    expect(userFind).not.toHaveBeenCalled();
    expect(guard.mock.calls[0][0]).toMatchObject({ scope: 'account-export', subject: 'u1' });
  });

  it('downloads the signed-in user data as JSON with a decrypted profile', async () => {
    const res = await GET();

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Disposition')).toMatch(/^attachment; filename="data-saya-.*\.json"$/);
    expect(res.headers.get('Content-Type')).toMatch(/application\/json/);
    expect(res.headers.get('Cache-Control')).toMatch(/no-store/);
    const body = await res.json();
    expect(body.profil).toMatchObject({ id: 'u1', name: 'Budi', email: 'budi@example.test', phone: '081200000000' });
    expect(body.donasi).toEqual([{ id: 'd1', amount: 50000 }]);
    expect(body.kampanye).toEqual([{ id: 'c1', slug: 's', title: 'T' }]);
    expect(body.penugasan).toEqual([{ assignment: 'VERIFIER', assignedAt: '2026-02-01T00:00:00.000Z' }]);
  });

  it('includes the profile type and the consent records (document, version, acceptedAt)', async () => {
    const body = await (await GET()).json();
    expect(body.profil.profileType).toBe('ORGANISATION');
    expect(body.persetujuan).toEqual([{ document: 'TERMS', version: '2026-10-16', acceptedAt: '2026-03-01T00:00:00.000Z' }]);
    const config = userFind.mock.calls[0]![0];
    expect(config.with.userConsents.columns).toEqual({ document: true, version: true, acceptedAt: true });
  });

  it('scopes every query to the session user, never a request value', async () => {
    await GET();

    for (const [find, table, column] of [
      [userFind, user, '"User"."id"'],
      [donationFind, donation, '"Donation"."donorId"'],
      [campaignFind, campaign, '"Campaign"."creatorId"'],
    ] as const) {
      expect(rendered(find.mock.calls[0]![0].where, table)).toEqual({ sql: `${column} = $1`, params: ['u1'] });
    }
  });

  it('exports the structured location and beneficiaries of the user\'s Campaigns', async () => {
    await GET();

    const select = campaignFind.mock.calls[0]![0].columns;
    for (const field of ['location', 'province', 'regency', 'beneficiaryDescription', 'beneficiaryCount']) {
      expect(select[field]).toBe(true);
    }
  });

  it('leaks no password hash, ciphertext, key id or HMAC', async () => {
    const res = await GET();
    const text = JSON.stringify(await res.json());

    for (const forbidden of ['password', 'Ciphertext', 'KeyId', 'Hmac']) {
      expect(text).not.toContain(forbidden);
    }
    const selects = [userFind, donationFind, campaignFind].map((m) => JSON.stringify(m.mock.calls[0][0]));
    expect(selects[0]).not.toMatch(/"password"/);
    // A whole row is never asked for: each query names its columns.
    for (const find of [userFind, donationFind, campaignFind]) expect(find.mock.calls[0]![0].columns).toBeDefined();
    expect(selects[1]).not.toMatch(/guest|Hmac|Ciphertext/);
  });

  it('answers 404 when the session user no longer exists', async () => {
    userFind.mockResolvedValue(undefined);

    const res = await GET();

    expect(res.status).toBe(404);
  });
});
