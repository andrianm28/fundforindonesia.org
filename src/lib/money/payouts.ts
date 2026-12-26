import { and, asc, eq } from 'drizzle-orm';
import type { Database } from '@/db';
import type { DrizzleReader, DrizzleTransaction } from '@/db/reader';
import { transactionWithin } from '@/db/transaction-limits';
import {
  bankAccount as bankAccountTable,
  ledgerEntry,
  payout as payoutTable,
  payoutBalanceCheck as payoutBalanceCheckTable,
} from '@/db/schema';
import type { PayoutStatus } from '@/generated/prisma/client';
import { merchantEntityForPurpose } from '@/lib/payments/merchant';
import { campaignBalance, tripBalance, MAX_RUPIAH_AMOUNT, payoutInstructedLegs, payoutCompletedLegs, postTransaction, reverseEntriesLegs, type LedgerSubject } from './ledger';
import { currentSandboxStamp, requireNotSandboxInLiveMode, sandboxModeOf } from './sandbox-mode';
import { requireTripFundsFromCompletedBatches } from './trip-payout-funds';
import { assertNever } from '@/lib/assert-never';
import { assertExactlyOnePayoutSubject, InvalidPayoutSubjectError } from './payout-subject';
import { canonicalPaymentProviderName, UnknownPaymentProviderError } from '@/lib/payments/provider-names';
import { lockAndLoad, requireNotOwnerAsAdmin, requirePayoutAllowed, type SubjectState } from '@/lib/subject-guard';
import { NotAuthorizedError, fundraiserOnlyRefusal } from '@/lib/capacity';
import { requireNotTeamMemberLockedDrizzle } from '@/lib/organisation-member-guard';
import { exceedsPayoutBalance } from '@/lib/payout-balance-rule';
import { validateProofReference, validateProofNote, buildProofImage } from '@/lib/payout-proof';
import { campaignBlockingUsageReport } from '@/lib/usage-reports';
import { UsageReportRequiredError } from '@/lib/usage-report-errors';
import { emailPayoutStatus } from '@/lib/status-emails';
import { MAX_PAYOUT_DESCRIPTION_LENGTH, MAX_PAYOUT_NOTE_LENGTH } from '@/lib/payout-limits';
import { notifyPayoutRevision } from '@/lib/notifications';
import type { Mailer } from '@/lib/mail';
import {
  DemoCampaignError,
  BankAccountNotEligibleError,
  InsufficientBalanceError,
  SelfApprovalError,
  InvalidPayoutStatusError,
  PayoutNotFoundError,
  PayoutProofInvalidError,
  ProviderBalanceInsufficientError,
  ProviderBalanceNotRecordedError,
  ProviderBalanceAmountError,
  ProviderBalanceNotShortError,
  TwoPersonRuleError,
  UnknownPaymentProviderNameError,
  SandboxRowInLiveModeError,
  PayoutReasonInvalidError,
} from './errors';

/**
 * The merchant a Payout's ledger movements belong to (ADR 0027). A Payout moves
 * a Fundraiser's donated money out of the yayasan's Provider Balance, so it is
 * YAYASAN. A Trip Fee marked commercial would be BADAN_USAHA money and is not
 * paid out through this module; until that flag exists there is nothing to
 * derive it from, and the routing function says YAYASAN for a payout.
 */
const PAYOUT_MERCHANT = merchantEntityForPurpose({ kind: 'payout' });

/**
 * Payout: request, approve, release.
 *
 * Ported from the FFI repo's two-person disbursement control
 * (packages/db/src/schema/disbursement-requests.ts:40-47). Money leaves the
 * platform through exactly one door -- this file -- the same way the webhook
 * (task M5) is the only door it comes in through.
 *
 * This task does not implement a submit step, so DRAFT -- what requestPayout
 * creates -- is the only status a payout is ever in before approval. SUBMITTED
 * stays in the schema's enum for a future submit flow; nothing here produces
 * it, and approvePayout does not accept it.
 *
 * The three functions are the whole Payout lifecycle, and the two-person
 * rule is split across two of them: approvePayout refuses the requester,
 * completePayout refuses the approver. Neither does the other's job, and
 * neither contacts a payment provider.
 */

export {
  DemoCampaignError,
  BankAccountNotEligibleError,
  InsufficientBalanceError,
  SelfApprovalError,
  InvalidPayoutStatusError,
  PayoutNotFoundError,
  PayoutProofInvalidError,
  ProviderBalanceInsufficientError,
  ProviderBalanceNotRecordedError,
  ProviderBalanceAmountError,
  ProviderBalanceNotShortError,
  TwoPersonRuleError,
  UnknownPaymentProviderNameError,
  SandboxRowInLiveModeError,
  PayoutReasonInvalidError,
};
export { UsageReportRequiredError };

type Payout = typeof payoutTable.$inferSelect;
type PayoutBalanceCheck = typeof payoutBalanceCheckTable.$inferSelect;

/** Prisma's defaults for an interactive transaction, which every Payout command ran under. */
const TRANSACTION_LIMITS = { maxWaitMs: 2_000, timeoutMs: 5_000 };

function transaction<T>(db: Database, run: (tx: DrizzleTransaction) => Promise<T>): Promise<T> {
  return transactionWithin(db, TRANSACTION_LIMITS, run);
}

/** The Payout row by id, or undefined. */
async function findPayout(db: DrizzleReader, id: string): Promise<Payout | undefined> {
  const [row] = await db.select().from(payoutTable).where(eq(payoutTable.id, id));
  return row;
}

/** The Payout row by id, with its Bank Account's two columns the eligibility rule reads. */
async function findPayoutWithDestination(tx: DrizzleTransaction, id: string) {
  const [row] = await tx
    .select({
      payout: payoutTable,
      bankAccount: { ownerId: bankAccountTable.ownerId, verifiedAt: bankAccountTable.verifiedAt },
    })
    .from(payoutTable)
    .leftJoin(bankAccountTable, eq(bankAccountTable.id, payoutTable.bankAccountId))
    .where(eq(payoutTable.id, id));
  return row && { ...row.payout, bankAccount: row.bankAccount };
}

/** The Payout as a command left it, read after its transaction committed. */
async function committedPayout(db: Database, id: string): Promise<Payout> {
  const row = await findPayout(db, id);
  if (!row) throw new PayoutNotFoundError(id);
  return row;
}

/**
 * The status write every transition claims: it lands only while the row is
 * still in `from`, and answers whether it did.
 */
async function claimPayout(
  tx: DrizzleTransaction,
  payoutId: string,
  from: PayoutStatus,
  data: Partial<typeof payoutTable.$inferInsert>,
): Promise<boolean> {
  const claimed = await tx
    .update(payoutTable)
    .set(data)
    .where(and(eq(payoutTable.id, payoutId), eq(payoutTable.status, from)))
    .returning({ id: payoutTable.id });
  return claimed.length > 0;
}

