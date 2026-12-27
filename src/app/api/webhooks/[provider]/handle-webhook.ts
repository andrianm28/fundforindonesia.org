import { NextRequest, NextResponse } from 'next/server';
import { and, eq, inArray, lte, ne, notExists, sql } from 'drizzle-orm';
import { db } from '@/db';
import { updateWithContactReturning } from '@/db/contact-writes';
import { isUniqueViolation } from '@/db/errors';
import {
  akadWakaf,
  campaign as campaignTable,
  donation as donationTable,
  payment as paymentTable,
  receipt,
  webhookEvent,
} from '@/db/schema';
import type { MerchantEntity } from '@/lib/payments/merchant';
import { readDonationGuestEmail, readUserEmail } from '@/lib/contact-fields';
import { prisma } from '@/lib/prisma';
import { PaymentStatus } from '@/generated/prisma/client';
import {
  getPaymentProvider,
  PaymentProviderNotConfiguredError,
  UnknownPaymentProviderError,
  InvalidWebhookSignatureError,
} from '@/lib/payments';
import { sandboxModeOf } from '@/lib/money/sandbox-mode';
import { MAX_RUPIAH_AMOUNT, postTransaction, paymentSettledLegs } from '@/lib/money/ledger';
import { escrowReleaseAt } from '@/lib/money/escrow';
import { notifyDonationConfirmed, notifyPaymentLapsed, notifyRegistrationConfirmed } from '@/lib/notifications';
import { assertExactlyOnePaymentSubject } from '@/lib/money/payment-subject';
import { lateSettlementOutcome, sanitizeError, WEBHOOK_OUTCOME } from '@/lib/money/payment-reconciliation';
import {
  confirmRegistration,
  expireRegistrationHold,
  refundLateSettlement,
  type ConfirmRegistrationOutcome,
} from '@/lib/volunteer/trip';
import { generateReceiptToken } from '@/lib/receipt-token';
import { receiptEmail, resolveReceiptRecipient } from '@/lib/mail/receipt';
import { generateAkadWakafToken } from '@/lib/akad-wakaf-token';
import { evaluateSettledDonationScrutiny } from '@/lib/scrutiny';
import { withAkadWakaf } from '@/lib/mail/akad-wakaf';
import { sendReportingFailure } from '@/lib/mail';
import { publicUrl } from '@/lib/public-url';
import { reportError } from '@/lib/error-monitoring/report';
import { emailRegistrationConfirmed } from '@/lib/status-emails';
import { receiptNeedsBetaNotice } from '@/lib/money/counted-payment';

/**
 * The ledger transactionId a settlement is posted under. The database claims a
 * transactionId exactly once (leg 0), which is what makes a redelivered event
 * unable to post twice. The event id is only unique within a merchant account
 * (the WebhookEvent key includes the merchant, ADR 0027), so the other
 * merchant's settlement must not claim the same id: BADAN_USAHA carries its
 * entity in the id. YAYASAN keeps the original `webhook:<provider>:<eventId>`,
 * because every ledger row written before the two merchants existed was
 * posted under it and a redelivery of one of those events must still hit the
 * same claim.
 */
function webhookTransactionId(provider: string, merchant: MerchantEntity, providerEventId: string): string {
  return merchant === 'YAYASAN'
    ? `webhook:${provider}:${providerEventId}`
    : `webhook:${provider}:${merchant}:${providerEventId}`;
}

/**
 * The single place where money becomes real.
 *
 * Nothing else credits a campaign: POST /api/donations (task M4) only ever
 * creates a PENDING Payment, and this route is the only writer that moves one
 * out of PENDING. That asymmetry is deliberate -- a forged or duplicated
 * request here is the one mistake this platform cannot absorb, so every step
 * below fails closed rather than guessing.
 *
 * WebhookEvent.processedAt is this route's other invariant: it is stamped
 * only as the last statement of whatever transaction decided this event's
 * outcome. A row that exists with processedAt still null is not a duplicate
 * -- it is an earlier delivery that got as far as being recorded and then
 * never finished (a deadlock, a dropped connection, any throw before
 * commit). Treating an unfinished row as "already handled" is how a
 * donor's money arrives at the provider and this platform ends up with no
 * record of it.
 */

/**
 * Thrown from inside the settlement transaction to unwind it cleanly when
 * `Payment_donationId_paid_key` (prd-compliance 18) refuses to let a second
 * Payment for the same Donation reach PAID. Never crosses the route's own
 * boundary -- caught right outside the `transaction` call.
 */
class SiblingPaymentAlreadySettledError extends Error {}

/** Updates one recorded event; a row that is not there throws rather than passing silently. */
async function updateWebhookEvent(
  exec: Pick<typeof db, 'update'>,
  id: string,
  values: Partial<typeof webhookEvent.$inferInsert>,
): Promise<void> {
  const updated = await exec.update(webhookEvent).set(values).where(eq(webhookEvent.id, id)).returning({ id: webhookEvent.id });
  if (updated.length === 0) throw new Error(`WebhookEvent ${id} not found`);
}

/**
 * The Payment an event is about, with what settling it needs. Named columns
 * only: a Donation or a User row is never read whole.
 */
