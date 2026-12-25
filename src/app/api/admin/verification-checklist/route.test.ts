import { describe, it, expect, vi, beforeEach, beforeAll, afterAll, type Mock } from 'vitest';
import { NextRequest } from 'next/server';
import { checklistItemRow } from '../../../../../tests/support/in-memory-campaign-db';
import { checklistAudits, checklistItems, seedChecklist } from '../../../../../tests/support/checklist-world';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../../../tests/support/real-drizzle-db';

/**
 * The Admin checklist editor's collection route, through the real handler and
 * the real checklist module, with the session stood in and a real
 * Postgres behind them. The
 * rules are the module's (src/lib/verification-checklist.test.ts); this file
 * proves the ADMIN gate and that requests reach the module.
 */
const state = vi.hoisted(() => ({ world: null as unknown as RealDrizzleDb }));

vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn() }));
vi.mock('@/db', () => ({
  get db() {
    return state.world.db;
  },
}));

import { GET, POST } from './route';
import { getServerSession } from '@/lib/auth';

const mockSession = getServerSession as unknown as Mock;
const URL = 'http://localhost:3000/api/admin/verification-checklist';

function post(body: unknown): Promise<Response> {
  return POST(new NextRequest(URL, { method: 'POST', body: JSON.stringify(body) }));
}

describe.skipIf(!TEST_DATABASE_URL)('/api/admin/verification-checklist', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[checklist route] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    state.world = await createRealDrizzleDb('checklist_route');
  }, 120_000);

  afterAll(async () => {
    await state.world?.drop();
  }, 60_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    await seedChecklist(state.world, [
      checklistItemRow({ id: 'b', label: 'Kedua', position: 2, active: false }),
      checklistItemRow({ id: 'a', label: 'Pertama', position: 1 }),
    ]);
    mockSession.mockResolvedValue({ user: { id: 'admin-1', assignments: ['ADMIN'] } });
  });

  it('lists every item, inactive ones included, in checklist order', async () => {
    const res = await GET(new NextRequest(URL));

    expect(res.status).toBe(200);
    expect((await res.json()).items.map((i: { id: string }) => i.id)).toEqual(['a', 'b']);
  });

  it('narrows the list to one Kind plus the general items, refusing an unknown Kind', async () => {
    await seedChecklist(state.world, [
      checklistItemRow({ id: 'general', label: 'Umum', position: 1, kind: null }),
      checklistItemRow({ id: 'wakaf-1', label: 'Amil', position: 2, kind: 'WAKAF' }),
      checklistItemRow({ id: 'hibah-1', label: 'Nazhir', position: 3, kind: 'HIBAH' }),
    ]);

    const res = await GET(new NextRequest(`${URL}?kind=wakaf`));
    expect(res.status).toBe(200);
    expect((await res.json()).items.map((i: { id: string }) => i.id)).toEqual(['general', 'wakaf-1']);

    expect((await GET(new NextRequest(`${URL}?kind=sedekah`))).status).toBe(400);
  });

  it('adds an item scoped to one Kind when asked', async () => {
    const res = await post({ label: 'Dokumen lembaga amil', required: true, kind: 'WAKAF' });

    expect(res.status).toBe(201);
    expect((await res.json()).item).toMatchObject({ label: 'Dokumen lembaga amil', kind: 'WAKAF' });
  });

  it('adds an item as the acting Admin, answering 201', async () => {
    const res = await post({ label: 'Surat keterangan RT', required: true });

    expect(res.status).toBe(201);
    expect((await res.json()).item).toMatchObject({ label: 'Surat keterangan RT', position: 3, active: true });
    expect((await checklistAudits(state.world))).toEqual([expect.objectContaining({ action: 'CREATED', actedById: 'admin-1' })]);
  });

  it('answers 400 with the reason for a blank label', async () => {
    const res = await post({ label: ' ', required: true });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Label item checklist wajib diisi.');
    expect((await checklistItems(state.world))).toHaveLength(2);
  });

  it('answers 400 for a body that is not JSON', async () => {
    const res = await POST(new NextRequest(URL, { method: 'POST', body: 'nope' }));

    expect(res.status).toBe(400);
  });

  it.each([
    ['nobody signed in', null, 401],
    ['a Verifier without the ADMIN assignment', { user: { id: 'verifier-1', assignments: ['VERIFIER'] } }, 404],
    ['a Fundraiser', { user: { id: 'creator-1', assignments: [] } }, 404],
  ])('refuses %s, reading and writing nothing', async (_name, session, status) => {
    mockSession.mockResolvedValue(session);

    expect((await GET(new NextRequest(URL))).status).toBe(status);
    expect((await post({ label: 'Surat keterangan RT', required: true })).status).toBe(status);
    expect((await checklistItems(state.world))).toHaveLength(2);
    expect((await checklistAudits(state.world))).toEqual([]);
  });
});
