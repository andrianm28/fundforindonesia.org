import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from './route';

vi.mock('@/lib/campaign-visibility-route', () => ({
  findViewableCampaign: vi.fn(),
  campaignNotFound: vi.fn(() => new Response(JSON.stringify({ error: 'not found' }), { status: 404 })),
}));

vi.mock('@/db', async () => ({ db: (await import('../../../../../../tests/support/db-double')).dbDouble }));

import { findViewableCampaign } from '@/lib/campaign-visibility-route';
import { rendered, statements } from '../../../../../../tests/support/db-double';

const mockFindViewableCampaign = findViewableCampaign as unknown as Mock;
const mockPayoutFindMany = statements.select;

function request(): NextRequest {
  return new NextRequest('http://localhost:3000/api/campaigns/test-campaign/disbursements');
}

function routeContext() {
  return { params: Promise.resolve({ slug: 'test-campaign' }) };
}

describe('GET /api/campaigns/[slug]/disbursements', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindViewableCampaign.mockResolvedValue({
      id: 'campaign-1',
      respond: (body: unknown) => new Response(JSON.stringify(body), { status: 200 }),
    });
  });

  it('returns 404 for a Campaign that is not publicly viewable', async () => {
    mockFindViewableCampaign.mockResolvedValue(null);
    const response = await GET(request(), routeContext());
    expect(response.status).toBe(404);
    expect(mockPayoutFindMany).not.toHaveBeenCalled();
  });

  it('lists only COMPLETED payouts, as before, and selects the Usage Report public fields -- never submittedById or disputedById', async () => {
    mockPayoutFindMany.mockResolvedValue([]);
    await GET(request(), routeContext());
    const [statement] = mockPayoutFindMany.mock.lastCall!;
    expect(rendered(statement.where)).toEqual({
      sql: '("Payout"."campaignId" = $1 and "Payout"."status" = $2 and "Payout"."sandbox" = $3)',
      params: ['campaign-1', 'COMPLETED', false],
    });
    expect(Object.keys(statement.fields!)).toEqual(['id', 'amount', 'description', 'createdAt', 'sandbox', 'usageReport']);
    expect(Object.keys(statement.fields!.usageReport as object)).toEqual([
      'id',
      'narrative',
      'lineItems',
      'beneficiaryCount',
      'photos',
      'createdAt',
      'disputedAt',
      'disputedReason',
    ]);
  });

  it('never sends the bank reference and the Admin note on the transfer', async () => {
    const stored: Record<string, unknown> = {
      id: 'payout-1',
      amount: 300_000,
      description: 'Sembako',
      proofImage: 'TRX-001 — ditransfer ke rekening penerima',
      createdAt: new Date('2026-09-01'),
      sandbox: false,
      usageReport: null,
    };
    mockPayoutFindMany.mockImplementation(async ({ fields }) => [
      Object.fromEntries(Object.keys(fields!).map((key) => [key, stored[key]])),
    ]);

    const body = await (await GET(request(), routeContext())).text();

    expect(body).toContain('Sembako');
    expect(body).not.toContain('TRX-001');
    expect(body).not.toContain('proofImage');
  });

  it('shows simulated disbursements too while the beta marker is on, each flagged sandbox so the page marks it UJI (ticket 94)', async () => {
    vi.stubEnv('BETA_SANDBOX', 'true');
    mockPayoutFindMany.mockResolvedValue([
      { id: 'payout-sim', amount: 100_000, description: 'simulasi', createdAt: new Date('2026-09-01'), sandbox: true, usageReport: null },
    ]);

    const response = await GET(request(), routeContext());
    const data = await response.json();

    expect(rendered(mockPayoutFindMany.mock.lastCall![0].where).params).toEqual(['campaign-1', 'COMPLETED']);
    expect(data.disbursements[0].sandbox).toBe(true);
    vi.unstubAllEnvs();
  });

  it('includes usageReport: null for a Payout with no Usage Report yet', async () => {
    mockPayoutFindMany.mockResolvedValue([
      { id: 'payout-1', amount: 300_000, description: 'x', createdAt: new Date('2026-09-01'), usageReport: null },
    ]);

    const response = await GET(request(), routeContext());
    const data = await response.json();

    expect(data.disbursements[0].usageReport).toBeNull();
  });

  it("includes the Usage Report's public fields, and the dispute if there is one", async () => {
    mockPayoutFindMany.mockResolvedValue([
      {
        id: 'payout-1',
        amount: 300_000,
        description: 'x',
       
        createdAt: new Date('2026-09-01'),
        usageReport: {
          id: 'ur-1',
          narrative: 'Dipakai untuk sembako.',
          lineItems: [{ label: 'Sembako', amount: 300_000 }],
          beneficiaryCount: 20,
          photos: ['https://example.com/bukti.jpg'],
          createdAt: new Date('2026-09-05'),
          disputedAt: new Date('2026-09-10'),
          disputedReason: 'Foto tidak sesuai narasi.',
        },
      },
    ]);

    const response = await GET(request(), routeContext());
    const data = await response.json();

    expect(data.disbursements[0].usageReport).toMatchObject({
      id: 'ur-1',
      narrative: 'Dipakai untuk sembako.',
      beneficiaryCount: 20,
      disputedReason: 'Foto tidak sesuai narasi.',
    });
    // Never the submitting or disputing person's id -- this is a public read.
    expect(data.disbursements[0].usageReport).not.toHaveProperty('submittedById');
    expect(data.disbursements[0].usageReport).not.toHaveProperty('disputedById');
  });
});
