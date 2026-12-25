import { beforeEach, describe, it, expect } from "vitest";
import type { Database } from "@/db";
import * as bankAccountVerification from "./bank-account-verification";
import {
  createBankAccount,
  decideBankAccountVerification,
  deleteBankAccount,
  reinstateBankAccountVerification,
  revokeBankAccountVerification,
  revokedBankAccounts,
  submitBankAccountVerification,
  verifiedBankAccounts,
  withdrawBankAccountVerification,
} from "./bank-account-verification";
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
import { readBankAccountNumber } from "./contact-fields";
import { TeamMemberMoneyAccessError } from "./money/errors";
import {
  bankAccountRevocationRow,
  bankAccountRow,
  bankAccountVerificationRequestRow,
} from "../../tests/support/in-memory-campaign-db";
import { setUpBankAccountDb, TEST_DATABASE_URL } from "../../tests/support/bank-account-world";
import { blockedStatements } from "../../tests/support/lock-wait";

/**
 * A person creates their own Bank Account, submits it to a Verifier, and may
 * withdraw or delete it; a Verifier decides a submission (ticket 16; ADR
 * 0018). The three tests decision 5 requires -- delete succeeds with no
 * request row, delete is refused with a REJECTED row as well as a PENDING
 * one, and edit is unreachable -- are marked below.
 */
const NOW = new Date("2026-09-28T10:00:00Z");

const holder = {} as { db: Database };
const world = setUpBankAccountDb("service", holder);

/** A fresh database state; returns the handle the commands run on. */
async function db(seed: Parameters<typeof world.reset>[0] = {}) {
  await world.reset(seed);
  return holder.db;
}

