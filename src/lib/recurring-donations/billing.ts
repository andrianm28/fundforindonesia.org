import { and, asc, desc, eq, lte } from 'drizzle-orm';
import { db } from '@/db';
import { CHECKOUT_CAMPAIGN, toCheckoutCampaign } from '@/db/checkout-campaign';
import { isUniqueViolation } from '@/db/errors';
import { notification, payment, recurringDonation, recurringDonationCycle } from '@/db/schema';
import { readUserEmail } from '@/lib/contact-fields';
import { donationsEnabled, sandboxInProductionReason } from '@/lib/donations';
import { donationsSwitchedOff } from '@/lib/operations';
import { zakatCheckoutRefusal } from '@/lib/zakat';
import { campaignRetryRefusal } from '@/lib/donation-retry';
import { PaymentProviderNotConfiguredError } from '@/lib/payments';
import { resolveActivePaymentProvider } from '@/lib/payments/active-provider';
import { createChargedDonation } from '@/lib/money/create-charged-donation';
import { sendReportingFailure, type Mailer } from '@/lib/mail';
import { recurringDonationBillEmail } from '@/lib/mail/recurring-donation';
import { publicUrl } from '@/lib/public-url';
import { currentCycleIndex, cycleDueDate } from './schedule';
import { cycleStatus } from './service';
import { recurringStopPath, signRecurringStopToken } from './stop-token';

/**
 * The scheduled phase that bills recurring donations (PKS pasal 4.7; ticket
 * pks-pemenuhan 18). Called by runScheduledJobs, so by POST
 * /api/internal/jobs/run, every few minutes.
 *
 * A bill is an ordinary Donation. For each ACTIVE recurring donation whose
 * current cycle has not been billed, this makes a normal PENDING Donation and a
 * payment link THROUGH createChargedDonation, the function POST /api/donations
 * itself uses: same row, same Payment, same Platform Fee and Escrow Hold freeze,
 * settled by the same webhook. There is no new money path and no card on file:
 * nothing is ever charged without the Donor opening the link and paying.
 *
 * GATES, the donation path's own, checked before anything is written or asked of
 * the provider: the environment switch, the sandbox interlock, the Admin's
 * switch (the webhook is never gated, and this is not the webhook), then per
 * recurring donation whether the Campaign still takes donations. Beyond those:
 * nothing while the previous cycle is still pending, nothing before the start
 * date, nothing once stopped.
 *
 * IDEMPOTENCY, insert-first. The cycle row is inserted BEFORE the Donation, and
 * the database's unique (recurringId, cycleIndex) lets exactly one run win it;
 * the loser gets a unique violation and does nothing. Running the job twice, or
 * two overlapping runs, therefore issues one bill per cycle. Only the cycle
 * that is due NOW is ever billed, never a backlog of the ones a long outage
 * skipped.
 *
 * FAILURE SHAPES, each chosen so that the failure under-bills rather than
 * double-bills:
 * - The provider refuses: the Donation is already closed out `failed` by
 *   createChargedDonation and is attached to the cycle, so the cycle reads as
 *   overdue and is not tried again this cycle (retrying would leave a failed
 *   Donation in the Donor's history every run). The next cycle bills normally.
 * - Something throws after the Donation was inserted (the provider call, or
 *   linking it to the cycle): createChargedDonation hands the Donation to this
 *   file the moment it exists (onDonationCreated, linked to the cycle before
 *   the provider is asked) and closes it out `failed` on any throw, so there is
 *   never an orphan pending row; the ids are logged. The cycle reads as overdue.
 * - A bill whose payment link expired with no webhook ever arriving: once the
 *   link expiry plus a margin has passed, the cycle counts as overdue
 *   (cycleStatus), so "the previous cycle is pending" cannot stop billing
 *   forever. The Donation is left as is; a late payment still settles through
 *   the webhook.
 * - The Donor's account is not checked for a usable state: the User model has
 *   no banned, disabled, suspended or deleted state to check (anonymisation
 *   only clears Donations and leaves the account), so there is nothing to skip on.
 * - The job dies between claim and Donation: the cycle row stays without a
 *   Donation. It is never deleted or retried (the Donation may exist and be
 *   payable); after an hour it no longer blocks the next cycle.
 * - The email or inbox notice fails: the bill stands (it is payable from
 *   /akun/donasi-rutin); the email goes to the failed notification queue.
 */

