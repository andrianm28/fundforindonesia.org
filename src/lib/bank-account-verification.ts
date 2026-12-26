import { and, asc, count, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { Database } from "@/db";
import { insertWithContact, updateWithContactReturning } from "@/db/contact-writes";
import { isUniqueViolation } from "@/db/errors";
import {
  bankAccount,
  bankAccountRevocation,
  bankAccountVerificationRequest,
  notification,
  user,
} from "@/db/schema";
import { requireNotTeamMemberLockedDrizzle } from "./organisation-member-guard";
import {
  BankAccountAlreadyVerifiedError,
  BankAccountDecisionInvalidError,
  BankAccountNotDeletableError,
  BankAccountNotFoundError,
  BankAccountNotReinstatableError,
  BankAccountNotRevocableError,
  BankAccountVerificationAlreadyPendingError,
  BankAccountVerificationNotPendingError,
  BankAccountVerificationRequestNotFoundError,
  InvalidBankAccountError,
  OwnBankAccountVerificationError,
  ReinstaterWasRevokerError,
  RevokerWasApproverError,
} from "./bank-account-verification-errors";

/**
 * A person creates their own Bank Account, submits it to a Verifier, and may
 * withdraw or delete it; a Verifier decides a submission (ticket 16; ADR
 * 0018). Ownership is checked here, in every command, not only by the
 * route that calls it -- decision 5 is a rule about the row, and a rule that
 * lives only in a route or a React component is not a rule.
 *
 * `verifiedAt` on BankAccount is written only by `decideBankAccountVerification`
 * approving, through a conditional update that throws when it matched no row
 * (the same guard `closeRequest` in ./campaign-lifecycle.ts uses), and never
 * by submitting, withdrawing, or the seed. There is deliberately no `FOR
 * UPDATE` on BankAccount and no LedgerSubject entry for it: a bank account is
 * not a ledger subject, and the property test that pins row locks
 * (src/__tests__/properties/subject-lock-single-owner.test.ts) only covers
 * Campaign, VolunteerTrip, Batch and Registration.
 *
 * No uniqueness is promised on the account number and none is invented here
 * (see BankAccount's own schema comment): two accounts may share a number,
 * and the compensation is that a Payout is checked against the account
 * verified before it is approved (payouts.ts), unchanged by this module.
 *
 * Notification is in-app only, on submit and on decision. No email:
 * `decideVerificationRequest` (campaign-lifecycle.ts) emails through a
 * template built around `/campaign/[slug]`, and there is no bank-account
 * template. Inventing one is not this ticket's work, so this is a stated
 * choice, not an oversight.
 */

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Reader = Pick<Database, "select">;

export type BankAccount = typeof bankAccount.$inferSelect;
export type BankAccountVerificationRequest = typeof bankAccountVerificationRequest.$inferSelect;
export type BankAccountRevocation = typeof bankAccountRevocation.$inferSelect;

const MAX_TEXT_LENGTH = 200;

function cleanText(raw: unknown, label: string, field: string, max = MAX_TEXT_LENGTH): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "") throw new InvalidBankAccountError(`${label} wajib diisi.`, field);
  if (text.length > max) throw new InvalidBankAccountError(`${label} maksimal ${max} karakter.`, field);
  return text;
}

/** A required decision field (decision 2): 422, fixable by filling the form in, unlike a malformed create input. */
function cleanDecisionText(raw: unknown, label: string, field: string, max = MAX_TEXT_LENGTH): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "") throw new BankAccountDecisionInvalidError(`${label} wajib diisi.`, field);
  if (text.length > max) throw new BankAccountDecisionInvalidError(`${label} maksimal ${max} karakter.`, field);
  return text;
}

/** `note` on an approval: optional, trimmed to null when blank. */
function optionalNote(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "") return null;
  if (text.length > 1000) {
    throw new InvalidBankAccountError("Catatan maksimal 1000 karakter.", "note");
  }
  return text;
}