async function paymentForEvent(providerRef: string) {
  return db.query.payment.findFirst({
    where: eq(paymentTable.providerRef, providerRef),
    columns: {
      id: true,
      provider: true,
      merchantEntity: true,
      status: true,
      amount: true,
      donationId: true,
      registrationId: true,
      escrowHoldDays: true,
      platformFee: true,
      sandbox: true,
    },
    with: {
      donation: {
        columns: {
          id: true,
          donorId: true,
          anonymisedAt: true,
          guestName: true,
          // Ciphertexts (ADR 0012), decrypted where the Receipt is addressed.
          guestEmailCiphertext: true,
          guestEmailKeyId: true,
        },
        with: {
          // The Collecting Entity is who the Receipt says received the money;
          // `user` is the Donor, when they have an account.
          campaign: {
            columns: { id: true, kind: true, title: true, creatorId: true, collectingEntityId: true },
            with: { partnerOrganisation: { columns: { name: true } } },
          },
          user: { columns: { name: true, emailCiphertext: true, emailKeyId: true } },
        },
      },
      registration: {
        columns: { id: true, volunteerId: true },
        with: {
          volunteerBatch: { columns: { tripId: true }, with: { volunteerTrip: { columns: { slug: true, title: true } } } },
        },
      },
    },
  });
}

/**
 * The webhook handler, shared by the two routes that expose it:
 * /api/webhooks/[provider] (the URL registered at Sumopod today, which is the
 * YAYASAN merchant's) and /api/webhooks/[provider]/[merchant] (one URL per
 * merchant, ADR 0027). `merchant` comes from the URL, never from the body: it
 * picks which merchant's webhook secret verifies the delivery, and a verified
 * event may only act on a Payment of that same merchant.
 */
