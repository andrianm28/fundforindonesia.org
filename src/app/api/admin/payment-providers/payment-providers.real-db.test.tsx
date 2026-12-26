import { cleanup, render, screen } from '@testing-library/react';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { paymentProviderSetting, user } from '@/db/schema';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../../../tests/support/real-drizzle-db';

/** The Admin's Payment Provider choice, written and read back on a real Postgres. */

vi.mock('@/lib/auth', () => ({ getServerSession: async () => ({ user: { id: 'admin-2', assignments: ['ADMIN'] } }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

describe.skipIf(!TEST_DATABASE_URL)('payment provider setting -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[payment providers real db] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;
  let POST: typeof import('./route').POST;
  let Page: typeof import('@/app/admin/payment-providers/page').default;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    vi.stubEnv('PAYMENT_PROVIDER', 'mock');
    vi.stubEnv('MOCK_MIDTRANS_SERVER_KEY', 'mock-key');
    vi.stubEnv('SUMOPOD_API_KEY', 'k');
    vi.stubEnv('SUMOPOD_WEBHOOK_SECRET', 'test-webhook-secret');
    vi.stubEnv('SUMOPOD_BASE_URL', 'https://api-pay.sumopod.com/api/v1');
    world = await createRealDrizzleDb('payment_providers');
    vi.doMock('@/db', () => ({ db: world.db }));
    const { sealUserEmail } = await import('@/lib/contact-fields');
    await world.db.insert(user).values(
      [['admin-1', 'Admin Lama'], ['admin-2', 'Admin Baru']].map(([id, name]) => ({
        id: id!,
        name: name!,
        updatedAt: new Date(),
        ...sealUserEmail(`${id}@example.test`),
      })),
    );
    ({ POST } = await import('./route'));
    Page = (await import('@/app/admin/payment-providers/page')).default;
  }, 120_000);

  afterEach(() => cleanup());

  afterAll(async () => {
    vi.unstubAllEnvs();
    await world?.drop();
  });

  it('writes the row it answers with, and the page names the latest choice and its Admin', async () => {
    await world.db.insert(paymentProviderSetting).values({
      provider: 'mock', methods: ['bank_transfer_va'], setById: 'admin-1', setAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    const before = Date.now();

    const res = await POST(
      new NextRequest('http://localhost/api/admin/payment-providers', {
        method: 'POST',
        body: JSON.stringify({ provider: 'sumopod', methods: ['qris_redirect'] }),
      }),
      { params: Promise.resolve({}) },
    );

    expect(res.status).toBe(201);
    const { setting } = await res.json();
    expect(setting).toEqual({
      id: expect.any(String),
      provider: 'sumopod',
      methods: ['qris_redirect'],
      setById: 'admin-2',
      setAt: expect.any(String),
    });
    expect(Date.parse(setting.setAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(setting.setAt)).toBeLessThanOrEqual(Date.now());

    render(await Page());
    expect(screen.getByText(/Terakhir diubah oleh Admin Baru/)).toBeTruthy();
    expect(screen.getByLabelText('sumopod QRIS')).toBeChecked();
  });
});
