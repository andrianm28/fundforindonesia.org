import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";

vi.mock("@/lib/auth", () => ({
  getServerSession: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    donation: { count: vi.fn().mockResolvedValue(1) },
  },
}));
vi.mock("@/db", async () => ({ db: (await import("../../../tests/support/db-double")).dbDouble }));

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

import { getServerSession } from "@/lib/auth";
import { statements } from "../../../tests/support/db-double";
import AdminDashboardPage from "./page";

const mockGetServerSession = getServerSession as unknown as Mock;

describe("AdminDashboardPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    statements.select.mockImplementation(async ({ table }) => [{ total: table === "User" ? 3 : 2 }]);
  });

  it("answers 404 when unauthenticated", async () => {
    mockGetServerSession.mockResolvedValue(null);
    await expect(AdminDashboardPage()).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("answers 404 for someone with the ADMIN Role but not the ADMIN assignment", async () => {
    mockGetServerSession.mockResolvedValue({ user: { id: "admin-1", assignments: [] } });
    await expect(AdminDashboardPage()).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("renders for someone holding the ADMIN assignment without the ADMIN Role", async () => {
    mockGetServerSession.mockResolvedValue({ user: { id: "ops-1", assignments: ["ADMIN"] } });
    const result = await AdminDashboardPage();
    expect(result).toBeDefined();
  });
});