/** The columns the commands decide on; the account number is never read here. */
async function loadBankAccount(tx: Tx, accountId: string) {
  const [account] = await tx
    .select({
      id: bankAccount.id,
      ownerId: bankAccount.ownerId,
      bankCode: bankAccount.bankCode,
      verifiedAt: bankAccount.verifiedAt,
    })
    .from(bankAccount)
    .where(eq(bankAccount.id, accountId));
  return account;
}

async function pendingRequestOf(tx: Tx, bankAccountId: string) {
  const [pending] = await tx
    .select()
    .from(bankAccountVerificationRequest)
    .where(
      and(
        eq(bankAccountVerificationRequest.bankAccountId, bankAccountId),
        eq(bankAccountVerificationRequest.outcome, "PENDING"),
      ),
    )
    .limit(1);
  return pending;
}

/** Writes the outcome of a request only while it is still PENDING; false when it no longer is. */
async function closePendingRequest(
  tx: Tx,
  requestId: string,
  data: Partial<typeof bankAccountVerificationRequest.$inferInsert>,
): Promise<boolean> {
  const closed = await tx
    .update(bankAccountVerificationRequest)
    .set(data)
    .where(
      and(eq(bankAccountVerificationRequest.id, requestId), eq(bankAccountVerificationRequest.outcome, "PENDING")),
    )
    .returning({ id: bankAccountVerificationRequest.id });
  return closed.length > 0;
}

/** An in-app notification about the account, to its owner. */
async function notifyOwner(tx: Tx, userId: string, title: string, message: string): Promise<void> {
  await tx.insert(notification).values({
    type: "bank_account_verification",
    userId,
    title,
    message,
    link: "/akun/rekening",
    createdAt: new Date(),
  });
}

/**
 * The owner's own account, or the 404 that also covers "not yours": a route
 * never tells a caller whose account an id belongs to.
 */
async function loadOwnedBankAccount(tx: Tx, accountId: string, ownerId: string) {
  const account = await loadBankAccount(tx, accountId);
  if (!account || account.ownerId !== ownerId) throw new BankAccountNotFoundError();
  return account;
}

// ==================== Owner's commands ====================

/**
 * A signed-in person adds their own Bank Account, born unverified (ADR
 * 0018). Any signed-in user may do this: `Assignment` holds only VERIFIER and
 * ADMIN, so ownership is the rule, not an assignment (ticket 16). The number
 * is sealed (./contact-fields.ts, ADR 0012) and never returned or logged in
 * plaintext. A person on a Partner Organisation's team may not (ticket E4,
 * `requireNotTeamMemberLockedDrizzle`); the owner commands below ask the same.
 */
export async function createBankAccount(
  db: Database,
  params: { ownerId: string; bankCode: unknown; accountName: unknown; accountNumber: unknown }
): Promise<BankAccount> {
  const bankCode = cleanText(params.bankCode, "Kode bank", "bankCode", 50);
  const accountName = cleanText(params.accountName, "Nama pemilik rekening", "accountName");
  const accountNumber = cleanText(params.accountNumber, "Nomor rekening", "accountNumber", 64);
  return db.transaction(async (tx) => {
    await requireNotTeamMemberLockedDrizzle(tx, params.ownerId);
    return insertWithContact(tx, "bankAccount", {
      ownerId: params.ownerId,
      bankCode,
      accountName,
      accountNumber,
      createdAt: new Date(),
    });
  });
}

/**
 * Submits the account for a Verifier to check (flow step 2). Refused when it
 * already has a `verifiedAt` (decision 1's "checked once") or an existing
 * PENDING request; a REJECTED or WITHDRAWN account may be submitted again,
 * which opens a new row and keeps the old one, the same history rule a
 * resubmitted Campaign follows.
 */
