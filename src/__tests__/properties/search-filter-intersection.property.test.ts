import { beforeAll, describe, test, expect, vi } from "vitest";
import * as fc from "fast-check";
import { NextRequest } from "next/server";
import { TEST_DATABASE_URL, setUpPublicWorld } from "../../../tests/support/public-world";

// Feature: platform-polish, Property 7: Search Filter Intersection
// **Validates: Requirements 7.4**

const holder = vi.hoisted(() => ({ db: null as never }));
vi.mock("@/db", () => ({ get db() { return holder.db; } }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/auth", () => ({ getServerSession: vi.fn() }));

import { GET } from "@/app/api/campaigns/route";

const world = setUpPublicWorld("search", holder);

const WORDS = ["Banjir", "sekolah", "AIR bersih", "Anak", "panti", "Gempa 2026"];
const CATEGORIES = ["kesehatan", "pendidikan", "bencana-alam"];

// Every word in a title in one Category and in a description in the next, so
// that each filter alone lists Campaigns the other leaves out.
const CAMPAIGNS = WORDS.flatMap((word, i) => [
  { slug: `t${i}`, title: `Bantu ${word}`, description: "x", category: CATEGORIES[i % 3] },
  { slug: `d${i}`, title: "Bantu", description: `Untuk ${word} kita`, category: CATEGORIES[(i + 1) % 3] },
]);

async function listed(params: Record<string, string>): Promise<{ slugs: string[]; total: number }> {
  const url = new URL("http://localhost:3000/api/campaigns?limit=50");
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = await GET(new NextRequest(url));
  expect(response.status).toBe(200);
  const body = await response.json();
  return { slugs: body.campaigns.map((c: { slug: string }) => c.slug).sort(), total: body.total };
}

const expected = (search: string | null, category: string | null) =>
  CAMPAIGNS.filter(
    (c) =>
      (category === null || c.category === category) &&
      (search === null || `${c.title}\n${c.description}`.toLowerCase().includes(search.toLowerCase())),
  )
    .map((c) => c.slug)
    .sort();

// ============================================================
// Property 7: Search Filter Intersection
// Category filter combined with search query returns the intersection of both filters
// **Validates: Requirements 7.4**
// ============================================================
describe.skipIf(!TEST_DATABASE_URL)("Feature: platform-polish, Property 7: Search Filter Intersection", () => {
  beforeAll(async () => {
    await world.seed({ campaigns: CAMPAIGNS });
  });

  // A piece of a stored word in any case, or text no Campaign carries.
  const searchArb = fc.oneof(
    fc
      .tuple(fc.constantFrom(...WORDS), fc.nat(20), fc.integer({ min: 1, max: 8 }), fc.boolean())
      .map(([word, from, length, upper]) => {
        const piece = word.slice(from % word.length, (from % word.length) + length);
        return upper ? piece.toUpperCase() : piece;
      }),
    fc.stringMatching(/^[a-z0-9]{1,12}$/),
  );
  const categoryArb = fc.oneof(fc.constantFrom(...CATEGORIES), fc.constant("tidak-ada"));

  test("with both a search and a category, lists and counts exactly the Campaigns that satisfy both", async () => {
    await fc.assert(
      fc.asyncProperty(searchArb, categoryArb, async (search, category) => {
        const slugs = expected(search, category);
        expect(await listed({ search, category })).toEqual({ slugs, total: slugs.length });
      }),
      { numRuns: 50 },
    );
  });

  test("with only a search, the category narrows nothing", async () => {
    await fc.assert(
      fc.asyncProperty(searchArb, async (search) => {
        const slugs = expected(search, null);
        expect(await listed({ search })).toEqual({ slugs, total: slugs.length });
      }),
      { numRuns: 30 },
    );
  });

  test("with only a category, the search narrows nothing", async () => {
    await fc.assert(
      fc.asyncProperty(categoryArb, async (category) => {
        const slugs = expected(null, category);
        expect(await listed({ category })).toEqual({ slugs, total: slugs.length });
      }),
      { numRuns: 10 },
    );
  });
});
