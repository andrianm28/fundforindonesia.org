// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Database } from "@/db";
import { assignmentAuditEntry, assignmentGrantRequest } from "@/db/schema";
import { blockedStatements } from "../../tests/support/lock-wait";
import { setUpAssignmentDb, TEST_DATABASE_URL } from "../../tests/support/assignment-world";
import {
  grantVerifierAssignment,
  proposeAdminGrant,
  confirmAdminGrant,
  withdrawAdminGrant,
  revokeAssignment,
  pendingAdminGrantRequests,
  assignmentAuditTrail,
} from "./assignments";
import {
  AssignmentAlreadyGrantedError,
  AssignmentGrantAlreadyPendingError,
  AssignmentGrantRequestNotFoundError,
  AssignmentGrantNotPendingError,
  AssignmentSelfConfirmationError,
  AssignmentGrantNotOwnProposalError,
  AssignmentSelfRevokeError,
  LastAdminAssignmentError,
  AssignmentNotHeldError,
} from "./assignment-errors";

/**
 * Service-layer tests for granting and revoking VERIFIER and ADMIN (ticket
 * 07/20; CONTEXT.md, Admin), against a real Postgres (drizzle-migration 04).
 * The route only parses and maps errors; every rule lives here and is tested
 * at this seam.
 */

const holder = {} as { db: Database };
const world = setUpAssignmentDb("service", holder);

const PENDING = { id: "req-1", userId: "user-2", proposedById: "admin-1" };

async function request(id = "req-1") {
  const [row] = await holder.db.select().from(assignmentGrantRequest).where(eq(assignmentGrantRequest.id, id));
  return row!;
}

