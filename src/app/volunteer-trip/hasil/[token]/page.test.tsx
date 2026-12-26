import { render, screen, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';

/**
 * The Registration payment result page (ticket 99) is where the provider sends
 * a Volunteer back after the Trip Fee. It opens by its signed token alone,
 * shows the Payment status the database holds rather than trusting the
 * redirect, and shows nothing about the Volunteer.
 */

const { mockFindFirst } = vi.hoisted(() => ({ mockFindFirst: vi.fn() }));
vi.mock('@/db', () => ({ db: { query: { registration: { findFirst: mockFindFirst } } } }));

vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));

import { eq } from 'drizzle-orm';
import { registration as registrationTable } from '@/db/schema';
import { signRegistrationResultToken } from '@/lib/money/registration-result-token';
import { signPaymentResultToken } from '@/lib/money/payment-result-token';
import RegistrationResultPage from './page';

function makePayment(overrides: Record<string, unknown> = {}) {
  return {
    amount: 1_500_000,
    status: 'PENDING',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    redirectUrl: 'https://pay.sumopod.com/order-1',
    vaNumber: null,
    method: 'qris_redirect',
    providerRef: 'registration-1',
    paidAt: null,
    createdAt: new Date(),
    ...overrides,
  };
}

function makeRegistration(payment: Record<string, unknown> | null = makePayment()) {
  return {
    id: 'registration-1',
    volunteerBatch: {
      startDate: new Date('2027-01-10T00:00:00Z'),
      endDate: new Date('2027-01-14T00:00:00Z'),
      volunteerTrip: { slug: 'mengajar-di-flores', title: 'Mengajar di Flores', tripFeeAmount: 1_500_000 },
    },
    payments: payment ? [payment] : [],
  };
}

async function renderPage(token: string, searchParams: Record<string, string> = {}) {
  const element = await RegistrationResultPage({
    params: Promise.resolve({ token }),
    searchParams: Promise.resolve(searchParams),
  });
  return render(element);
}

const validToken = () => signRegistrationResultToken('registration-1', Date.now());

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('registration payment result page', () => {
  it('is a 404 for a token this server did not sign, without reading the database', async () => {
    await expect(renderPage('registration-1')).rejects.toThrow('NEXT_NOT_FOUND');
    expect(mockFindFirst).not.toHaveBeenCalled();
  });

  it('is a 404 for a Donation result token, which has another domain', async () => {
    await expect(renderPage(signPaymentResultToken('registration-1', Date.now()))).rejects.toThrow('NEXT_NOT_FOUND');
    expect(mockFindFirst).not.toHaveBeenCalled();
  });

  it('is a 404 when the Registration no longer exists', async () => {
    mockFindFirst.mockResolvedValue(undefined);
    await expect(renderPage(validToken())).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('looks the Registration up by the id inside the token', async () => {
    mockFindFirst.mockResolvedValue(makeRegistration());
    await renderPage(validToken());
    expect(mockFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: eq(registrationTable.id, 'registration-1') }));
  });

  it('shows the Trip, the amount and a waiting state while the Payment is PENDING', async () => {
    mockFindFirst.mockResolvedValue(makeRegistration());
    await renderPage(validToken());
    expect(screen.getByText('Mengajar di Flores')).toBeTruthy();
    expect(screen.getByText(/1\.500\.000/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Menunggu konfirmasi pembayaran' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Lanjutkan pembayaran' }).getAttribute('href')).toBe('https://pay.sumopod.com/order-1');
  });

  it('says paid only when the Payment is PAID, and offers no way back into the charge', async () => {
    mockFindFirst.mockResolvedValue(makeRegistration(makePayment({ status: 'PAID', paidAt: new Date() })));
    await renderPage(validToken());
    expect(screen.getByRole('heading', { name: 'Pembayaran berhasil' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Lanjutkan pembayaran' })).toBeNull();
  });

  it.each([
    ['FAILED', 'Pembayaran gagal'],
    ['EXPIRED', 'Waktu pembayaran habis'],
    ['REFUNDED', 'Dana dikembalikan'],
  ])('shows a %s Payment as it is', async (status, title) => {
    mockFindFirst.mockResolvedValue(makeRegistration(makePayment({ status })));
    await renderPage(validToken());
    expect(screen.getByRole('heading', { name: title })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Lanjutkan pembayaran' })).toBeNull();
  });

  it('does not offer the payment link of a PENDING charge past its expiry', async () => {
    mockFindFirst.mockResolvedValue(makeRegistration(makePayment({ expiresAt: new Date(Date.now() - 1000) })));
    await renderPage(validToken());
    expect(screen.queryByRole('link', { name: 'Lanjutkan pembayaran' })).toBeNull();
  });

  it('drops a payment link that is not https', async () => {
    mockFindFirst.mockResolvedValue(makeRegistration(makePayment({ redirectUrl: 'javascript:alert(1)' })));
    await renderPage(validToken());
    expect(screen.queryByRole('link', { name: 'Lanjutkan pembayaran' })).toBeNull();
  });

  it('shows the Virtual Account number of an open bank transfer', async () => {
    mockFindFirst.mockResolvedValue(
      makeRegistration(makePayment({ method: 'bank_transfer_va', redirectUrl: null, vaNumber: '8800123456' })),
    );
    await renderPage(validToken());
    expect(screen.getByText('8800123456')).toBeTruthy();
  });

  it('says no payment is recorded when the Registration has no Payment', async () => {
    mockFindFirst.mockResolvedValue(makeRegistration(null));
    await renderPage(validToken());
    expect(screen.getByRole('heading', { name: 'Pembayaran belum tercatat' })).toBeTruthy();
  });

  it('notes that the Volunteer left the payment page when the cancel marker is present', async () => {
    mockFindFirst.mockResolvedValue(makeRegistration());
    await renderPage(validToken(), { batal: '1' });
    expect(screen.getByText('Anda keluar dari halaman pembayaran sebelum selesai.')).toBeTruthy();
  });

  it('ignores the cancel marker once the Payment is PAID', async () => {
    mockFindFirst.mockResolvedValue(makeRegistration(makePayment({ status: 'PAID', paidAt: new Date() })));
    await renderPage(validToken(), { batal: '1' });
    expect(screen.queryByText('Anda keluar dari halaman pembayaran sebelum selesai.')).toBeNull();
  });

  it('reads nothing about the Volunteer from the database', async () => {
    mockFindFirst.mockResolvedValue(makeRegistration());
    await renderPage(validToken());
    const { columns, with: relations } = mockFindFirst.mock.calls[0][0];
    const { volunteerBatch, payments } = relations;
    expect(Object.keys(relations)).toEqual(['volunteerBatch', 'payments']);
    const asked = JSON.stringify([columns, volunteerBatch.columns, volunteerBatch.with, payments.columns]);
    expect(asked).not.toMatch(/volunteerId|user|email|name"/i);
  });
});
