import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/auth', () => ({
  getServerSession: vi.fn(),
}));

vi.mock('@/db', async () => ({ db: (await import('../../../../../tests/support/db-double')).dbDouble }));

import { POST } from './route';
import { getServerSession } from '@/lib/auth';
import { statements } from '../../../../../tests/support/db-double';

const mockGetServerSession = vi.mocked(getServerSession);
const mockUserUpdate = statements.update;

describe('POST /api/user/verify', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 401 when not authenticated', async () => {
    mockGetServerSession.mockResolvedValue(null);

    const response = await POST();

    expect(response.status).toBe(401);
  });

  it('never grants the verified flag or the Fundraiser role', async () => {
    mockGetServerSession.mockResolvedValue({
      user: { id: 'donor-user', name: 'Budi', email: 'budi@test.com' },
      expires: '2099-01-01',
    } as any);

    const response = await POST();

    expect(response.status).toBe(503);
    const body = await response.json();
    // No one needs a Role to submit (FFI-04), so nothing sends them to an Admin.
    expect(body.error).not.toMatch(/Admin|Hubungi/);
    expect(body.error).toMatch(/Verifier/);
    expect(mockUserUpdate).not.toHaveBeenCalled();
  });
});
