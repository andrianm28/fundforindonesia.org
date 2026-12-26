import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { NextRequest } from 'next/server';

/** ADMIN-only edit of the public pages' content (Pengaturan Laman Publik). */

vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn() }));
vi.mock('@/db', async () => ({ db: (await import('../../../../../tests/support/db-double')).dbDouble }));

import { POST } from './route';
import { siteSetting } from '@/db/schema';
import { getServerSession } from '@/lib/auth';
import { DEFAULT_SITE_SETTINGS } from '@/lib/site-settings';
import { statements } from '../../../../../tests/support/db-double';

const mockSession = getServerSession as unknown as Mock;
const mockUpsert = statements.insert;
const URL = 'http://localhost:3000/api/admin/site-settings';

function post(body: unknown): Promise<Response> {
  return POST(new NextRequest(URL, { method: 'POST', body: JSON.stringify(body) }));
}

describe('POST /api/admin/site-settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSession.mockResolvedValue({ user: { id: 'admin-1', assignments: ['ADMIN'] } });
    mockUpsert.mockResolvedValue([]);
  });

  it('saves a section as the acting Admin', async () => {
    const value = { about: 'Teks baru.' };
    const res = await post({ key: 'footer', value });

    expect(res.status).toBe(200);
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        table: 'SiteSetting',
        values: { key: 'footer', value, updatedById: 'admin-1', updatedAt: expect.any(Date) },
        onConflict: { target: siteSetting.key, set: { value, updatedById: 'admin-1', updatedAt: expect.any(Date) } },
      }),
    );
  });

  it('answers 400 in the Admin\'s language for an invalid value', async () => {
    const res = await post({ key: 'contact', value: { ...DEFAULT_SITE_SETTINGS.contact, email: 'x' } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('email');
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it('answers 400 for an unknown section and for a body that is not an object', async () => {
    expect((await post({ key: 'payment-providers', value: {} })).status).toBe(400);
    expect((await post([1])).status).toBe(400);
  });

  it('answers 404 to a visitor who is not signed in', async () => {
    mockSession.mockResolvedValue(null);
    expect((await post({ key: 'footer', value: { about: 'x' } })).status).toBe(404);
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it('answers 404 to someone who is not an Admin', async () => {
    mockSession.mockResolvedValue({ user: { id: 'u-1', assignments: [] } });
    const res = await post({ key: 'footer', value: { about: 'x' } });
    expect(res.status).toBe(404);
    expect(mockUpsert).not.toHaveBeenCalled();
  });
});
