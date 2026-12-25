import { and, asc, count, desc, eq, sql } from "drizzle-orm";
import type { Database } from "@/db";
import { isUniqueViolation } from "@/db/errors";
import type { DrizzleReader } from "@/db/reader";
import { assignmentAuditEntry, assignmentGrantRequest, notification, userAssignment } from "@/db/schema";
import { Assignment } from "@/generated/prisma/client";
import {
  AssignmentAlreadyGrantedError,
  AssignmentGrantAlreadyPendingError,
  AssignmentGrantNotOwnProposalError,
  AssignmentGrantNotPendingError,
  AssignmentGrantRequestNotFoundError,
  AssignmentNotHeldError,
  AssignmentSelfConfirmationError,
  AssignmentSelfRevokeError,
  LastAdminAssignmentError,
} from "./assignment-errors";

/**
 * Granting and revoking VERIFIER and ADMIN (ticket 07/20; CONTEXT.md,
 * Admin). The rule was previously unwritten in code: one Admin could grant
 * ADMIN to anyone with no second person agreeing, and self-revoke was
 * refused only for ADMIN, not VERIFIER. This module is the service layer
 * the route (../app/api/admin/users/[id]/assignments/route.ts) now calls
 * instead of writing UserAssignment directly -- every rule lives here, not
 * in the route, the same split bank-account-verification.ts uses.
 *
 * - Granting VERIFIER: one Admin, immediate (`grantVerifierAssignment`).
 * - Granting ADMIN: two Admins. One proposes (`proposeAdminGrant`), which
 *   opens a PENDING AssignmentGrantRequest -- mirroring
 *   BankAccountVerificationRequest (ticket 16; ADR 0018) rather than
 *   inventing a new pending-request shape, per the ticket's own answer. A
 *   DIFFERENT Admin confirms (`confirmAdminGrant`), which is the only path
 *   that ever grants ADMIN. The confirming Admin may be neither the
 *   proposer nor the grantee -- two Admins agreeing is only a real control
 *   if they cannot be the same person twice, and a grantee approving their
 *   own elevation is the same hole under a different name. A lone Admin may
 *   propose their own grant for someone else (there is nothing unusual
 *   there); a lone Admin proposing *themselves* as a second Admin is the
 *   one-Admin-organisation bootstrap case the ticket accepts explicitly --
 *   the proposal is allowed, and it simply waits, like any other, for a
 *   second Admin to confirm it. The proposer may withdraw their own pending
 *   proposal (`withdrawAdminGrant`), the same shape as withdrawing a Bank
 *   Account submission.
 * - Revoking either assignment: nobody may revoke their own
 *   (`revokeAssignment`), closing the known gap where only ADMIN self-revoke
 *   was refused. The last ADMIN can never be revoked (row-locked headcount
 *   guard, unchanged from before this ticket).
 *
 * Every step writes an AssignmentAuditEntry (PROPOSED, GRANTED, or REVOKED)
 * with an optional `reason`, consistent with CampaignStatusChange.reason
 * (ticket 07/20 answer). No expiry on a pending grant: the ticket leaves
 * that open, and the smallest honest choice is the one
 * BankAccountVerificationRequest already makes -- it waits.
 */

const MAX_REASON_LENGTH = 500;

export type UserAssignment = typeof userAssignment.$inferSelect;
export type AssignmentGrantRequest = typeof assignmentGrantRequest.$inferSelect;

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** The row a user holds for one assignment. */
function holding(userId: string, assignment: Assignment) {
  return and(eq(userAssignment.userId, userId), eq(userAssignment.assignment, assignment));
}

/** Holds the assignment afterwards, whether or not it was held before; an existing row is left as it was. */
async function holdAssignment(tx: Tx, userId: string, assignment: Assignment): Promise<UserAssignment> {
  const [row] = await tx
    .insert(userAssignment)
    .values({ userId, assignment, assignedAt: new Date() })
    .onConflictDoUpdate({ target: [userAssignment.userId, userAssignment.assignment], set: { userId } })
    .returning();
  return row!;
}

async function recordAudit(
  tx: Tx,
  entry: Omit<typeof assignmentAuditEntry.$inferInsert, "id" | "actedAt">
): Promise<void> {
  await tx.insert(assignmentAuditEntry).values({ ...entry, actedAt: new Date() });
}

async function findRequest(tx: Tx, id: string): Promise<AssignmentGrantRequest> {
  const [request] = await tx.select().from(assignmentGrantRequest).where(eq(assignmentGrantRequest.id, id)).limit(1);
  if (!request) throw new AssignmentGrantRequestNotFoundError();
  return request;
}

/** Decides a request only while it is still PENDING: of two decisions racing, one finds no row. */
async function closePendingRequest(
  tx: Tx,
  id: string,
  decision: Partial<typeof assignmentGrantRequest.$inferInsert>
): Promise<void> {
  const closed = await tx
    .update(assignmentGrantRequest)
    .set(decision)
    .where(and(eq(assignmentGrantRequest.id, id), eq(assignmentGrantRequest.outcome, "PENDING")))
    .returning({ id: assignmentGrantRequest.id });
  if (closed.length === 0) throw new AssignmentGrantNotPendingError();
}