/**
 * The subject a Payout's money is for, taken from its row and locked, in
 * the caller's transaction.
 *
 * Every operation on an already-created Payout -- approving it, completing
 * it -- has to learn the same three things in the same order, and the order
 * is the point:
 *
 *  1. the row carries exactly one of campaignId/volunteerTripId, so the
 *     money has a single thing it is for (payout-subject.ts guards what
 *     requestPayout wrote; this defends against a row written by anything
 *     else);
 *  2. the Campaign or VolunteerTrip row is locked, and only then read, so
 *     every check the caller makes of its state stays true until it commits
 *     (src/lib/subject-guard.ts is the only code in `src` that issues this
 *     lock, and it is the same lock Cancellation approval takes);
 *  3. the caller's own two judgements, which differ per operation -- who is
 *     acting, and therefore which rules apply to them -- are made on the
 *     state returned, never before it.
 *
 * Returns the subject itself as well as its locked state, because the
 * balance reads and the leg builders both need it and deriving it twice
 * would be the one thing that could drift. `state` is null when the subject
 * row does not exist; what that means belongs to the caller: the foreign
 * key keeps a Campaign alive behind a Payout, and a Trip's only status rule
 * (refused while Suspended) needs the row, so both guards are skipped on null
 * in practice.
 */
export async function lockPayoutSubject(
  tx: DrizzleTransaction,
  payout: Pick<Payout, 'campaignId' | 'volunteerTripId'>,
): Promise<{ subject: LedgerSubject; state: SubjectState | null }> {
  assertExactlyOnePayoutSubject({ campaignId: payout.campaignId, volunteerTripId: payout.volunteerTripId });

  const subject: LedgerSubject = payout.campaignId
    ? { type: 'campaign', campaignId: payout.campaignId }
    : { type: 'trip', tripId: payout.volunteerTripId! };

  return { subject, state: await lockAndLoad(tx, subject, new Date()) };
}

/**
 * Exhaustive over LedgerSubject: a subject kind added later is a compile
 * error here, and a shape that slips past the types at runtime is refused
 * rather than silently read as a Trip.
 */
async function subjectBalance(
  tx: DrizzleTransaction,
  subject: LedgerSubject,
  sandbox: boolean,
): Promise<number> {
  switch (subject.type) {
    case 'campaign':
      return campaignBalance(tx, subject.campaignId, sandbox);
    case 'trip':
      return tripBalance(tx, subject.tripId, sandbox);
    default:
      return assertNever(subject, new InvalidPayoutSubjectError());
  }
}

function payoutSubjectFk(subject: LedgerSubject): { campaignId: string | null; volunteerTripId: string | null } {
  switch (subject.type) {
    case 'campaign':
      return { campaignId: subject.campaignId, volunteerTripId: null };
    case 'trip':
      return { campaignId: null, volunteerTripId: subject.tripId };
    default:
      return assertNever(subject, new InvalidPayoutSubjectError());
  }
}

const MAX_SUPPORTING_NOTE_LENGTH = MAX_PAYOUT_NOTE_LENGTH;

/**
 * The additional note on a Payout request (PKS Pasal 4.5): trimmed, null when
 * blank or absent, refused past the column's length. Free text for the Admin
 * to read; nothing else in the money layer looks at it.
 */
function cleanSupportingNote(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '') return null;
  if (text.length > MAX_SUPPORTING_NOTE_LENGTH) {
    throw new PayoutReasonInvalidError(`Catatan maksimal ${MAX_SUPPORTING_NOTE_LENGTH} karakter.`);
  }
  return text;
}

/**
 * The owning Fundraiser or Campaign creator requests a payout. Creates a
 * DRAFT and posts nothing to the ledger -- a request is not yet a movement
 * of money, only a proposal to make one. This function takes a transaction
 * because its caller (the route) wraps it in a single one; nothing here does external I/O, so there is
 * no reason to split it the way approval is split below.
 *
 * Generalized over `subject: LedgerSubject` rather than forked into a
 * Trip-scoped sibling: the isDemo check only applies to `subject.type ===
 * 'campaign'` (VolunteerTrip has no isDemo field and no equivalent), and the
 * balance read/subject FK branch on subject.type everywhere else. Every
 * other check -- bank account ownership and verification, the balance cap --
 * applies identically to both subjects.
 *
 * Ownership of the subject itself (campaign.creatorId === requestedById, or
 * trip.fundraiserId === requestedById) is the caller's responsibility: the
 * route asks the Capacity judgement before ever reaching here. What
 * this function owns is the destination account: `bankAccount.ownerId` must
 * equal `requestedById` too.
 *
 * Nothing is reserved against the balance here -- two DRAFT requests can be
 * created for more than the subject has. That is deliberate: the balance is
 * only ever spent at approval, and approvePayout is what actually closes the
 * "satisfiable twice" gap, under a lock, at the moment money would really
 * move.
 */
