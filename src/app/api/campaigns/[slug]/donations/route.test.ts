import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

vi.mock('@/db', async () => ({ db: (await import('../../../../../../tests/support/db-double')).dbDouble }));

vi.mock('@/lib/campaign-visibility-route', () => ({
  findViewableCampaign: vi.fn(),
  campaignNotFound: vi.fn(() => NextResponse.json({ code: 'NOT_FOUND' }, { status: 404 })),
}));

import { GET } from './route';
import { statements } from '../../../../../../tests/support/db-double';
import { findViewableCampaign } from '@/lib/campaign-visibility-route';

const mockDonationFindMany = vi.fn();
const mockDonationCount = vi.fn();
const mockFindViewableCampaign = findViewableCampaign as unknown as Mock;

function listRequest(): NextRequest {
  return new NextRequest('http://localhost:3000/api/campaigns/banjir/donations');
}

beforeEach(() => {
  vi.clearAllMocks();
  mockFindViewableCampaign.mockResolvedValue({
    id: 'campaign-1',
    respond: (body: unknown) => NextResponse.json(body),
  });
  mockDonationCount.mockResolvedValue(0);
  statements.select.mockImplementation(async ({ fields }) =>
    'total' in fields! ? [{ total: await mockDonationCount() }] : mockDonationFindMany(),
  );
});

describe('GET /api/campaigns/[slug]/donations -- Guest Donor names (prd-compliance 18)', () => {
  it("shows a non-anonymous Guest Donor's name instead of always 'Anonim'", async () => {
    mockDonationFindMany.mockResolvedValue([
      { id: 'd1', amount: 50_000, isAnonymous: false, message: null, createdAt: new Date(), donor: null, guestName: 'Tamu Baik' },
    ]);

    const response = await GET(listRequest(), { params: Promise.resolve({ slug: 'banjir' }) });
    const data = await response.json();

    expect(data.donations[0].donorName).toBe('Tamu Baik');
  });

  it('still hides an anonymous Guest Donor behind "Anonim"', async () => {
    mockDonationFindMany.mockResolvedValue([
      { id: 'd1', amount: 50_000, isAnonymous: true, message: null, createdAt: new Date(), donor: null, guestName: 'Tamu Baik' },
    ]);

    const response = await GET(listRequest(), { params: Promise.resolve({ slug: 'banjir' }) });
    const data = await response.json();

    expect(data.donations[0].donorName).toBe('Anonim');
  });

  it('falls back to "Anonim" for a Guest Donor who left no name at all', async () => {
    mockDonationFindMany.mockResolvedValue([
      { id: 'd1', amount: 50_000, isAnonymous: false, message: null, createdAt: new Date(), donor: null, guestName: null },
    ]);

    const response = await GET(listRequest(), { params: Promise.resolve({ slug: 'banjir' }) });
    const data = await response.json();

    expect(data.donations[0].donorName).toBe('Anonim');
  });

  it("prefers a registered Donor's own name over guestName (which is always null for them)", async () => {
    mockDonationFindMany.mockResolvedValue([
      {
        id: 'd1',
        amount: 50_000,
        isAnonymous: false,
        message: null,
        createdAt: new Date(),
        donor: { name: 'Andi Wijaya' },
        guestName: null,
      },
    ]);

    const response = await GET(listRequest(), { params: Promise.resolve({ slug: 'banjir' }) });
    const data = await response.json();

    expect(data.donations[0].donorName).toBe('Andi Wijaya');
  });

  // That only real (never sandbox) Donations are listed and counted (PAY-06) is
  // proven on a real Postgres: ../../campaign-reads.real-db.test.ts.
  it('answers exactly the public fields of a Donation and reads no contact column', async () => {
    const createdAt = new Date('2026-10-01T00:00:00Z');
    mockDonationFindMany.mockResolvedValue([
      { id: 'd1', amount: 50_000, isAnonymous: true, message: 'Semoga', createdAt, donor: { name: 'Andi' }, guestName: null },
    ]);
    mockDonationCount.mockResolvedValue(1);

    const data = await (await GET(listRequest(), { params: Promise.resolve({ slug: 'banjir' }) })).json();

    expect(data).toEqual({
      donations: [{ id: 'd1', amount: 50_000, donorName: 'Anonim', message: 'Semoga', createdAt: createdAt.toISOString() }],
      total: 1,
      page: 1,
      limit: 10,
      totalPages: 1,
    });
    const [list] = statements.select.mock.calls[0]!;
    expect(Object.keys(list.fields!).sort()).toEqual(
      ['amount', 'createdAt', 'donor', 'guestName', 'id', 'isAnonymous', 'message'],
    );
    expect(Object.keys(list.fields!.donor as object)).toEqual(['name']);
  });
});
