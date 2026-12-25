import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { NextRequest } from 'next/server';
import type { Database } from '@/db';
import { setUpRegisterDb, TEST_DATABASE_URL } from '../../../../../tests/support/register-world';

/**
 * The Verifier's Partner Organisation register, through the real handler and
 * module with the session and database stood in. The rules are the module's
 * (src/lib/partner-organisations.test.ts); this proves the VERIFIER gate and
 * that refusals answer with their code.
 */
const holder = vi.hoisted(() => ({ db: null as unknown }));

vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn() }));
vi.mock('@/db', () => ({
  get db() {
    return holder.db;
  },
}));

import { GET, POST } from './route';
import { PATCH } from './[id]/route';
import { sealResponsiblePersonPhone } from '@/lib/contact-fields';
import { fundraisingPermitRow, partnerOrganisationRow } from '../../../../../tests/support/in-memory-campaign-db';
import { document, fundraisingPermit } from '@/db/schema';
import { getServerSession } from '@/lib/auth';

const mockSession = getServerSession as unknown as Mock;
const register = setUpRegisterDb('route', holder as { db: Database });
const describeDb = describe.skipIf(!TEST_DATABASE_URL);
const YIEM = { name: 'YIEM', email: 'yiem@example.org' };
const URL = 'http://localhost:3000/api/moderasi/partner-organisations';
const BODY = {
  name: 'Yayasan Indonesia Emas Merdeka',
  fundraiserEmail: 'yiem@example.org',
  acceptsIndividualCampaigns: true,
  address: 'Jl. Merdeka No. 17, Garut, Jawa Barat',
  responsiblePersonName: 'Siti Rahma',
  responsiblePersonTitle: 'Ketua Pengurus',
  responsiblePersonPhone: '081234567890',
};

function post(body: unknown): Promise<Response> {
  return POST(new NextRequest(URL, { method: 'POST', body: JSON.stringify(body) }));
}

describeDb('POST /api/moderasi/partner-organisations', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await register.seed({ users: [{ id: 'yiem-account', ...YIEM }] });
    mockSession.mockResolvedValue({ user: { id: 'verifier-1', assignments: ['VERIFIER'] } });
  });

  it('registers the organisation as the acting Verifier, answering 201', async () => {
    const res = await post(BODY);

    expect(res.status).toBe(201);
    expect((await res.json()).organisation).toMatchObject({ name: BODY.name, fundraiserId: 'yiem-account' });
    expect(await register.audits()).toEqual([
      expect.objectContaining({ action: 'REGISTERED', actedById: 'verifier-1' }),
    ]);
  });

  it('saves the address and the person responsible, and answers the Verifier without the sealed phone columns (PKS 3.2)', async () => {
    const res = await post(BODY);

    expect(res.status).toBe(201);
    const { organisation } = await res.json();
    expect(organisation).toMatchObject({
      address: BODY.address,
      responsiblePersonName: 'Siti Rahma',
      responsiblePersonTitle: 'Ketua Pengurus',
    });
    expect(JSON.stringify(organisation)).not.toMatch(/Ciphertext|KeyId/);
    expect(organisation.responsiblePersonPhone).toBe('081234567890');
    expect((await register.organisations())[0]).toMatchObject({ address: BODY.address, responsiblePersonName: 'Siti Rahma' });
    expect(JSON.stringify((await register.organisations())[0])).not.toContain('081234567890');
  });

  it('refuses a registration without the person responsible with 400', async () => {
    const res = await post({ ...BODY, responsiblePersonName: undefined });

    expect(res.status).toBe(400);
    expect(await register.organisations()).toEqual([]);
  });

  it('answers a refusal with its status and code', async () => {
    const res = await post({ ...BODY, fundraiserEmail: 'nobody@example.org' });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Tidak ada akun dengan email itu.', code: 'PARTNER_ORGANISATION_INVALID' });
  });

  it.each([
    ['an Admin who is not a Verifier', { user: { id: 'admin-1', assignments: ['ADMIN'] } }, 404],
    ['nobody signed in', null, 401],
  ])('refuses %s, writing nothing', async (_who, session, status) => {
    mockSession.mockResolvedValue(session);

    const res = await post(BODY);

    expect(res.status).toBe(status);
    expect(await register.organisations()).toEqual([]);
  });
});

describeDb('what the register answers the Verifier with (ADR 0012)', () => {
  const sealed = () => ({
    address: 'Jl. Merdeka No. 17',
    responsiblePersonName: 'Siti Rahma',
    responsiblePersonTitle: 'Ketua Pengurus',
    ...sealResponsiblePersonPhone('081234567890'),
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await register.seed({
      users: [{ id: 'partner-fundraiser-1', ...YIEM }],
      organisations: [partnerOrganisationRow(sealed())],
    });
    mockSession.mockResolvedValue({ user: { id: 'verifier-1', assignments: ['VERIFIER'] } });
  });

  it('lists every organisation with the phone decrypted and no ciphertext or key id', async () => {
    await (holder.db as Database).insert(document).values({
      uploadedById: 'verifier-1',
      partnerOrganisationId: 'partner-1',
      label: 'Akta',
      storagePath: 'rahasia/akta.pdf',
      contentType: 'application/pdf',
      sizeBytes: 10,
    });
    await (holder.db as Database).insert(fundraisingPermit).values([
      fundraisingPermitRow({ id: 'old', validTo: new Date('2025-12-31T00:00:00Z') }),
      fundraisingPermitRow({ id: 'new', validTo: new Date('2027-12-31T00:00:00Z') }),
    ]);

    const res = await GET(new NextRequest(URL));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.organisations[0]).toMatchObject({
      responsiblePersonPhone: '081234567890',
      registeredAt: '2026-01-01T00:00:00.000Z',
      fundraiser: YIEM,
      kindAuthorisations: [],
    });
    expect(body.organisations[0].permits.map((p: { id: string }) => p.id)).toEqual(['new', 'old']);
    expect(body.organisations[0].permits[0]).toMatchObject({
      kinds: ['DONATION', 'ZAKAT', 'WAKAF', 'HIBAH'],
      validTo: '2027-12-31T00:00:00.000Z',
    });
    expect(Object.keys(body.organisations[0].documents[0]).sort()).toEqual(['contentType', 'id', 'label', 'sizeBytes', 'uploadedAt']);
    expect(JSON.stringify(body)).not.toMatch(/Ciphertext|KeyId|rahasia/);
  });

  it('answers a PATCH with the phone decrypted and no ciphertext or key id', async () => {
    const res = await PATCH(
      new NextRequest(`${URL}/partner-1`, { method: 'PATCH', body: JSON.stringify({ responsiblePersonPhone: '081999999999' }) }),
      { params: Promise.resolve({ id: 'partner-1' }) },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.organisation).toMatchObject({ responsiblePersonPhone: '081999999999' });
    expect(JSON.stringify(body)).not.toMatch(/Ciphertext|KeyId/);
  });
});
