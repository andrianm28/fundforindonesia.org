// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { NextRequest } from "next/server";
import { userAssignment } from "@/db/schema";
import { addUser } from "../../../../../tests/support/moderation-world";
import {
  createRealDrizzleDb,
  TEST_DATABASE_URL,
  useFieldKeys,
  type RealDrizzleDb,
} from "../../../../../tests/support/real-drizzle-db";

const { holder } = vi.hoisted(() => ({ holder: { db: null as unknown as object } }));
vi.mock("@/db", () => ({ db: new Proxy({}, { get: (_t, key) => Reflect.get(holder.db, key) }) }));
vi.mock("@/lib/auth", () => ({
  getServerSession: vi.fn(),
}));

import { getServerSession } from "@/lib/auth";
import { GET } from "./route";

const mockGetServerSession = getServerSession as unknown as Mock;

const ask = (query = "") => GET(new NextRequest(`http://localhost:3000/api/admin/users${query}`));
const at = (day: number) => new Date(`2026-09-0${day}T00:00:00.000Z`);

describe.skipIf(!TEST_DATABASE_URL)("GET /api/admin/users -- against real Postgres", () => {
  if (!TEST_DATABASE_URL) {
    console.warn("[admin users] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.");
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb("admin_users");
    holder.db = world.db;
    await addUser(world.db, "u1", "Sari", { createdAt: at(1) });
    await addUser(world.db, "u2", "Budi", { createdAt: at(2) });
    await addUser(world.db, "u3", "a_b%c\\d", { createdAt: at(3) });
    await addUser(world.db, "u4", "aXbYcZd", { createdAt: at(4) });
    await world.db.insert(userAssignment).values([
      { userId: "u1", assignment: "VERIFIER" },
      { userId: "u1", assignment: "ADMIN" },
      { userId: "u2", assignment: "ADMIN" },
    ]);
  });
  afterAll(async () => {
    await world?.drop();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetServerSession.mockResolvedValue({ user: { id: "admin-1", assignments: ["ADMIN"] } });
  });

  const found = async (query: string) => (await (await ask(query)).json()).users.map((u: { id: string }) => u.id);

  it("returns 401 when unauthenticated", async () => {
    mockGetServerSession.mockResolvedValue(null);
    expect((await ask()).status).toBe(401);
  });

  it("returns 404 for a Verifier who does not hold the Admin assignment", async () => {
    mockGetServerSession.mockResolvedValue({ user: { id: "mod-1", assignments: ["VERIFIER"] } });
    expect((await ask()).status).toBe(404);
  });

  it("returns 404 for a user who does not hold the ADMIN assignment", async () => {
    mockGetServerSession.mockResolvedValue({ user: { id: "someone-1", assignments: [] } });
    expect((await ask()).status).toBe(404);
  });

  // The Role hierarchy and the self-claimed verification are retired
  // (retire-role-hierarchy): the list shows what grants power, the
  // assignments, and nothing else. The address comes back decrypted for the
  // panel (ADR 0012), and no ciphertext or HMAC travels with it.
  it("lists accounts newest first with each one's assignments and address, and nothing else", async () => {
    const response = await ask("?limit=2&page=2");

    expect(response.status).toBe(200);
    const body = await response.json();
    body.users[1].assignments.sort();
    expect(body).toEqual({
      users: [
        { id: "u2", name: "Budi", email: "u2@example.test", createdAt: at(2).toISOString(), assignments: ["ADMIN"] },
        { id: "u1", name: "Sari", email: "u1@example.test", createdAt: at(1).toISOString(), assignments: ["ADMIN", "VERIFIER"] },
      ],
      pagination: { page: 2, limit: 2, total: 4, totalPages: 2 },
    });
  });

  // Assignments are matched to accounts afterwards, so only the query shows what was read.
  it("reads the assignments of the listed accounts only", async () => {
    const queries = vi.spyOn(world.pool, "query");
    await ask("?limit=1&page=3");
    const held = queries.mock.calls.filter(([q]) => /from "UserAssignment"/.test((q as unknown as { text: string }).text));
    expect(held.map((call) => (call as unknown[])[1])).toEqual([["u2"]]);
    queries.mockRestore();
  });

  // A ciphertext is a randomized value, so a substring match against it is
  // meaningless. An address the Admin types is looked up whole, by its HMAC.
  it("finds one account by the address an Admin types, through the HMAC", async () => {
    const body = await (await ask("?search=U2@Example.test")).json();
    expect(body.users.map((u: { id: string }) => u.id)).toEqual(["u2"]);
    expect(body.pagination.total).toBe(1);
  });

  it("searches names, not addresses, for anything that is not an address, whatever its case", async () => {
    expect(await found("?search=sAr")).toEqual(["u1"]);
    expect(await found("?search=example")).toEqual([]);
    expect((await (await ask("?search=bud")).json()).pagination.total).toBe(1);
  });

  it("keeps % and _ in a name search as wildcards, as Prisma's contains did", async () => {
    expect(await found("?search=s_r")).toEqual(["u1"]);
    expect(await found("?search=s%25r")).toEqual(["u1"]);
  });

  it.each(["?page=x", "?limit=x"])("fails %s rather than answering every account", async (query) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await ask(query)).status).toBe(500);
  });
});
