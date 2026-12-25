// @vitest-environment node
import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import { NextRequest } from "next/server";
import {
  bankAccountRow,
  bankAccountVerificationRequestRow,
  userRow,
} from "../../../../../tests/support/in-memory-campaign-db";
import { setUpBankAccountDb, TEST_DATABASE_URL } from "../../../../../tests/support/bank-account-world";

/** The Verifier queue (ticket 16, flow step 3): gated on the VERIFIER assignment, masked number only. */
const holder = vi.hoisted(() => ({ db: null as unknown as import("@/db").Database }));
const world = setUpBankAccountDb("api_moderasi_bankaccounts_rout", holder);

vi.mock("@/lib/auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/db", () => ({
  get db() {
    return holder.db;
  },
}));

import { GET } from "./route";
import { getServerSession } from "@/lib/auth";

const mockSession = getServerSession as unknown as Mock;
const URL = "http://localhost:3000/api/moderasi/bank-accounts";

function get(): Promise<Response> {
  return GET(new NextRequest(URL));
}

beforeEach(async () => {
  vi.clearAllMocks();
  await world.reset({
    users: [userRow({ id: "owner-1", name: "Siti Fundraiser" })],
    bankAccounts: [bankAccountRow()],
    bankAccountVerificationRequests: [bankAccountVerificationRequestRow()],
  });
  mockSession.mockResolvedValue({ user: { id: "verifier-1", assignments: ["VERIFIER"] } });
});

describe.skipIf(!TEST_DATABASE_URL)("GET /api/moderasi/bank-accounts", () => {
  it("answers 401 when signed out", async () => {
    mockSession.mockResolvedValue(null);
    expect((await get()).status).toBe(401);
  });

  it("answers 404 for someone without the VERIFIER assignment", async () => {
    mockSession.mockResolvedValue({ user: { id: "admin-1", assignments: ["ADMIN"] } });
    expect((await get()).status).toBe(404);
  });

  it("lists PENDING requests with the account's owner, bank code, name and masked number only", async () => {
    const res = await get();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.requests).toHaveLength(1);
    expect(body.requests[0]).toMatchObject({
      id: "bank-account-verification-1",
      bankAccount: { bankCode: "bca", accountName: "Siti Fundraiser", ownerName: "Siti Fundraiser", maskedNumber: "****7890" },
    });
    expect(JSON.stringify(body)).not.toContain("1234567890");
  });

  it("does not list an already-decided request", async () => {
    await world.reset({
      bankAccounts: [bankAccountRow()],
      bankAccountVerificationRequests: [bankAccountVerificationRequestRow({ outcome: "APPROVED" })],
    });

    const body = await (await get()).json();
    expect(body.requests).toHaveLength(0);
  });
});
