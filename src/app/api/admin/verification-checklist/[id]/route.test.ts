import { describe, it, expect, vi, beforeEach, beforeAll, afterAll, type Mock } from 'vitest';
import { NextRequest } from 'next/server';
import { checklistItemRow } from '../../../../../../tests/support/in-memory-campaign-db';
import { checklistAudits, checklistItems, seedChecklist } from '../../../../../../tests/support/checklist-world';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../../../../tests/support/real-drizzle-db';

/**
 * Editing one checklist item and moving it, through the real handlers and the
 * real checklist module, with the session stood in and a real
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

import { PATCH } from './route';
import { POST as MOVE } from './move/route';
import { getServerSession } from '@/lib/auth';

const mockSession = getServerSession as unknown as Mock;

function patch(id: string, body: unknown): Promise<Response> {
  const req = new NextRequest(`http://localhost:3000/api/admin/verification-checklist/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
  return PATCH(req, { params: Promise.resolve({ id }) });
}

function move(id: string, body: unknown): Promise<Response> {
  const req = new NextRequest(`http://localhost:3000/api/admin/verification-checklist/${id}/move`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return MOVE(req, { params: Promise.resolve({ id }) });
}

const ITEMS = [
  checklistItemRow({ id: 'a', label: 'Pertama', position: 1 }),
  checklistItemRow({ id: 'b', label: 'Kedua', position: 2 }),
];

describe.skipIf(!TEST_DATABASE_URL)('/api/admin/verification-checklist/[id]', () => {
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
    await seedChecklist(state.world, ITEMS);
    mockSession.mockResolvedValue({ user: { id: 'admin-1', assignments: ['ADMIN'] } });
  });

  it('PATCH rewords, marks optional and deactivates an item as the acting Admin', async () => {
    const res = await patch('b', { label: 'Kedua, revisi', required: false, active: false });

    expect(res.status).toBe(200);
    expect((await res.json()).item).toEqual({ id: 'b', label: 'Kedua, revisi', required: false, position: 2, active: false, kind: null, requiresDocument: false, requestKinds: ['SUBMISSION', 'CHANGE', 'AMOUNT_REVIEW'], applicant: null });
    expect((await checklistAudits(state.world))).toEqual([expect.objectContaining({ itemId: 'b', action: 'UPDATED', actedById: 'admin-1' })]);
  });

  it('PATCH scopes an item to one Kind and back to general, refusing an unknown Kind', async () => {
    expect((await patch('b', { kind: 'WAKAF' })).status).toBe(200);
    expect((await checklistItems(state.world)).find((i) => i.id === 'b')).toMatchObject({ kind: 'WAKAF' });

    expect((await patch('b', { kind: null })).status).toBe(200);
    expect((await checklistItems(state.world)).find((i) => i.id === 'b')).toMatchObject({ kind: null });

    const res = await patch('b', { kind: 'SEDEKAH' });
    expect(res.status).toBe(400);
    expect((await checklistItems(state.world)).find((i) => i.id === 'b')).toMatchObject({ kind: null });
  });

  it('PATCH answers 404 for an unknown item and 400 for an empty change', async () => {
    expect((await patch('nope', { active: false })).status).toBe(404);
    expect((await patch('a', {})).status).toBe(400);
  });

  it('POST move swaps the item with its neighbour, answering the new order', async () => {
    const res = await move('b', { direction: 'up' });

    expect(res.status).toBe(200);
    expect((await res.json()).items.map((i: { id: string }) => i.id)).toEqual(['b', 'a']);
    expect((await checklistAudits(state.world))).toHaveLength(2);
  });

  it('POST move answers 400 for an unknown direction', async () => {
    expect((await move('b', { direction: 'left' })).status).toBe(400);
  });

  it.each([
    ['nobody signed in', null, 401],
    ['a Verifier without the ADMIN assignment', { user: { id: 'verifier-1', assignments: ['VERIFIER'] } }, 404],
  ])('refuses %s, writing nothing', async (_name, session, status) => {
    mockSession.mockResolvedValue(session);

    expect((await patch('a', { active: false })).status).toBe(status);
    expect((await move('b', { direction: 'up' })).status).toBe(status);
    expect((await checklistItems(state.world))).toEqual(ITEMS);
    expect((await checklistAudits(state.world))).toEqual([]);
  });
});
