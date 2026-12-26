import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('@/lib/rate-limit-guard', () => ({ guardRoute: vi.fn() }));
const { count } = vi.hoisted(() => ({ count: vi.fn() }));
vi.mock('@/db', () => ({
  db: { execute: vi.fn(), select: () => ({ from: () => ({ where: async () => [{ total: await count() }] }) }) },
}));

import { db } from '@/db';
import { NextRequest, NextResponse } from 'next/server';
import { guardRoute } from '@/lib/rate-limit-guard';
import { GET } from './route';

const guard = guardRoute as unknown as Mock;
const req = () => new NextRequest('http://localhost/api/health/deep');

const queryRaw = db.execute as unknown as Mock;

describe('GET /api/health/deep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    guard.mockResolvedValue(null);
  });

  it('answers the limiter refusal without touching the database', async () => {
    guard.mockResolvedValue(NextResponse.json({ error: 'x' }, { status: 429 }));
    const res = await GET(req());
    expect(res.status).toBe(429);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('reports db ok and the stale PENDING payment count', async () => {
    queryRaw.mockResolvedValue([{}]);
    count.mockResolvedValue(3);
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, db: true, payments: { pendingOver24h: 3 } });
  });

  it('is 503 with no details when the database is down', async () => {
    queryRaw.mockRejectedValue(new Error('postgres://app:s3cret@db:5432/ffi unreachable'));
    const res = await GET(req());
    const body = await res.text();
    expect(res.status).toBe(503);
    expect(JSON.parse(body)).toEqual({ ok: false, db: false });
    expect(body).not.toContain('s3cret');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('stays 200 with a null count when only the count query fails', async () => {
    queryRaw.mockResolvedValue([{}]);
    count.mockRejectedValue(new Error('boom'));
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect((await res.json()).payments.pendingOver24h).toBeNull();
  });
});