export interface RecurringBillingResult {
  /** Recurring donations looked at. */
  consideredCount: number;
  /** Bills issued (a Donation with a payment link, the Donor told). */
  issuedCount: number;
  /** Looked at and left alone for any of the reasons above. */
  skippedCount: number;
  /** Cycles claimed whose bill could not be made (provider refused, or an unexpected error). */
  failedCount: number;
}

/** Recurring donations one run looks at; the phase runs often, so the rest wait for the next run. */
export const RECURRING_BILLING_BATCH = 2000;

/** The method a bill asks for: a payment link, which is what Sumopod's QRIS redirect is. */
const BILL_METHOD = 'qris_redirect' as const;

const NOTHING: RecurringBillingResult = { consideredCount: 0, issuedCount: 0, skippedCount: 0, failedCount: 0 };

export async function runRecurringDonationBilling(
  now: Date = new Date(),
  mailer?: Mailer,
): Promise<RecurringBillingResult> {
  // The gates the donation route runs, in its order, before anything else.
  if (!donationsEnabled()) return { ...NOTHING };
  const blocked = sandboxInProductionReason();
  if (blocked) {
    console.error(`[recurring-donations] issuing no bills: ${blocked}`);
    return { ...NOTHING };
  }
  if (await donationsSwitchedOff(db)) return { ...NOTHING };

  let provider;
  try {
    const active = await resolveActivePaymentProvider(db);
    if (!active.enabledMethods.includes(BILL_METHOD)) return { ...NOTHING };
    provider = active.provider;
  } catch (err) {
    if (err instanceof PaymentProviderNotConfiguredError) return { ...NOTHING };
    throw err;
  }

  const due = await dueForBilling(now);

  const result: RecurringBillingResult = { ...NOTHING, consideredCount: due.length };

  for (const recurring of due) {
    try {
      const index = currentCycleIndex(recurring.startDate, recurring.period, now);
      const last = recurring.cycles[0];
      const skip =
        index === null ||
        // This cycle (or a later one) already has its row: billed, or claimed by another run.
        (last !== undefined && last.cycleIndex >= index) ||
        // The previous cycle is still waiting to be paid: do not pile a second bill on it.
        (last !== undefined && cycleStatus(last, now) === 'PENDING') ||
        // The Campaign no longer takes donations (ended, suspended, permit lapsed, demo).
        campaignRetryRefusal(recurring.campaign, now) !== null ||
        // A wakaf bill cannot carry the Donor's explicit ikrar.
        recurring.campaign.kind === 'WAKAF';
      if (skip || index === null) {
        result.skippedCount += 1;
        continue;
      }
      // Zakat's own gate (ADR 0028), the one POST /api/donations applies: module
      // off, or the Campaign no longer collects under the configured recipient.
      // A bill is a checkout, so it is refused the same way, and logged.
      const zakatRefusal = await zakatCheckoutRefusal(db, recurring.campaign);
      if (zakatRefusal) {
        console.error(`[recurring-donations] recurring ${recurring.id} not billed: zakat gate refuses (${zakatRefusal.status})`);
        result.skippedCount += 1;
        continue;
      }

      // Signed before the claim: it throws only when the signing secret is
      // missing in production, and that must stop the bill before it exists.
      const stopUrl = publicUrl(recurringStopPath(signRecurringStopToken(recurring.id, now.getTime())));

      const dueDate = cycleDueDate(recurring.startDate, recurring.period, index);
      let cycleId: string;
      try {
        const [claim] = await db
          .insert(recurringDonationCycle)
          .values({ recurringId: recurring.id, cycleIndex: index, dueDate, createdAt: new Date() })
          .returning({ id: recurringDonationCycle.id });
        cycleId = claim!.id;
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        result.skippedCount += 1; // another run won this cycle
        continue;
      }

      // The Donation is attached to its cycle the moment it exists, before the
      // provider is asked (onDonationCreated). Whatever fails after that, the
      // cycle already points at a Donation that createChargedDonation closes
      // out as failed, so no orphan pending row and no second bill this cycle.
      let donationId: string | null = null;
      const link = async (id: string) => {
        const linked = await db
          .update(recurringDonationCycle)
          .set({ donationId: id })
          .where(eq(recurringDonationCycle.id, cycleId))
          .returning({ id: recurringDonationCycle.id });
        if (linked.length === 0) throw new Error(`cycle ${cycleId} is gone`);
      };
      let created: Awaited<ReturnType<typeof createChargedDonation>>;
      try {
        created = await createChargedDonation({
          provider,
          campaign: recurring.campaign,
          method: BILL_METHOD,
          donation: {
            amount: recurring.amount,
            isAnonymous: false,
            paymentMethod: 'qris',
            message: null,
            donorId: recurring.donorId,
            trafficSource: null,
            ikrarConfirmed: false,
          },
          onDonationCreated: async (donation) => {
            donationId = donation.id;
            await link(donation.id);
          },
        });
      } catch (err) {
        console.error(
          `[recurring-donations] bill for recurring ${recurring.id} cycle ${index} (cycle row ${cycleId}, donation ${donationId ?? 'none'}) threw:`,
          err,
        );
        // The Donation is already closed out failed. If linking it was what
        // failed, try once more so the cycle reads as overdue rather than waiting
        // out the claim grace; the row cannot be billed twice either way.
        if (donationId) await link(donationId).catch(() => {});
        result.failedCount += 1;
        continue;
      }

      if (!created.ok || created.charge.method !== BILL_METHOD) {
        console.error(`[recurring-donations] bill for recurring ${recurring.id} cycle ${index} not issued`);
        result.failedCount += 1;
        continue;
      }
      result.issuedCount += 1;

      await tellDonor({
        recurring,
        dueDate,
        payUrl: created.charge.redirectUrl,
        payBefore: created.charge.expiresAt ?? null,
        stopUrl,
        mailer,
      });
    } catch (err) {
      // One recurring donation's failure must not stop the rest.
      console.error(`[recurring-donations] recurring ${recurring.id} failed:`, err);
      result.failedCount += 1;
    }
  }

  return result;
}

