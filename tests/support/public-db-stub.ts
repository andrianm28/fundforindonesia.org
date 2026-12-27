import { vi } from 'vitest';

/**
 * `db` for a test that mocks the Campaign repository (src/db/campaign-detail.ts)
 * and only needs the reads left beside it: the operations row, the sandbox
 * Payments counted-payment.ts takes back out of the public progress, and the
 * Platform Fee and Escrow Hold settings, which find nothing unless a test says.
 * What those readers ask Postgres is proven where they live, on a real one.
 */
export type PublicDbState = {
  /** The stored `operations` value; null when no Admin ever saved one. */
  operations: unknown;
  sandboxPayments?: Array<{ campaignId: string; amount: number }>;
};

export function publicDbStub(state: PublicDbState) {
  const payments = async () =>
    (state.sandboxPayments ?? []).map(({ campaignId, amount }) => ({ amount, donation: { campaignId } }));
  return {
    select: () => ({ from: () => ({ innerJoin: () => ({ where: payments }) }) }),
    query: {
      platformFeeRule: { findFirst: vi.fn<(query?: unknown) => Promise<unknown>>(async () => undefined) },
      platformFeeThreshold: { findFirst: vi.fn<(query?: unknown) => Promise<unknown>>(async () => undefined) },
      escrowHoldSetting: { findFirst: vi.fn<(query?: unknown) => Promise<unknown>>(async () => undefined) },
      siteSetting: {
        findFirst: vi.fn(async () =>
          state.operations ? { key: 'operations', value: state.operations, updatedAt: new Date(1) } : undefined,
        ),
      },
    },
  };
}
