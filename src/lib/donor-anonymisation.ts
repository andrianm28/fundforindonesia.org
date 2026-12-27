import { timingSafeEqual } from 'node:crypto';
import { and, asc, eq, inArray, isNotNull, isNull, notInArray, sql } from 'drizzle-orm';
import type { Database } from '@/db';
import { updateWithContactReturning } from '@/db/contact-writes';
import { donation as donationTable, payment, prayer, receipt as receiptTable, refund } from '@/db/schema';
import { transactionWithin } from '@/db/transaction-limits';
import type { RefundStatus } from '@/generated/prisma/client';
import { CLEAR_DONATION_GUEST_CONTACT, lookupDonationGuestEmail } from '@/lib/contact-fields';
import { AnonymisationBlockedByOpenRefundError } from '@/lib/money/errors';

/**
 * Donor anonymisation (PRD FFI-16; ADR 0012, Consequences; ticket 36): a
 * Donor's identity is removed from their Donations and the money stays.
 *
 * WHAT IS REMOVED, per Donation: the plaintext name, the email HMAC and
 * ciphertext, the phone ciphertext (with their key ids) -- see
 * CLEAR_DONATION_GUEST_CONTACT -- and the `donorId` link to a registered
 * account. `isAnonymous` becomes true, so every public and Fundraiser view
 * that already hides an anonymous Donor hides this one with no further code,
 * and `anonymisedAt` is stamped so a Refund can be refused (createRefund) and
 * a late Receipt email skipped. The Prayer a registered Donor wrote loses its
 * `userId`; its text stays, because it is already shown as the Donation's.
 *
 * WHY THE HMAC GOES TOO: the HMAC is deterministic, so a row that keeps it is
 * linkable to every other row, and to an account, that carries the same
 * address -- keeping it would keep the person, only harder to read. A Receipt
 * link anonymises its own Donation only (ADR 0023, e), so the Guest's other
 * Donations stay linkable until each is anonymised on its own.
 *
 * WHAT IS KEPT, and why: the Donation row (amount, status, Campaign, date,
 * traffic source, ikrar flag), its Payments, its Receipt (the print page shows
 * "Donor anonim"), and every ledger entry. They are financial records the PRD
 * keeps ten years (FFI-16: "nominal dan jurnal tetap; data keuangan disimpan
 * sepuluh tahun"), and nothing here reads or writes the ledger. A finished
 * Refund keeps its recorded destination (bank, account name, sealed number)
 * for the same reason: it is the proof of where returned money went. Whether
 * that should also be erased is not decided in writing and is left to the
 * owner. The registered account itself
 * (User row) is untouched: it is the Donor's own, removing it is a different
 * request.
 *
 * WHO MAY ASK: a Guest Donor, by holding the Receipt link and typing the
 * Donation's email, for that one Donation when it belongs to no account; a
 * registered Donor, by their session, for their own.
 * The route layer decides who; this module takes the subject as given.
 *
 * IDEMPOTENT and not undoable: only rows with `anonymisedAt` null are changed,
 * and nothing ever clears it, because the original values are gone.
 *
 * REFUND INTERLOCK: while a Refund on any of these Donations is not finished
 * (anything but COMPLETED, REJECTED, FAILED) the request is refused, because
 * that Refund's destination was approved against the Donor's name and removing
 * it would strand money already frozen for return. The refusal and createRefund's
 * own check both run under the Payment row lock, so a Refund and an
 * anonymisation racing on one Donation cannot both succeed.
 */

const FINISHED_REFUND_STATUSES: RefundStatus[] = ['COMPLETED', 'REJECTED', 'FAILED'];

export type AnonymisationResult = {
  status: 'anonymised' | 'already-anonymised';
  /** Donations changed by this call: 0 when it was a repeat. */
  anonymisedCount: number;
};

export type GuestAnonymisationResult =
  AnonymisationResult | { status: 'not-found' } | { status: 'account-owned' } | { status: 'email-mismatch' };

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