export async function submitBankAccountVerification(
  db: Database,
  params: { accountId: string; ownerId: string; now?: Date }
): Promise<BankAccountVerificationRequest> {
  const now = params.now ?? new Date();
  return db.transaction(async (tx) => {
    await requireNotTeamMemberLockedDrizzle(tx, params.ownerId);
    const account = await loadOwnedBankAccount(tx, params.accountId, params.ownerId);
    if (account.verifiedAt !== null) throw new BankAccountAlreadyVerifiedError();
    if (await pendingRequestOf(tx, account.id)) throw new BankAccountVerificationAlreadyPendingError();
    // The read above is the friendly refusal; the partial unique index
    // "BankAccountVerificationRequest_bankAccountId_pending_key" is the rule.
    // Two submissions racing past the check both reach this insert, and the
    // index keeps the first: the loser's unique violation is the same refusal.
    const [request] = await tx
      .insert(bankAccountVerificationRequest)
      .values({ bankAccountId: account.id, submittedById: params.ownerId, submittedAt: now })
      .returning()
      .catch((error: unknown) => {
        if (isUniqueViolation(error)) throw new BankAccountVerificationAlreadyPendingError();
        throw error;
      });
    // The owner's own confirmation that their submission went through, the
    // same shape as the withdraw confirmation a Fundraiser gets for their own
    // action on a Campaign (campaign-lifecycle.ts): there is no per-Verifier
    // recipient to notify, since a Verifier reads the queue directly.
    await notifyOwner(
      tx,
      params.ownerId,
      "Rekening Diajukan untuk Verifikasi",
      `Rekening ${account.bankCode} Anda telah diajukan untuk diverifikasi.`,
    );
    return request!;
  });
}

/**
 * Withdraws the account's own PENDING request, if it has one (flow step 2).
 * Throws `BankAccountVerificationNotPendingError` when there is none to
 * withdraw -- covering both "never submitted" and "already decided", the
 * same conditional-write guard `closeRequest` uses.
 */
export async function withdrawBankAccountVerification(
  db: Database,
  params: { accountId: string; ownerId: string; now?: Date }
): Promise<BankAccountVerificationRequest> {
  const now = params.now ?? new Date();
  return db.transaction(async (tx) => {
    await requireNotTeamMemberLockedDrizzle(tx, params.ownerId);
    const account = await loadOwnedBankAccount(tx, params.accountId, params.ownerId);
    const pending = await pendingRequestOf(tx, account.id);
    if (!pending) throw new BankAccountVerificationNotPendingError();
    const written = await closePendingRequest(tx, pending.id, {
      outcome: "WITHDRAWN",
      decidedById: params.ownerId,
      decidedAt: now,
    });
    if (!written) throw new BankAccountVerificationNotPendingError();
    return { ...pending, outcome: "WITHDRAWN" as const, decidedById: params.ownerId, decidedAt: now };
  });
}

/**
 * Deletes the account (decision 5). Refused unless `verifiedAt` is null AND
 * it has no BankAccountVerificationRequest row of any outcome -- both halves
 * checked in one read here, and the count is never filtered by outcome:
 * REJECTED and WITHDRAWN block the delete exactly as PENDING does. There is
 * no edit path anywhere: a wrong number is fixed by deleting and re-adding.
 */
export async function deleteBankAccount(
  db: Database,
  params: { accountId: string; ownerId: string }
): Promise<void> {
  await db.transaction(async (tx) => {
    await requireNotTeamMemberLockedDrizzle(tx, params.ownerId);
    const account = await loadOwnedBankAccount(tx, params.accountId, params.ownerId);
    const [{ value: requestCount }] = await tx
      .select({ value: count() })
      .from(bankAccountVerificationRequest)
      .where(eq(bankAccountVerificationRequest.bankAccountId, account.id));
    if (account.verifiedAt !== null || requestCount > 0) {
      throw new BankAccountNotDeletableError();
    }
    const deleted = await tx.delete(bankAccount).where(eq(bankAccount.id, account.id)).returning({ id: bankAccount.id });
    // Prisma's delete threw when the row was already gone.
    if (deleted.length === 0) throw new Error(`Bank Account ${account.id} disappeared while being deleted`);
  });
}

