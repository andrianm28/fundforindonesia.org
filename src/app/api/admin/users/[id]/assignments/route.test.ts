// @vitest-environment node
import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import { NextRequest } from "next/server";
import type { Database } from "@/db";
import { assignmentAuditEntry } from "@/db/schema";
import { setUpAssignmentDb, TEST_DATABASE_URL } from "../../../../../../../tests/support/assignment-world";

/**
 * POST/DELETE /api/admin/users/[id]/assignments (ticket 07/20; CONTEXT.md,
 * Admin). The route only parses the body and maps a domain refusal to HTTP;
 * the rules under test here -- granting VERIFIER directly, opening a
 * PENDING request for ADMIN, and refusing self-revoke of either kind --
 * live in @/lib/assignments and are exercised through the real service
 * layer, against a real Postgres (drizzle-migration 04).
 */

vi.mock("@/lib/auth", () => ({
  getServerSession: vi.fn(),
}));

const holder = vi.hoisted(() => ({}) as { db: Database });
vi.mock("@/db", () => ({
  get db() {
    return holder.db;
  },
}));

import { getServerSession } from "@/lib/auth";
import { GET, POST, DELETE } from "./route";

const world = setUpAssignmentDb("route", holder);
const mockGetServerSession = getServerSession as unknown as Mock;

/** Nothing was written: no grant request, no audit entry, no notification, and these assignments only. */
async function expectNothingWritten(held: string[] = []) {
  expect(await world.held()).toEqual(held);
  expect(await world.requests()).toEqual([]);
  expect(await world.audits()).toEqual([]);
  expect(await world.notifications()).toEqual([]);
}

function createRequest(body: unknown): NextRequest {
  return new NextRequest("http://localhost:3000/api/admin/users/user-2/assignments", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
}

function routeContext(id = "user-2") {
  return { params: Promise.resolve({ id }) };
}

describe.skipIf(!TEST_DATABASE_URL)("POST /api/admin/users/[id]/assignments", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockGetServerSession.mockResolvedValue({ user: { id: "admin-1", assignments: ["ADMIN"] } });
    await world.reset();
  });

  it("returns 401 when unauthenticated", async () => {
    mockGetServerSession.mockResolvedValue(null);
    const response = await POST(createRequest({ assignment: "VERIFIER" }), routeContext());
    expect(response.status).toBe(401);
    await expectNothingWritten();
  });

  it("returns 404 for a Verifier who does not hold the Admin assignment", async () => {
    mockGetServerSession.mockResolvedValue({ user: { id: "mod-1", assignments: ["VERIFIER"] } });
    const response = await POST(createRequest({ assignment: "VERIFIER" }), routeContext());
    expect(response.status).toBe(404);
    await expectNothingWritten();
  });

  it("returns 400 for an invalid assignment value", async () => {
    const response = await POST(createRequest({ assignment: "SUPERADMIN" }), routeContext());
    expect(response.status).toBe(400);
    await expectNothingWritten();
  });

  it("returns 400 when assignment is missing from the body", async () => {
    const response = await POST(createRequest({}), routeContext());
    expect(response.status).toBe(400);
    await expectNothingWritten();
  });

  it("grants VERIFIER immediately, records the audit entry, and notifies the user", async () => {
    const response = await POST(createRequest({ assignment: "VERIFIER" }), routeContext());
    const data = await response.json();

    expect(response.status).toBe(201);
    expect(data).toEqual({ userId: "user-2", assignment: "VERIFIER", action: "GRANTED" });
    expect(await world.held()).toEqual(["user-2:VERIFIER"]);
    expect(await world.audits()).toEqual([
      expect.objectContaining({ userId: "user-2", assignment: "VERIFIER", action: "GRANTED", actedById: "admin-1", reason: null }),
    ]);
    expect(await world.notifications()).toHaveLength(1);
  });

  it("is idempotent: granting an already-held VERIFIER assignment succeeds without erroring", async () => {
    await world.reset({ held: [["user-2", "VERIFIER"]] });
    const response = await POST(createRequest({ assignment: "VERIFIER" }), routeContext());
    expect(response.status).toBe(201);
    expect(await world.held()).toEqual(["user-2:VERIFIER"]);
  });

  it("does not grant ADMIN directly: it opens a PENDING request instead", async () => {
    const response = await POST(createRequest({ assignment: "ADMIN" }), routeContext());
    const data = await response.json();
    const [opened] = await world.requests();

    expect(response.status).toBe(202);
    expect(data).toEqual({ userId: "user-2", assignment: "ADMIN", action: "PROPOSED", requestId: opened.id });
    expect(opened).toMatchObject({ userId: "user-2", proposedById: "admin-1", proposedReason: null, outcome: "PENDING" });
    expect(await world.audits()).toEqual([
      expect.objectContaining({ userId: "user-2", assignment: "ADMIN", action: "PROPOSED", actedById: "admin-1", reason: null }),
    ]);
    expect(await world.held()).toEqual([]);
  });

  it("refuses proposing ADMIN for someone who already holds it", async () => {
    await world.reset({ held: [["user-2", "ADMIN"]] });
    const response = await POST(createRequest({ assignment: "ADMIN" }), routeContext());
    const data = await response.json();

    expect(response.status).toBe(409);
    expect(data.code).toBe("ASSIGNMENT_ALREADY_GRANTED");
    expect(await world.requests()).toEqual([]);
  });

  it("refuses a second ADMIN proposal while one is already pending", async () => {
    await world.reset({ requests: [{ userId: "user-2", proposedById: "admin-2" }] });
    const response = await POST(createRequest({ assignment: "ADMIN" }), routeContext());
    const data = await response.json();

    expect(response.status).toBe(409);
    expect(data.code).toBe("ASSIGNMENT_GRANT_ALREADY_PENDING");
  });

  it("does not notify, and surfaces an error, if the audit write fails inside the transaction", async () => {
    // An actor who does not exist: the audit entry's foreign key refuses it.
    mockGetServerSession.mockResolvedValue({ user: { id: "ghost", assignments: ["ADMIN"] } });
    const response = await POST(createRequest({ assignment: "VERIFIER" }), routeContext());
    expect(response.status).toBe(500);
    await expectNothingWritten();
  });
});

