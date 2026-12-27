import { describe, it, expect, vi, beforeEach } from "vitest";
import { GET } from "./route";

// Mock dependencies
vi.mock("@/lib/auth", () => ({
  getServerSession: vi.fn(),
}));

// `select` and nothing else: the columns asked for and the rows answered.
const { where, select } = vi.hoisted(() => {
  const where = vi.fn();
  return { where, select: vi.fn(() => ({ from: () => ({ where }) })) };
});
vi.mock("@/db", () => ({ db: { select } }));

import { getServerSession } from "@/lib/auth";

const mockedGetServerSession = vi.mocked(getServerSession);

describe("GET /api/balance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // The wallet is removed (see src/lib/wallet.ts) because
  // top-ups minted balance with no payment behind them. Reading a balance is
  // deliberately NOT gated: it cannot create a rupiah or move one, and the
  // people holding a balance should be able to see that it still exists.

  const session = {
    user: {
      id: "user-1",
      name: "Test",
      email: "test@test.com",
      assignments: [],
    },
    expires: "2099-01-01",
  };

  it("returns the stored balance to the user who owns it", async () => {
    mockedGetServerSession.mockResolvedValue(session);
    where.mockResolvedValue([{ donationBalance: 1_371_884 }]);

    const response = await GET();
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.balance).toBe(1_371_884);
  });

  it("requires a session", async () => {
    mockedGetServerSession.mockResolvedValue(null);

    const response = await GET();

    expect(response.status).toBe(401);
    expect(select).not.toHaveBeenCalled();
  });

  it("reports zero rather than failing when the user row has no balance", async () => {
    mockedGetServerSession.mockResolvedValue(session);
    where.mockResolvedValue([]);

    const response = await GET();
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.balance).toBe(0);
  });

  it("only ever reads -- the disabled wallet's guarantee is that nothing mints", async () => {
    // The db mock exposes select and nothing else. If this route ever gained a
    // write, it would fail rather than quietly permit it.
    mockedGetServerSession.mockResolvedValue(session);
    where.mockResolvedValue([{ donationBalance: 5 }]);
    expect((await GET()).status).toBe(200);
  });
});