// ==================== Verifier's decision ====================

export type BankAccountDecision = "approve" | "reject";

/**
 * A Verifier decides a PENDING request (flow step 4; decision 2, 5, 6).
 * Approval requires `checkedBankCode` and `documentedAccountName` (what was
 * read off the document) and writes `verifiedAt` on the account through a
 * conditional update (`"verifiedAt" IS NULL`), throwing when no row was
 * updated -- approval is the only writer of `verifiedAt`, and this
 * guard is what keeps that true under a race. A rejection requires a reason;
 * the schema has one free-text column, `note`, not two, so a rejection's
 * required reason is written there instead of into a column this table does
 * not have (a decision this ticket had to make, not specified by the spec's
 * own schema section). A Verifier may never decide their own account (ADR
 * 0018), checked here rather than left to the UI.
 */
export async function decideBankAccountVerification(
  db: Database,
  params: {
    requestId: string;
    verifierId: string;
    decision: BankAccountDecision;
    checkedBankCode?: unknown;
    documentedAccountName?: unknown;
    note?: unknown;
    reason?: unknown;
    now?: Date;
  }
): Promise<BankAccountVerificationRequest> {
  const now = params.now ?? new Date();

  return db.transaction(async (tx) => {
    const [request] = await tx
      .select()
      .from(bankAccountVerificationRequest)
      .where(eq(bankAccountVerificationRequest.id, params.requestId));
    if (!request) throw new BankAccountVerificationRequestNotFoundError();
    const account = await loadBankAccount(tx, request.bankAccountId);
    if (!account) throw new BankAccountNotFoundError();
    // Same shape as requireNotOwnerAsAdmin/OwnSubjectConflictError for a
    // Campaign or Volunteer Trip (./capacity.ts), put in the command rather
    // than the route, as ADR 0018 requires.
    if (account.ownerId === params.verifierId) throw new OwnBankAccountVerificationError();

    const data: {
      outcome: "APPROVED" | "REJECTED";
      checkedBankCode: string | null;
      documentedAccountName: string | null;
      note: string | null;
      decidedById: string;
      decidedAt: Date;
    } =
      params.decision === "approve"
        ? {
            outcome: "APPROVED",
            checkedBankCode: cleanDecisionText(params.checkedBankCode, "Kode bank pada dokumen", "checkedBankCode", 50),
            documentedAccountName: cleanDecisionText(
              params.documentedAccountName,
              "Nama pada dokumen",
              "documentedAccountName"
            ),
            note: optionalNote(params.note),
            decidedById: params.verifierId,
            decidedAt: now,
          }
        : {
            outcome: "REJECTED",
            checkedBankCode: null,
            documentedAccountName: null,
            note: cleanRejectionReason(params.reason),
            decidedById: params.verifierId,
            decidedAt: now,
          };

    if (!(await closePendingRequest(tx, request.id, data))) throw new BankAccountVerificationNotPendingError();

    if (params.decision === "approve") {
      // The only writer of verifiedAt, ever (ADR 0018): not the submit path,
      // not an Admin route, not the seed. Conditional so a race with another
      // approval of the same account throws instead of overwriting.
      const verified = await updateWithContactReturning(
        tx,
        "bankAccount",
        and(eq(bankAccount.id, account.id), isNull(bankAccount.verifiedAt)),
        { verifiedAt: now },
        { id: bankAccount.id },
      );
      if (verified.length === 0) throw new BankAccountAlreadyVerifiedError();
    }

    await notifyOwner(
      tx,
      account.ownerId,
      params.decision === "approve" ? "Rekening Disetujui" : "Rekening Ditolak",
      params.decision === "approve"
        ? `Rekening ${account.bankCode} Anda telah disetujui Verifier.`
        : `Rekening ${account.bankCode} Anda ditolak Verifier. Alasan: ${data.note}`,
    );

    return { ...request, ...data };
  });
}

