// @vitest-environment node
import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import { NextRequest } from "next/server";
import type { Database } from "@/db";
import { setUpAssignmentDb, TEST_DATABASE_URL } from "../../../../../../../tests/support/assignment-world";

/**
 * POST /api/admin/assignment-grant-requests/[requestId]/decision (ticket
 * 07/20): the second Admin's half of the two-person ADMIN grant.
 *
 *   { decision: "confirm" }           -- grants ADMIN; a DIFFERENT Admin only.
 *   { decision: "withdraw" }          -- the proposer cancels their own proposal.
 *
 * The route owns only the ADMIN assignment gate and the HTTP shape; the
 * two-person rule and the conditional write live in @/lib/assignments, run
 * here against a real Postgres (drizzle-migration 04).
 */

vi.mock("@/lib/auth", () => ({ getServerSession: vi.fn() }));

const holder = vi.hoisted(() => ({}) as { db: Database });
vi.mock("@/db", () => ({
  get db() {
    return holder.db;
  },
}));

import { getServerSession } from "@/lib/auth";
import { POST } from "./route";

const world = setUpAssignmentDb("decision", holder);
const mockSession = getServerSession as unknown as Mock;
const PENDING = { id: "req-1", userId: "user-2", proposedById: "admin-1" };

function post(body: unknown): Promise<Response> {
  return POST(
    new NextRequest("http://localhost:3000/api/admin/assignment-grant-requests/req-1/decision", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ requestId: "req-1" }) }
  );
}

describe.skipIf(!TEST_DATABASE_URL)("POST /api/admin/assignment-grant-requests/[requestId]/decision", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockSession.mockResolvedValue({ user: { id: "admin-2", assignments: ["ADMIN"] } });
    await world.reset({ requests: [PENDING] });
  });

  it("returns 401 when unauthenticated", async () => {
    mockSession.mockResolvedValue(null);
    expect((await post({ decision: "confirm" })).status).toBe(401);
  });

  it("returns 404 without the ADMIN assignment", async () => {
    mockSession.mockResolvedValue({ user: { id: "someone-1", assignments: [] } });
    expect((await post({ decision: "confirm" })).status).toBe(404);
  });

  it("returns 400 for an unrecognised decision", async () => {
    const response = await post({ decision: "approve" });
    expect(response.status).toBe(400);
  });

  it("confirms the grant, granting ADMIN", async () => {
    const response = await post({ decision: "confirm" });
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data).toEqual({ requestId: "req-1", userId: "user-2", action: "GRANTED" });
    expect(await world.held()).toEqual(["user-2:ADMIN"]);
  });

  it("refuses confirming when the acting Admin is the proposer", async () => {
    mockSession.mockResolvedValue({ user: { id: "admin-1", assignments: ["ADMIN"] } });
    const response = await post({ decision: "confirm" });
    const data = await response.json();

    expect(response.status).toBe(403);
    expect(data.code).toBe("ASSIGNMENT_SELF_CONFIRMATION");
    expect(await world.held()).toEqual([]);
  });

  it("refuses confirming when the acting Admin is the grantee", async () => {
    mockSession.mockResolvedValue({ user: { id: "user-2", assignments: ["ADMIN"] } });
    const response = await post({ decision: "confirm" });
    const data = await response.json();

    expect(response.status).toBe(403);
    expect(data.code).toBe("ASSIGNMENT_SELF_CONFIRMATION");
  });

  it("returns 404 for a request that does not exist", async () => {
    await world.reset();
    const response = await post({ decision: "confirm" });
    expect(response.status).toBe(404);
  });

  it("returns 409 confirming a request already decided under a race", async () => {
    await world.reset({ requests: [{ ...PENDING, outcome: "WITHDRAWN" }] });
    const response = await post({ decision: "confirm" });
    const data = await response.json();
    expect(response.status).toBe(409);
    expect(data.code).toBe("ASSIGNMENT_GRANT_NOT_PENDING");
  });

  it("lets the proposer withdraw their own pending proposal", async () => {
    mockSession.mockResolvedValue({ user: { id: "admin-1", assignments: ["ADMIN"] } });
    const response = await post({ decision: "withdraw" });
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data).toEqual({ requestId: "req-1", userId: "user-2", action: "WITHDRAWN" });
    expect(await world.held()).toEqual([]);
  });

  it("refuses withdrawing someone else's proposal", async () => {
    const response = await post({ decision: "withdraw" });
    const data = await response.json();
    expect(response.status).toBe(403);
    expect(data.code).toBe("ASSIGNMENT_GRANT_NOT_OWN_PROPOSAL");
  });
});
