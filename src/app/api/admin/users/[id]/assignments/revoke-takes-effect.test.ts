// @vitest-environment node
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { PrismaPg } from "@prisma/adapter-pg";
import type { Database } from "@/db";
import { PrismaClient } from "@/generated/prisma/client";
import { setUpAssignmentDb, TEST_DATABASE_URL } from "../../../../../../../tests/support/assignment-world";

/**
 * Ticket 42 AC 3, proved at the public seam (ticket 44): once an Admin revokes
 * an assignment through DELETE /api/admin/users/[id]/assignments, the very next
 * request from that user to a route guarded by it is a 403.
 *
 * Nothing between the revocation and the guarded route is stubbed except the
 * cookie: `getServerSession` below runs the REAL `jwt` and `session` callbacks
 * of `authOptions` (the per-request refresh that reads assignments fresh, through
 * Prisma), over a real Postgres that the REAL `revokeAssignment` writes to
 * through Drizzle (drizzle-migration 04). The token is the one issued at login and is
 * never rebuilt, which is the stale-session case the ticket worries about.
 */

const holder = vi.hoisted(() => ({}) as { db: Database; prisma: PrismaClient });
vi.mock("@/db", () => ({
  get db() {
    return holder.db;
  },
}));
vi.mock("@/lib/prisma", () => ({
  get prisma() {
    return holder.prisma;
  },
}));

const world = setUpAssignmentDb("revoke_effect", holder);

beforeAll(() => {
  if (!TEST_DATABASE_URL) return;
  // The same database the Drizzle writes go to.
  holder.prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: world.pool().options.connectionString! }),
  });
});

afterAll(async () => {
  await holder.prisma?.$disconnect();
});

// The acting person, as the session cookie names them. Only the cookie is
// replaced: the session is built by the real next-auth callbacks.
let cookieUserId: string | null = null;
vi.mock("@/lib/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
  return {
    ...actual,
    getServerSession: async () => {
      if (!cookieUserId) return null;
      const token = await actual.authOptions.callbacks!.jwt!({
        // Signed in by code: operator authority needs it (ADR 0026).
        token: { id: cookieUserId, amr: "email-otp" } as never,
        user: undefined as never,
        account: null,
        profile: undefined,
        trigger: undefined,
      } as never);
      return actual.authOptions.callbacks!.session!({
        session: { user: {}, expires: "2099-01-01" } as never,
        token,
        newSession: undefined,
        trigger: "update",
      } as never);
    },
  };
});

import { DELETE, GET as auditTrail } from "./route";
import { GET as verifierQueue } from "@/app/api/moderasi/bank-accounts/route";

function revokeRequest(userId: string, assignment: string) {
  return DELETE(
    new NextRequest(`http://localhost:3000/api/admin/users/${userId}/assignments`, {
      method: "DELETE",
      body: JSON.stringify({ assignment }),
      headers: { "Content-Type": "application/json" },
    }),
    { params: Promise.resolve({ id: userId }) },
  );
}

function auditTrailRequest(userId: string) {
  return auditTrail(new NextRequest(`http://localhost:3000/api/admin/users/${userId}/assignments`), {
    params: Promise.resolve({ id: userId }),
  });
}

function verifierQueueRequest() {
  return verifierQueue(new NextRequest("http://localhost:3000/api/moderasi/bank-accounts"));
}

describe.skipIf(!TEST_DATABASE_URL)("a revoked assignment stops working on the very next request", () => {
  beforeEach(async () => {
    await world.reset({
      held: [
        ["admin-1", "ADMIN"],
        ["admin-2", "ADMIN"],
        ["admin-3", "VERIFIER"],
        ["user-2", "VERIFIER"],
        ["user-2", "ADMIN"],
      ],
    });
    cookieUserId = null;
  });

  it("answers 404 to a revoked Verifier on a Verifier-guarded route, having answered 200 before", async () => {
    cookieUserId = "admin-3";
    expect((await verifierQueueRequest()).status).toBe(200);

    cookieUserId = "admin-1";
    expect((await revokeRequest("admin-3", "VERIFIER")).status).toBe(200);

    cookieUserId = "admin-3";
    expect((await verifierQueueRequest()).status).toBe(404);
  });

  it("answers 404 to a revoked Admin on an Admin-guarded route, having answered 200 before", async () => {
    cookieUserId = "admin-2";
    expect((await auditTrailRequest("admin-1")).status).toBe(200);

    cookieUserId = "admin-1";
    expect((await revokeRequest("admin-2", "ADMIN")).status).toBe(200);

    cookieUserId = "admin-2";
    expect((await auditTrailRequest("admin-1")).status).toBe(404);
  });

  it("removes only the revoked assignment: a user who holds both keeps the other", async () => {
    cookieUserId = "admin-1";
    expect((await revokeRequest("user-2", "VERIFIER")).status).toBe(200);

    cookieUserId = "user-2";
    expect((await verifierQueueRequest()).status).toBe(404);
    expect((await auditTrailRequest("admin-1")).status).toBe(200);
  });
});
