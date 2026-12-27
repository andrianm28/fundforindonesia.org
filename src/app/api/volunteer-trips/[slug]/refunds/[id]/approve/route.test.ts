import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { NextRequest } from 'next/server';
import { PATCH } from './route';

const prisma = vi.hoisted(() => ({
  volunteerTrip: { findUnique: vi.fn() },
  refund: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock('@/db', async () => {
  const { refundDb } = await import('../../../../../../../../tests/support/refund-db-mock');
  return { db: refundDb(prisma) };
});

vi.mock('@/lib/auth', () => ({
  getServerSession: vi.fn(),
}));

import { getServerSession } from '@/lib/auth';

const mockTripFindUnique = prisma.volunteerTrip.findUnique as unknown as Mock;
const mockRefundFindUnique = prisma.refund.findUnique as unknown as Mock;
const mockRefundFindUniqueOrThrow = prisma.refund.findUniqueOrThrow as unknown as Mock;
const mockTransaction = prisma.$transaction as unknown as Mock;
const mockGetServerSession = getServerSession as unknown as Mock;

/**
 * The freeze createRefund posts for makeRefundRow's default Refund (40_000 of a
 * Payment with a 5_000 Provider Fee, so a 2_000 share), which approval reads
 * back (prd-compliance 51): the Net it took out of ESCROW_HOLD and the Provider
 * Fee share booked to REFUND_COST. Without it approval refuses the Refund.
 */
const FREEZE_OF_DEFAULT_REFUND = [
  { transactionId: 'refund-requested-refund-1', account: 'FROZEN_BALANCE', direction: 'CREDIT', amount: 40_000 },
  { transactionId: 'refund-requested-refund-1', account: 'ESCROW_HOLD', direction: 'DEBIT', amount: 38_000 },
  { transactionId: 'refund-requested-refund-1', account: 'REFUND_COST', direction: 'DEBIT', amount: 2_000 },
];

function makeTx(options: { refundRow?: Record<string, unknown> | null; tripFundraiserId?: string } = {}) {
  const state = options.refundRow ? { ...options.refundRow } : null;
  return {
    tx: {
      $queryRaw: vi.fn().mockResolvedValue([{ id: 'locked' }]),
      // The Trip row the subject guard reads under that lock.
      volunteerTrip: {
        findUnique: vi.fn().mockResolvedValue({ fundraiserId: options.tripFundraiserId ?? 'fundraiser-1', status: 'ACTIVE' }),
      },
      refund: {
        findUnique: vi.fn().mockResolvedValue(state),
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn(async ({ where, data }: { where: { status: string }; data: Record<string, unknown> }) => {
          if (!state || state.status !== where.status) return { count: 0 };
          Object.assign(state, data);
          return { count: 1 };
        }),
      },
      ledgerEntry: {
        count: vi.fn(async () => 0),
        createMany: vi.fn().mockResolvedValue({ count: 0 }),
        groupBy: vi.fn().mockResolvedValue([]),
        // The freeze approval reads back, selected by its transactionIds (readRefundFreezeEntries).
        findMany: vi.fn(async ({ where }: { where: { transactionId: { in: string[] } } }) =>
          FREEZE_OF_DEFAULT_REFUND.filter((r) => where.transactionId.in.includes(r.transactionId)),
        ),
      },
    },
  };
}

function makeRefundRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'refund-1',
    paymentId: 'payment-1',
    amount: 40_000,
    status: 'REQUESTED',
    requestedById: 'requester-1',
    approvedById: null,
    payment: {
      amount: 100_000,
      providerFee: 5_000,
      merchantEntity: 'YAYASAN',
      escrowReleasedAt: null,
      donation: null,
      registration: { batch: { tripId: 'trip-1' } },
    },
    ...overrides,
  };
}

const validDestination = {
  donorBankCode: 'BCA',
  donorAccountName: 'Budi Santoso',
  donorAccountNumber: '1234567890',
};

function patchRequest(body: Record<string, unknown> = validDestination): NextRequest {
  return new NextRequest('http://localhost:3000/api/volunteer-trips/bersih-pantai/refunds/refund-1/approve', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function routeContext(id = 'refund-1') {
  return { params: Promise.resolve({ slug: 'bersih-pantai', id }) };
}

describe('PATCH /api/volunteer-trips/[slug]/refunds/[id]/approve', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetServerSession.mockResolvedValue({ user: { id: 'admin-2', assignments: ['ADMIN'] } });
    mockTripFindUnique.mockResolvedValue({ id: 'trip-1' });
    mockRefundFindUnique.mockResolvedValue({ payment: { registration: { batch: { tripId: 'trip-1' } } } });
    mockRefundFindUniqueOrThrow.mockResolvedValue(makeRefundRow({ status: 'APPROVED', approvedById: 'admin-2' }));
  });

  it('returns 401 when unauthenticated', async () => {
    mockGetServerSession.mockResolvedValue(null);
    const response = await PATCH(patchRequest(), routeContext());
    expect(response.status).toBe(401);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('returns 403 for a Verifier who does not hold the Admin assignment', async () => {
    mockGetServerSession.mockResolvedValue({ user: { id: 'mod-1', assignments: ['VERIFIER'] } });
    const response = await PATCH(patchRequest(), routeContext());
    expect(response.status).toBe(403);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('returns 404 when the trip does not exist', async () => {
    mockTripFindUnique.mockResolvedValue(null);
    const response = await PATCH(patchRequest(), routeContext());
    expect(response.status).toBe(404);
  });

  it("returns 404 when the Refund's Payment belongs to a different Trip than the URL slug", async () => {
    mockRefundFindUnique.mockResolvedValue({ payment: { registration: { batch: { tripId: 'a-different-trip' } } } });
    const response = await PATCH(patchRequest(), routeContext());
    expect(response.status).toBe(404);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("returns 404 when the Refund's Payment is Campaign-linked, not Trip-linked at all", async () => {
    mockRefundFindUnique.mockResolvedValue({ payment: { registration: null } });
    const response = await PATCH(patchRequest(), routeContext());
    expect(response.status).toBe(404);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('returns 404 when the refund id does not exist at all', async () => {
    mockRefundFindUnique.mockResolvedValue(null);
    const response = await PATCH(patchRequest(), routeContext());
    expect(response.status).toBe(404);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('approves a REQUESTED refund with a destination and returns 200 with the updated status', async () => {
    const { tx } = makeTx({ refundRow: makeRefundRow() });
    mockTransaction.mockImplementation((cb: (tx: unknown) => unknown) => cb(tx));

    const response = await PATCH(patchRequest(), routeContext());
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.status).toBe('APPROVED');
  });

  it('returns 400 REFUND_DESTINATION_INVALID when approving without a destination, posting nothing', async () => {
    const { tx } = makeTx({ refundRow: makeRefundRow() });
    mockTransaction.mockImplementation((cb: (tx: unknown) => unknown) => cb(tx));

    const response = await PATCH(patchRequest({ ...validDestination, donorAccountNumber: '' }), routeContext());

    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('REFUND_DESTINATION_INVALID');
    expect(tx.refund.updateMany).not.toHaveBeenCalled();
  });

  it('returns 403 when the approver is the same person who requested it', async () => {
    mockGetServerSession.mockResolvedValue({ user: { id: 'requester-1', assignments: ['ADMIN'] } });
    const { tx } = makeTx({ refundRow: makeRefundRow() });
    mockTransaction.mockImplementation((cb: (tx: unknown) => unknown) => cb(tx));

    const response = await PATCH(patchRequest(), routeContext());
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe('SELF_APPROVAL');
  });

  it("returns 403 OWN_TRIP_CONFLICT when the approving Admin is the Trip's own Fundraiser, leaving the Refund REQUESTED", async () => {
    const { tx } = makeTx({ refundRow: makeRefundRow(), tripFundraiserId: 'admin-2' });
    mockTransaction.mockImplementation((cb: (tx: unknown) => unknown) => cb(tx));

    const response = await PATCH(patchRequest(), routeContext());

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'OWN_TRIP_CONFLICT', error: expect.stringContaining('harus dilakukan Admin lain') });
    expect(tx.refund.updateMany).not.toHaveBeenCalled();
  });

  it('answers 404 REFUND_NOT_FOUND when the Refund is gone by the time approval reads it', async () => {
    const { tx } = makeTx({ refundRow: null });
    mockTransaction.mockImplementation((cb: (tx: unknown) => unknown) => cb(tx));

    const response = await PATCH(patchRequest(), routeContext());

    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe('REFUND_NOT_FOUND');
  });

  it('returns 409 when the refund is no longer REQUESTED', async () => {
    const { tx } = makeTx({ refundRow: makeRefundRow({ status: 'APPROVED' }) });
    mockTransaction.mockImplementation((cb: (tx: unknown) => unknown) => cb(tx));

    const response = await PATCH(patchRequest(), routeContext());
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('INVALID_REFUND_STATUS');
  });
});