export async function requestPayout(
  tx: DrizzleTransaction,
  params: {
    subject: LedgerSubject;
    requestedById: string;
    bankAccountId: string;
    amount: number;
    description: string;
    /** An additional note for the Admin reading the request (PKS Pasal 4.5). */
    note?: string | null;
  },
): Promise<Payout> {
  const { subject, requestedById, bankAccountId, amount, description } = params;
  const supportingNote = cleanSupportingNote(params.note);

  // A Payout is for a Campaign or a Volunteer Trip and nothing else. The type
  // says so already; this is the same refusal at runtime, before any lock or
  // balance read, so a Program-shaped subject (csr-and-hibah 07) can never
  // fall through to the Trip branch below and read some other account.
  const subjectType: string = subject.type;
  if (subjectType !== 'campaign' && subjectType !== 'trip') {
    throw new InvalidPayoutSubjectError();
  }

  // The subject is locked, then read, before anything else: its state is
  // what the checks below judge (src/lib/subject-guard.ts).
  const subjectState = await lockAndLoad(tx, subject, new Date());

  // A person on an organisation's team never requests a Payout (ticket E4;
  // owner decision 2026-10-04), and only the subject's own Fundraiser does.
  // Both are asked here, in the domain, so a route or screen that forgets
  // cannot let one through. The team check comes first: it names the reason.
  await requireNotTeamMemberLockedDrizzle(tx, requestedById);
  if (subjectState && subjectState.ownerId !== requestedById) {
    throw new NotAuthorizedError(fundraiserOnlyRefusal(subjectState.kind));
  }

  // Checked before the bank account and the balance -- a demo campaign has
  // no ledger balance either, so InsufficientBalanceError would already stop
  // this -- but that message reads as "the money isn't here yet", which
  // sends whoever sees it looking for a shortfall that does not exist. A
  // VolunteerTrip has no isDemo field and no equivalent concept, so for a
  // trip subject isDemo is always false.
  if (subjectState?.isDemo) {
    throw new DemoCampaignError();
  }

  // Only a Campaign that is effectively Active, Expired or Completed may pay
  // out (CONTEXT.md, Payout); a Trip is refused only while Suspended. Judged on the
  // state read under the lock, so a Suspension committed before this
  // transaction took it is seen. A missing subject (null) is left to the
  // checks below, as before: the route answers 404 before reaching here,
  // and Payout.campaignId's foreign key refuses a Payout for a Campaign
  // that does not exist.
  if (subjectState) requirePayoutAllowed(subjectState);

  // Usage Report gate (ticket 22; CONTEXT.md, Usage Report; PRD FFI-07):
  // Campaign-only, and asked under the same lock as everything else above --
  // campaignBlockingUsageReport issues no lock of its own, it reads under
  // this one. A Volunteer Trip's Payout (Trip Fee, ADR 0014) has no
  // equivalent requirement anywhere in the PRD or CONTEXT.md, so this is
  // never asked for a trip subject.
  if (subject.type === 'campaign') {
    const blocking = await campaignBlockingUsageReport(tx, subject.campaignId, currentSandboxStamp());
    if (blocking) {
      throw new UsageReportRequiredError(blocking.id);
    }
  }

  const [bankAccount] = await tx
    .select({ ownerId: bankAccountTable.ownerId, verifiedAt: bankAccountTable.verifiedAt })
    .from(bankAccountTable)
    .where(eq(bankAccountTable.id, bankAccountId));
  if (!bankAccount || bankAccount.ownerId !== requestedById || !bankAccount.verifiedAt) {
    throw new BankAccountNotEligibleError();
  }

  // Never against Campaign.collectedAmount or any denormalized figure: this
  // figure counts lifetime donations and knows nothing about escrow,
  // refunds, or money already instructed out. Paying against it is how the
  // same money leaves twice. campaignBalance/tripBalance both derive strictly
  // from the ledger, scoped to this subject's own account -- a Trip subject
  // can never read a Campaign's balance or vice versa, because each function
  // filters on its own FK column.
  // The balance of the mode this Payout is created in (ticket 94): while the
  // beta marker is on a Payout is a simulation against test money only, and
  // otherwise it is real against real money. The two pools never meet, so test
  // money cannot fund a real Payout nor real money a simulated one.
  const sandbox = currentSandboxStamp();
  const balance = await subjectBalance(tx, subject, sandbox);
  // The cap itself is one named rule, asked of the same module a screen asks
  // and the same module approvePayout asks below:
  // exceedsPayoutBalance (@/lib/payout-balance-rule.ts). The server stays the
  // holder of the decision -- this is where it is enforced, under the lock --
  // but the question is written down once, so the screen warning about it
  // cannot become a second opinion.
  if (exceedsPayoutBalance(amount, balance)) {
    throw new InsufficientBalanceError(amount, balance);
  }

  // Trip Fee only from COMPLETED Batches (ticket 49; CONTEXT.md, Payout): a
  // different question from the cap above -- the money is there but may still
  // be refunded. Asked under the same Trip lock; never for a Campaign.
  if (subject.type === 'trip') {
    await requireTripFundsFromCompletedBatches(tx, subject.tripId, amount, sandbox);
  }

  const subjectFk = payoutSubjectFk(subject);
  assertExactlyOnePayoutSubject(subjectFk);

  const now = new Date();
  const [created] = await tx
    .insert(payoutTable)
    .values({
      ...subjectFk,
      bankAccountId,
      amount,
      description,
      supportingNote,
      requestedById,
      status: 'DRAFT',
      sandbox,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  return created!;
}

/**
 * The one name the registry knows, or a refusal naming what was typed.
 *
 * `approvedProvider` is not a reconciliation datum -- nothing sums by it, and a
 * sweep's reconciliation reads the ledger, not this column -- so what has to be
 * true of it is narrow: one value per provider. It is read by a human at audit,
 * and two Admins approving against the same provider's dashboard wrote "Sumopod"
 * and "sumopod", which leaves a reader unable to tell a typo from a second
 * provider. So the name goes through the same registry the webhook route stamps
 * from (@/lib/payments/provider-names), which is also what refuses a name no
 * provider answers to, rather than storing text that names nothing.
 *
 * Its own wrapper rather than a shared one with the withdrawal path's, because
 * the two modules answer in their own error vocabulary: that path's code
 * (PROVIDER_WITHDRAWAL_INVALID) is already wired into its route, and this
 * module's code has to be wired into both of the approve routes.
 */
function canonicalProviderName(typed: string): string {
  try {
    return canonicalPaymentProviderName(typed);
  } catch (err) {
    if (err instanceof UnknownPaymentProviderError) {
      throw new UnknownPaymentProviderNameError(typed);
    }
    throw err;
  }
}

/**
 * ADMIN approves a DRAFT payout: posts the instructed legs and lands on
 * APPROVED. It does NOT contact the payment provider, and it never has.
 *
 * WHY NO PROVIDER CALL. Two reasons, and either alone is sufficient.
 *
 * First, the only provider before launch is Sumopod, which has no
 * disbursement API at all -- SumopodProvider.createPayout throws
 * SumopodNotSupportedError by design. An earlier version of this function
 * called provider.createPayout here, which meant that in production every
 * approval committed its ledger legs and then threw, stranding the payout
 * APPROVED with no providerRef and no way forward. CI never caught it
 * because no test approved a payout with the real adapter.
 *
 * Second, and this outlives Sumopod: the two-person rule says the money
 * moves on the SECOND admin's action, not the first. FFI-07 is explicit that
 * even once a provider with a disbursement API exists, "instruksi ke penyedia
 * baru dikirim setelah Admin kedua mengonfirmasinya". Instructing the
 * provider at approval time would put the transfer on the approving admin's
 * single keystroke, which is exactly the control this rule exists to prevent.
 * See ADR 0006.
 *
 * So approval is one transaction and stops there. The money stops being
 * withdrawable the moment the legs commit, which is what prevents the same
 * balance being paid out twice. A second, different admin then performs the
 * withdrawal by hand in the provider dashboard and marks the payout COMPLETED
 * with proof of transfer -- completePayout, below, which is the other half of
 * the two-person rule and takes the same subject row lock.
 *
 * WHY THE APPROVING ADMIN MUST ALSO HAND OVER THE PROVIDER'S REAL BALANCE
 * (prd-compliance 35; FFI-07 story 53). Everything else this function checks
 * asks whether the Campaign is owed the money; nothing above can ask whether the
 * provider is holding it. That gap is not academic: a ledger only knows what it
 * was told, so a Payout approved against a Campaign Balance the money never
 * reached passes every check here and then fails at the bank. Since no provider
 * this platform talks to exposes a balance API, the figure is a human reading a
 * dashboard, and the only two things the system can do about that are insist it
 * was written down and refuse an approval it says is not covered. It does not
 * claim to verify the reading, because nothing here can.
 */
export async function approvePayout(
  db: Database,
  params: {
    payoutId: string;
    approvedById: string;
    /**
     * Which Payment Provider's dashboard the reading below was taken from,
     * however the Admin typed it: resolved to the one name the registry knows
     * before it reaches the row, so this column holds one value per provider.
     */
    provider: string;
    /** What that dashboard showed, in rupiah, immediately before approving. */
    providerBalance: number;
    /** For tests; the Fundraiser's email goes through the configured Mailer otherwise. */
    mailer?: Mailer;
  },
): Promise<Payout> {
  const { payoutId, approvedById, providerBalance } = params;

  // Checked before the transaction opens, because the reading is a property of
  // the request and not of any row: no amount of reading the database can turn
  // a missing figure into a present one. Nothing below is reached, so nothing is
  // written, and the Payout keeps waiting in DRAFT for an Admin who has looked.
  //
  // WHY IT IS REQUIRED (FFI-07; ADR 0006). Every other check in this function
  // asks whether the CAMPAIGN is owed the money. None of them can ask whether
  // the PROVIDER is holding it, and the difference is the whole risk: a ledger
  // only knows what it was told, so a Payout approved against a Campaign Balance
  // the money never reached would sail through every check here and be paid
  // into a bank account that the transfer then fails against. No provider this
  // platform talks to exposes a balance API, so a human has to read the
  // dashboard and write the number down, and the only thing the system can do
  // about that is insist it happened.
  // A typeof check on the provider as well as the arithmetic on the figure:
  // this is a public seam that both routes call with whatever the body held, so
  // `params.provider.trim()` on a non-string would throw a TypeError that no
  // route can turn into a 422, and the caller would be told the server is
  // broken rather than that it forgot to read the dashboard.
  // The name that is there is then resolved through the registry, so the row
  // cannot collect two spellings of one provider and cannot collect a name that
  // resolves to no provider at all -- including a blank one, which resolves to
  // no provider either and needs no branch of its own to say so.
  //
  // THE READING, IN THREE ANSWERS RATHER THAN ONE. What is missing, what is
  // recorded but is not a figure of money, and what is recorded and is one are
  // three different situations and the Admin is told which: "belum dicatat" is
  // true only of the first, and answering it to the other two sends somebody to
  // a dashboard to write down a number they have already written.
  //  - nothing usable at all (absent, not a number, NaN): NOT RECORDED.
  //  - a number this column cannot hold or that is not whole rupiah above zero:
  //    AMOUNT INVALID, naming the ceiling. The ceiling is the column's, not a
  //    policy: Payout.approvedProviderBalance is an Int, and a figure above it is
  //    not a dashboard anyone read -- letting it through turned a bad field into
  //    a driver error the Admin saw as a 500 rather than as a reading to correct.
  //  - both fields there and usable: approved below, against the real Payout.
  // Both readings answer 422 and leave the Payout in DRAFT, for the same reason
  // a missing reading approves nothing: an approval has to be backed by a figure
  // that can be written down.
  if (typeof providerBalance !== 'number' || !Number.isFinite(providerBalance)) {
    throw new ProviderBalanceNotRecordedError();
  }
  if (
    !Number.isInteger(providerBalance) ||
    providerBalance <= 0 ||
    providerBalance > MAX_RUPIAH_AMOUNT
  ) {
    throw new ProviderBalanceAmountError(providerBalance);
  }

  const provider = canonicalProviderName(
    typeof params.provider === 'string' ? params.provider.trim() : '',
  );

  await transaction(db, async (tx) => {
    const payout = await findPayoutWithDestination(tx, payoutId);
    if (!payout) {
      throw new PayoutNotFoundError(payoutId);
    }

    // A beta Payout left over at go-live is rejected, never approved: the
    // sandbox balance check below would pass and the Admin's typed live
    // provider balance would cover it (PAY-01).
    requireNotSandboxInLiveMode(payout, 'Payout');

    // The entire two-person rule, checked before any write: a self-approval
    // attempt leaves the payout completely untouched, because it is an
    // error, not a decision this payout has been through.
    if (payout.requestedById === approvedById) {
      throw new SelfApprovalError('Payout');
    }

    if (payout.status !== 'DRAFT') {
      throw new InvalidPayoutStatusError(payout.status);
    }

    // Re-checked here, not trusted from request time. Nothing in this repo
    // writes a BankAccount after creation except (by hand, outside the app)
    // clearing verifiedAt when one turns out to be fraudulent -- exactly the
    // scenario this exists to catch, in the window between a requester's
    // request and an admin's approval. The window does not end here, which is
    // why completePayout repeats this same check before the money is recorded
    // as sent.
    const { bankAccount } = payout;
    if (!bankAccount || bankAccount.ownerId !== payout.requestedById || !bankAccount.verifiedAt) {
      throw new BankAccountNotEligibleError();
    }

    // Which subject this Payout actually belongs to -- exactly one of
    // campaignId/volunteerTripId is set (assertExactlyOnePayoutSubject
    // guards this at creation, in requestPayout above). This branch never
    // hardcodes 'campaign': it is what makes a Trip-linked Payout unable to
    // ever touch CAMPAIGN_BALANCE, and a Campaign-linked one unable to ever
    // touch TRIP_BALANCE, no matter how either was requested.
    //
    // The contended resource is the subject's withdrawable BALANCE, not
    // this payout row -- a second, different DRAFT payout against the same
    // subject is a different row entirely and would sail straight past a
    // lock on this one. Locking the Campaign or VolunteerTrip row is what
    // serialises two admins approving two different payouts against the
    // same balance at once. Without it: campaignBalance/tripBalance below
    // is a plain SELECT ... GROUP BY with no row to lock, these
    // transactions run at Postgres's default READ COMMITTED, and two
    // concurrent approvals of two DIFFERENT payouts on the same subject
    // would each read the same pre-spend balance, each pass the check
    // below, and both commit -- the balance would go negative with nothing
    // to stop it, since balances are derived by summing entries, never
    // stored.
    //
    // The checks above read only this Payout's own row. The subject itself
    // is read nowhere before this lock; lockPayoutSubject reads it under it.
    const { subject, state: subjectState } = await lockPayoutSubject(tx, payout);

    // Approval is always an Admin act, so it is refused to the Campaign's or
    // the Trip's own Fundraiser, whoever requested it (CONTEXT.md, Capacity).
    // Judged on the owner read under the lock, like approveRefund.
    if (subjectState) requireNotOwnerAsAdmin(subjectState, approvedById);

    // Re-judged here, not trusted from request time: a Suspension or
    // Cancellation committed between the request and this lock refuses the
    // approval, and the Payout stays DRAFT with nothing posted (CONTEXT.md,
    // Payout). A null state cannot happen for a Campaign, whose row
    // Payout.campaignId's foreign key keeps alive, and a Trip's status rule
    // (refused while Suspended) needs the row; either way a null state is
    // left to the checks below, as before.
    if (subjectState) requirePayoutAllowed(subjectState);

    // Balance can have moved since the request -- a refund, another payout
    // approved first -- and, now that this transaction holds the subject's
    // row lock, this read is guaranteed current for as long as the lock is
    // held.
    const balance = await subjectBalance(tx, subject, sandboxModeOf(payout));
    // The same named rule requestPayout asks above, asked again because the
    // balance it judged has moved: the cap is one comparison in
    // (@/lib/payout-balance-rule.ts), so this path cannot become a second,
    // stricter version of it without a test saying so
    // (src/__tests__/payout-balance-rule-callers.test.tsx). Nothing here is
    // stricter than requestPayout for any reason of its own -- the lock
    // changes WHEN the balance is read, not by how much may be taken of it.
    if (exceedsPayoutBalance(payout.amount, balance)) {
      throw new InsufficientBalanceError(payout.amount, balance);
    }

    // Re-judged at approval for the same reason as the status above: a Batch
    // can have been cancelled, or its Refunds paid, since the request (ticket
    // 49). Trip only.
    if (subject.type === 'trip') {
      await requireTripFundsFromCompletedBatches(tx, subject.tripId, payout.amount, sandboxModeOf(payout));
    }

    // And the other half, which no ledger read can supply: the money has to be
    // at the PROVIDER, not merely owed by the Campaign. A reading that says
    // otherwise leaves the Payout in DRAFT with nothing posted, and the Admin
    // either re-reads the dashboard or waits. Judged after every other check
    // above, so a caller refused for a different reason is told that reason
    // rather than being sent to a dashboard that was never the problem.
    if (payout.amount > providerBalance) {
      throw new ProviderBalanceInsufficientError(payout.amount, providerBalance, provider);
    }

    // Still guarded on status too, even with the campaign lock held: the
    // lock closes the cross-payout balance race above, this closes a second
    // approval of THIS SAME row racing in with a stale read of its own. The
    // loser claims no row and never reaches the ledger post below.
    //
    // Kept rather than left to the ledger (prd-compliance 28b), even though
    // the ledger now refuses a transactionId twice on its own: the index
    // would stop the second posting only by aborting this whole transaction
    // and reporting a duplicate, where the claim above reports what actually
    // happened -- another approval got there first -- and stops the loser
    // before it writes anything at all.
    const claimed = await claimPayout(tx, payoutId, 'DRAFT', {
      status: 'APPROVED',
      approvedById,
      approvedAt: new Date(),
      approvedProvider: provider,
      approvedProviderBalance: providerBalance,
    });
    if (!claimed) {
      // payout.status above is the pre-update read and is now stale -- some
      // other write got here first, but this function does not re-read to
      // find out what it left behind. The message says so rather than
      // repeating a status that may no longer be true.
      throw new InvalidPayoutStatusError('unknown (changed concurrently)', 'lost the approval race');
    }

    // Posted at approval, not at completion. Money promised to a bank must
    // stop being withdrawable immediately, or the same balance can be
    // approved for payout twice. transactionId is keyed on the payout id, and
    // the ledger's claim index
    // (LedgerEntry_transactionId_claim_key, prd-compliance 28b) makes that
    // key a one-shot: this post can never happen twice, on top of (not
    // instead of) the conditional claim above.
    await postTransaction(
      tx,
      payoutInstructedLegs({ subject, amount: payout.amount }),
      { payoutId: payout.id, sandbox: sandboxModeOf(payout), transactionId: `payout-instructed-${payout.id}`, provider, merchantEntity: PAYOUT_MERCHANT, actorId: approvedById },
    );
  });

  // After commit, never inside it: the approval stands whether or not the
  // Fundraiser's email goes out, and nothing here throws (ticket 68).
  await emailPayoutStatus(db, { payoutId, event: 'approved' }, params.mailer);

  return committedPayout(db, payoutId);
}

/**
 * ADMIN records "sudah dicek, kurang": a check of the provider's dashboard
 * that found it short of a DRAFT Payout's amount (ticket 30; ticket 02's
 * answer, second half; FFI-07). This is the explicit alternative FFI-07 asks
 * for next to a refused approval: instead of leaving no trace that anyone
 * looked, an Admin who checked and found the money genuinely not there yet
 * records that reading as a pending decision.
 *
 * IT NEVER TOUCHES THE PAYOUT ROW, AND NEVER CHANGES ITS STATUS. Owner
 * decision 2026-09-28: the pending decision lives as its own append-only
 * check history (PayoutBalanceCheck), one row per check, never edited or
 * deleted -- not a new Payout status, and not a write folded into
 * approvePayout's transaction. A refusal from approvePayout rolls its own
 * transaction back; this function's write is a record of a look, not part of
 * that refusal, so the two stay two separate calls even though an Admin
 * typically makes them back to back on the same dashboard reading.
 *
 * RESOLUTION IS NEVER WRITTEN HERE OR ANYWHERE. Owner decision: a Payout's
 * short-check history is "resolved" exactly when the Payout is later
 * approved with a sufficient balance -- derived from Payout.status alone
 * (DRAFT means still pending, anything else means resolved), never from a
 * column on this table. The rows themselves are never deleted or marked:
 * they stay as a trail once the Payout moves on.
 *
 * SAME RULE AS WHO MAY APPROVE (owner decision, Q2): the requester may never
 * record this about their own Payout (SelfApprovalError, the same code
 * approvePayout raises, with its own sentence for this action), and neither
 * may an Admin acting over a Campaign or Trip they themselves own
 * (requireNotOwnerAsAdmin) -- the same two judgements approvePayout makes,
 * asked in the same order, under the same subject lock, because this is the
 * same two-person rule applied one step earlier.
 *
 * ONLY A DRAFT PAYOUT, AND ONLY A READING THAT IS ACTUALLY SHORT. A Payout
 * that has moved on (APPROVED, COMPLETED, ...) has nothing pending left to
 * record (InvalidPayoutStatusError, the same refusal approvePayout raises
 * for the same reason). And a reading that already covers the Payout is not
 * a shortfall to record at all -- ProviderBalanceNotShortError sends the
 * Admin to approvePayout instead, so this path can never become a second,
 * looser way to approve a Payout without ever posting its ledger legs.
 */
export async function recordPayoutBalanceShort(
  db: Database,
  params: {
    payoutId: string;
    checkedById: string;
    /** Which Payment Provider's dashboard the reading below was taken from. */
    provider: string;
    /** What that dashboard showed, in rupiah -- validated exactly as approvePayout validates it. */
    providerBalance: number;
  },
): Promise<PayoutBalanceCheck> {
  const { payoutId, checkedById, providerBalance } = params;

  // Same three-way reading validation as approvePayout, checked before the
  // transaction opens: a missing or malformed reading cannot become a real
  // one by reading the database, and nothing below should be reached for it.
  if (typeof providerBalance !== 'number' || !Number.isFinite(providerBalance)) {
    throw new ProviderBalanceNotRecordedError();
  }
  if (
    !Number.isInteger(providerBalance) ||
    providerBalance <= 0 ||
    providerBalance > MAX_RUPIAH_AMOUNT
  ) {
    throw new ProviderBalanceAmountError(providerBalance);
  }

  const provider = canonicalProviderName(
    typeof params.provider === 'string' ? params.provider.trim() : '',
  );

  return transaction(db, async (tx) => {
    const payout = await findPayout(tx, payoutId);
    if (!payout) {
      throw new PayoutNotFoundError(payoutId);
    }

    // Only a Payout still waiting for its first Admin may collect a check:
    // once it has moved on there is no pending decision left to record.
    if (payout.status !== 'DRAFT') {
      throw new InvalidPayoutStatusError(payout.status);
    }

    // The two-person rule's first half, checked before any write, exactly as
    // approvePayout checks it: a self-check leaves the Payout and its check
    // history completely untouched, because it is an error, not a decision
    // this Payout has been through.
    if (payout.requestedById === checkedById) {
      throw new SelfApprovalError('Payout', 'balance_check');
    }

    // The subject is locked (not because this function spends its balance --
    // it never posts to the ledger -- but because "may this Admin act here
    // at all" is a Capacity judgement over the subject, and lockAndLoad is
    // the only code that reads it safely).
    const { state: subjectState } = await lockPayoutSubject(tx, payout);

    // The two-person rule's other half: never the Campaign's or Trip's own
    // Fundraiser acting as Admin over it, whoever requested this Payout.
    if (subjectState) requireNotOwnerAsAdmin(subjectState, checkedById);

    // The whole point of this record: the reading has to actually be short,
    // or there is nothing pending to write down -- the Admin should approve.
    if (providerBalance >= payout.amount) {
      throw new ProviderBalanceNotShortError(payout.amount, providerBalance);
    }

    const [check] = await tx
      .insert(payoutBalanceCheckTable)
      .values({ payoutId, checkedById, provider, recordedBalance: providerBalance, checkedAt: new Date() })
      .returning();
    return check!;
  });
}

/**
 * The SECOND Admin records that the money has actually moved: marks the
 * Payout COMPLETED with the proof of transfer attached, and posts the legs
 * that drain PAYOUT_CLEARING and credit the Provider Balance.
 *
 * This is the second half of the two-person rule, and it is enforced here
 * rather than advised in a UI (CONTEXT.md, Payout; ADR 0006; PRD FFI-07).
 * Three separate people must not be able to do this between them:
 *
 *  - the approver, who refused their own completion below. Without the
 *    check, "two people touched this payout" would be satisfiable by one
 *    person touching it twice, and no audit of the row afterwards could
 *    tell the difference -- which is why completedById is recorded, the
 *    same reason approvedById is;
 *  - the Campaign's or Trip's own Fundraiser, refused through
 *    requireNotOwnerAsAdmin on the owner read under the lock. The Fundraiser
 *    is the requester, so they are not the approver on the ordinary path --
 *    meaning "completer is not the approver" alone would let the person who
 *    asked for the money also record having sent it, and CONTEXT.md's Admin
 *    is explicit that they may not act as an Admin over their own subject;
 *  - anyone at all, when the Campaign's status has stopped allowing a
 *    Payout: requirePayoutAllowed, under the same lock as everything else.
 *    A Suspension that lands after approval still holds the Payout, because
 *    the money has been committed to the balance but not yet sent anywhere,
 *    and a Suspended Campaign's money is meant to stay put.
 *
 * AND WHOSE DESTINATION IS STILL ELIGIBLE. The three above are about people.
 * This one is about the account the money is sent to, and it is the same
 * judgement approvePayout makes, re-read here because approval is not the
 * step the money leaves on: BankAccountNotEligibleError unless the Payout's
 * own Bank Account is still the requester's and still carries a verifiedAt.
 * Approval only makes the balance stop being withdrawable, so a verification
 * cleared in the window between the two would otherwise let this function
 * record a transfer to an account nobody may pay. Judged on the Payout's own
 * row, like every other check above and before the lock, because it needs
 * nothing from the subject.
 *
 * WHY THE SAME ROW LOCK AS CANCELLATION. Cancellation approval refuses
 * while no Payout on the Campaign is COMPLETED, and it checks that under
 * the Campaign row lock (src/lib/campaign-lifecycle.ts). Two writers
 * holding no common lock can interleave: cancellation checks (none
 * COMPLETED), completion commits, cancellation writes CANCELLED. The
 * Campaign would then be Cancelled after money had already left it, which
 * is the exact thing the Cancellation rule forbids. Both sides therefore
 * take the lock through the subject guard, the only code in `src` that
 * issues it, and the checks above stay true until each commits.
 *
 * WHY NO PROVIDER CALL, same as approval. The transfer is made by hand in
 * the provider's dashboard, straight to the Fundraiser's verified Bank
 * Account; there is no provider with a disbursement API before launch, and
 * the two-person rule means the money moves on the second Admin's own
 * action rather than a keystroke of the first's (ADR 0006). This function
 * only records what that Admin did.
 *
 * APPROVED ONLY. PROCESSING is a status nothing in this repo writes, so a
 * row in it has no guarantee its instructed legs were posted by this
 * codebase at all, and completing it would post the second half of a
 * movement whose first half cannot be shown to exist. Whoever introduces
 * PROCESSING (a provider webhook, FFI-18) widens this check with it.
 *
 * Generalized over `subject` for the same reason requestPayout and
 * approvePayout are: one money path, two subjects, and the only difference
 * is which row the guard locks.
 */
export async function completePayout(
  db: Database,
  params: {
    payoutId: string;
    completedById: string;
    /**
     * Evidence of the transfer: a transaction reference and a free-text
     * note, ticket 13's answer to what "bukti transfer" means --
     * `cleanProofReference`-style, the same shape a Manual Contribution's
     * evidence has. Validated here by the exact functions
     * AdminPayoutActionForm asks before it ever lets an Admin submit
     * (@/lib/payout-proof), so the form's warning and this refusal can never
     * disagree about what a valid proof looks like. Joined into the one
     * string `Payout.proofImage` stores -- the column keeps its shape; only
     * what fills it changed.
     */
    proofReference: string;
    proofNote: string;
    /** For tests; the Fundraiser's email goes through the configured Mailer otherwise. */
    mailer?: Mailer;
  },
): Promise<Payout> {
  const { payoutId, completedById, proofReference, proofNote } = params;

  // Checked before the transaction opens, because it is a property of the
  // request and not of any row: a blank or over-length field can never
  // become a good one by reading the database. Nothing below is reached, so
  // nothing is written, and the payout keeps waiting in APPROVED for a
  // second Admin who attaches proper evidence. Each field is judged by its
  // own function, so a bad reference is never reported as a bad note.
  const referenceError = validateProofReference(
    typeof proofReference === 'string' ? proofReference : '',
  );
  if (referenceError) {
    throw new PayoutProofInvalidError(referenceError);
  }
  const noteError = validateProofNote(typeof proofNote === 'string' ? proofNote : '');
  if (noteError) {
    throw new PayoutProofInvalidError(noteError);
  }
  const proofImage = buildProofImage(proofReference, proofNote);

  await transaction(db, async (tx) => {
    const payout = await findPayoutWithDestination(tx, payoutId);
    if (!payout) {
      throw new PayoutNotFoundError(payoutId);
    }

    // Same guard as approvePayout: no real transfer is recorded for beta data.
    requireNotSandboxInLiveMode(payout, 'Payout');

    // Only the Payout's own row is read before the lock, and every check
    // below needs nothing from the subject: status, approver, amount and the
    // destination account all live on this row. The subject itself is read
    // nowhere before lockPayoutSubject, the same rule approvePayout follows.
    if (payout.status !== 'APPROVED') {
      throw new InvalidPayoutStatusError(payout.status);
    }

    // The whole two-person rule, before any write: a self-completion leaves
    // the Payout exactly as it was, because it is a refusal and not a
    // decision this Payout has been through. An APPROVED Payout with no
    // recorded approver fails the same check: there is no second person to
    // be different from, and a row that cannot show two people is not a row
    // the two-person rule is satisfied by.
    if (!payout.approvedById || payout.approvedById === completedById) {
      throw new TwoPersonRuleError();
    }

    // Re-checked here for the same reason approvePayout re-checks it, and
    // with the same three gaps in one condition, so the two gates cannot
    // disagree about what an eligible destination is: this Payout's own row
    // still has to name an account the requester owns and that carries a
    // verifiedAt. The window approval closes is not the end of the road --
    // nothing has been sent until the Admin records it here -- so a
    // verification cleared (by hand, outside the app) for an account that
    // turns out fraudulent, or an account that has changed owner, must stop
    // this too, on the Payout's own row and before any lock, exactly as at
    // approval. The money stays in PAYOUT_CLEARING either way, awaiting a
    // destination that is still eligible.
    const { bankAccount } = payout;
    if (!bankAccount || bankAccount.ownerId !== payout.requestedById || !bankAccount.verifiedAt) {
      throw new BankAccountNotEligibleError();
    }

    // Same guard, same order, as approvePayout: the subject this Payout is
    // for, locked before it is read.
    const { state: subjectState } = await lockPayoutSubject(tx, payout);

    // Never the Fundraiser of this Campaign or Trip, whoever approved it.
    if (subjectState) requireNotOwnerAsAdmin(subjectState, completedById);

    // A Suspension or Cancellation committed after approval still holds the
    // Payout (CONTEXT.md, Payout). Judged on the state read under the lock,
    // so a Suspension that committed first is seen. A null state cannot
    // happen for a Campaign, whose row Payout.campaignId's foreign key
    // keeps alive, and a Trip's status rule (refused while Suspended) needs
    // the row; either way a null state is left to the checks below, as before.
    if (subjectState) requirePayoutAllowed(subjectState);

    // Ticket 49: deliberately NO Trip Fee ceiling check here. The Payout's debit
    // was posted at approval, where the ceiling was judged; the money is already
    // out of TRIP_BALANCE, so a check now could only block recording the
    // transfer proof for money that has left.

    // Predicated on the status, exactly as approvePayout is: the lock above
    // serialises operations on the Campaign's money, not two admins racing
    // for this one row, and this is what makes the loser of that race see
    // count 0 instead of a second COMPLETED and a second set of legs.
    const claimed = await claimPayout(tx, payoutId, 'APPROVED', {
      status: 'COMPLETED',
      completedById,
      completedAt: new Date(),
      proofImage: proofImage.trim(),
    });
    if (!claimed) {
      // payout.status above is the pre-update read and is now stale; some
      // other write got here first. The message says so rather than
      // repeating a status that may no longer be true.
      throw new InvalidPayoutStatusError('unknown (changed concurrently)', 'lost the completion race');
    }

    // Posted at completion, in the same transaction as the status write:
    // a COMPLETED Payout with the money still in PAYOUT_CLEARING would say
    // the transfer happened while the books still had it in flight, and
    // PAYOUT_CLEARING would never drain. transactionId is keyed on the
    // payout id, so this post is idempotent on top of (not instead of) the
    // conditional claim above.
    //
    // The provider is the one the approving Admin read the balance from
    // (approvePayout stamps it on the row), so this credit to GATEWAY_CLEARING
    // lands in that provider's pot. A Payout approved before approvedProvider
    // existed has none, and is posted unnamed on purpose: providerBalances
    // keeps such history in its own bucket rather than guessing a provider.
    await postTransaction(
      tx,
      payoutCompletedLegs({ amount: payout.amount }),
      {
        payoutId: payout.id,
        sandbox: sandboxModeOf(payout),
        transactionId: `payout-completed-${payout.id}`,
        provider: payout.approvedProvider ?? undefined,
        merchantEntity: PAYOUT_MERCHANT,
        actorId: completedById,
      },
    );
  });

  // After commit, like approval: the transfer is recorded whether or not the
  // email arrives (ticket 68).
  await emailPayoutStatus(
    db,
    { payoutId, event: 'completed', proofReference: proofReference.trim() },
    params.mailer,
  );

  return committedPayout(db, payoutId);
}

const MAX_RESOLUTION_REASON_LENGTH = 500;

function cleanResolutionReason(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '') throw new PayoutReasonInvalidError('Alasan wajib diisi.');
  if (text.length > MAX_RESOLUTION_REASON_LENGTH) {
    throw new PayoutReasonInvalidError(`Alasan maksimal ${MAX_RESOLUTION_REASON_LENGTH} karakter.`);
  }
  return text;
}

/**
 * The way out for a Payout that will not be paid (PAY-02), through one door
 * like the rest of the lifecycle.
 *
 * Reject (DRAFT -> REJECTED) posts nothing: a DRAFT moved no money. Fail
 * (APPROVED -> FAILED) is for the transfer the bank refused or that was never
 * made: approval already debited the balance into PAYOUT_CLEARING
 * (payoutInstructedLegs), so the exact mirror of that journal is posted, read
 * off the posted entries (reverseEntriesLegs), not recomputed, under the same
 * subject lock and keyed `payout-failed-<id>` so a repeat is a no-op. Never an
 * edit of the original rows. The reason goes in `rejectionReason`, the one
 * column a Payout has for it (no schema change).
 *
 * Both are open to a sandbox row after go-live: that is how a leftover is
 * closed (approve and complete are refused for it, requireNotSandboxInLiveMode).
 * Fail has exactly one two-person edge (owner, 2026-10-29): the Admin who
 * approved the Payout may not be the one who marks it failed. (An APPROVED
 * Payout has no completer yet, so the approver is the only Admin on record.) Neither is
 * otherwise a two-person act: nothing leaves the platform, and the balance
 * only ever returns to the Campaign or Trip it came from. They are Admin acts,
 * refused to that subject's own Fundraiser.
 */
async function resolvePayout(
  db: Database,
  params: { payoutId: string; actorId: string; reason: string; action: 'reject' | 'fail' },
): Promise<Payout> {
  const { payoutId, actorId, action } = params;
  const reason = cleanResolutionReason(params.reason);
  // A Payout sent back for revision may still be rejected: the Fundraiser may
  // never answer, and the request needs a way out (pks-pemenuhan/12).
  const allowedFrom: PayoutStatus[] = action === 'reject' ? ['DRAFT', 'REVISION_REQUESTED'] : ['APPROVED'];

  await transaction(db, async (tx) => {
    const payout = await findPayout(tx, payoutId);
    if (!payout) {
      throw new PayoutNotFoundError(payoutId);
    }

    const { state: subjectState } = await lockPayoutSubject(tx, payout);
    if (subjectState) requireNotOwnerAsAdmin(subjectState, actorId);

    if (!allowedFrom.includes(payout.status)) {
      throw new InvalidPayoutStatusError(payout.status);
    }

    // Owner decision 2026-10-29: marking a Payout failed is done by a
    // different Admin than the one who approved it. Same code and status as
    // completePayout's refusal of the approver (TWO_PERSON_RULE, 403). Before
    // any write.
    if (action === 'fail' && payout.approvedById === actorId) {
      throw new TwoPersonRuleError('Payout failure');
    }

    // Read before the claim, so a Payout with no instruction journal stays
    // APPROVED and nothing is written: never guess the legs to mirror.
    const instructedId = `payout-instructed-${payoutId}`;
    const entries =
      action === 'fail'
        ? await tx
            .select({
              account: ledgerEntry.account,
              direction: ledgerEntry.direction,
              amount: ledgerEntry.amount,
              campaignId: ledgerEntry.campaignId,
              volunteerTripId: ledgerEntry.volunteerTripId,
            })
            .from(ledgerEntry)
            .where(and(eq(ledgerEntry.payoutId, payoutId), eq(ledgerEntry.transactionId, instructedId)))
            .orderBy(asc(ledgerEntry.legIndex))
        : [];
    if (action === 'fail' && entries.length === 0) {
      throw new InvalidPayoutStatusError(payout.status, 'its instruction journal is missing');
    }

    const claimed = await claimPayout(tx, payoutId, payout.status, {
      status: action === 'reject' ? 'REJECTED' : 'FAILED',
      rejectionReason: reason,
    });
    if (!claimed) {
      throw new InvalidPayoutStatusError('unknown (changed concurrently)', `lost the ${action} race`);
    }

    if (action === 'fail') {
      await postTransaction(tx, reverseEntriesLegs(entries), {
        payoutId,
        sandbox: sandboxModeOf(payout),
        transactionId: `payout-failed-${payoutId}`,
        provider: payout.approvedProvider ?? undefined,
        merchantEntity: PAYOUT_MERCHANT,
        actorId,
      });
    }
  });

  return committedPayout(db, payoutId);
}

/** An Admin rejects a DRAFT Payout, with a reason. Posts nothing. */
export function rejectPayout(
  db: Database,
  params: { payoutId: string; rejectedById: string; reason: string },
): Promise<Payout> {
  return resolvePayout(db, { payoutId: params.payoutId, actorId: params.rejectedById, reason: params.reason, action: 'reject' });
}

/**
 * An Admin marks an APPROVED Payout failed because the transfer was refused
 * or never made, and the instructed money returns to the subject's balance.
 */
export function failPayout(
  db: Database,
  params: { payoutId: string; failedById: string; reason: string },
): Promise<Payout> {
  return resolvePayout(db, { payoutId: params.payoutId, actorId: params.failedById, reason: params.reason, action: 'fail' });
}

/**
 * An Admin sends a DRAFT Payout back to its Fundraiser with a reason (PKS
 * Pasal 4.5): DRAFT -> REVISION_REQUESTED. Money does not move: no ledger row
 * is posted here, and approvePayout accepts DRAFT only, so a Payout in
 * revision cannot be approved until the Fundraiser resubmits it.
 *
 * Same door as reject: the subject is locked and read, the Fundraiser of that
 * subject is refused as Admin, and the claim is conditional on the status it
 * read, so a Payout approved a moment ago is not dragged back. The in-app
 * notification and the email go after commit and cannot undo it; a failed
 * email lands in the failed-notification queue like the other transactional
 * mails (sendReportingFailure).
 */
export async function requestPayoutRevision(
  db: Database,
  params: { payoutId: string; requestedById: string; reason: string; mailer?: Mailer },
): Promise<Payout> {
  const { payoutId, requestedById } = params;
  const reason = cleanResolutionReason(params.reason);

  const notice = await transaction(db, async (tx) => {
    const payout = await findPayout(tx, payoutId);
    if (!payout) {
      throw new PayoutNotFoundError(payoutId);
    }

    const { state: subjectState } = await lockPayoutSubject(tx, payout);
    if (subjectState) requireNotOwnerAsAdmin(subjectState, requestedById);

    if (payout.status !== 'DRAFT') {
      throw new InvalidPayoutStatusError(payout.status);
    }

    const claimed = await claimPayout(tx, payoutId, 'DRAFT', {
      status: 'REVISION_REQUESTED',
      revisionReason: reason,
      revisionRequestedById: requestedById,
      revisionRequestedAt: new Date(),
    });
    if (!claimed) {
      throw new InvalidPayoutStatusError('unknown (changed concurrently)', 'lost the revision race');
    }

    return { fundraiserId: payout.requestedById };
  });

  // After commit, never inside it: the Payout is in revision whether or not
  // the Fundraiser's inbox or email is reached, and nothing below throws.
  try {
    await notifyPayoutRevision(db, { payoutId, userId: notice.fundraiserId, reason });
  } catch (err) {
    console.error(
      JSON.stringify({ event: 'notification_failed', notification: 'payout_revision', payoutId, error: err instanceof Error ? err.name : 'unknown error' }),
    );
  }
  await emailPayoutStatus(db, { payoutId, event: 'revision_requested', reason }, params.mailer);

  return committedPayout(db, payoutId);
}

/**
 * The Fundraiser answers a revision request (PKS Pasal 4.5):
 * REVISION_REQUESTED -> DRAFT, back in the Admin's queue. They may replace the
 * note and the description (supporting papers are uploaded as Documents
 * meanwhile); the amount and the destination account are not editable here,
 * because changing them changes what the balance check and the bank check
 * already judged -- that is a new request, after the old one is rejected.
 *
 * Only the subject's own Fundraiser, judged on the state read under the lock
 * like requestPayout; and the subject must still be able to pay out (a
 * Campaign Suspended in the meantime cannot put a Payout back in the queue).
 * Posts nothing.
 */
export async function resubmitPayout(
  db: Database,
  params: { payoutId: string; requestedById: string; note?: string | null; description?: string | null },
): Promise<Payout> {
  const { payoutId, requestedById } = params;
  const note = params.note === undefined || params.note === null ? undefined : cleanSupportingNote(params.note);
  const description = typeof params.description === 'string' ? params.description.trim() : '';
  if (description.length > MAX_PAYOUT_DESCRIPTION_LENGTH) {
    throw new PayoutReasonInvalidError(`Keterangan maksimal ${MAX_PAYOUT_DESCRIPTION_LENGTH} karakter.`);
  }

  await transaction(db, async (tx) => {
    const payout = await findPayout(tx, payoutId);
    if (!payout) {
      throw new PayoutNotFoundError(payoutId);
    }

    // Not the requester: the same answer as a Payout that is not there, so a
    // stranger cannot tell which ids exist. requestedById never changes, so it
    // needs no lock to be judged.
    if (payout.requestedById !== requestedById) {
      throw new PayoutNotFoundError(payoutId);
    }

    const { state: subjectState } = await lockPayoutSubject(tx, payout);
    // The requester, but no longer the subject's Fundraiser (judged on the
    // owner read under the lock): the same "missing" answer.
    if (subjectState && subjectState.ownerId !== requestedById) {
      throw new PayoutNotFoundError(payoutId);
    }
    await requireNotTeamMemberLockedDrizzle(tx, requestedById);
    if (subjectState) requirePayoutAllowed(subjectState);

    if (payout.status !== 'REVISION_REQUESTED') {
      throw new InvalidPayoutStatusError(payout.status);
    }

    const claimed = await claimPayout(tx, payoutId, 'REVISION_REQUESTED', {
      status: 'DRAFT',
      ...(note !== undefined ? { supportingNote: note } : {}),
      ...(description !== '' ? { description } : {}),
    });
    if (!claimed) {
      throw new InvalidPayoutStatusError('unknown (changed concurrently)', 'lost the resubmission race');
    }
  });

  return committedPayout(db, payoutId);
}
