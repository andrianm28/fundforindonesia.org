import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";

vi.mock("@/lib/auth", () => ({
  getServerSession: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

vi.mock("@/db", async () => ({ db: (await import("../../../tests/support/db-double")).dbDouble }));

import { render, screen, cleanup } from "@testing-library/react";
import {
  campaignRow,
  makeCampaignDb,
  verificationRequestRow,
} from "../../../tests/support/in-memory-campaign-db";
import { getServerSession } from "@/lib/auth";
import { count } from "drizzle-orm";
import { verificationRequest } from "@/db/schema";
import { statements } from "../../../tests/support/db-double";
import ModerasiPage from "./page";

const mockGetServerSession = getServerSession as unknown as Mock;
/** Each card's count, by the table it reads. */
const totals: Record<string, number> = {};
const read = (table: string) => statements.select.mock.calls.filter(([s]) => s.table === table);
const mockOrganisationFindMany = statements.findMany;

describe("ModerasiPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const table of Object.keys(totals)) delete totals[table];
    statements.select.mockImplementation(async ({ table }) => [{ total: totals[table] ?? 0 }]);
    mockOrganisationFindMany.mockResolvedValue([]);
  });

  it("answers 404 when unauthenticated", async () => {
    mockGetServerSession.mockResolvedValue(null);
    await expect(ModerasiPage()).rejects.toThrow("NEXT_NOT_FOUND");
    expect(statements.select).not.toHaveBeenCalled();
  });

  it("answers 404 for an ADMIN-ranked user who does not hold the Verifier assignment", async () => {
    mockGetServerSession.mockResolvedValue({ user: { id: "admin-1", assignments: [] } });
    await expect(ModerasiPage()).rejects.toThrow("NEXT_NOT_FOUND");
    expect(statements.select).not.toHaveBeenCalled();
  });

  it("renders for a user who holds the Verifier assignment", async () => {
    mockGetServerSession.mockResolvedValue({ user: { id: "mod-1", assignments: ["VERIFIER"] } });
    const result = await ModerasiPage();
    expect(result).toBeDefined();
    expect(read("VerificationRequest")).toHaveLength(1);
  });

  it("counts only the PENDING Verification Requests as waiting for a Verifier", async () => {
    mockGetServerSession.mockResolvedValue({ user: { id: "mod-1", assignments: ["VERIFIER"] } });
    const db = makeCampaignDb({
      campaigns: [
        campaignRow({ id: "a", slug: "a", lifecycleStatus: "SUBMITTED" }),
        campaignRow({ id: "b", slug: "b", lifecycleStatus: "SUBMITTED" }),
        campaignRow({ id: "c", slug: "c", lifecycleStatus: "ACTIVE" }),
        campaignRow({ id: "d", slug: "d", lifecycleStatus: "DRAFT" }),
      ],
      verificationRequests: [
        verificationRequestRow({ id: "a1", campaignId: "a" }),
        verificationRequestRow({ id: "b0", campaignId: "b", outcome: "REJECTED" }),
        verificationRequestRow({ id: "b1", campaignId: "b" }),
        verificationRequestRow({ id: "c1", campaignId: "c", outcome: "APPROVED" }),
        verificationRequestRow({ id: "d1", campaignId: "d", outcome: "WITHDRAWN" }),
      ],
    });
    // The page's own condition, evaluated over the in-memory rows.
    statements.select.mockImplementation(async ({ table, where }) =>
      table === "VerificationRequest"
        ? await db.db.select({ total: count() }).from(verificationRequest).where(where)
        : [{ total: 0 }],
    );

    render(await ModerasiPage());

    const card = screen.getByText("Kampanye Menunggu Review").parentElement!;
    expect(card.textContent).toContain("2");
    cleanup();
  });

  it("counts the PENDING Bank Account verification requests on the fourth card (ticket 16)", async () => {
    mockGetServerSession.mockResolvedValue({ user: { id: "mod-1", assignments: ["VERIFIER"] } });
    totals.BankAccountVerificationRequest = 3;

    render(await ModerasiPage());

    const card = screen.getByText("Rekening Menunggu Verifikasi").parentElement!;
    expect(card.textContent).toContain("3");
    cleanup();
  });

  it("counts and names Fundraising Permits and Kind Authorisations expiring within 30 days (prd-compliance 11)", async () => {
    mockGetServerSession.mockResolvedValue({ user: { id: "mod-1", assignments: ["VERIFIER"] } });
    mockOrganisationFindMany.mockResolvedValue([
      {
        id: "partner-1",
        name: "Yayasan Contoh Peduli",
        fundraisingPermits: [
          {
            kinds: ["DONATION"],
            validFrom: new Date("2026-01-01T00:00:00Z"),
            validTo: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
          },
        ],
        kindAuthorisations: [
          {
            kind: "ZAKAT",
            validFrom: new Date("2026-01-01T00:00:00Z"),
            validTo: new Date(Date.now() + 400 * 24 * 60 * 60 * 1000),
          },
        ],
      },
    ]);

    render(await ModerasiPage());

    const card = screen.getByText("Izin Akan Berakhir").parentElement!;
    expect(card.textContent).toContain("1");
    expect(screen.getByText(/Yayasan Contoh Peduli.*Fundraising Permit \(Donasi\)/)).toBeDefined();
    cleanup();
  });
});