/** A rejection's required reason (decision 2), written into the request's `note` column. */
function cleanRejectionReason(raw: unknown): string {
  return cleanDecisionText(raw, "Alasan penolakan", "reason", 1000);
}

// ==================== The Verifier's queue (flow step 3) ====================

/** One row of the Verifier queue: the request, its account, and the account's ciphertext (never decrypted here). */
export type PendingBankAccountVerification = {
  id: string;
  submittedAt: Date;
  bankAccount: {
    id: string;
    bankCode: string;
    accountName: string;
    ownerId: string;
    ownerName: string;
    accountNumberCiphertext: string;
    accountNumberKeyId: string;
  };
};

/**
 * Every PENDING BankAccountVerificationRequest, oldest first (flow step 3).
 * Shared by `GET /api/moderasi/bank-accounts` (which masks the number) and
 * `/moderasi/rekening` (which additionally decrypts the full number,
 * server-rendered, for the decide panel -- decision 6) so the two do not
 * each hand-roll the same query and row shape.
 */
export async function pendingBankAccountVerifications(db: Reader): Promise<PendingBankAccountVerification[]> {
  return db
    .select({
      id: bankAccountVerificationRequest.id,
      submittedAt: bankAccountVerificationRequest.submittedAt,
      bankAccount: {
        id: bankAccount.id,
        bankCode: bankAccount.bankCode,
        accountName: bankAccount.accountName,
        ownerId: bankAccount.ownerId,
        ownerName: user.name,
        accountNumberCiphertext: bankAccount.accountNumberCiphertext,
        accountNumberKeyId: bankAccount.accountNumberKeyId,
      },
    })
    .from(bankAccountVerificationRequest)
    .innerJoin(bankAccount, eq(bankAccount.id, bankAccountVerificationRequest.bankAccountId))
    .innerJoin(user, eq(user.id, bankAccount.ownerId))
    .where(eq(bankAccountVerificationRequest.outcome, "PENDING"))
    .orderBy(asc(bankAccountVerificationRequest.submittedAt));
}

// ==================== Revocation (ticket 11; owner decision 2026-09-28) ====================

/**
 * The account's own revoke/reinstate history, latest first: `null` when the
 * account has never been touched. Its `.action` is what says whether the
 * account is currently revoked (REVOKED) or was restored after being
 * revoked (REINSTATED) -- `BankAccount.verifiedAt` itself already says
 * whether the account is eligible right now; this is only the "why" and
 * "who" of the last time that changed.
 */
async function latestRevocation(tx: Tx, bankAccountId: string): Promise<BankAccountRevocation | undefined> {
  const [latest] = await tx
    .select()
    .from(bankAccountRevocation)
    .where(eq(bankAccountRevocation.bankAccountId, bankAccountId))
    .orderBy(desc(bankAccountRevocation.createdAt))
    .limit(1);
  return latest;
}

/** A revoke or reinstate's required reason: 422, fixable by filling the form in, the same shape as a rejection's. */
function cleanRevocationReason(raw: unknown): string {
  return cleanDecisionText(raw, "Alasan", "reason", 1000);
}

/**
 * A Verifier revokes a verified Bank Account's eligibility, with a reason
 * (ticket 11; owner decision (b) on top of ADR 0018): clears `verifiedAt`
 * and writes a REVOKED row. Refused when the account has no `verifiedAt` to
 * clear (`BankAccountNotRevocableError`, covering both "never verified" and
 * "already revoked"), when the acting Verifier is the account's owner
 * (`OwnBankAccountVerificationError`, same rule as deciding), and when the
 * acting Verifier is the one who most recently approved this account's
 * verification (`RevokerWasApproverError`) -- symmetric with ticket 16's "a
 * Verifier tak menilai rekeningnya sendiri", applied to the person who
 * already vouched for it once.
 *
 * Revoking is a separate action from Suspension: nothing here touches a
 * Campaign, a Flag, or the ledger. Payouts already completed are untouched
 * by design -- this function never reads or writes Payout. An unpaid Payout
 * pointed at this account is stopped the next time it is checked, through
 * `payouts.ts`'s existing `BankAccountNotEligibleError` path (requestPayout,
 * approvePayout and completePayout all re-read `verifiedAt` fresh from the
 * row); nothing here needs to change for that to hold.
 */
