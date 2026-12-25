import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/contact-fields', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/contact-fields')>()),
  readBankAccountNumber: vi.fn(() => '1234567890'),
  SELECT_BANK_ACCOUNT_NUMBER: { accountNumberCiphertext: true, accountNumberKeyId: true },
}));

const lockAndLoad = vi.hoisted(() => vi.fn());
vi.mock('@/lib/subject-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/subject-guard')>()),
  lockAndLoad,
}));

import { revealPayoutAccountNumber } from './payout-reveal';
import { readBankAccountNumber } from '@/lib/contact-fields';
import { InvalidPayoutStatusError, PayoutNotFoundError, TwoPersonRuleError } from './errors';

function payout(overrides: Record<string, unknown> = {}) {
  return {
    id: 'payout-1',
    status: 'APPROVED',
    requestedById: 'requester-1',
    approvedById: 'approver-1',
    sandbox: false,
    campaignId: 'campaign-1',
    volunteerTripId: null,
    bankAccount: { ownerId: 'requester-1', verifiedAt: new Date('2026-10-01'), accountNumberCiphertext: 'ct', accountNumberKeyId: 'k1' },
    ...overrides,
  };
}

function prismaWith(found: unknown) {
  const create = vi.fn().mockResolvedValue({ id: 'reveal-1' });
  const tx = { payout: { findUnique: vi.fn().mockResolvedValue(found) }, payoutAccountReveal: { create } };
  const prisma = { $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)) };
  return { prisma: prisma as never, tx, create };
}

/** The Campaign behind the Payout, as lockAndLoad reads it under the lock. */
function campaignState(overrides: Record<string, unknown> = {}) {
  return { kind: 'campaign', id: 'campaign-1', ownerId: 'fundraiser-1', isDemo: false, effectiveStatus: 'ACTIVE', ...overrides };
}

describe('revealPayoutAccountNumber', () => {
  beforeEach(() => {
    lockAndLoad.mockReset().mockResolvedValue(campaignState());
    vi.mocked(readBankAccountNumber).mockClear();
  });
  afterEach(() => vi.unstubAllEnvs());

  /** Refused, with neither an audit row nor a decryption. */
  async function expectRefused(found: unknown, error: string, revealedById = 'admin-3') {
    const { prisma, create } = prismaWith(found);
    await expect(revealPayoutAccountNumber(prisma, { payoutId: 'payout-1', revealedById })).rejects.toMatchObject({
      name: error,
    });
    expect(create).not.toHaveBeenCalled();
    expect(readBankAccountNumber).not.toHaveBeenCalled();
  }

  // Every rule completePayout refuses on, refused here first: a number nobody
  // may pay into is a number nobody needs to see.
  it.each(['SUSPENDED', 'CANCELLED'])('refuses while the Campaign is %s', async (effectiveStatus) => {
    lockAndLoad.mockResolvedValue(campaignState({ effectiveStatus }));
    await expectRefused(payout(), 'PayoutNotAllowedForStatusError');
  });

  it("refuses the Campaign's own Fundraiser acting as Admin", async () => {
    await expectRefused(payout(), 'OwnSubjectConflictError', 'fundraiser-1');
  });

  it('refuses a destination that lost its verification or changed owner', async () => {
    const { bankAccount } = payout();
    await expectRefused(payout({ bankAccount: { ...bankAccount, verifiedAt: null } }), 'BankAccountNotEligibleError');
    await expectRefused(payout({ bankAccount: { ...bankAccount, ownerId: 'other' } }), 'BankAccountNotEligibleError');
  });

  it('refuses a Payout marked failed while the reveal waited for the lock', async () => {
    const { prisma, tx, create } = prismaWith(payout());
    lockAndLoad.mockImplementation(async () => {
      tx.payout.findUnique.mockResolvedValue(payout({ status: 'FAILED' }));
      return campaignState();
    });
    await expect(revealPayoutAccountNumber(prisma, { payoutId: 'payout-1', revealedById: 'admin-3' })).rejects.toThrow(
      InvalidPayoutStatusError,
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses a beta Payout once the platform is live', async () => {
    vi.stubEnv('BETA_SANDBOX', '');
    await expectRefused(payout({ sandbox: true }), 'SandboxRowInLiveModeError');
  });

  it('returns the number to the settling Admin and writes one audit row', async () => {
    const { prisma, create } = prismaWith(payout());
    const number = await revealPayoutAccountNumber(prisma, { payoutId: 'payout-1', revealedById: 'admin-3' });
    expect(number).toBe('1234567890');
    expect(create).toHaveBeenCalledWith({ data: { payoutId: 'payout-1', revealedById: 'admin-3' } });
  });

  it('refuses the requester and the approver without decrypting or auditing', async () => {
    for (const actor of ['requester-1', 'approver-1']) {
      const { prisma, create } = prismaWith(payout());
      vi.mocked(readBankAccountNumber).mockClear();
      await expect(revealPayoutAccountNumber(prisma, { payoutId: 'payout-1', revealedById: actor })).rejects.toThrow(
        TwoPersonRuleError,
      );
      expect(create).not.toHaveBeenCalled();
      expect(readBankAccountNumber).not.toHaveBeenCalled();
    }
  });

  it.each(['DRAFT', 'COMPLETED', 'REJECTED'])('refuses a %s Payout', async (status) => {
    const { prisma, create } = prismaWith(payout({ status }));
    await expect(revealPayoutAccountNumber(prisma, { payoutId: 'payout-1', revealedById: 'admin-3' })).rejects.toThrow(
      InvalidPayoutStatusError,
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses an APPROVED Payout with no recorded approver', async () => {
    const { prisma } = prismaWith(payout({ approvedById: null }));
    await expect(revealPayoutAccountNumber(prisma, { payoutId: 'payout-1', revealedById: 'admin-3' })).rejects.toThrow(
      TwoPersonRuleError,
    );
  });

  it('404s an unknown Payout', async () => {
    const { prisma } = prismaWith(null);
    await expect(revealPayoutAccountNumber(prisma, { payoutId: 'nope', revealedById: 'admin-3' })).rejects.toThrow(
      PayoutNotFoundError,
    );
  });
});