/** Each ACTIVE recurring donation already started, oldest first, with its latest cycle. */
async function dueForBilling(now: Date) {
  const rows = await db.query.recurringDonation.findMany({
    where: and(eq(recurringDonation.status, 'ACTIVE'), lte(recurringDonation.startDate, now)),
    orderBy: asc(recurringDonation.createdAt),
    limit: RECURRING_BILLING_BATCH,
    columns: { id: true, amount: true, period: true, startDate: true, donorId: true },
    with: {
      campaign: CHECKOUT_CAMPAIGN,
      user: { columns: { name: true, emailCiphertext: true, emailKeyId: true } },
      recurringDonationCycles: {
        orderBy: desc(recurringDonationCycle.cycleIndex),
        limit: 1,
        columns: { cycleIndex: true, createdAt: true },
        with: {
          donation: {
            columns: { paymentStatus: true },
            // For the time-based overdue fallback (cycleStatus).
            with: { payments: { where: eq(payment.status, 'PENDING'), columns: { expiresAt: true } } },
          },
        },
      },
    },
  });
  return rows.map(({ campaign, user, recurringDonationCycles, ...row }) => ({
    ...row,
    campaign: toCheckoutCampaign(campaign),
    donor: user,
    cycles: recurringDonationCycles,
  }));
}

/** The email and the inbox notice. Neither can undo the bill, so neither throws. */
async function tellDonor(params: {
  recurring: { id: string; amount: number; donorId: string; campaign: { id: string; title: string }; donor: Parameters<typeof readUserEmail>[0] & { name: string } };
  dueDate: Date;
  payUrl: string;
  payBefore: Date | null;
  stopUrl: string;
  mailer?: Mailer;
}): Promise<void> {
  const { recurring, dueDate, payUrl, payBefore, stopUrl, mailer } = params;

  try {
    await db.insert(notification).values({
      type: 'recurring_donation_bill',
      title: 'Tagihan Donasi Rutin',
      message: `Donasi rutin Anda untuk "${recurring.campaign.title}" sudah bisa dibayar. Buka halaman donasi rutin untuk membayar atau menghentikannya.`,
      userId: recurring.donorId,
      link: '/akun/donasi-rutin',
      createdAt: new Date(),
    });
  } catch (err) {
    console.error(`[recurring-donations] inbox notice for recurring ${recurring.id} failed:`, err);
  }

  let to: string | null = null;
  try {
    to = readUserEmail(recurring.donor);
  } catch (err) {
    console.error(`[recurring-donations] cannot read the address of the Donor of recurring ${recurring.id}:`, err);
  }
  if (!to) return;
  await sendReportingFailure(
    recurringDonationBillEmail({
      to,
      donorName: recurring.donor.name,
      campaignTitle: recurring.campaign.title,
      amount: recurring.amount,
      dueDate,
      payUrl,
      payBefore,
      stopUrl,
    }),
    { mail: 'recurring_donation_bill', recurringId: recurring.id },
    mailer,
  );
}
