import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

/**
 * Ticket 06's ledger left an explicit, named gap: prisma/seed.ts did not
 * write UserAssignment rows, so a fresh-seeded DB left ADMIN/MODERATOR
 * without assignments while a migrated DB had them (from
 * prisma/migrations/20260920160016_backfill_user_assignments/migration.sql).
 * Harmless while nothing reads assignments yet -- but ticket 07 starts
 * reading them, so fresh and migrated environments must not diverge.
 *
 * This pins the seed to the exact same mapping the backfill migration uses:
 * ADMIN gains both VERIFIER and ADMIN, MODERATOR gains VERIFIER only.
 *
 * seed.ts cannot be executed in this test process -- it opens a real
 * Postgres connection at module scope through src/db -- so, matching the
 * existing precedent for this file
 * (src/__tests__/campaign-status-readers.test.ts's
 * "gives every seeded Campaign an explicit lifecycleStatus" case), this asserts against the source
 * text rather than running it.
 */
describe("seed backfills UserAssignment rows", () => {
  const source = readFileSync("prisma/seed.ts", "utf8");

  // One statement: no `;` between the insert and its conflict clause.
  const IDEMPOTENT_INSERT = /\.insert\(userAssignment\)[^;]*\.onConflictDoNothing\(/;

  it("writes assignments idempotently, matching the backfill migration's ON CONFLICT DO NOTHING", () => {
    expect(source).toMatch(IDEMPOTENT_INSERT);
    expect(source.match(/\.insert\(userAssignment\)/g)).toHaveLength(1);
  });

  it("would catch an insert without the conflict clause", () => {
    expect("await db.insert(userAssignment).values(rows);\nawait db.insert(x).onConflictDoNothing();").not.toMatch(
      IDEMPOTENT_INSERT,
    );
  });

  it("gives ADMIN both assignments", () => {
    expect(source).toMatch(/admins\.map\([^)]*Assignment\.VERIFIER/);
    expect(source).toMatch(/admins\.map\([^)]*Assignment\.ADMIN/);
  });

  it("gives the seeded Verifier (the old MODERATOR) the Verifier assignment only", () => {
    expect(source).toMatch(/verifiers\.map\([^)]*Assignment\.VERIFIER/);
    expect(source).not.toMatch(/verifiers\.map\([^)]*Assignment\.ADMIN/);
  });
});
