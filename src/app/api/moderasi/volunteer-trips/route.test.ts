import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { NextRequest } from 'next/server';

const { mockFindMany } = vi.hoisted(() => ({ mockFindMany: vi.fn() }));
vi.mock('@/db', () => ({
  db: { select: () => ({ from: () => ({ where: (where: unknown) => ({ orderBy: () => mockFindMany(where) }) }) }) },
}));

vi.mock('@/lib/auth', () => ({
  getServerSession: vi.fn(),
}));

import { eq } from 'drizzle-orm';
import { volunteerTrip } from '@/db/schema';
import { getServerSession } from '@/lib/auth';
import { GET } from './route';

const mockGetServerSession = getServerSession as unknown as Mock;

function listRequest(): NextRequest {
  return new NextRequest('http://localhost:3000/api/moderasi/volunteer-trips');
}

describe('GET /api/moderasi/volunteer-trips', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetServerSession.mockResolvedValue({ user: { id: 'verifier-1', assignments: ['VERIFIER'] } });
    mockFindMany.mockResolvedValue([{ id: 'trip-1', status: 'SUBMITTED' }]);
  });

  it('returns 401 when unauthenticated', async () => {
    mockGetServerSession.mockResolvedValue(null);
    const response = await GET(listRequest());
    expect(response.status).toBe(401);
  });

  it('returns 404 for a user without the VERIFIER assignment', async () => {
    mockGetServerSession.mockResolvedValue({ user: { id: 'user-2', assignments: [] } });
    const response = await GET(listRequest());
    expect(response.status).toBe(404);
  });

  it('queries only SUBMITTED trips', async () => {
    await GET(listRequest());
    expect(mockFindMany).toHaveBeenCalledWith(
      eq(volunteerTrip.status, 'SUBMITTED'),
    );
  });

  it('returns the submitted trips', async () => {
    const response = await GET(listRequest());
    const data = await response.json();
    expect(response.status).toBe(200);
    expect(data.trips).toEqual([{ id: 'trip-1', status: 'SUBMITTED' }]);
  });
});