describe.skipIf(!TEST_DATABASE_URL)("grantVerifierAssignment", () => {
  beforeEach(() => world.reset());

  it("grants the assignment, records the audit entry, and notifies the grantee", async () => {
    const granted = await grantVerifierAssignment(holder.db, { userId: "user-2", grantedById: "admin-1" });

    expect(granted).toMatchObject({ userId: "user-2", assignment: "VERIFIER" });
    expect(await world.held()).toEqual(["user-2:VERIFIER"]);
    expect(await world.audits()).toEqual([
      expect.objectContaining({ userId: "user-2", assignment: "VERIFIER", action: "GRANTED", actedById: "admin-1", reason: null }),
    ]);
    expect(await world.notifications()).toEqual([
      expect.objectContaining({
        type: "assignment_granted",
        title: "Assignment Granted",
        message: "You have been granted the VERIFIER assignment.",
        userId: "user-2",
        link: "/akun",
        isRead: false,
      }),
    ]);
  });

  it("records an optional reason, trimmed", async () => {
    await grantVerifierAssignment(holder.db, {
      userId: "user-2",
      grantedById: "admin-1",
      reason: "  needed for the queue  ",
    });

    expect(await world.audits()).toEqual([expect.objectContaining({ reason: "needed for the queue" })]);
  });

  it("is idempotent: granting an already-held VERIFIER assignment succeeds and leaves the row as it was", async () => {
    const first = await grantVerifierAssignment(holder.db, { userId: "user-2", grantedById: "admin-1" });
    const second = await grantVerifierAssignment(holder.db, { userId: "user-2", grantedById: "admin-1" });

    expect(second).toEqual(first);
    expect(await world.held()).toEqual(["user-2:VERIFIER"]);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("proposeAdminGrant", () => {
  beforeEach(() => world.reset());

  it("creates a PENDING request and records a PROPOSED audit entry", async () => {
    const created = await proposeAdminGrant(holder.db, { userId: "user-2", proposedById: "admin-1" });

    expect(created.outcome).toBe("PENDING");
    expect(await world.requests()).toEqual([
      expect.objectContaining({ userId: "user-2", proposedById: "admin-1", proposedReason: null, outcome: "PENDING" }),
    ]);
    expect(await world.audits()).toEqual([
      expect.objectContaining({ userId: "user-2", assignment: "ADMIN", action: "PROPOSED", actedById: "admin-1", reason: null }),
    ]);
    expect(await world.held()).toEqual([]);
  });

  it("allows a lone Admin to propose their own ADMIN grant (bootstrap case)", async () => {
    const created = await proposeAdminGrant(holder.db, { userId: "admin-1", proposedById: "admin-1" });
    expect(created.outcome).toBe("PENDING");
  });

  it("refuses when the grantee already holds ADMIN", async () => {
    await world.reset({ held: [["user-2", "ADMIN"]] });

    await expect(proposeAdminGrant(holder.db, { userId: "user-2", proposedById: "admin-1" })).rejects.toBeInstanceOf(
      AssignmentAlreadyGrantedError,
    );
    expect(await world.requests()).toEqual([]);
  });

  it("refuses a second proposal while one is already PENDING", async () => {
    await world.reset({ requests: [PENDING] });

    await expect(proposeAdminGrant(holder.db, { userId: "user-2", proposedById: "admin-1" })).rejects.toBeInstanceOf(
      AssignmentGrantAlreadyPendingError,
    );
    expect(await world.requests()).toHaveLength(1);
  });

  it("turns a race on the partial unique index into the same refusal", async () => {
    // SHARE lets both find nothing pending and stops both at the insert.
    const gate = await world.pool().connect();
    await gate.query('BEGIN');
    await gate.query('LOCK TABLE "AssignmentGrantRequest" IN SHARE MODE');
    const both = Promise.allSettled([
      proposeAdminGrant(holder.db, { userId: "user-2", proposedById: "admin-1" }),
      proposeAdminGrant(holder.db, { userId: "user-2", proposedById: "admin-2" }),
    ]);
    const waiting = await blockedStatements(world.pool(), 2, both);
    await gate.query('COMMIT');
    gate.release();
    const results = await both;

    expect(waiting).toHaveLength(2);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({
      reason: expect.any(AssignmentGrantAlreadyPendingError),
    });
    expect(await world.requests()).toHaveLength(1);
    expect(await world.audits()).toHaveLength(1);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("confirmAdminGrant", () => {
  beforeEach(() => world.reset({ requests: [PENDING] }));

  it("confirms the grant, grants ADMIN, and records the audit entry", async () => {
    const confirmed = await confirmAdminGrant(holder.db, { requestId: "req-1", confirmedById: "admin-2" });

    expect(confirmed).toMatchObject({ id: "req-1", outcome: "CONFIRMED", decidedById: "admin-2", decidedReason: null });
    expect(await request()).toMatchObject({ outcome: "CONFIRMED", decidedById: "admin-2", decidedReason: null });
    expect((await request()).decidedAt).toBeInstanceOf(Date);
    expect(await world.held()).toEqual(["user-2:ADMIN"]);
    expect(await world.audits()).toEqual([
      expect.objectContaining({ userId: "user-2", assignment: "ADMIN", action: "GRANTED", actedById: "admin-2", reason: null }),
    ]);
    expect(await world.notifications()).toEqual([
      expect.objectContaining({ type: "assignment_granted", message: "You have been granted the ADMIN assignment.", userId: "user-2" }),
    ]);
  });

  async function expectRefused(confirmedById: string, error: new () => Error) {
    await expect(confirmAdminGrant(holder.db, { requestId: "req-1", confirmedById })).rejects.toBeInstanceOf(error);
    expect((await request()).outcome).toBe("PENDING");
    expect(await world.held()).toEqual([]);
  }

  it("refuses when the confirming Admin is the proposer", async () => {
    await expectRefused("admin-1", AssignmentSelfConfirmationError);
  });

  it("refuses when the confirming Admin is the grantee, even for a different proposer", async () => {
    await world.reset({ requests: [{ id: "req-1", userId: "admin-2", proposedById: "admin-1" }] });
    await expectRefused("admin-2", AssignmentSelfConfirmationError);
  });

  it("refuses a self-proposed bootstrap grant confirmed by the same person", async () => {
    await world.reset({ requests: [{ id: "req-1", userId: "admin-1", proposedById: "admin-1" }] });
    await expectRefused("admin-1", AssignmentSelfConfirmationError);
  });

  it("returns 404 when the request does not exist", async () => {
    await expect(confirmAdminGrant(holder.db, { requestId: "missing", confirmedById: "admin-2" })).rejects.toBeInstanceOf(
      AssignmentGrantRequestNotFoundError,
    );
  });

  it("cannot confirm a request that already left PENDING, and grants nothing", async () => {
    await world.reset({ requests: [{ ...PENDING, outcome: "WITHDRAWN" }] });

    await expect(confirmAdminGrant(holder.db, { requestId: "req-1", confirmedById: "admin-2" })).rejects.toBeInstanceOf(
      AssignmentGrantNotPendingError,
    );
    expect(await world.held()).toEqual([]);
    expect(await world.audits()).toEqual([]);
  });

  it("cannot confirm a request twice, even by two Admins at once", async () => {
    const gate = await world.pool().connect();
    await gate.query('BEGIN');
    await gate.query(`SELECT id FROM "AssignmentGrantRequest" WHERE id = 'req-1' FOR UPDATE`);
    const both = Promise.allSettled([
      confirmAdminGrant(holder.db, { requestId: "req-1", confirmedById: "admin-2" }),
      confirmAdminGrant(holder.db, { requestId: "req-1", confirmedById: "admin-3" }),
    ]);
    const waiting = await blockedStatements(world.pool(), 2, both);
    await gate.query('COMMIT');
    gate.release();
    const results = await both;

    expect(waiting).toHaveLength(2);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({
      reason: expect.any(AssignmentGrantNotPendingError),
    });
    expect(await world.audits()).toHaveLength(1);
    expect(await world.notifications()).toHaveLength(1);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("withdrawAdminGrant", () => {
  beforeEach(() => world.reset({ requests: [PENDING] }));

  it("lets the proposer withdraw their own pending proposal", async () => {
    const withdrawn = await withdrawAdminGrant(holder.db, { requestId: "req-1", actorId: "admin-1" });

    expect(withdrawn).toMatchObject({ outcome: "WITHDRAWN", decidedById: "admin-1" });
    expect(await request()).toMatchObject({ outcome: "WITHDRAWN", decidedById: "admin-1" });
  });

  it("refuses when the actor is not the proposer", async () => {
    await expect(withdrawAdminGrant(holder.db, { requestId: "req-1", actorId: "admin-2" })).rejects.toBeInstanceOf(
      AssignmentGrantNotOwnProposalError,
    );
    expect((await request()).outcome).toBe("PENDING");
  });

  it("returns 404 when the request does not exist", async () => {
    await expect(withdrawAdminGrant(holder.db, { requestId: "missing", actorId: "admin-1" })).rejects.toBeInstanceOf(
      AssignmentGrantRequestNotFoundError,
    );
  });

  it("throws when the request already left PENDING", async () => {
    await world.reset({ requests: [{ ...PENDING, outcome: "CONFIRMED" }] });
    await expect(withdrawAdminGrant(holder.db, { requestId: "req-1", actorId: "admin-1" })).rejects.toBeInstanceOf(
      AssignmentGrantNotPendingError,
    );
    expect((await request()).outcome).toBe("CONFIRMED");
  });
});

describe.skipIf(!TEST_DATABASE_URL)("revokeAssignment", () => {
  beforeEach(() => world.reset({ held: [["user-2", "VERIFIER"]] }));

  it("revokes the assignment and records the audit entry", async () => {
    const revoked = await revokeAssignment(holder.db, { userId: "user-2", assignment: "VERIFIER", revokedById: "admin-1" });

    expect(revoked).toMatchObject({ userId: "user-2", assignment: "VERIFIER" });
    expect(await world.held()).toEqual([]);
    expect(await world.audits()).toEqual([
      expect.objectContaining({ userId: "user-2", assignment: "VERIFIER", action: "REVOKED", actedById: "admin-1", reason: null }),
    ]);
    expect(await world.notifications()).toEqual([
      expect.objectContaining({
        type: "assignment_revoked",
        title: "Assignment Revoked",
        message: "Your VERIFIER assignment has been revoked.",
        userId: "user-2",
      }),
    ]);
  });

  it.each(["ADMIN", "VERIFIER"] as const)("refuses an Admin revoking their own %s assignment", async (assignment) => {
    await world.reset({ held: [["admin-1", assignment], ["admin-2", "ADMIN"]] });
    await expect(
      revokeAssignment(holder.db, { userId: "admin-1", assignment, revokedById: "admin-1" }),
    ).rejects.toBeInstanceOf(AssignmentSelfRevokeError);
    expect(await world.held()).toContain(`admin-1:${assignment}`);
  });

  it("returns 404 when the target does not hold the assignment", async () => {
    await world.reset();
    await expect(
      revokeAssignment(holder.db, { userId: "user-2", assignment: "VERIFIER", revokedById: "admin-1" }),
    ).rejects.toBeInstanceOf(AssignmentNotHeldError);
    expect(await world.audits()).toEqual([]);
  });

  it("refuses revoking the last ADMIN assignment, even acted on by a different admin", async () => {
    await world.reset({ held: [["user-2", "ADMIN"]] });

    await expect(
      revokeAssignment(holder.db, { userId: "user-2", assignment: "ADMIN", revokedById: "admin-1" }),
    ).rejects.toBeInstanceOf(LastAdminAssignmentError);
    expect(await world.held()).toEqual(["user-2:ADMIN"]);
  });

  it("does not lock or count ADMIN headcount when revoking a non-ADMIN assignment", async () => {
    await revokeAssignment(holder.db, { userId: "user-2", assignment: "VERIFIER", revokedById: "admin-1" });

    expect(world.statements.filter((q) => /for update|count\(/i.test(q))).toEqual([]);
  });

  it("allows revoking an ADMIN assignment when more than one ADMIN holder remains", async () => {
    await world.reset({ held: [["user-2", "ADMIN"], ["admin-1", "ADMIN"]] });

    await revokeAssignment(holder.db, { userId: "user-2", assignment: "ADMIN", revokedById: "admin-1" });
    expect(await world.held()).toEqual(["admin-1:ADMIN"]);
  });

  /** Holds every row `assignment` has, starts both revokes, and lets go once both wait. */
  async function race(assignment: "ADMIN" | "VERIFIER", revokes: Array<[userId: string, revokedById: string]>) {
    const gate = await world.pool().connect();
    await gate.query('BEGIN');
    await gate.query(`SELECT "userId" FROM "UserAssignment" WHERE assignment = '${assignment}' FOR UPDATE`);
    const both = Promise.allSettled(
      revokes.map(([userId, revokedById]) => revokeAssignment(holder.db, { userId, assignment, revokedById })),
    );
    const waiting = await blockedStatements(world.pool(), 2, both);
    await gate.query('COMMIT');
    gate.release();
    return { waiting, results: await both };
  }

  it("two concurrent revokes cannot remove the last Admin", async () => {
    await world.reset({ held: [["admin-1", "ADMIN"], ["admin-2", "ADMIN"]] });

    const { waiting, results } = await race("ADMIN", [
      ["admin-1", "admin-2"],
      ["admin-2", "admin-1"],
    ]);

    expect(waiting).toHaveLength(2);
    for (const statement of waiting) expect(statement).toMatch(/"UserAssignment"[\s\S]*FOR UPDATE/);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: expect.any(LastAdminAssignmentError) });
    expect(await world.held()).toHaveLength(1);
    expect(await world.audits()).toHaveLength(1);
  });

  it("two concurrent revokes of one row record it once: the loser rolls back", async () => {
    const { waiting, results } = await race("VERIFIER", [
      ["user-2", "admin-1"],
      ["user-2", "admin-2"],
    ]);

    expect(waiting).toHaveLength(2);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await world.audits()).toHaveLength(1);
    expect(await world.notifications()).toHaveLength(1);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("pendingAdminGrantRequests", () => {
  beforeEach(() =>
    world.reset({
      requests: [
        { id: "req-new", userId: "admin-3", proposedById: "admin-1", proposedAt: new Date("2026-09-29T00:00:00Z") },
        { ...PENDING, proposedAt: new Date("2026-09-28T00:00:00Z"), proposedReason: "why" },
        { id: "req-done", userId: "admin-2", proposedById: "admin-1", outcome: "CONFIRMED" },
      ],
    }),
  );

  it("lists PENDING requests oldest first", async () => {
    const rows = await pendingAdminGrantRequests(holder.db);

    expect(rows.map((r) => r.id)).toEqual(["req-1", "req-new"]);
    expect(rows[0]).toEqual({
      id: "req-1",
      userId: "user-2",
      userName: "User Two",
      proposedById: "admin-1",
      proposedByName: "Admin One",
      proposedAt: new Date("2026-09-28T00:00:00Z"),
      proposedReason: "why",
    });
  });
});

describe.skipIf(!TEST_DATABASE_URL)("assignmentAuditTrail", () => {
  beforeEach(async () => {
    await world.reset();
    await holder.db.insert(assignmentAuditEntry).values([
      { id: "a-1", userId: "user-2", assignment: "VERIFIER", action: "GRANTED", actedById: "admin-1", actedAt: new Date("2026-09-29T00:00:00Z") },
      { id: "a-2", userId: "user-2", assignment: "VERIFIER", action: "REVOKED", actedById: "admin-2", actedAt: new Date("2026-09-30T00:00:00Z"), reason: "x" },
      { id: "a-3", userId: "admin-3", assignment: "ADMIN", action: "GRANTED", actedById: "admin-1" },
    ]);
  });

  it("lists a user's audit entries newest first with who acted and when", async () => {
    const rows = await assignmentAuditTrail(holder.db, "user-2");

    expect(rows.map((r) => r.id)).toEqual(["a-2", "a-1"]);
    expect(rows[0]).toEqual({
      id: "a-2",
      assignment: "VERIFIER",
      action: "REVOKED",
      actedById: "admin-2",
      actedByName: "Admin Two",
      actedAt: new Date("2026-09-30T00:00:00Z"),
      reason: "x",
    });
    expect(rows[0].actedAt.getTime()).toBeGreaterThan(rows[1].actedAt.getTime());
  });
});
