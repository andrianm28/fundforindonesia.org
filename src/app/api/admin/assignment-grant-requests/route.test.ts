// @vitest-environment node
import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import { NextRequest } from "next/server";
import type { Database } from "@/db";
import { setUpAssignmentDb, TEST_DATABASE_URL } from "../../../../../tests/support/assignment-world";

/**
 * GET /api/admin/assignment-grant-requests (ticket 07/20): the Admin queue
 * of PENDING ADMIN grant proposals, so a different Admin can see what is
 * waiting for them to confirm.
 */

vi.mock("@/lib/auth", () => ({ getServerSession: vi.fn() }));
const holder = vi.hoisted(() => ({}) as { db: Database });
vi.mock("@/db", () => ({
  get db() {
    return holder.db;
  },
}));

import { getServerSession } from "@/lib/auth";
import { GET } from "./route";

const world = setUpAssignmentDb("queue", holder);
const mockSession = getServerSession as unknown as Mock;

function get(): Promise<Response> {
  return GET(new NextRequest("http://localhost:3000/api/admin/assignment-grant-requests"));
}

describe.skipIf(!TEST_DATABASE_URL)("GET /api/admin/assignment-grant-requests", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockSession.mockResolvedValue({ user: { id: "admin-1", assignments: ["ADMIN"] } });
    await world.reset({
      requests: [
        { id: "req-1", userId: "user-2", proposedById: "admin-2", proposedAt: new Date("2026-09-28T00:00:00Z") },
      ],
    });
  });

  it("returns 401 when unauthenticated", async () => {
    mockSession.mockResolvedValue(null);
    expect((await get()).status).toBe(401);
  });

  it("returns 404 without the ADMIN assignment", async () => {
    mockSession.mockResolvedValue({ user: { id: "someone-1", assignments: [] } });
    expect((await get()).status).toBe(404);
  });

  it("lists PENDING requests oldest first", async () => {
    const response = await get();
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.requests).toHaveLength(1);
    expect(data.requests[0]).toMatchObject({ id: "req-1", userId: "user-2", userName: "User Two", proposedById: "admin-2" });
  });
});
