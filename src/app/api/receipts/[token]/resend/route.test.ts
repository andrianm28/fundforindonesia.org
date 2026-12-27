import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from './route';

/**
 * A Donor -- registered or Guest -- can ask for their Receipt again
 * (CONTEXT.md, Receipt; prd-compliance 21). The token in the URL is the only
 * gate (a Guest Donor has no account to authenticate with), so this route
 * enforces its own cooldown rather than trusting a caller not to hammer it.
 */

vi.mock('@/db', async () => ({ db: (await import('../../../../../../tests/support/db-double')).dbDouble }));
// What the read takes from the database is proven on a real Postgres (donor-reads.real-db.test.ts).
vi.mock('@/db/receipt-read', () => ({ receiptByToken: vi.fn() }));

vi.mock('@/lib/mail', () => ({
  sendReportingFailure: vi.fn().mockResolvedValue(true),
}));

import { sealDonationGuestEmail, sealUserEmail } from '@/lib/contact-fields';
import { receiptByToken } from '@/db/receipt-read';
import { rendered, statements } from '../../../../../../tests/support/db-double';
import { sendReportingFailure } from '@/lib/mail';

const mockFindUnique = receiptByToken as unknown as Mock;
const mockUpdate = statements.update as unknown as Mock;
const mockSendReportingFailure = sendReportingFailure as unknown as Mock;

function createRequest(): NextRequest {
  return new NextRequest('http://localhost:3000/api/receipts/tok-1/resend', { method: 'POST' });
}

function routeContext(token = 'tok-1') {
  return { params: Promise.resolve({ token }) };
}

function makeReceipt(overrides: Record<string, unknown> = {}) {
  return {
    id: 'receipt-1',
    donationId: 'donation-1',
    token: 'tok-1',
    sentAt: new Date('2026-09-26T10:00:00Z'),
    lastSentAt: new Date('2026-09-26T10:00:00Z'),
    resendCount: 0,
    donation: {
      id: 'donation-1',
      amount: 100_000,
      donorId: 'donor-1',
      guestName: null,
      // Sealed, not plaintext (ADR 0012): the route decrypts to address it.
      guestEmailCiphertext: null,
      guestEmailKeyId: null,
      donor: { id: 'donor-1', name: 'Donor Test', ...sealUserEmail('donor@example.test') },
      payments: [{ sandbox: false }],
      createdAt: new Date('2026-09-26T09:55:00Z'),
      campaign: {
        id: 'campaign-1',
        title: 'Test Campaign',
        collectingEntity: { id: 'org-1', name: 'Yayasan Contoh' },
      },
    },
    ...overrides,
  };
}