const mockDeleteRequestSession = getServerSession as unknown as Mock;

function deleteRequest(body: unknown): NextRequest {
  return new NextRequest("http://localhost:3000/api/admin/users/user-2/assignments", {
    method: "DELETE",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
}

describe.skipIf(!TEST_DATABASE_URL)("DELETE /api/admin/users/[id]/assignments", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockDeleteRequestSession.mockResolvedValue({ user: { id: "admin-1", assignments: ["ADMIN"] } });
    await world.reset({ held: [["user-2", "VERIFIER"]] });
  });

  it("returns 401 when unauthenticated", async () => {
    mockDeleteRequestSession.mockResolvedValue(null);
    const response = await DELETE(deleteRequest({ assignment: "VERIFIER" }), routeContext());
    expect(response.status).toBe(401);
    await expectNothingWritten(["user-2:VERIFIER"]);
  });

  it("returns 404 for an ADMIN-ranked user who does not hold the ADMIN assignment", async () => {
    mockDeleteRequestSession.mockResolvedValue({ user: { id: "someone-1", assignments: [] } });
    const response = await DELETE(deleteRequest({ assignment: "VERIFIER" }), routeContext());
    expect(response.status).toBe(404);
    await expectNothingWritten(["user-2:VERIFIER"]);
  });

  it("returns 400 for an invalid assignment value", async () => {
    const response = await DELETE(deleteRequest({ assignment: "SUPERADMIN" }), routeContext());
    expect(response.status).toBe(400);
    await expectNothingWritten(["user-2:VERIFIER"]);
  });

  it.each(["ADMIN", "VERIFIER"] as const)("refuses to let an admin revoke their own %s assignment", async (assignment) => {
    await world.reset({ held: [["admin-1", assignment]] });
    const response = await DELETE(deleteRequest({ assignment }), routeContext("admin-1"));
    const data = await response.json();

    expect(response.status).toBe(403);
    expect(data.code).toBe("ASSIGNMENT_SELF_REVOKE");
    await expectNothingWritten([`admin-1:${assignment}`]);
  });

  it("returns 404 when the user does not currently hold the assignment", async () => {
    await world.reset();
    const response = await DELETE(deleteRequest({ assignment: "VERIFIER" }), routeContext());

    expect(response.status).toBe(404);
    await expectNothingWritten();
  });

  it("revokes the assignment, records the audit entry, and notifies the user", async () => {
    const response = await DELETE(deleteRequest({ assignment: "VERIFIER" }), routeContext());
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data).toEqual({ userId: "user-2", assignment: "VERIFIER", action: "REVOKED" });
    expect(await world.held()).toEqual([]);
    expect(await world.audits()).toEqual([
      expect.objectContaining({ userId: "user-2", assignment: "VERIFIER", action: "REVOKED", actedById: "admin-1", reason: null }),
    ]);
    expect(await world.notifications()).toHaveLength(1);
  });

  it("refuses to revoke the last ADMIN assignment, even when acted on by a different admin", async () => {
    await world.reset({ held: [["user-2", "ADMIN"]] });

    const response = await DELETE(deleteRequest({ assignment: "ADMIN" }), routeContext("user-2"));
    const data = await response.json();

    expect(response.status).toBe(409);
    expect(data.code).toBe("LAST_ADMIN_ASSIGNMENT");
    await expectNothingWritten(["user-2:ADMIN"]);
  });

  it("does not check ADMIN headcount when revoking a non-ADMIN assignment", async () => {
    const response = await DELETE(deleteRequest({ assignment: "VERIFIER" }), routeContext());

    expect(response.status).toBe(200);
    expect(world.statements.filter((q) => /count\(/i.test(q))).toEqual([]);
  });

  it("allows revoking an ADMIN assignment when more than one ADMIN holder remains", async () => {
    await world.reset({ held: [["user-2", "ADMIN"], ["admin-1", "ADMIN"]] });

    const response = await DELETE(deleteRequest({ assignment: "ADMIN" }), routeContext("user-2"));

    expect(response.status).toBe(200);
    expect(await world.held()).toEqual(["admin-1:ADMIN"]);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("GET /api/admin/users/[id]/assignments (audit trail)", () => {
  function get() {
    return GET(new NextRequest("http://localhost:3000/api/admin/users/user-2/assignments"), routeContext());
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mockGetServerSession.mockResolvedValue({ user: { id: "admin-1", assignments: ["ADMIN"] } });
    await world.reset();
    await holder.db.insert(assignmentAuditEntry).values([
      { id: "a-1", userId: "user-2", assignment: "ADMIN", action: "PROPOSED", actedById: "admin-1", actedAt: new Date("2026-09-29T00:00:00Z") },
      { id: "a-2", userId: "user-2", assignment: "ADMIN", action: "GRANTED", actedById: "admin-2", actedAt: new Date("2026-09-30T00:00:00Z") },
      { id: "a-other", userId: "admin-3", assignment: "ADMIN", action: "GRANTED", actedById: "admin-2" },
    ]);
    world.statements.length = 0;
  });

  it("returns 401 when unauthenticated", async () => {
    mockGetServerSession.mockResolvedValue(null);
    expect((await get()).status).toBe(401);
    expect(world.statements).toEqual([]);
  });

  it("returns 404 for a Verifier who does not hold the Admin assignment", async () => {
    mockGetServerSession.mockResolvedValue({ user: { id: "v-1", assignments: ["VERIFIER"] } });
    expect((await get()).status).toBe(404);
    expect(world.statements).toEqual([]);
  });

  it("lets an Admin read the user's trail, newest first, with who and when", async () => {
    const response = await get();
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.entries.map((e: { id: string }) => e.id)).toEqual(["a-2", "a-1"]);
    expect(data.entries[0]).toEqual({
      id: "a-2",
      assignment: "ADMIN",
      action: "GRANTED",
      actedById: "admin-2",
      actedByName: "Admin Two",
      actedAt: "2026-09-30T00:00:00.000Z",
      reason: null,
    });
  });
});
