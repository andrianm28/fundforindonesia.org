// @vitest-environment node
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { NextRequest } from 'next/server';

import {
  inquiryChangeRow,
  inquiryRow,
  
  programOfInquiry,
  userRow,
} from '../../../../../tests/support/inquiry-rows';
import { setUpInquiryDb, TEST_DATABASE_URL } from '../../../../../tests/support/inquiry-world';

/**
 * GET /api/admin/partnership-inquiries (ticket 06): the queue the partnership
 * team works from. Every Inquiry, with the Program it is about, the company
 * that asked, and how far the follow-up has got. A queue of one company's
 * contact details is not something the public can ask for, so the ADMIN gate
 * (ADR 0005) is the first thing this file pins.
 */
vi.mock("@/lib/auth", () => ({ getServerSession: vi.fn() }));

const holder = vi.hoisted(() => ({ db: null as unknown as import("@/db").Database }));
vi.mock("@/db", () => ({
  get db() {
    return holder.db;
  },
}));
const world = setUpInquiryDb("admin_list", holder);

import { getServerSession } from "@/lib/auth";
import { GET } from "./route";

const mockGetServerSession = getServerSession as unknown as Mock;

function get() {
  return GET(new NextRequest("http://localhost:3000/api/admin/partnership-inquiries"), {});
}

async function loadDb(seed: Parameters<typeof world.reset>[0]) {
  await world.reset(seed);
}

beforeEach(async () => {
  vi.clearAllMocks();
  mockGetServerSession.mockResolvedValue({ user: { id: "admin-1", assignments: ["ADMIN"] } });
  await loadDb({
    inquiries: [
      inquiryRow({ id: "inquiry-1", createdAt: new Date("2026-09-20T00:00:00Z") }),
      inquiryRow({
        id: "inquiry-2",
        companyName: "PT Bumi Hijau",
        status: "CONTACTED",
        createdAt: new Date("2026-09-25T00:00:00Z"),
      }),
    ],
    changes: [
      inquiryChangeRow({
        id: "change-1",
        inquiryId: "inquiry-2",
        toStatus: "CONTACTED",
        actedById: "admin-2",
        actedAt: new Date("2026-09-26T00:00:00Z"),
      }),
    ],
    users: [userRow(), userRow({ id: "admin-2", name: "Bagas Kemitraan" })],
  });
});

describe.skipIf(!TEST_DATABASE_URL)("GET /api/admin/partnership-inquiries", () => {
  it("lists every Inquiry with its Program, company and current status", async () => {
    const res = await get();

    expect(res.status).toBe(200);
    const { inquiries } = (await res.json()) as {
      inquiries: {
        id: string;
        companyName: string;
        status: string;
        program: { title: string; sector: string };
        lastStatusChange: { actedByName: string } | null;
      }[];
    };
    expect(inquiries).toEqual([
      expect.objectContaining({
        id: "inquiry-2",
        companyName: "PT Bumi Hijau",
        status: "CONTACTED",
        program: expect.objectContaining(programOfInquiry()),
        lastStatusChange: expect.objectContaining({ actedByName: "Bagas Kemitraan" }),
      }),
      expect.objectContaining({
        id: "inquiry-1",
        companyName: "PT Sinar Abadi",
        status: "NEW",
        lastStatusChange: null,
      }),
    ]);
  });

  it("answers an empty queue as an empty list", async () => {
    await loadDb({});

    const res = await get();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ inquiries: [], pics: expect.any(Array) });
  });

  it("also lists the Admin users who may be named PIC, and no one else", async () => {
    await loadDb({ users: [userRow(), userRow({ id: "fundraiser-1", name: "Siti Penggalang" })], adminIds: ["admin-1"] });

    const { pics } = (await (await get()).json()) as { pics: { id: string }[] };

    expect(pics).toEqual([{ id: "admin-1", name: "Dewi Partnership" }]);
  });

  it("never carries the contact details, address or NPWP of a company", async () => {
    const text = JSON.stringify(await (await get()).json());

    expect(text).not.toMatch(/Ciphertext|rina@|\+62 812/);
  });

  it("refuses anyone without a session, and anyone without the ADMIN assignment", async () => {
    mockGetServerSession.mockResolvedValue(null);
    expect((await get()).status).toBe(401);

    mockGetServerSession.mockResolvedValue({ user: { id: "user-2", assignments: ["VERIFIER"] } });
    expect((await get()).status).toBe(404);
  });
});