/** An optional free-text reason: trimmed, null when blank or absent. */
function optionalReason(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const text = typeof raw === "string" ? raw.trim() : "";
  return text === "" ? null : text.slice(0, MAX_REASON_LENGTH);
}

// ==================== Granting ====================

/** A single Admin's direct grant of VERIFIER (ticket 07/20 decision). */
export async function grantVerifierAssignment(
  db: Database,
  params: { userId: string; grantedById: string; reason?: unknown }
): Promise<UserAssignment> {
  const reason = optionalReason(params.reason);
  return db.transaction(async (tx) => {
    const assignment = await holdAssignment(tx, params.userId, Assignment.VERIFIER);

    await recordAudit(tx, {
      userId: params.userId,
      assignment: Assignment.VERIFIER,
      action: "GRANTED",
      actedById: params.grantedById,
      reason,
    });

    await tx.insert(notification).values({
      type: "assignment_granted",
      title: "Assignment Granted",
      message: "You have been granted the VERIFIER assignment.",
      userId: params.userId,
      link: "/akun",
      createdAt: new Date(),
    });

    return assignment;
  });
}

/**
 * One Admin proposes granting ADMIN to `userId` (ticket 07/20). Opens a
 * PENDING AssignmentGrantRequest and records a PROPOSED audit entry -- the
 * audit trail now shows that a second Admin was asked, closing the gap the
 * grilling noted ("an audit trail that only records the finished grant
 * cannot show that a second person was asked").
 */
export async function proposeAdminGrant(
  db: Database,
  params: { userId: string; proposedById: string; reason?: unknown }
): Promise<AssignmentGrantRequest> {
  const reason = optionalReason(params.reason);
  return db.transaction(async (tx) => {
    const [held] = await tx.select().from(userAssignment).where(holding(params.userId, Assignment.ADMIN)).limit(1);
    if (held) throw new AssignmentAlreadyGrantedError();

    const [pending] = await tx
      .select({ id: assignmentGrantRequest.id })
      .from(assignmentGrantRequest)
      .where(and(eq(assignmentGrantRequest.userId, params.userId), eq(assignmentGrantRequest.outcome, "PENDING")))
      .limit(1);
    if (pending) throw new AssignmentGrantAlreadyPendingError();

    // The select above is the friendly refusal; the partial unique index
    // "AssignmentGrantRequest_userId_pending_key" is the rule. Two proposals
    // racing past the check both reach this insert, and the index keeps the
    // first: the loser's unique violation is the same refusal.
    const [request] = await tx
      .insert(assignmentGrantRequest)
      .values({ userId: params.userId, proposedById: params.proposedById, proposedReason: reason, proposedAt: new Date() })
      .returning()
      .catch((error: unknown) => {
        if (isUniqueViolation(error)) throw new AssignmentGrantAlreadyPendingError();
        throw error;
      });

    await recordAudit(tx, {
      userId: params.userId,
      assignment: Assignment.ADMIN,
      action: "PROPOSED",
      actedById: params.proposedById,
      reason,
    });

    return request!;
  });
}

/**
 * A DIFFERENT Admin confirms a PENDING AssignmentGrantRequest (ticket
 * 07/20). The only path that ever grants ADMIN. Refuses when the confirming
 * Admin is the proposer or the grantee -- checked before the conditional
 * write, and the write itself stays conditional on PENDING so the same
 * request cannot be confirmed twice under a race.
 */
export async function confirmAdminGrant(
  db: Database,
  params: { requestId: string; confirmedById: string; reason?: unknown }
): Promise<AssignmentGrantRequest> {
  const reason = optionalReason(params.reason);
  return db.transaction(async (tx) => {
    const request = await findRequest(tx, params.requestId);

    if (params.confirmedById === request.proposedById || params.confirmedById === request.userId) {
      throw new AssignmentSelfConfirmationError();
    }

    await closePendingRequest(tx, request.id, {
      outcome: "CONFIRMED",
      decidedById: params.confirmedById,
      decidedAt: new Date(),
      decidedReason: reason,
    });

    await holdAssignment(tx, request.userId, Assignment.ADMIN);

    await recordAudit(tx, {
      userId: request.userId,
      assignment: Assignment.ADMIN,
      action: "GRANTED",
      actedById: params.confirmedById,
      reason,
    });

    await tx.insert(notification).values({
      type: "assignment_granted",
      title: "Assignment Granted",
      message: "You have been granted the ADMIN assignment.",
      userId: request.userId,
      link: "/akun",
      createdAt: new Date(),
    });

    return { ...request, outcome: "CONFIRMED", decidedById: params.confirmedById, decidedReason: reason };
  });
}