export async function revokeBankAccountVerification(
  db: Database,
  params: { accountId: string; verifierId: string; reason: unknown; now?: Date }
): Promise<BankAccountRevocation> {
  const now = params.now ?? new Date();
  const reason = cleanRevocationReason(params.reason);

  return db.transaction(async (tx) => {
    const account = await loadBankAccount(tx, params.accountId);
    if (!account) throw new BankAccountNotFoundError();
    if (account.ownerId === params.verifierId) throw new OwnBankAccountVerificationError();

    // The Verifier who most recently approved this account, if any -- never
    // the one allowed to revoke it themselves.
    const [approval] = await tx
      .select({ decidedById: bankAccountVerificationRequest.decidedById })
      .from(bankAccountVerificationRequest)
      .where(
        and(
          eq(bankAccountVerificationRequest.bankAccountId, account.id),
          eq(bankAccountVerificationRequest.outcome, "APPROVED"),
        ),
      )
      .orderBy(desc(bankAccountVerificationRequest.decidedAt))
      .limit(1);
    if (approval?.decidedById === params.verifierId) throw new RevokerWasApproverError();

    // Conditional write, the same guard as decideBankAccountVerification's
    // own approval: throws under a race with a concurrent revoke of the
    // same account, and refuses outright when there was nothing to clear.
    const cleared = await updateWithContactReturning(
      tx,
      "bankAccount",
      and(eq(bankAccount.id, account.id), isNotNull(bankAccount.verifiedAt)),
      { verifiedAt: null },
      { id: bankAccount.id },
    );
    if (cleared.length === 0) throw new BankAccountNotRevocableError();

    const [revocation] = await tx
      .insert(bankAccountRevocation)
      .values({ bankAccountId: account.id, action: "REVOKED", reason, actorId: params.verifierId, createdAt: now })
      .returning();

    await notifyOwner(
      tx,
      account.ownerId,
      "Verifikasi Rekening Dicabut",
      `Verifikasi rekening ${account.bankCode} Anda dicabut oleh Verifier. Alasan: ${reason}`,
    );

    return revocation!;
  });
}

/**
 * A different Verifier than the one who revoked it reinstates a Bank
 * Account's eligibility, with a reason (ticket 11; owner decision (b)):
 * sets `verifiedAt` again and writes a REINSTATED row. Refused when the
 * account's latest revoke/reinstate row is not a REVOKED one
 * (`BankAccountNotReinstatableError`, covering both "never revoked" and
 * "already reinstated"), when the acting Verifier is the account's owner
 * (`OwnBankAccountVerificationError`), and when the acting Verifier is the
 * one who wrote that REVOKED row (`ReinstaterWasRevokerError`).
 *
 * Reinstating does not create a new BankAccountVerificationRequest: it is
 * the reversal of a revoke, not a fresh submission through the Verifier's
 * usual queue, so `checkedBankCode` and `documentedAccountName` are not
 * asked again here.
 */