describe('POST /api/receipts/[token]/resend', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendReportingFailure.mockResolvedValue(true);
    mockUpdate.mockResolvedValue([{ id: 'receipt-1' }]);
  });

  it('answers 404 for a token that names no Receipt', async () => {
    mockFindUnique.mockResolvedValue(null);

    const response = await POST(createRequest(), routeContext());

    expect(response.status).toBe(404);
    expect(mockSendReportingFailure).not.toHaveBeenCalled();
  });

  it('answers 409 and sends nothing once the Donor has been anonymised (ticket 36)', async () => {
    // The address is gone by design; a 500 "cannot resend" would read as a
    // fault to fix, and a resend to a stale address would be worse.
    mockFindUnique.mockResolvedValue(
      makeReceipt({
        lastSentAt: new Date('2026-09-26T09:00:00Z'),
        donation: { ...makeReceipt().donation, donorId: null, donor: null, anonymisedAt: new Date('2026-10-01') },
      }),
    );

    const response = await POST(createRequest(), routeContext());

    expect(response.status).toBe(409);
    expect(mockSendReportingFailure).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('resends the email, bumps resendCount, and answers 200 once the cooldown has passed', async () => {
    mockFindUnique.mockResolvedValue(
      makeReceipt({ lastSentAt: new Date('2026-09-26T09:00:00Z'), resendCount: 1 }),
    );

    const response = await POST(
      createRequest(),
      routeContext(),
    );
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.sent).toBe(true);
    expect(mockSendReportingFailure).toHaveBeenCalledTimes(1);
    const [message] = mockSendReportingFailure.mock.calls[0];
    expect(message.to).toBe('donor@example.test');
    const [statement] = mockUpdate.mock.calls[0];
    expect(statement.values).toEqual({ lastSentAt: expect.any(Date), resendCount: 2 });
    expect(rendered(statement.where).params).toEqual(['receipt-1']);
  });

  it('opens the resent email with the beta notice while the marker is on, or when the Donation was paid in the beta (ticket 92)', async () => {
    const resendWith = async (receipt: Record<string, unknown>) => {
      mockSendReportingFailure.mockClear();
      mockFindUnique.mockResolvedValue(makeReceipt({ lastSentAt: new Date('2026-09-26T09:00:00Z'), ...receipt }));
      await POST(createRequest(), routeContext());
      return mockSendReportingFailure.mock.calls[0][0].text as string;
    };

    expect(await resendWith({})).not.toMatch(/tidak ada uang nyata/i);

    vi.stubEnv('BETA_SANDBOX', 'true');
    expect(await resendWith({})).toMatch(/Beta, tidak ada uang nyata/);
    vi.unstubAllEnvs();

    const paidInBeta = { donation: { ...makeReceipt().donation, payments: [{ sandbox: true }] } };
    expect(await resendWith(paidInBeta)).toMatch(/Beta, tidak ada uang nyata/);
  });

  it('answers 429 without sending again inside the cooldown window', async () => {
    mockFindUnique.mockResolvedValue(makeReceipt({ lastSentAt: new Date() }));

    const response = await POST(createRequest(), routeContext());

    expect(response.status).toBe(429);
    expect(mockSendReportingFailure).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('answers 502 and does not bump resendCount when the send is rejected or unconfigured', async () => {
    mockFindUnique.mockResolvedValue(makeReceipt({ lastSentAt: new Date('2026-09-26T09:00:00Z') }));
    mockSendReportingFailure.mockResolvedValue(false);

    const response = await POST(createRequest(), routeContext());
    const data = await response.json();

    expect(response.status).toBe(502);
    expect(data.sent).toBeUndefined();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('sends to the Guest Donor at their sealed guest email when there is no account', async () => {
    mockFindUnique.mockResolvedValue(
      makeReceipt({
        lastSentAt: new Date('2026-09-26T09:00:00Z'),
        donation: {
          id: 'donation-1',
          amount: 100_000,
          donorId: null,
          donor: null,
          guestName: 'Guest Test',
          ...sealDonationGuestEmail('guest@example.test'),
          payments: [{ sandbox: false }],
          createdAt: new Date('2026-09-26T09:55:00Z'),
          campaign: {
            id: 'campaign-1',
            title: 'Test Campaign',
            collectingEntity: { id: 'org-1', name: 'Yayasan Contoh' },
          },
        },
      }),
    );

    const response = await POST(createRequest(), routeContext());

    expect(response.status).toBe(200);
    const [message] = mockSendReportingFailure.mock.calls[0];
    expect(message.to).toBe('guest@example.test');
  });

  it('answers 500 without sending when the Campaign has no Collecting Entity', async () => {
    mockFindUnique.mockResolvedValue(
      makeReceipt({
        lastSentAt: new Date('2026-09-26T09:00:00Z'),
        donation: {
          ...makeReceipt().donation,
          campaign: { id: 'campaign-1', title: 'Test Campaign', collectingEntity: null },
        },
      }),
    );

    const response = await POST(createRequest(), routeContext());

    expect(response.status).toBe(500);
    expect(mockSendReportingFailure).not.toHaveBeenCalled();
  });
});