export async function handleProviderWebhook(
  request: NextRequest,
  providerParam: string,
  merchant: MerchantEntity,
) {

  // 1. Resolve the provider named in the URL, before touching the request
  // body. The name matters: each provider signs differently, and resolving
  // every path to one fixed adapter means a delivery is checked against a
  // scheme its sender never used -- which either rejects everything genuine
  // or, worse, hands an attacker a verifier that was not meant to see them.
  //
  // The two failure modes answer differently on purpose. A missing secret is
  // an outage ("we cannot verify anything"), so 503 invites a retry. An
  // unknown name never becomes valid however often it is retried, so 404
  // says so instead of pretending to be temporarily broken.
  let provider;
  try {
    provider = getPaymentProvider(providerParam, merchant);
  } catch (err) {
    if (err instanceof UnknownPaymentProviderError) {
      console.error(`[webhooks/${providerParam}] rejected: no such payment provider`);
      return NextResponse.json({ error: 'Payment provider tidak dikenal' }, { status: 404 });
    }
    if (err instanceof PaymentProviderNotConfiguredError) {
      console.error(`[webhooks/${providerParam}] rejected: payment provider not configured`);
      return NextResponse.json(
        { error: 'Payment provider tidak dikonfigurasi' },
        { status: 503 },
      );
    }
    throw err;
  }

  // 2. Verify the signature before parsing anything else. parseWebhook never
  // returns an unverified event -- it throws instead -- so a bad signature is
  // caught here and nothing downstream is ever written: no WebhookEvent row,
  // no log entry that implies acceptance.
  //
  // No Zod schema on the request body on purpose: parseWebhook is what reads
  // and validates it, via an HMAC signature -- a stronger guarantee than a
  // shape check. Adding one here would validate a body already proven
  // authentic, and give the contract a second place to drift out of sync.
  let event;
  try {
    event = await provider.parseWebhook(request);
  } catch (err) {
    if (err instanceof InvalidWebhookSignatureError) {
      console.error(`[webhooks/${providerParam}] rejected: invalid signature`);
      return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
    }
    throw err;
  }

  // 3. An authentic event about nothing this platform tracks -- a dashboard
  // test ping, or an event type the provider added after this code shipped.
  // Answered 200 and dropped: not recorded, no Payment looked up, nothing
  // written. Letting it fall through would take it into the failed/expired
  // branch below and mark a live donation failed on the strength of a word
  // this code does not recognise.
  if (event.status === 'ignored') {
    console.info(
      `[webhooks/${providerParam}] ignored event ${event.providerEventId}: nothing to act on`,
    );
    return NextResponse.json({ received: true }, { status: 200 });
  }

  try {
    // 4. Record the event first. Its @@unique([provider, merchantEntity,
    // providerEventId]) is the idempotency mechanism (the merchant is part of the
    // key: the same event id on the other merchant's endpoint is a different
    // event, ADR 0027), but a row existing is not by itself
    // proof this event was ever finished being handled -- see the
    // processedAt note above the function. A create that hits the
    // constraint has to look at the existing row to tell the two cases
    // apart: processed means a genuine replay (200, do nothing further);
    // unprocessed means an earlier delivery never finished, and this
    // delivery picks up where it left off rather than being treated as a
    // no-op duplicate.
    let webhookEventId: string;
    try {
      const [created] = await db
        .insert(webhookEvent)
        .values({
          provider: event.provider,
          merchantEntity: merchant,
          providerEventId: event.providerEventId,
          payload: event.rawPayload,
          receivedAt: new Date(),
        })
        .returning({ id: webhookEvent.id });
      webhookEventId = created!.id;
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;

      const [existing] = await db
        .select({
          id: webhookEvent.id,
          processedAt: webhookEvent.processedAt,
          resolvedAt: webhookEvent.resolvedAt,
          resolvedById: webhookEvent.resolvedById,
        })
        .from(webhookEvent)
        .where(
          and(
            eq(webhookEvent.provider, event.provider),
            eq(webhookEvent.merchantEntity, merchant),
            eq(webhookEvent.providerEventId, event.providerEventId),
          ),
        );
      // The row the insert collided with is committed; not finding it is an error.
      if (!existing) throw err;

      if (existing.processedAt) {
        return NextResponse.json({ received: true }, { status: 200 });
      }

      webhookEventId = existing.id;

      // An Admin closed it while it was unfinished. It is live again, so what
      // it ends as must be able to reach the queue; the closing is kept here.
      if (existing.resolvedAt) {
        console.warn(
          `[webhooks/${providerParam}] event ${event.providerEventId} reopened by a redelivery: closed ${existing.resolvedAt.toISOString()} by ${existing.resolvedById}`,
        );
        await updateWebhookEvent(db, webhookEventId, { resolvedAt: null, resolvedById: null, resolutionNote: null });
      }
    }

    // 5. Find the Payment this event is about. Payment.providerRef is the
    // donation id that M4 passed as the provider's order id -- nothing else
    // links a webhook event back to a Payment.
    const payment = await paymentForEvent(event.providerOrderId);

    if (!payment) {
      // Retrying this forever helps nobody, so it is answered 200 -- but it
      // must never create a Payment. An event naming no known charge is
      // logged for investigation, not acted on.
      console.error(
        `[webhooks/${providerParam}] event ${event.providerEventId} references unknown providerRef ${event.providerOrderId}`,
      );
      // A `paid` here is money with no Payment (see ChargeWriteFailure).
      await updateWebhookEvent(db, webhookEventId, {
        processedAt: new Date(),
        outcome: event.status === 'paid' ? WEBHOOK_OUTCOME.UNKNOWN_PAYMENT : WEBHOOK_OUTCOME.IGNORED_TERMINAL,
      });
      return NextResponse.json({ received: true }, { status: 200 });
    }

    // The provider that signed this event must be the provider that created
    // this Payment. The signature proves the event came from whoever holds
    // THAT provider's secret, not that it may speak for this charge: without
    // this check a delivery verified by one provider could settle, fail or
    // expire a Payment another provider charged. Checked before the status
    // early-exit below so it is never mistaken for a harmless replay, and
    // before anything is written to the Payment.
    //
    // Two deliberate choices. (1) The answer is the same 200 as an unknown
    // providerRef, so a caller cannot probe which refs exist by telling the
    // two apart. (2) processedAt is NOT stamped: the dedupe key is
    // (provider, merchantEntity, providerEventId), and marking a mismatched event processed
    // would make a later genuine event with the same id look like a replay and
    // be dropped. Left unprocessed, that later event picks the row up and is
    // handled normally. The log carries ids only, no PII.
    if (payment.provider !== event.provider) {
      console.error(
        `[webhooks/${providerParam}] REJECTED: event ${event.providerEventId} from provider ${event.provider} names payment ${payment.id}, which belongs to provider ${payment.provider}`,
      );
      return NextResponse.json({ received: true }, { status: 200 });
    }

    // The merchant that signed this event must be the merchant that created this
    // Payment (ADR 0027), for the reason the provider check above gives: the
    // signature proves the sender holds THIS merchant's webhook secret, not that
    // it may speak for a charge another merchant made. Without it, whoever holds
    // the BADAN_USAHA secret could settle (or fail, or expire) a donation, and a
    // yayasan donation would be booked into the wrong merchant's pot. Same answer
    // as an unknown ref (200, so refs cannot be probed) and processedAt is NOT
    // stamped, for the same reason as above. Before the terminal-status exit so
    // it is never mistaken for a harmless replay.
    if (payment.merchantEntity !== merchant) {
      console.error(
        `[webhooks/${providerParam}] REJECTED: event ${event.providerEventId} verified for merchant ${merchant} names payment ${payment.id}, which belongs to merchant ${payment.merchantEntity}`,
      );
      return NextResponse.json({ received: true }, { status: 200 });
    }

    // Ticket 52: a `paid` for a Payment already EXPIRED/FAILED is real money at
    // the provider, so it settles below instead of exiting here. After the
    // provider-match check above, so a mismatched event never settles late.
    let lateOutcome = event.status === 'paid' ? lateSettlementOutcome(payment.status) : null;

    if (payment.status !== PaymentStatus.PENDING && !lateOutcome) {
      // Already settled/failed/expired by an earlier delivery. Distinct from
      // the WebhookEvent unique constraint above: that one catches the exact
      // same event replayed, this one catches a different event (e.g. a
      // stray "paid" arriving after the payment already expired) landing on
      // a Payment that has already left PENDING. This is a cheap read-based
      // early exit for the common case; the atomic guarded UPDATE below is
      // what actually closes the race between two distinct events for the
      // same Payment arriving concurrently.
      console.error(
        `[webhooks/${providerParam}] event ${event.providerEventId} ignored: payment ${payment.id} already ${payment.status}`,
      );
      await updateWebhookEvent(db, webhookEventId, { processedAt: new Date(), outcome: WEBHOOK_OUTCOME.IGNORED_TERMINAL });
      return NextResponse.json({ received: true }, { status: 200 });
    }

    // A Payment describes money for exactly one thing -- both or neither of
    // donationId/registrationId set means the branches below would silently
    // credit the wrong subject (or none). Throwing here is fail-closed: it
    // lands in the outer catch (500), and WebhookEvent.processedAt stays
    // null so a retry, after whatever created the malformed row is fixed,
    // resumes rather than being told this event already happened.
    assertExactlyOnePaymentSubject({
      donationId: payment.donationId,
      registrationId: payment.registrationId,
    });

    // Whether this Payment settles a Trip Fee (Registration) or a Donation
    // (Campaign) -- decides which branch every block below takes.
    const isTripPayment = payment.registrationId != null;

    // event.status is taken on trust here: the signature check above proved
    // this payload is genuine, not that this specific field is genuine --
    // see the requirement on PaymentProvider.parseWebhook in
    // src/lib/payments/types.ts for what a real adapter must do about that.
    if (event.status === 'paid') {
      if (event.grossAmount !== payment.amount) {
        // The provider's own signed amount disagrees with what this
        // platform charged -- a partial capture, an underpaid VA, or worse.
        // Crediting payment.amount anyway is exactly the gap that shows up
        // at bank reconciliation months later with no explanation. Refuse
        // to settle. The Payment is left PENDING rather than FAILED: this
        // is not a definitive outcome the provider reported, it is an
        // anomaly that needs a human, and FAILED would tell the donor
        // their donation failed when money may genuinely be sitting at the
        // provider.
        console.error(
          `[webhooks/${providerParam}] AMOUNT MISMATCH: event ${event.providerEventId} for payment ${payment.id} reports gross ${event.grossAmount}, Payment.amount is ${payment.amount} -- refusing to settle`,
        );
        await updateWebhookEvent(db, webhookEventId, { processedAt: new Date(), outcome: WEBHOOK_OUTCOME.AMOUNT_MISMATCH });
        return NextResponse.json({ received: true }, { status: 200 });
      }

      // Taken from the signed payload when the provider reports one --
      // Sumopod does, on every event. Zero only when the provider genuinely
      // reports nothing, as MockPaymentProvider does. This matters because
      // paymentSettledLegs credits the campaign the NET: a fee silently left
      // at zero credits the campaign money the provider actually kept, and
      // that stays invisible until the reconciliation report disagrees with
      // the bank.
      const providerFee = event.providerFee ?? 0;
      // The provider's own timestamps, never server receipt time
      // (prd-compliance 19): paidAt is when the donor actually paid, and
      // escrow anchors to settledAt -- the provider's settlement estimate,
      // e.g. Sumopod's T+2 for QRIS -- not to paidAt or to whenever this
      // webhook happened to arrive. A slow delivery must not move either
      // figure.
      const paidAt = event.paidAt;
      // The hold length THIS Payment froze at creation (prd-compliance 18),
      // never the live ESCROW_HOLD_DAYS constant -- an Admin shortening or
      // lengthening the default after this Payment was created must not move
      // when it releases.
      const releaseAt = escrowReleaseAt(event.settledAt, payment.escrowHoldDays);

      let settled: {
        settled: boolean;
        registrationOutcome?: ConfirmRegistrationOutcome | null;
        receiptToken?: string;
        akadWakafToken?: string;
      };
      try {
        settled = await db.transaction(async (tx) => {
        // The database decides who wins, once: two DISTINCT events for the
        // same Payment (different providerEventId, so both clear the
        // WebhookEvent constraint on their own) can both read PENDING
        // before either writes. Keying this update on status too, and
        // checking how many rows it actually touched, closes that window --
        // whichever commits first wins, and the loser sees count 0.
        //
        // That guard alone only protects ONE Payment row. A retry
        // (prd-compliance 18) can leave a Donation with two DIFFERENT
        // Payment rows both still PENDING -- this guard would let both
        // through, since each is independently PENDING when it runs. The
        // partial unique index `Payment_donationId_paid_key` (WHERE status =
        // 'PAID') is the database's own guarantee against that: whichever of
        // two sibling Payments commits PAID first wins, and the loser's
        // UPDATE raises a unique violation, caught below.
        const claimAs = (status: PaymentStatus) =>
          tx
            .update(paymentTable)
            .set({
              status: PaymentStatus.PAID,
              providerFee,
              rawPayload: event.rawPayload,
              paidAt,
              settledAt: event.settledAt,
              escrowReleaseAt: releaseAt,
            })
            .where(and(eq(paymentTable.id, payment.id), eq(paymentTable.status, status)))
            .returning({ id: paymentTable.id });
        let updated: { id: string }[];
        try {
          updated = await claimAs(payment.status);
          if (updated.length === 0) {
            // Losing the row does not mean the money is booked: what changed it
            // may have been an expiry or a failure committed since the read
            // above, and a paid event after either one still settles (ADR 0021).
            const [current] = await tx
              .select({ status: paymentTable.status })
              .from(paymentTable)
              .where(eq(paymentTable.id, payment.id));
            const late = current ? lateSettlementOutcome(current.status) : null;
            if (current && late) {
              updated = await claimAs(current.status);
              lateOutcome = late;
            }
          }
        } catch (err) {
          if (isUniqueViolation(err)) {
            // Postgres has already put this transaction into an aborted
            // state -- no further statement on this connection can run, not
            // even to stamp WebhookEvent.processedAt. Rethrow a distinct
            // marker so the whole transaction rolls back cleanly, and
            // finish the bookkeeping outside it, on a fresh connection.
            throw new SiblingPaymentAlreadySettledError();
          }
          throw err;
        }

        if (updated.length === 0) {
          // Lost the race: another delivery already settled this Payment (the
          // re-read above ruled out an expiry or a failure).
          // This event is still finished -- its outcome is "do nothing" --
          // so it still gets marked processed.
          await updateWebhookEvent(tx, webhookEventId, { processedAt: new Date(), outcome: WEBHOOK_OUTCOME.LOST_RACE });
          return { settled: false as const };
        }

        let registrationOutcome: ConfirmRegistrationOutcome | null = null;
        let receiptToken: string | undefined;
        let akadWakafToken: string | undefined;

        if (isTripPayment) {
          const { registration } = payment;
          // The Volunteer Trip module confirms the seat, or reports why it
          // could not: the Registration was cancelled first or its hold
          // lapsed. Either way the money is refunded in full once this
          // commits.
          ({ outcome: registrationOutcome } = await confirmRegistration(tx, { registrationId: registration!.id }));

          if (registrationOutcome === 'cancelled') {
            console.error(
              `[webhooks/${providerParam}] event ${event.providerEventId} settled payment ${payment.id} for registration ${registration!.id}, but the Registration was already CANCELLED -- auto-refunding the full amount`,
            );
          } else if (registrationOutcome === 'lapsed') {
            // A hold expires (at the next hold on its Batch) without its
            // Payment being touched, and the Payment can stay PENDING for up
            // to VA_EXPIRY_MS after the 30-minute hold window closed. If a
            // charge clears in that window, the money genuinely arrived at
            // the provider -- the ledger legs below still post, same as any
            // other settlement -- but there is no longer a seat to confirm.
            // Money collected, no seat held: refunded in full once this
            // commits (ticket 40). The seat is not handed out, even if one
            // is free.
            console.error(
              `[webhooks/${providerParam}] event ${event.providerEventId} settled payment ${payment.id} for registration ${registration!.id}, but the Registration was no longer HOLD (hold already expired) -- auto-refunding the full amount`,
            );
          }

          // Deriving the ledger transactionId from the provider event id makes
          // the ledger idempotent on the same key the WebhookEvent table is --
          // the two cannot disagree about whether this event was posted. The
          // claim above means a retry never gets here; the ledger's claim
          // index (prd-compliance 28b) is what makes the key a one-shot even
          // for a caller that claims nothing.
          await postTransaction(
            tx,
            paymentSettledLegs({
              subject: { type: 'trip', tripId: registration!.volunteerBatch.tripId },
              grossAmount: payment.amount,
              providerFee,
            }),
            {
              paymentId: payment.id,
              // The Payment's own stamp, not the marker now in force: a beta
              // Payment that settles after go-live is still sandbox money.
              sandbox: sandboxModeOf(payment),
              transactionId: webhookTransactionId(event.provider, merchant, event.providerEventId),
              // A Trip Fee lands at the provider exactly as a Donation does, so
              // the Provider Balance has to grow by it (prd-compliance 35). A
              // Trip is not a Kind (ADR 0014); the provider is a separate fact
              // and is recorded regardless.
              provider: event.provider,
              merchantEntity: payment.merchantEntity,
            },
          );
        } else {
          const { donation } = payment;
          const { campaign } = donation!;

          const confirmed = await updateWithContactReturning(
            tx,
            'donation',
            eq(donationTable.id, donation!.id),
            { paymentStatus: 'confirmed' },
            { id: donationTable.id },
          );
          if (confirmed.length === 0) throw new Error(`Donation ${donation!.id} not found`);

          // Receipt (CONTEXT.md, Receipt; prd-compliance 21): created once,
          // right here, riding the same won claim as the rest of
          // this branch -- a retried delivery for an already-settled
          // Donation never reaches this line twice, so a Donation never gets
          // two Receipts. The token is generated in the app rather than read
          // back from the row, so the email below can use it without a
          // second query.
          receiptToken = generateReceiptToken();
          await tx.insert(receipt).values({
            donationId: donation!.id,
            token: receiptToken,
            sentAt: paidAt,
            lastSentAt: paidAt,
            createdAt: new Date(),
          });

          // Akad Wakaf (CONTEXT.md, Akad Wakaf; ADR 0010; ticket 22), created
          // in the same transaction as the Receipt above and only for a
          // `wakaf` Campaign -- same "created once, riding this win" reasoning:
          // a retried delivery for an already-settled Donation never reaches
          // this line twice, so a Donation never gets two Akad Wakaf either.
          if (campaign.kind === 'WAKAF') {
            akadWakafToken = generateAkadWakafToken();
            await tx.insert(akadWakaf).values({ donationId: donation!.id, token: akadWakafToken, createdAt: new Date() });
          }

          // The Platform Fee this Payment already froze at creation time
          // (resolvePlatformFeeBasis + computePlatformFee, POST
          // /api/donations, prd-compliance 17) -- read, never recomputed,
          // so a rate change since then cannot alter what this Donor was
          // promised.
          const platformFee = payment.platformFee;

          // Never touches the Campaign's status, however much is collected:
          // reaching the target does not close a Campaign, only the
          // Fundraiser or an Admin does (ADR 0004). This Settlement is
          // accepted whatever the Campaign's status (PRD §7.2), so writing a
          // status here would also let a late payment overwrite a Suspension
          // or a Cancellation.
          //
          // The counter is a 32-bit column. Checkout stops well short of its end
          // (MAX_CAMPAIGN_COLLECTED), but charges opened together can still pass
          // it, and an overflow here would roll back the whole settlement: money
          // at the provider and in no book. The ledger is the record and this is
          // a display figure, so the counter is what stays behind, and the
          // reconciliation report shows the difference.
          const counted = await tx
            .update(campaignTable)
            .set({ collectedAmount: sql`${campaignTable.collectedAmount} + ${payment.amount}` })
            .where(
              and(
                eq(campaignTable.id, campaign.id),
                lte(campaignTable.collectedAmount, MAX_RUPIAH_AMOUNT - payment.amount),
              ),
            )
            .returning({ id: campaignTable.id });
          if (counted.length === 0) {
            console.error(`[webhooks/${providerParam}] campaign ${campaign.id} counter is full, payment ${payment.id} booked without it`);
            reportError(new Error('Campaign collectedAmount is full'), {
              method: 'POST',
              routePath: '/api/webhooks/[provider]',
              tags: { event: 'campaign_counter_full', campaignId: campaign.id },
            });
          }

          // What the money just collected is worth looking at (prd-compliance
          // 38, PRD §"Anti penyalahgunaan"): a Donation above the
          // single-Donation limit is marked for an Admin, a Campaign past an
          // amount limit carries an audit marker and earns a Verifikasi
          // Tambahan. Read here, in the settlement's own transaction and
          // after the increment above, so the limits are judged against the
          // Gross this Donation brought the Campaign to -- and skipped by
          // nobody who would rather not be judged. Stamped with the
          // provider's `paidAt`, like the Receipt above, rather than with
          // webhook receipt time. Nothing here blocks or reverses anything
          // (src/lib/scrutiny.ts); a failure writes nothing and settles
          // nothing, the same bargain the Receipt and the ledger legs make.
          await evaluateSettledDonationScrutiny(tx, { donationId: donation!.id, now: paidAt });

          // Deriving the ledger transactionId from the provider event id makes
          // the ledger idempotent on the same key the WebhookEvent table is --
          // the two cannot disagree about whether this event was posted. The
          // claim above means a retry never gets here; the ledger's claim
          // index (prd-compliance 28b) is what makes the key a one-shot even
          // for a caller that claims nothing.
          await postTransaction(
            tx,
            paymentSettledLegs({
              subject: { type: 'campaign', campaignId: campaign.id },
              grossAmount: payment.amount,
              providerFee,
              platformFee,
            }),
            {
              paymentId: payment.id,
              // The Payment's own stamp, not the marker now in force: a beta
              // Payment that settles after go-live is still sandbox money.
              sandbox: sandboxModeOf(payment),
              transactionId: webhookTransactionId(event.provider, merchant, event.providerEventId),
              // The provider this Gross arrived at, stamped on every leg of the
              // settlement. This is the only thing that makes the Provider
              // Balance readable per provider (prd-compliance 35,
              // LedgerEntry.provider): a settlement is the one movement where
              // the provider is known at the moment the money is booked, so it
              // is the one movement that says so.
              provider: event.provider,
              // Which merchant account the Gross arrived at, and which Partner
              // Organisation collects it (PKS 4.1(2), 10(4)): the Payment's own
              // merchant, never a default, and the Campaign's Collecting Entity.
              merchantEntity: payment.merchantEntity,
              collectingEntityId: campaign.collectingEntityId,
            },
          );
        }

        // Stamped last, and only here: a transaction that reaches this line
        // has written Payment, its Donation/Registration subject, and the
        // ledger. If anything above throws, the transaction rolls back, this
        // never runs, and the row keeps processedAt null -- so a retry
        // resumes the settlement instead of being told it already happened.
        await updateWebhookEvent(tx, webhookEventId, {
          processedAt: new Date(),
          outcome: lateOutcome ?? WEBHOOK_OUTCOME.SETTLED,
        });

        return { settled: true as const, registrationOutcome, receiptToken, akadWakafToken };
        });
      } catch (err) {
        if (err instanceof SiblingPaymentAlreadySettledError) {
          // A different Payment for the same Donation reached PAID first --
          // this Payment's money, if it genuinely arrived at the provider,
          // has nowhere recorded to land, same class of anomaly as the
          // AMOUNT MISMATCH case above. Logged for manual review rather than
          // guessed at; the event is still finished (its outcome is "do
          // nothing"), so it is marked processed like any other no-op event.
          console.error(
            `[webhooks/${providerParam}] event ${event.providerEventId} tried to settle payment ${payment.id}, but a sibling Payment for donation ${payment.donationId} had already reached PAID first -- refusing to double-settle a Donation; needs manual review for where this money landed`,
          );
          await updateWebhookEvent(db, webhookEventId, { processedAt: new Date(), outcome: WEBHOOK_OUTCOME.SIBLING_ALREADY_PAID });
          return NextResponse.json({ received: true }, { status: 200 });
        }
        throw err;
      }

      if (settled.settled) {
        // Notifications outside the transaction, same as every other write
        // path in this codebase: a failed notification must not roll back
        // money that has genuinely settled.
        if (isTripPayment) {
          // Only notify when the Registration was actually confirmed above --
          // a Volunteer whose hold already expired has no seat, and telling
          // them registration succeeded would be worse than saying nothing.
          const { registration } = payment;
          if (settled.registrationOutcome === 'confirmed') {
            // The Volunteer's email first (ticket 84): it never throws, and a
            // failing in-app notification below must not keep it from going out.
            await emailRegistrationConfirmed(db, { registrationId: registration!.id });
            await notifyRegistrationConfirmed({
              volunteerId: registration!.volunteerId,
              tripSlug: registration!.volunteerBatch.volunteerTrip.slug,
              tripTitle: registration!.volunteerBatch.volunteerTrip.title,
              amount: payment.amount,
            });
          } else if (settled.registrationOutcome === 'cancelled' || settled.registrationOutcome === 'lapsed') {
            // The Trip Fee Refund policy's late-settlement cases (cancelled
            // first, or the hold lapsed first), in the
            // module's own transaction -- never the settlement's `tx`, which
            // has already written the Payment: createRefund locks
            // VolunteerTrip-then-Payment, and calling it from inside would
            // lock in the reverse of that order (see the lock order in
            // src/lib/volunteer/trip.ts). Failure here is caught, not
            // thrown: the settlement already committed and this webhook
            // must still answer 200 to the provider.
            try {
              await refundLateSettlement(prisma, { registrationId: registration!.id });
            } catch (err) {
              console.error(
                `[webhooks/${providerParam}] event ${event.providerEventId}: failed to auto-refund payment ${payment.id} for ${settled.registrationOutcome} registration ${registration!.id}: ${sanitizeError(err)}`,
              );
              // Leave a mark an Admin can search: the money is booked and owed
              // back. The stuck-refund sweep also picks this Payment up. Still
              // 200 -- the provider has nothing to retry.
              try {
                await updateWebhookEvent(db, webhookEventId, {
                  outcome: WEBHOOK_OUTCOME.LATE_SETTLEMENT_REFUND_FAILED,
                });
              } catch (markErr) {
                console.error(
                  `[webhooks/${providerParam}] event ${event.providerEventId}: could not mark the failed auto-refund: ${sanitizeError(markErr)}`,
                );
              }
            }
          }
        } else {
          const { donation } = payment;
          const { campaign } = donation!;
          await notifyDonationConfirmed({
            donorId: donation!.donorId,
            creatorId: campaign.creatorId,
            campaignId: campaign.id,
            campaignTitle: campaign.title,
            amount: payment.amount,
          });

          // Receipt email (CONTEXT.md, Receipt), sent only now that the
          // settlement has committed -- same reasoning as every other
          // notification here: a failed send must never undo money that has
          // genuinely settled. Named recipient and Collecting Entity are
          // read from what the settlement transaction already looked up
          // (no second query); either missing is an anomaly this webhook
          // does not fail over, since the Payment has already settled --
          // it is logged for manual follow-up instead.
          // A Donation anonymised before it settled (ticket 36) has no address
          // left to send to, by design: skip rather than log it as an anomaly.
          // The `donation` above was loaded before the settlement transaction,
          // so an anonymisation that landed since (the Donor opened the
          // Receipt link in the meantime) is invisible to it: read the flag
          // again right before sending, so the mail never goes to an address
          // that has just been erased.
          // The re-read and the send share one try/catch: the settlement has
          // already committed, so neither may turn this webhook into a 500. If
          // the re-read itself fails we cannot tell whether the Donor was
          // anonymised meanwhile, so fail safe: log (ids only, no PII) and send
          // nothing rather than mail an address that may have been erased.
          try {
            const [freshDonation] = settled.receiptToken
              ? await db
                  .select({ anonymisedAt: donationTable.anonymisedAt })
                  .from(donationTable)
                  .where(eq(donationTable.id, donation!.id))
              : [];
            if (settled.receiptToken && !donation!.anonymisedAt && !freshDonation?.anonymisedAt) {
              const resolved = resolveReceiptRecipient({
                donor: donation!.user ? { name: donation!.user.name, email: readUserEmail(donation!.user) } : null,
                guestEmail: readDonationGuestEmail(donation!),
                guestName: donation!.guestName,
                collectingEntityName: campaign.partnerOrganisation?.name ?? null,
              });
              if (resolved.ok) {
                let mail = receiptEmail({
                  to: resolved.recipient.recipientEmail,
                  donorName: resolved.recipient.donorName,
                  campaignTitle: campaign.title,
                  collectingEntityName: resolved.recipient.collectingEntityName,
                  amount: payment.amount,
                  paidAt,
                  printUrl: publicUrl(`/receipt/${settled.receiptToken}`),
                  betaSandbox: receiptNeedsBetaNotice([payment]),
                  zakat: campaign.kind === 'ZAKAT',
                });

                // Akad Wakaf rides the same delivery as the Receipt (PRD:
                // "Akad Wakaf terkirim bersama Receipt") rather than a second
                // email with its own send failure to track.
                if (settled.akadWakafToken) {
                  mail = withAkadWakaf(mail, {
                    wakifName: resolved.recipient.donorName,
                    amount: payment.amount,
                    purpose: campaign.title,
                    nazhirName: resolved.recipient.collectingEntityName,
                    printUrl: publicUrl(`/akad-wakaf/${settled.akadWakafToken}`),
                  });
                }

                await sendReportingFailure(mail, {
                  mail: 'receipt',
                  donationId: donation!.id,
                  paymentId: payment.id,
                });
              } else {
                console.error(
                  `[webhooks/${providerParam}] settled payment ${payment.id} but could not send its Receipt: ${resolved.reason}`,
                );
              }
            }
          } catch (err) {
            console.error(
              `[webhooks/${providerParam}] settled payment ${payment.id} (donation ${donation!.id}) but the Receipt email was not sent: re-read of anonymisedAt or send failed`,
              err,
            );
          }
        }
      } else {
        console.error(
          `[webhooks/${providerParam}] event ${event.providerEventId} lost the settlement race for payment ${payment.id} -- another delivery settled it first`,
        );
      }
    } else {
      // failed / expired: mark the payment and the donation, post nothing --
      // no money moved. Donation.paymentStatus only ever has
      // pending/confirmed/failed, so both provider outcomes map onto
      // 'failed' -- a donor who never paid should see that the attempt
      // lapsed rather than a donation stuck reading "pending" forever.
      // Guarded by the same status-keyed UPDATE as the paid path, for
      // the same reason: two distinct events for one Payment must not both
      // apply.
      // Set only by the delivery that really ended the Donation's attempt, so
      // a duplicate or losing delivery never notifies (ticket 16).
      let donationLapsed = false;
      await db.transaction(async (tx) => {
        const updated = await tx
          .update(paymentTable)
          .set({
            status: event.status === 'expired' ? PaymentStatus.EXPIRED : PaymentStatus.FAILED,
            rawPayload: event.rawPayload,
          })
          .where(and(eq(paymentTable.id, payment.id), eq(paymentTable.status, PaymentStatus.PENDING)))
          .returning({ id: paymentTable.id });

        if (updated.length === 0) {
          await updateWebhookEvent(tx, webhookEventId, { processedAt: new Date(), outcome: WEBHOOK_OUTCOME.LOST_RACE });
          return;
        }

        if (isTripPayment) {
          await expireRegistrationHold(tx, { registrationId: payment.registration!.id });
        } else {
          // Only when nothing else keeps this Donation alive: a sibling retry
          // Payment that is PAID (settled late, ADR 0021) or still PENDING
          // means the Donation is, or may yet be, confirmed, and a sibling's
          // expiry must not flip it back to 'failed' (PAY-04). This Payment
          // already left PENDING above, so it does not count itself.
          const donationUpdate = await updateWithContactReturning(
            tx,
            'donation',
            and(
              eq(donationTable.id, payment.donation!.id),
              ne(donationTable.paymentStatus, 'confirmed'),
              notExists(
                tx
                  .select({ id: paymentTable.id })
                  .from(paymentTable)
                  .where(
                    and(
                      eq(paymentTable.donationId, donationTable.id),
                      inArray(paymentTable.status, [PaymentStatus.PAID, PaymentStatus.PENDING]),
                    ),
                  ),
              ),
            ),
            { paymentStatus: 'failed' },
            { id: donationTable.id },
          );
          donationLapsed = donationUpdate.length > 0;
        }

        await updateWebhookEvent(tx, webhookEventId, { processedAt: new Date() });
      });

      // After commit, never inside it: same rule as the other notifications
      // here -- a failed in-app notice must not fail a webhook whose status
      // change is already recorded. Registered Donors only.
      if (donationLapsed) {
        try {
          const donation = payment.donation!;
          await notifyPaymentLapsed({
            donorId: donation.donorId,
            campaignId: donation.campaign.id,
            campaignTitle: donation.campaign.title,
            amount: payment.amount,
            outcome: event.status === 'expired' ? 'expired' : 'failed',
          });
        } catch (notifyErr) {
          console.error(
            `[webhooks/${providerParam}] event ${event.providerEventId}: payment ${payment.id} lapsed but the in-app notification was not created: ${sanitizeError(notifyErr)}`,
          );
        }
      }
    }

    return NextResponse.json({ received: true }, { status: 200 });
  } catch (error) {
    const sanitized = sanitizeError(error);
    console.error(`Error processing payment webhook: ${sanitized}`);
    // Money may be at the provider with nothing booked. If the event was
    // recorded, the reconciliation queue shows it once it is stale; when the
    // database itself failed there is no row, and this report is the only trace.
    reportError(new Error(sanitized), {
      method: 'POST',
      routePath: '/api/webhooks/[provider]',
      tags: { event: 'payment_webhook_failed', provider: providerParam },
    });
    return NextResponse.json({ error: 'Gagal memproses webhook' }, { status: 500 });
  }
}