export async function reinstateBankAccountVerification(
  db: Database,
  params: { accountId: string; verifierId: string; reason: unknown; now?: Date }
): Promise<BankAccountRevocation> {
  const now = params.now ?? new Date();
  const reason = cleanRevocationReason(params.reason);

  return db.transaction(async (tx) => {
    const account = await loadBankAccount(tx, params.accountId);
    if (!account) throw new BankAccountNotFoundError();
    if (account.ownerId === params.verifierId) throw new OwnBankAccountVerificationError();

    const latest = await latestRevocation(tx, account.id);
    if (!latest || latest.action !== "REVOKED") {
      throw new BankAccountNotReinstatableError();
    }
    if (latest.actorId === params.verifierId) throw new ReinstaterWasRevokerError();

    // Conditional write, mirroring revoke's own guard: a race with a second
    // reinstatement (or a fresh approval landing concurrently) throws
    // instead of overwriting, reusing BankAccountAlreadyVerifiedError since
    // that is exactly the state it finds.
    const restored = await updateWithContactReturning(
      tx,
      "bankAccount",
      and(eq(bankAccount.id, account.id), isNull(bankAccount.verifiedAt)),
      { verifiedAt: now },
      { id: bankAccount.id },
    );
    if (restored.length === 0) throw new BankAccountAlreadyVerifiedError();

    const [revocation] = await tx
      .insert(bankAccountRevocation)
      .values({ bankAccountId: account.id, action: "REINSTATED", reason, actorId: params.verifierId, createdAt: now })
      .returning();

    await notifyOwner(
      tx,
      account.ownerId,
      "Verifikasi Rekening Dipulihkan",
      `Verifikasi rekening ${account.bankCode} Anda dipulihkan oleh Verifier. Alasan: ${reason}`,
    );

    return revocation!;
  });
}

/** One row of the Verifier's revoke/reinstate lists: the account and its owner, ciphertext included (never decrypted here). */
export type RevocableBankAccount = {
  id: string;
  bankCode: string;
  accountName: string;
  ownerId: string;
  ownerName: string;
  verifiedAt: Date | null;
  accountNumberCiphertext: string;
  accountNumberKeyId: string;
};

const REVOCABLE_COLUMNS = {
  id: bankAccount.id,
  bankCode: bankAccount.bankCode,
  accountName: bankAccount.accountName,
  ownerId: bankAccount.ownerId,
  ownerName: user.name,
  verifiedAt: bankAccount.verifiedAt,
  accountNumberCiphertext: bankAccount.accountNumberCiphertext,
  accountNumberKeyId: bankAccount.accountNumberKeyId,
};

function revocableAccounts(db: Reader) {
  return db.select(REVOCABLE_COLUMNS).from(bankAccount).innerJoin(user, eq(user.id, bankAccount.ownerId));
}

/**
 * Every currently-verified Bank Account, most recently verified first: the
 * Verifier's "revoke" list on `/moderasi/rekening`. `verifiedAt` is the
 * single source of "eligible right now" (ADR 0018); this reads it directly
 * rather than joining BankAccountRevocation's history.
 */
export async function verifiedBankAccounts(db: Reader): Promise<RevocableBankAccount[]> {
  return revocableAccounts(db)
    .where(isNotNull(bankAccount.verifiedAt))
    .orderBy(desc(bankAccount.verifiedAt));
}

/**
 * Every Bank Account whose latest revoke/reinstate row is REVOKED, most
 * recently revoked first: the Verifier's "reinstate" list. Computed in
 * application code, not a join, and this table is small (one row per revoke
 * or reinstate, ever).
 */
export async function revokedBankAccounts(db: Reader): Promise<RevocableBankAccount[]> {
  const revocations = await db
    .select({ bankAccountId: bankAccountRevocation.bankAccountId, action: bankAccountRevocation.action })
    .from(bankAccountRevocation)
    .orderBy(desc(bankAccountRevocation.createdAt));
  const latestByAccount = new Map<string, BankAccountRevocation["action"]>();
  for (const row of revocations) {
    if (!latestByAccount.has(row.bankAccountId)) latestByAccount.set(row.bankAccountId, row.action);
  }
  const revokedIds = [...latestByAccount.entries()].filter(([, action]) => action === "REVOKED").map(([id]) => id);
  if (revokedIds.length === 0) return [];

  const accounts = await revocableAccounts(db).where(inArray(bankAccount.id, revokedIds));
  const order = new Map(revokedIds.map((id, index) => [id, index]));
  return accounts.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}
