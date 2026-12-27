import { describe, it, expect, vi, beforeEach } from 'vitest';
import { POST } from './route';
import { NextRequest } from 'next/server';

vi.mock('@/db', async () => ({ db: (await import('../../../../../tests/support/db-double')).dbDouble }));

// Registration must never hash a password any more; mocked to prove it is not called.
vi.mock('@/lib/password-hash', () => ({
  hashPassword: vi.fn().mockResolvedValue('$2a$12$hashedpassword'),
}));

import { user as userTable } from '@/db/schema';
import { rendered, statements } from '../../../../../tests/support/db-double';
import { sealUserEmail, readUserPhone } from '@/lib/contact-fields';
import { LEGAL_DOCS_VERSION } from '@/lib/site-identity';

const CONSENT = { acceptTerms: true, acceptPrivacy: true };

function createRequest(body: unknown): NextRequest {
  return new NextRequest('http://localhost:3000/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** The values written to one table, in order. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const inserted = (table: string): any[] =>
  statements.insert.mock.calls.map(([s]) => s).filter((s) => s.table === table).map((s) => s.values);

/** No account has the address yet, and the insert returns the row it was given. */
function noAccount() {
  statements.select.mockResolvedValue([]);
  statements.insert.mockImplementation(async ({ table, values }) =>
    table === 'User' ? [{ id: 'new-user-id', ...(values as object) }] : [],
  );
}

describe('POST /api/auth/register', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    noAccount();
  });

  it('should return 400 when name is missing', async () => {
    const req = createRequest({ email: 'test@example.com', ...CONSENT, password: '12345678' });
    const res = await POST(req);
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.errors.name).toBeDefined();
  });

  it('should return 400 when email format is invalid', async () => {
    const req = createRequest({ name: 'Test', email: 'invalid-email', ...CONSENT, password: '12345678' });
    const res = await POST(req);
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.errors.email).toBe('Format email tidak valid');
  });

  it('should return 409 when email already exists', async () => {
    statements.select.mockResolvedValue([{ id: 'existing-user' }]);

    const req = createRequest({ name: 'Test', email: 'test@example.com', ...CONSENT, password: '12345678' });
    const res = await POST(req);
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.message).toBe('Email sudah terdaftar');
  });

  it('should return 201 on successful registration', async () => {

    const req = createRequest({ name: 'New User', email: 'new@example.com', ...CONSENT, password: '12345678' });
    const res = await POST(req);
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.message).toBe('Registrasi berhasil');
    expect(body.user.email).toBe('new@example.com');
    expect(body.user.name).toBe('New User');
  });

  // The contract step of ADR 0012: the plaintext column is gone, so the address
  // is sealed on the way in and the response gets it back by decrypting.
  it('stores the email only as its protected columns, and answers with the address the Donor gave', async () => {

    const res = await POST(
      createRequest({ name: 'New User', email: 'New@Example.com', ...CONSENT, password: '12345678' }),
    );
    const body = await res.json();

    const [written] = inserted('User');
    expect(written).not.toHaveProperty('email');
    expect(written.emailHmac).toBeDefined();
    expect(body.user.email).toBe('New@Example.com');
  });

  it('looks the address up by its HMAC, so a duplicate is found however it was typed', async () => {
    statements.select.mockResolvedValue([{ id: 'existing' }]);

    await POST(createRequest({ name: 'Test', email: 'TEST@Example.com', ...CONSENT, password: '12345678' }));

    // A 64-hex HMAC and never the address itself, which is what closes the
    // case-sensitivity gap the old case-sensitive `email @unique` had.
    const { sql: text, params } = rendered(statements.select.mock.calls[0]![0].where, userTable);
    expect(text).toBe('("User"."emailHmac" = $1 and "User"."emailHmacKeyId" = $2)');
    expect(params[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(params).toLowerCase()).not.toContain('@example');
  });

  it('rejects a duplicate whose stored address was hashed under a retired HMAC key', async () => {
    const saved = { ...process.env };
    try {
      const old = sealUserEmail('dup@example.com');
      process.env.FIELD_HMAC_PREVIOUS_KEYS = `${process.env.FIELD_HMAC_KEY_ID}:${process.env.FIELD_HMAC_KEY}`;
      process.env.FIELD_HMAC_KEY = Buffer.alloc(32, 9).toString('base64');
      process.env.FIELD_HMAC_KEY_ID = 'hmac-test-2';
      // Like the database: a row matches when any branch equals its stored pair.
      statements.select.mockImplementation(async ({ where }) => {
        const { params } = rendered(where, userTable);
        const matches = params.some((p, i) => p === old.emailHmac && params[i + 1] === old.emailHmacKeyId);
        return matches ? [{ id: 'existing' }] : [];
      });

      const response = await POST(createRequest({ name: 'Test', email: 'DUP@example.com', ...CONSENT, password: '12345678' }));

      expect(response.status).toBe(409);
      expect(statements.insert).not.toHaveBeenCalled();
    } finally {
      process.env = saved;
    }
  });

  // Sign-in is by mailed code now, so an account needs no password; the
  // address is proven by the first code typed back (src/lib/login-code.ts).
  it('creates an account without a password and hashes nothing', async () => {
    const { hashPassword } = await import('@/lib/password-hash');

    const res = await POST(createRequest({ name: 'New User', email: 'new@example.com', ...CONSENT }));

    expect(res.status).toBe(201);
    expect(hashPassword).not.toHaveBeenCalled();
    expect(inserted('User')[0].passwordHash).toBeNull();
  });

  // A password typed at registration was typed by whoever typed the address,
  // who may not own it (pre-registration takeover, ADR 0026), so none is
  // accepted: the account is entered only through a code mailed to it.
  it('ignores a password sent at registration and stores none', async () => {
    const { hashPassword } = await import('@/lib/password-hash');

    const res = await POST(createRequest({ name: 'New User', email: 'new@example.com', ...CONSENT, password: 'attacker-chosen' }));

    expect(res.status).toBe(201);
    expect(hashPassword).not.toHaveBeenCalled();
    const [data] = inserted('User');
    expect(data.passwordHash).toBeNull();
    // Sealed, not stored in the clear (ADR 0012).
    expect(data).not.toHaveProperty('email');
    expect(data.emailHmac).toBeDefined();
  });

  // Tiket 07 (PKS 3.1, 3.8).
  describe('persetujuan, WhatsApp dan jenis profil', () => {
    const base = { name: 'New User', email: 'new@example.com', password: '12345678' };

    it('menolak pendaftaran tanpa kedua centang, dan tidak membuat akun', async () => {
      for (const consent of [{}, { acceptTerms: true }, { acceptPrivacy: true }, { acceptTerms: true, acceptPrivacy: false }]) {
        const res = await POST(createRequest({ ...base, ...consent }));
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.errors.acceptTerms ?? body.errors.acceptPrivacy).toBeDefined();
      }
      expect(statements.insert).not.toHaveBeenCalled();
    });

    it('menyimpan persetujuan Syarat dan Privasi dengan versi dan waktu, dalam penulisan yang sama dengan akun', async () => {
      const before = Date.now();
      const res = await POST(createRequest({ ...base, ...CONSENT }));
      expect(res.status).toBe(201);

      const [rows] = inserted('UserConsent') as Array<Array<{ userId: string; document: string; version: string; acceptedAt: Date }>>;
      expect(rows!.every((r) => r.userId === 'new-user-id')).toBe(true);
      expect(rows!.map((r) => r.document).sort()).toEqual(['PRIVACY', 'TERMS']);
      for (const row of rows!) {
        expect(row.version).toBe(LEGAL_DOCS_VERSION);
        expect(row.acceptedAt.getTime()).toBeGreaterThanOrEqual(before);
      }
    });

    it('menyimpan WhatsApp dinormalkan dan terenkripsi, tanpa kolom polos', async () => {
      const res = await POST(createRequest({ ...base, ...CONSENT, whatsapp: '0812-3456-7890' }));
      expect(res.status).toBe(201);

      const [data] = inserted('User');
      expect(JSON.stringify(data)).not.toContain('6281234567890');
      expect(data).not.toHaveProperty('phone');
      expect(readUserPhone(data as never)).toBe('6281234567890');
    });

    it('WhatsApp opsional: tanpa nomor, kolom terenkripsi kosong', async () => {
      await POST(createRequest({ ...base, ...CONSENT }));
      const [data] = inserted('User');
      expect(data.phoneCiphertext).toBeNull();
      expect(data.profileType).toBe('INDIVIDUAL');
    });

    it('menolak nomor yang bukan format Indonesia', async () => {
      const res = await POST(createRequest({ ...base, ...CONSENT, whatsapp: '12345' }));
      expect(res.status).toBe(400);
      expect((await res.json()).errors.whatsapp).toMatch(/WhatsApp/);
      expect(statements.insert).not.toHaveBeenCalled();
    });

    it('menerima pilihan Lembaga', async () => {
      await POST(createRequest({ ...base, ...CONSENT, profileType: 'ORGANISATION' }));
      expect(inserted('User')[0].profileType).toBe('ORGANISATION');
    });

    it('menolak jenis profil di luar Individu/Lembaga', async () => {
      const res = await POST(createRequest({ ...base, ...CONSENT, profileType: 'ADMIN' }));
      expect(res.status).toBe(400);
    });
  });
});
