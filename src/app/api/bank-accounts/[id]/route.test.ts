// @vitest-environment node
import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import { NextRequest } from "next/server";
import {
  bankAccountRow,
  bankAccountVerificationRequestRow,
} from "../../../../../tests/support/in-memory-campaign-db";
import { setUpBankAccountDb, TEST_DATABASE_URL } from "../../../../../tests/support/bank-account-world";

/**
 * DELETE-only on `/api/bank-accounts/[id]` (decision 5): PATCH and PUT are
 * explicit 405s, proof that editing a Bank Account is unreachable through
 * this route, not merely unimplemented.
 */
const holder = vi.hoisted(() => ({ db: null as unknown as import("@/db").Database }));
const world = setUpBankAccountDb("api_bankaccounts_id_route", holder);

vi.mock("@/lib/auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/db", () => ({
  get db() {
    return holder.db;
  },
}));

import { DELETE, PATCH, PUT } from "./route";
import { getServerSession } from "@/lib/auth";

const mockSession = getServerSession as unknown as Mock;
const url = (id: string) => `http://localhost:3000/api/bank-accounts/${id}`;
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

function del(id: string): Promise<Response> {
  return DELETE(new NextRequest(url(id), { method: "DELETE" }), ctx(id));
}

beforeEach(async () => {
  vi.clearAllMocks();
  await world.reset({ bankAccounts: [bankAccountRow()] });
  mockSession.mockResolvedValue({ user: { id: "owner-1" } });
});

describe.skipIf(!TEST_DATABASE_URL)("DELETE /api/bank-accounts/[id]", () => {
  it("answers 401 when signed out", async () => {
    mockSession.mockResolvedValue(null);
    expect((await del("bank-account-1")).status).toBe(401);
  });

  it("deletes the owner's own unverified, unsubmitted account, answering 204", async () => {
    const res = await del("bank-account-1");
    expect(res.status).toBe(204);
    expect((await world.accounts())).toHaveLength(0);
  });

  it("refuses to delete another owner's account", async () => {
    mockSession.mockResolvedValue({ user: { id: "someone-else" } });
    const res = await del("bank-account-1");
    expect(res.status).toBe(404);
    expect((await world.accounts())).toHaveLength(1);
  });

  it("refuses when a PENDING request row exists", async () => {
    await world.reset({
      bankAccounts: [bankAccountRow()],
      bankAccountVerificationRequests: [bankAccountVerificationRequestRow({ outcome: "PENDING" })],
    });
    const res = await del("bank-account-1");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("BANK_ACCOUNT_NOT_DELETABLE");
    expect((await world.accounts())).toHaveLength(1);
  });

  it("refuses when a REJECTED request row exists -- not only a PENDING one", async () => {
    await world.reset({
      bankAccounts: [bankAccountRow()],
      bankAccountVerificationRequests: [bankAccountVerificationRequestRow({ outcome: "REJECTED" })],
    });
    const res = await del("bank-account-1");
    expect(res.status).toBe(409);
    expect((await world.accounts())).toHaveLength(1);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("PATCH and PUT /api/bank-accounts/[id] (decision 5: no edit path at all)", () => {
  it("PATCH answers 405, leaving the account's fields unchanged", async () => {
    const res = await PATCH();
    expect(res.status).toBe(405);
    expect((await world.account("bank-account-1"))).toMatchObject({
      bankCode: "bca",
      accountName: "Siti Fundraiser",
    });
  });

  it("PUT answers 405, leaving the account's fields unchanged", async () => {
    const res = await PUT();
    expect(res.status).toBe(405);
    expect((await world.account("bank-account-1"))).toMatchObject({
      bankCode: "bca",
      accountName: "Siti Fundraiser",
    });
  });
});
