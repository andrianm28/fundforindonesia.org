import { eq } from 'drizzle-orm';
import type { Database } from '@/db';
import { bankAccount as bankAccountTable, payout as payoutTable, payoutAccountReveal } from '@/db/schema';
import { transactionWithin } from '@/db/transaction-limits';
import { readBankAccountNumber } from '@/lib/contact-fields';
import { requireNotOwnerAsAdmin, requirePayoutAllowed } from '@/lib/subject-guard';
import { BankAccountNotEligibleError, InvalidPayoutStatusError, PayoutNotFoundError, TwoPersonRuleError } from './errors';
import { lockPayoutSubject } from './payouts';
import { requireNotSandboxInLiveMode } from './sandbox-mode';

/**
 * The one place a Payout's destination account number is decrypted (ticket
 * 89; owner decision C6, 2026-10-04; amends ticket 12). Payouts are made by
 * hand in the provider's dashboard (ADR 0006), so the Admin who will mark the
 * Payout complete has to type the full number.
 *
 * Who: any Admin except the Payout's requester and approver -- the same
 * person completePayout would accept. When: only while completePayout would
 * accept the Payout too. The transfer happens by hand between the two, so a
 * gate that stands only at completion stands after the money has left: a
 * Suspended or Cancelled subject, a destination that lost its verification or
 * its owner, the subject's own Fundraiser, and a beta Payout on the live site
 * are all refused here as well, in completePayout's order. Every successful call writes a PayoutAccountReveal row first,
 * inside the same transaction, so a read can never happen without its trace
 * (ADR 0012's ciphertext is randomized: a read cannot be found afterwards).
 *
 * The number is returned to the caller and goes nowhere else: not stored,
 * not logged.
 */
export async function revealPayoutAccountNumber(
  db: Database,
  params: { payoutId: string; revealedById: string },
): Promise<string> {
  const { payoutId, revealedById } = params;

  // Prisma's defaults for an interactive transaction.
  return transactionWithin(db, { maxWaitMs: 2_000, timeoutMs: 5_000 }, async (tx) => {
    const [payout] = await tx
      .select({
        status: payoutTable.status,
        requestedById: payoutTable.requestedById,
        approvedById: payoutTable.approvedById,
        sandbox: payoutTable.sandbox,
        campaignId: payoutTable.campaignId,
        volunteerTripId: payoutTable.volunteerTripId,
        bankAccount: {
          ownerId: bankAccountTable.ownerId,
          verifiedAt: bankAccountTable.verifiedAt,
          accountNumberCiphertext: bankAccountTable.accountNumberCiphertext,
          accountNumberKeyId: bankAccountTable.accountNumberKeyId,
        },
      })
      .from(payoutTable)
      .leftJoin(bankAccountTable, eq(bankAccountTable.id, payoutTable.bankAccountId))
      .where(eq(payoutTable.id, payoutId));
    if (!payout) throw new PayoutNotFoundError(payoutId);
    requireNotSandboxInLiveMode(payout, 'Payout');
    if (payout.status !== 'APPROVED') throw new InvalidPayoutStatusError(payout.status);
    if (!payout.approvedById || payout.approvedById === revealedById || payout.requestedById === revealedById) {
      throw new TwoPersonRuleError();
    }
    const { bankAccount } = payout;
    if (!bankAccount || bankAccount.ownerId !== payout.requestedById || !bankAccount.verifiedAt) {
      throw new BankAccountNotEligibleError();
    }

    const { state } = await lockPayoutSubject(tx, payout);
    // Read again under the lock: a Payout marked failed while this waited for it
    // is no longer one anybody should pay.
    const [locked] = await tx.select({ status: payoutTable.status }).from(payoutTable).where(eq(payoutTable.id, payoutId));
    if (locked?.status !== 'APPROVED') throw new InvalidPayoutStatusError(locked?.status ?? 'unknown');
    if (state) {
      requireNotOwnerAsAdmin(state, revealedById);
      requirePayoutAllowed(state);
    }

    await tx.insert(payoutAccountReveal).values({ payoutId, revealedById, revealedAt: new Date() });

    const number = readBankAccountNumber(bankAccount);
    if (number === null) throw new Error('Payout bank account has no account number.');
    return number;
  });
}