/** The proposer withdraws their own PENDING AssignmentGrantRequest. */
export async function withdrawAdminGrant(
  db: Database,
  params: { requestId: string; actorId: string }
): Promise<AssignmentGrantRequest> {
  return db.transaction(async (tx) => {
    const request = await findRequest(tx, params.requestId);
    if (request.proposedById !== params.actorId) throw new AssignmentGrantNotOwnProposalError();

    await closePendingRequest(tx, request.id, { outcome: "WITHDRAWN", decidedById: params.actorId, decidedAt: new Date() });

    return { ...request, outcome: "WITHDRAWN", decidedById: params.actorId };
  });
}

// ==================== Revoking ====================

/**
 * Revokes an assignment. Nobody may revoke their own, of either kind
 * (ticket 07/20 decision) -- the known gap this ticket closes was that only
 * ADMIN self-revoke was refused. Revoking the last ADMIN is refused under
 * the same row lock as before (unchanged by this ticket): the contended
 * resource is ADMIN headcount, not this row, so a lock on the whole ADMIN
 * rowset is what serialises two concurrent revokes of two different admins.
 */
export async function revokeAssignment(
  db: Database,
  params: { userId: string; assignment: Assignment; revokedById: string; reason?: unknown }
): Promise<UserAssignment> {
  if (params.revokedById === params.userId) {
    throw new AssignmentSelfRevokeError(params.assignment);
  }
  const reason = optionalReason(params.reason);

  return db.transaction(async (tx) => {
    const [existing] = await tx.select().from(userAssignment).where(holding(params.userId, params.assignment)).limit(1);
    if (!existing) throw new AssignmentNotHeldError();

    if (params.assignment === Assignment.ADMIN) {
      await tx.execute(sql`SELECT "userId" FROM "UserAssignment" WHERE assignment = 'ADMIN' FOR UPDATE`);
      const [{ admins }] = await tx
        .select({ admins: count() })
        .from(userAssignment)
        .where(eq(userAssignment.assignment, Assignment.ADMIN));
      if (admins <= 1) throw new LastAdminAssignmentError();
    }

    const removed = await tx
      .delete(userAssignment)
      .where(holding(params.userId, params.assignment))
      .returning({ userId: userAssignment.userId });
    // Another revoke of the same row committed first. Prisma's delete threw
    // here, which rolled the audit entry and notification back with it.
    if (removed.length === 0) throw new Error(`Assignment ${params.assignment} of ${params.userId} was already revoked`);

    await recordAudit(tx, {
      userId: params.userId,
      assignment: params.assignment,
      action: "REVOKED",
      actedById: params.revokedById,
      reason,
    });

    await tx.insert(notification).values({
      type: "assignment_revoked",
      title: "Assignment Revoked",
      message: `Your ${params.assignment} assignment has been revoked.`,
      userId: params.userId,
      link: "/akun",
      createdAt: new Date(),
    });

    return existing;
  });
}

// ==================== The Admin queue ====================

export type PendingAdminGrantRequest = {
  id: string;
  userId: string;
  userName: string | null;
  proposedById: string;
  proposedByName: string | null;
  proposedAt: Date;
  proposedReason: string | null;
};

/** Every PENDING AssignmentGrantRequest, oldest first: the Admin queue. */
export async function pendingAdminGrantRequests(db: DrizzleReader): Promise<PendingAdminGrantRequest[]> {
  const requests = await db.query.assignmentGrantRequest.findMany({
    where: eq(assignmentGrantRequest.outcome, "PENDING"),
    orderBy: asc(assignmentGrantRequest.proposedAt),
    with: {
      user_userId: { columns: { name: true } },
      user_proposedById: { columns: { name: true } },
    },
  });
  return requests.map((request) => ({
    id: request.id,
    userId: request.userId,
    userName: request.user_userId.name,
    proposedById: request.proposedById,
    proposedByName: request.user_proposedById.name,
    proposedAt: request.proposedAt,
    proposedReason: request.proposedReason,
  }));
}

// ==================== The audit trail ====================

export type AssignmentAuditTrailEntry = {
  id: string;
  assignment: Assignment;
  action: "PROPOSED" | "GRANTED" | "REVOKED";
  actedById: string;
  actedByName: string | null;
  actedAt: Date;
  reason: string | null;
};

/**
 * Who proposed, granted or revoked which assignment of `userId`, and when
 * (ticket 42/44): every AssignmentAuditEntry about that user, newest first.
 */
export async function assignmentAuditTrail(db: DrizzleReader, userId: string): Promise<AssignmentAuditTrailEntry[]> {
  const entries = await db.query.assignmentAuditEntry.findMany({
    where: eq(assignmentAuditEntry.userId, userId),
    orderBy: desc(assignmentAuditEntry.actedAt),
    with: { user_actedById: { columns: { name: true } } },
  });
  return entries.map((entry) => ({
    id: entry.id,
    assignment: entry.assignment as Assignment,
    action: entry.action,
    actedById: entry.actedById,
    actedByName: entry.user_actedById.name,
    actedAt: entry.actedAt,
    reason: entry.reason,
  }));
}