describe.skipIf(!TEST_DATABASE_URL)("createBankAccount", () => {
  it("creates the account unverified, sealing the number and never storing it in plaintext", async () => {
    const store = await db();

    const account = await createBankAccount(store, {
      ownerId: "owner-1",
      bankCode: "bca",
      accountName: "Siti Fundraiser",
      accountNumber: "9988776655",
    });

    expect(account.verifiedAt).toBeNull();
    expect(account.ownerId).toBe("owner-1");
    expect((account as unknown as Record<string, unknown>).accountNumber).toBeUndefined();
    expect(readBankAccountNumber(account)).toBe("9988776655");
  });

  it("refuses a blank field", async () => {
    const store = await db();
    await expect(
      createBankAccount(store, { ownerId: "owner-1", bankCode: "", accountName: "Siti", accountNumber: "123" })
    ).rejects.toBeInstanceOf(InvalidBankAccountError);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("submitBankAccountVerification", () => {
  it("opens a PENDING request and notifies the owner", async () => {
    const store = await db({ bankAccounts: [bankAccountRow()] });

    const request = await submitBankAccountVerification(store, {
      accountId: "bank-account-1",
      ownerId: "owner-1",
      now: NOW,
    });

    expect(request.outcome).toBe("PENDING");
    expect(request.bankAccountId).toBe("bank-account-1");
    expect((await world.notifications())).toEqual([expect.objectContaining({ userId: "owner-1" })]);
  });

  it("refuses another account's owner", async () => {
    const store = await db({ bankAccounts: [bankAccountRow()] });
    await expect(
      submitBankAccountVerification(store, { accountId: "bank-account-1", ownerId: "someone-else", now: NOW })
    ).rejects.toBeInstanceOf(BankAccountNotFoundError);
  });

  it("refuses an already-verified account (decision 1: checked once)", async () => {
    const store = await db({ bankAccounts: [bankAccountRow({ verifiedAt: NOW })] });
    await expect(
      submitBankAccountVerification(store, { accountId: "bank-account-1", ownerId: "owner-1", now: NOW })
    ).rejects.toBeInstanceOf(BankAccountAlreadyVerifiedError);
  });

  it("refuses a second submission while one is already PENDING", async () => {
    const store = await db({
      bankAccounts: [bankAccountRow()],
      bankAccountVerificationRequests: [bankAccountVerificationRequestRow()],
    });
    await expect(
      submitBankAccountVerification(store, { accountId: "bank-account-1", ownerId: "owner-1", now: NOW })
    ).rejects.toBeInstanceOf(BankAccountVerificationAlreadyPendingError);
  });

  it("refuses the loser of two racing submissions, whose insert hits the one-PENDING index", async () => {
    const store = await db({ bankAccounts: [bankAccountRow()] });
    // A submission that passed the PENDING check but has not committed. Its
    // submitter is another user, so it holds no lock on the owner's own row.
    const other = await world.pool().connect();
    try {
      await other.query("BEGIN");
      await other.query(
        `INSERT INTO "BankAccountVerificationRequest" (id, "bankAccountId", "submittedById") VALUES ('racer', 'bank-account-1', 'verifier-1')`,
      );
      const command = submitBankAccountVerification(store, { accountId: "bank-account-1", ownerId: "owner-1", now: NOW });
      expect(await blockedStatements(world.pool(), 1, command)).toEqual([
        expect.stringMatching(/insert into "BankAccountVerificationRequest"/),
      ]);
      await other.query("COMMIT");
      await expect(command).rejects.toBeInstanceOf(BankAccountVerificationAlreadyPendingError);
    } finally {
      other.release();
    }
    expect(await world.requests()).toHaveLength(1);
    expect(await world.notifications()).toEqual([]);
  });

  it("allows resubmission after a REJECTED request, keeping the old row", async () => {
    const store = await db({
      bankAccounts: [bankAccountRow()],
      bankAccountVerificationRequests: [bankAccountVerificationRequestRow({ outcome: "REJECTED" })],
    });

    const request = await submitBankAccountVerification(store, {
      accountId: "bank-account-1",
      ownerId: "owner-1",
      now: NOW,
    });

    expect(request.outcome).toBe("PENDING");
    expect((await world.requests())).toHaveLength(2);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("withdrawBankAccountVerification", () => {
  it("withdraws the account's own PENDING request", async () => {
    const store = await db({
      bankAccounts: [bankAccountRow()],
      bankAccountVerificationRequests: [bankAccountVerificationRequestRow()],
    });

    const withdrawn = await withdrawBankAccountVerification(store, {
      accountId: "bank-account-1",
      ownerId: "owner-1",
      now: NOW,
    });

    expect(withdrawn.outcome).toBe("WITHDRAWN");
    expect((await world.requests())[0]).toMatchObject({ outcome: "WITHDRAWN", decidedById: "owner-1" });
  });

  it("refuses when there is nothing PENDING to withdraw", async () => {
    const store = await db({ bankAccounts: [bankAccountRow()] });
    await expect(
      withdrawBankAccountVerification(store, { accountId: "bank-account-1", ownerId: "owner-1", now: NOW })
    ).rejects.toBeInstanceOf(BankAccountVerificationNotPendingError);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("deleteBankAccount (decision 5's proof)", () => {
  it("succeeds when verifiedAt is null and there is no request row", async () => {
    const store = await db({ bankAccounts: [bankAccountRow()] });

    await deleteBankAccount(store, { accountId: "bank-account-1", ownerId: "owner-1" });

    expect((await world.accounts())).toHaveLength(0);
  });

  it("is refused when a PENDING request row exists", async () => {
    const store = await db({
      bankAccounts: [bankAccountRow()],
      bankAccountVerificationRequests: [bankAccountVerificationRequestRow({ outcome: "PENDING" })],
    });
    await expect(
      deleteBankAccount(store, { accountId: "bank-account-1", ownerId: "owner-1" })
    ).rejects.toBeInstanceOf(BankAccountNotDeletableError);
    expect((await world.accounts())).toHaveLength(1);
  });

  it("is refused when a REJECTED request row exists -- not only a PENDING one", async () => {
    const store = await db({
      bankAccounts: [bankAccountRow()],
      bankAccountVerificationRequests: [bankAccountVerificationRequestRow({ outcome: "REJECTED" })],
    });
    await expect(
      deleteBankAccount(store, { accountId: "bank-account-1", ownerId: "owner-1" })
    ).rejects.toBeInstanceOf(BankAccountNotDeletableError);
    expect((await world.accounts())).toHaveLength(1);
  });

  it("is refused when the account is already verified", async () => {
    const store = await db({ bankAccounts: [bankAccountRow({ verifiedAt: NOW })] });
    await expect(
      deleteBankAccount(store, { accountId: "bank-account-1", ownerId: "owner-1" })
    ).rejects.toBeInstanceOf(BankAccountNotDeletableError);
  });

  it("refuses another account's owner, the same as a missing account", async () => {
    const store = await db({ bankAccounts: [bankAccountRow()] });
    await expect(
      deleteBankAccount(store, { accountId: "bank-account-1", ownerId: "someone-else" })
    ).rejects.toBeInstanceOf(BankAccountNotFoundError);
    expect((await world.accounts())).toHaveLength(1);
  });
});

describe("edit (decision 5's third proof: there is no edit path at all)", () => {
  it("this module exports no command that updates or edits a BankAccount's fields", () => {
    const commandNames = Object.keys(bankAccountVerification);
    expect(commandNames.some((name) => /update|edit/i.test(name))).toBe(false);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("decideBankAccountVerification", () => {
  async function seed() {
    return await db({
      bankAccounts: [bankAccountRow()],
      bankAccountVerificationRequests: [bankAccountVerificationRequestRow()],
    });
  }

  it("approves, writing verifiedAt on the account exactly once and notifying the owner", async () => {
    const store = await seed();

    const decided = await decideBankAccountVerification(store, {
      requestId: "bank-account-verification-1",
      verifierId: "verifier-1",
      decision: "approve",
      checkedBankCode: "bca",
      documentedAccountName: "Siti Fundraiser",
      note: "Sesuai buku tabungan.",
      now: NOW,
    });

    expect(decided.outcome).toBe("APPROVED");
    expect((await world.account("bank-account-1")).verifiedAt).toEqual(NOW);
    expect((await world.notifications())).toEqual([expect.objectContaining({ userId: "owner-1", title: "Rekening Disetujui" })]);
  });

  it("rejects, requiring a reason and never touching verifiedAt", async () => {
    const store = await seed();

    const decided = await decideBankAccountVerification(store, {
      requestId: "bank-account-verification-1",
      verifierId: "verifier-1",
      decision: "reject",
      reason: "Nama tidak sesuai dokumen.",
      now: NOW,
    });

    expect(decided.outcome).toBe("REJECTED");
    expect(decided.checkedBankCode).toBeNull();
    expect(decided.documentedAccountName).toBeNull();
    expect((await world.account("bank-account-1")).verifiedAt).toBeNull();
  });

  it("refuses approval missing checkedBankCode or documentedAccountName", async () => {
    const store = await seed();
    await expect(
      decideBankAccountVerification(store, {
        requestId: "bank-account-verification-1",
        verifierId: "verifier-1",
        decision: "approve",
        checkedBankCode: "bca",
        now: NOW,
      })
    ).rejects.toBeInstanceOf(BankAccountDecisionInvalidError);
  });

  it("refuses a rejection with no reason", async () => {
    const store = await seed();
    await expect(
      decideBankAccountVerification(store, {
        requestId: "bank-account-verification-1",
        verifierId: "verifier-1",
        decision: "reject",
        now: NOW,
      })
    ).rejects.toBeInstanceOf(BankAccountDecisionInvalidError);
  });

  it("refuses a Verifier deciding their own account (ADR 0018)", async () => {
    const store = await db({
      bankAccounts: [bankAccountRow({ ownerId: "verifier-1" })],
      bankAccountVerificationRequests: [bankAccountVerificationRequestRow({ submittedById: "verifier-1" })],
    });
    await expect(
      decideBankAccountVerification(store, {
        requestId: "bank-account-verification-1",
        verifierId: "verifier-1",
        decision: "approve",
        checkedBankCode: "bca",
        documentedAccountName: "Siti Fundraiser",
        now: NOW,
      })
    ).rejects.toBeInstanceOf(OwnBankAccountVerificationError);
  });

  it("refuses a request that is no longer PENDING", async () => {
    const store = await db({
      bankAccounts: [bankAccountRow()],
      bankAccountVerificationRequests: [bankAccountVerificationRequestRow({ outcome: "WITHDRAWN" })],
    });
    await expect(
      decideBankAccountVerification(store, {
        requestId: "bank-account-verification-1",
        verifierId: "verifier-1",
        decision: "approve",
        checkedBankCode: "bca",
        documentedAccountName: "Siti Fundraiser",
        now: NOW,
      })
    ).rejects.toBeInstanceOf(BankAccountVerificationNotPendingError);
  });

  it("throws when the request does not exist", async () => {
    const store = await db({ bankAccounts: [bankAccountRow()] });
    await expect(
      decideBankAccountVerification(store, {
        requestId: "no-such-request",
        verifierId: "verifier-1",
        decision: "approve",
        checkedBankCode: "bca",
        documentedAccountName: "Siti Fundraiser",
        now: NOW,
      })
    ).rejects.toBeInstanceOf(BankAccountVerificationRequestNotFoundError);
  });
});

/**
 * Ticket 11 (owner decision 2026-09-28, on top of ADR 0018): a Verifier who
 * did not most recently approve the account, and is not its owner, may
 * revoke its verification with a reason.
 */
describe.skipIf(!TEST_DATABASE_URL)("revokeBankAccountVerification", () => {
  async function seedVerified(overrides: Partial<Parameters<typeof bankAccountRow>[0]> = {}) {
    return await db({
      bankAccounts: [bankAccountRow({ verifiedAt: NOW, ...overrides })],
      bankAccountVerificationRequests: [
        bankAccountVerificationRequestRow({ outcome: "APPROVED", decidedById: "verifier-1", decidedAt: NOW }),
      ],
    });
  }

  it("clears verifiedAt, writes a REVOKED row and notifies the owner, when a different Verifier revokes", async () => {
    const store = await seedVerified();

    const revocation = await revokeBankAccountVerification(store, {
      accountId: "bank-account-1",
      verifierId: "verifier-2",
      reason: "Rekening dilaporkan bermasalah.",
      now: NOW,
    });

    expect(revocation.action).toBe("REVOKED");
    expect(revocation.actorId).toBe("verifier-2");
    expect((await world.account("bank-account-1")).verifiedAt).toBeNull();
    expect((await world.revocations())).toEqual([
      expect.objectContaining({ bankAccountId: "bank-account-1", action: "REVOKED", actorId: "verifier-2" }),
    ]);
    expect((await world.notifications())).toEqual([
      expect.objectContaining({ userId: "owner-1", title: "Verifikasi Rekening Dicabut" }),
    ]);
  });

  it("refuses when the account has no verifiedAt to clear", async () => {
    const store = await db({ bankAccounts: [bankAccountRow({ verifiedAt: null })] });
    await expect(
      revokeBankAccountVerification(store, {
        accountId: "bank-account-1",
        verifierId: "verifier-2",
        reason: "Alasan.",
        now: NOW,
      })
    ).rejects.toBeInstanceOf(BankAccountNotRevocableError);
  });

  it("refuses the account's own owner", async () => {
    const store = await seedVerified();
    await expect(
      revokeBankAccountVerification(store, {
        accountId: "bank-account-1",
        verifierId: "owner-1",
        reason: "Alasan.",
        now: NOW,
      })
    ).rejects.toBeInstanceOf(OwnBankAccountVerificationError);
    expect((await world.account("bank-account-1")).verifiedAt).toEqual(NOW);
  });

  it("refuses the Verifier who most recently approved the account", async () => {
    const store = await seedVerified();
    await expect(
      revokeBankAccountVerification(store, {
        accountId: "bank-account-1",
        verifierId: "verifier-1",
        reason: "Alasan.",
        now: NOW,
      })
    ).rejects.toBeInstanceOf(RevokerWasApproverError);
    expect((await world.account("bank-account-1")).verifiedAt).toEqual(NOW);
  });

  it("requires a reason", async () => {
    const store = await seedVerified();
    await expect(
      revokeBankAccountVerification(store, {
        accountId: "bank-account-1",
        verifierId: "verifier-2",
        reason: "",
        now: NOW,
      })
    ).rejects.toBeInstanceOf(BankAccountDecisionInvalidError);
  });

  it("throws when the account does not exist", async () => {
    const store = await db();
    await expect(
      revokeBankAccountVerification(store, {
        accountId: "no-such-account",
        verifierId: "verifier-2",
        reason: "Alasan.",
        now: NOW,
      })
    ).rejects.toBeInstanceOf(BankAccountNotFoundError);
  });
});

/**
 * Ticket 11: a different Verifier than the one who revoked the account, and
 * not its owner, may reinstate it with a reason.
 */
describe.skipIf(!TEST_DATABASE_URL)("reinstateBankAccountVerification", () => {
  async function seedRevoked() {
    return await db({
      bankAccounts: [bankAccountRow({ verifiedAt: null })],
      bankAccountVerificationRequests: [
        bankAccountVerificationRequestRow({ outcome: "APPROVED", decidedById: "verifier-1", decidedAt: NOW }),
      ],
      bankAccountRevocations: [bankAccountRevocationRow({ actorId: "verifier-2", createdAt: NOW })],
    });
  }

  it("sets verifiedAt again, writes a REINSTATED row and notifies the owner", async () => {
    const store = await seedRevoked();

    const revocation = await reinstateBankAccountVerification(store, {
      accountId: "bank-account-1",
      verifierId: "verifier-1",
      reason: "Investigasi selesai, tidak ada masalah.",
      now: NOW,
    });

    expect(revocation.action).toBe("REINSTATED");
    expect(revocation.actorId).toBe("verifier-1");
    expect((await world.account("bank-account-1")).verifiedAt).toEqual(NOW);
    expect((await world.revocations()).map((r) => r.action)).toEqual(["REVOKED", "REINSTATED"]);
    expect((await world.notifications())).toEqual([
      expect.objectContaining({ userId: "owner-1", title: "Verifikasi Rekening Dipulihkan" }),
    ]);
  });

  it("refuses an account that was never revoked", async () => {
    const store = await db({ bankAccounts: [bankAccountRow({ verifiedAt: null })] });
    await expect(
      reinstateBankAccountVerification(store, {
        accountId: "bank-account-1",
        verifierId: "verifier-1",
        reason: "Alasan.",
        now: NOW,
      })
    ).rejects.toBeInstanceOf(BankAccountNotReinstatableError);
  });

  it("refuses an account whose latest row is already REINSTATED", async () => {
    const store = await db({
      bankAccounts: [bankAccountRow({ verifiedAt: NOW })],
      bankAccountRevocations: [
        bankAccountRevocationRow({ id: "rev-1", actorId: "verifier-2", createdAt: new Date("2026-09-27T00:00:00Z") }),
        bankAccountRevocationRow({
          id: "rev-2",
          action: "REINSTATED",
          actorId: "verifier-1",
          createdAt: NOW,
        }),
      ],
    });
    await expect(
      reinstateBankAccountVerification(store, {
        accountId: "bank-account-1",
        verifierId: "verifier-2",
        reason: "Alasan.",
        now: NOW,
      })
    ).rejects.toBeInstanceOf(BankAccountNotReinstatableError);
  });

  it("refuses the account's own owner", async () => {
    const store = await seedRevoked();
    await expect(
      reinstateBankAccountVerification(store, {
        accountId: "bank-account-1",
        verifierId: "owner-1",
        reason: "Alasan.",
        now: NOW,
      })
    ).rejects.toBeInstanceOf(OwnBankAccountVerificationError);
    expect((await world.account("bank-account-1")).verifiedAt).toBeNull();
  });

  it("refuses the Verifier who revoked the account", async () => {
    const store = await seedRevoked();
    await expect(
      reinstateBankAccountVerification(store, {
        accountId: "bank-account-1",
        verifierId: "verifier-2",
        reason: "Alasan.",
        now: NOW,
      })
    ).rejects.toBeInstanceOf(ReinstaterWasRevokerError);
    expect((await world.account("bank-account-1")).verifiedAt).toBeNull();
  });

  it("requires a reason", async () => {
    const store = await seedRevoked();
    await expect(
      reinstateBankAccountVerification(store, {
        accountId: "bank-account-1",
        verifierId: "verifier-1",
        reason: "",
        now: NOW,
      })
    ).rejects.toBeInstanceOf(BankAccountDecisionInvalidError);
  });

  it("throws when the account does not exist", async () => {
    const store = await db();
    await expect(
      reinstateBankAccountVerification(store, {
        accountId: "no-such-account",
        verifierId: "verifier-1",
        reason: "Alasan.",
        now: NOW,
      })
    ).rejects.toBeInstanceOf(BankAccountNotFoundError);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("verifiedBankAccounts and revokedBankAccounts", () => {
  it("lists a currently-verified account for revoke, and nothing for reinstate", async () => {
    const store = await db({ bankAccounts: [bankAccountRow({ verifiedAt: NOW })] });

    expect(await verifiedBankAccounts(store)).toEqual([
      expect.objectContaining({ id: "bank-account-1", ownerName: "Siti Fundraiser" }),
    ]);
    expect(await revokedBankAccounts(store)).toEqual([]);
  });

  it("lists a revoked account for reinstate, and not for revoke", async () => {
    const store = await db({
      bankAccounts: [bankAccountRow({ verifiedAt: null })],
      bankAccountRevocations: [bankAccountRevocationRow()],
    });

    expect(await verifiedBankAccounts(store)).toEqual([]);
    expect(await revokedBankAccounts(store)).toEqual([
      expect.objectContaining({ id: "bank-account-1", ownerName: "Siti Fundraiser" }),
    ]);
  });

  it("does not list an account whose revocation was already reinstated", async () => {
    const store = await db({
      bankAccounts: [bankAccountRow({ verifiedAt: NOW })],
      bankAccountRevocations: [
        bankAccountRevocationRow({ id: "rev-1", createdAt: new Date("2026-09-27T00:00:00Z") }),
        bankAccountRevocationRow({ id: "rev-2", action: "REINSTATED", createdAt: NOW }),
      ],
    });

    expect(await revokedBankAccounts(store)).toEqual([]);
    expect(await verifiedBankAccounts(store)).toEqual([
      expect.objectContaining({ id: "bank-account-1" }),
    ]);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("organisation team members hold no Bank Account (ticket E4)", () => {
  const member = { organisationMembers: [{ userId: "owner-1" }] };

  it("a team member cannot add a Bank Account, and nothing is stored", async () => {
    const store = await db(member);
    await expect(
      createBankAccount(store, {
        ownerId: "owner-1",
        bankCode: "bca",
        accountName: "Anggota Tim",
        accountNumber: "9988776655",
      })
    ).rejects.toBeInstanceOf(TeamMemberMoneyAccessError);
    expect((await world.accounts())).toHaveLength(0);
  });

  it("a team member cannot submit, withdraw or delete an account", async () => {
    const store = await db({ ...member, bankAccounts: [bankAccountRow()] });
    await expect(
      submitBankAccountVerification(store, { accountId: "bank-account-1", ownerId: "owner-1", now: NOW })
    ).rejects.toBeInstanceOf(TeamMemberMoneyAccessError);
    await expect(
      withdrawBankAccountVerification(store, { accountId: "bank-account-1", ownerId: "owner-1", now: NOW })
    ).rejects.toBeInstanceOf(TeamMemberMoneyAccessError);
    await expect(
      deleteBankAccount(store, { accountId: "bank-account-1", ownerId: "owner-1" })
    ).rejects.toBeInstanceOf(TeamMemberMoneyAccessError);
    expect((await world.accounts())).toHaveLength(1);
  });

  it("the organisation's primary account is not a team member and keeps adding accounts", async () => {
    const store = await db({ organisationMembers: [{ userId: "somebody-else" }] });
    const account = await createBankAccount(store, {
      ownerId: "owner-1",
      bankCode: "bca",
      accountName: "Siti Fundraiser",
      accountNumber: "9988776655",
    });
    expect(account.ownerId).toBe("owner-1");
  });

  it("an account belongs to its owner alone: another person cannot reach it (404)", async () => {
    const store = await db({ bankAccounts: [bankAccountRow({ ownerId: "owner-1" })], organisationMembers: [{ userId: "verifier-2" }] });
    await expect(
      deleteBankAccount(store, { accountId: "bank-account-1", ownerId: "verifier-1" })
    ).rejects.toBeInstanceOf(BankAccountNotFoundError);
  });
});

/**
 * What only a real database can show (drizzle-migration 05): the User row lock
 * the owner's commands take, and each conditional write that keeps one of two
 * concurrent decisions from overwriting the other. Each test fails if its lock
 * or condition is removed.
 */
describe.skipIf(!TEST_DATABASE_URL)("locks and conditional writes", () => {
  const APPROVE = {
    requestId: "bank-account-verification-1",
    decision: "approve" as const,
    checkedBankCode: "bca",
    documentedAccountName: "Siti Fundraiser",
    now: NOW,
  };

  beforeEach(() => world.reset());

  /** Holds the row(s) `lock` selects while the commands run into them, then commits. */
  async function whileHeld(lock: string, waiting: number, commands: () => Promise<unknown>[]) {
    const other = await world.pool().connect();
    try {
      await other.query("BEGIN");
      await other.query(lock);
      const running = commands();
      const settled = Promise.allSettled(running);
      const blocked = await blockedStatements(world.pool(), waiting, settled);
      await other.query("COMMIT");
      return { blocked, results: await settled };
    } finally {
      other.release();
    }
  }

  const refused = (results: PromiseSettledResult<unknown>[]) =>
    results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));

  it.each([
    ["create", (d: Database) => createBankAccount(d, { ownerId: "owner-1", bankCode: "bni", accountName: "S", accountNumber: "555" })],
    ["submit", (d: Database) => submitBankAccountVerification(d, { accountId: "bank-account-1", ownerId: "owner-1" })],
    ["withdraw", (d: Database) => withdrawBankAccountVerification(d, { accountId: "bank-account-1", ownerId: "owner-1" })],
    ["delete", (d: Database) => deleteBankAccount(d, { accountId: "bank-account-1", ownerId: "owner-1" })],
  ])("%s waits for the lock on the owner's User row (accepting a team invitation takes it)", async (_name, run) => {
    const store = await db({ bankAccounts: [bankAccountRow()] });
    const { blocked } = await whileHeld(`SELECT id FROM "User" WHERE id = 'owner-1' FOR UPDATE`, 1, () => [run(store)]);
    expect(blocked).toEqual([expect.stringMatching(/FROM "User" WHERE id = \$1 FOR UPDATE/)]);
  });

  it("a withdrawal that loses to a decision is refused", async () => {
    const store = await db({
      bankAccounts: [bankAccountRow()],
      bankAccountVerificationRequests: [bankAccountVerificationRequestRow()],
    });
    const { results } = await whileHeld(`UPDATE "BankAccountVerificationRequest" SET outcome = 'REJECTED'`, 1, () => [
      withdrawBankAccountVerification(store, { accountId: "bank-account-1", ownerId: "owner-1" }),
    ]);
    expect(refused(results)).toEqual([expect.any(BankAccountVerificationNotPendingError)]);
    expect((await world.requests())[0]).toMatchObject({ outcome: "REJECTED", decidedById: null });
  });

  it("two decisions on one request: one is recorded, the other refused", async () => {
    const store = await db({
      bankAccounts: [bankAccountRow()],
      bankAccountVerificationRequests: [bankAccountVerificationRequestRow()],
    });
    const { results } = await whileHeld(`SELECT * FROM "BankAccountVerificationRequest" FOR UPDATE`, 2, () => [
      decideBankAccountVerification(store, { ...APPROVE, verifierId: "verifier-1" }),
      decideBankAccountVerification(store, { ...APPROVE, verifierId: "verifier-2", decision: "reject", reason: "Beda." }),
    ]);
    expect(refused(results)).toEqual([expect.any(BankAccountVerificationNotPendingError)]);
    expect(await world.notifications()).toHaveLength(1);
  });

  it("an approval of an account that is already verified writes nothing", async () => {
    const store = await db({
      bankAccounts: [bankAccountRow({ verifiedAt: new Date("2026-09-01T00:00:00Z") })],
      bankAccountVerificationRequests: [bankAccountVerificationRequestRow()],
    });
    await expect(decideBankAccountVerification(store, { ...APPROVE, verifierId: "verifier-1" })).rejects.toBeInstanceOf(
      BankAccountAlreadyVerifiedError,
    );
    expect((await world.account("bank-account-1")).verifiedAt).toEqual(new Date("2026-09-01T00:00:00Z"));
    expect((await world.requests())[0].outcome).toBe("PENDING");
  });

  it("two revocations: one is recorded, the other refused", async () => {
    const store = await db({ bankAccounts: [bankAccountRow({ verifiedAt: NOW })] });
    const revoke = (verifierId: string) =>
      revokeBankAccountVerification(store, { accountId: "bank-account-1", verifierId, reason: "Bermasalah." });
    const { results } = await whileHeld(`SELECT * FROM "BankAccount" FOR UPDATE`, 2, () => [
      revoke("verifier-1"),
      revoke("verifier-2"),
    ]);
    expect(refused(results)).toEqual([expect.any(BankAccountNotRevocableError)]);
    expect(await world.revocations()).toHaveLength(1);
  });

  it("two reinstatements: one is recorded, the other refused", async () => {
    const store = await db({
      bankAccounts: [bankAccountRow()],
      bankAccountRevocations: [bankAccountRevocationRow({ actorId: "someone-else" })],
    });
    const reinstate = (verifierId: string) =>
      reinstateBankAccountVerification(store, { accountId: "bank-account-1", verifierId, reason: "Selesai." });
    const { results } = await whileHeld(`SELECT * FROM "BankAccount" FOR UPDATE`, 2, () => [
      reinstate("verifier-1"),
      reinstate("verifier-2"),
    ]);
    expect(refused(results)).toEqual([expect.any(BankAccountAlreadyVerifiedError)]);
    expect(await world.revocations()).toHaveLength(2);
  });

  it("the Drizzle member guard refuses the same people as the Prisma one money code still calls", async () => {
    const store = await db({ organisationMembers: [{ userId: "owner-1" }] });
    const { requireNotTeamMemberLocked, requireNotTeamMemberLockedDrizzle } = await import("./organisation-member-guard");
    const { PrismaPg } = await import("@prisma/adapter-pg");
    const { PrismaClient } = await import("@/generated/prisma/client");
    const url = world.pool().options.connectionString!;
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    try {
      for (const [userId, member] of [["owner-1", true], ["someone-else", false], ["nobody", false]] as const) {
        const outcomes = await Promise.allSettled([
          prisma.$transaction((tx) => requireNotTeamMemberLocked(tx, userId)),
          store.transaction((tx) => requireNotTeamMemberLockedDrizzle(tx, userId)),
        ]);
        for (const outcome of outcomes) {
          expect(outcome.status).toBe(member ? "rejected" : "fulfilled");
          if (outcome.status === "rejected") expect(outcome.reason).toBeInstanceOf(TeamMemberMoneyAccessError);
        }
      }
    } finally {
      await prisma.$disconnect();
    }
  });
});