async function anonymiseDonations(
  client: Database,
  select: (tx: Transaction) => Promise<string[]>,
  now: Date,
): Promise<AnonymisationResult> {
  return transactionWithin(client, { maxWaitMs: 2_000, timeoutMs: 5_000 }, async (tx) => {
    const donationIds = await select(tx);
    if (donationIds.length === 0) return { status: 'already-anonymised', anonymisedCount: 0 };

    // The lock createRefund takes before it reads the Donation, in id order so
    // two anonymisations cannot deadlock each other.
    const ids = sql.join(donationIds.map((id) => sql`${id}`), sql`, `);
    await tx.execute(sql`SELECT id FROM "Payment" WHERE "donationId" IN (${ids}) ORDER BY id FOR UPDATE`);

    const [open] = await tx
      .select({ id: refund.id })
      .from(refund)
      .innerJoin(payment, eq(payment.id, refund.paymentId))
      .where(and(inArray(payment.donationId, donationIds), notInArray(refund.status, FINISHED_REFUND_STATUSES)))
      .limit(1);
    if (open) throw new AnonymisationBlockedByOpenRefundError();

    const changed = await updateWithContactReturning(
      tx,
      'donation',
      and(inArray(donationTable.id, donationIds), isNull(donationTable.anonymisedAt)),
      // The sealed columns are only ever nulled here, never written by hand.
      { ...CLEAR_DONATION_GUEST_CONTACT, donorId: null, isAnonymous: true, anonymisedAt: now } as never,
      { id: donationTable.id },
    );
    await tx
      .update(prayer)
      .set({ userId: null })
      .where(and(inArray(prayer.donationId, donationIds), isNotNull(prayer.userId)));
    return { status: changed.length > 0 ? 'anonymised' : 'already-anonymised', anonymisedCount: changed.length };
  });
}

/**
 * A Guest Donor asks from the link in their Receipt, and proves the inbox by
 * typing the address. Removes the identity from THAT Receipt's Donation only
 * (ADR 0023, decision e). Another Donation made with the same address is not
 * touched and stays matchable by its HMAC until it is anonymised on its own.
 *
 * The typed address is normalised and sealed with the same helper that sealed
 * the Donation's, and its HMAC is compared with the stored one in constant
 * time. A mismatch is `email-mismatch`, with nothing changed and nothing said
 * about the right address.
 *
 * A Donation that belongs to an account is refused (`account-owned`): the
 * token is only an inbox's proof, and the account's own session is the right
 * proof for that Donor.
 */
export async function anonymiseGuestDonor(
  client: Database,
  params: { token: string; email: string; now?: Date },
): Promise<GuestAnonymisationResult> {
  const now = params.now ?? new Date();
  const receipt = await client.query.receipt.findFirst({
    where: eq(receiptTable.token, params.token),
    columns: { id: true },
    with: {
      donation: {
        columns: { id: true, donorId: true, anonymisedAt: true, guestEmailHmac: true, guestEmailHmacKeyId: true },
      },
    },
  });
  if (!receipt) return { status: 'not-found' };

  const { donation } = receipt;
  if (donation.anonymisedAt) return { status: 'already-anonymised', anonymisedCount: 0 };
  if (donation.donorId) return { status: 'account-owned' };

  if (!emailMatches(params.email, donation)) return { status: 'email-mismatch' };

  return anonymiseDonations(
    client,
    async (tx) => {
      const rows = await tx
        .select({ id: donationTable.id })
        .from(donationTable)
        .where(and(eq(donationTable.id, donation.id), isNull(donationTable.anonymisedAt), isNull(donationTable.donorId)));
      return rows.map((r) => r.id);
    },
    now,
  );
}

function emailMatches(
  typed: string,
  donation: { guestEmailHmac: string | null; guestEmailHmacKeyId: string | null },
): boolean {
  if (!donation.guestEmailHmac) return false;
  // The lookup under the key that made the stored HMAC (current or retired). A
  // key id that is not configured has no lookup: no match, never a guess.
  const found = lookupDonationGuestEmail(typed).OR.find(
    (l) => l.guestEmailHmacKeyId === donation.guestEmailHmacKeyId,
  );
  if (!found) return false;
  const a = Buffer.from(found.guestEmailHmac, 'utf8');
  const b = Buffer.from(donation.guestEmailHmac, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A registered Donor asks from account settings, for the Donations linked to their account. */
export async function anonymiseRegisteredDonor(
  client: Database,
  params: { userId: string; now?: Date },
): Promise<AnonymisationResult> {
  const now = params.now ?? new Date();
  return anonymiseDonations(
    client,
    async (tx) => {
      const rows = await tx
        .select({ id: donationTable.id })
        .from(donationTable)
        .where(and(eq(donationTable.donorId, params.userId), isNull(donationTable.anonymisedAt)))
        .orderBy(asc(donationTable.id));
      return rows.map((r) => r.id);
    },
    now,
  );
}
