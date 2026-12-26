import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Who may write a Campaign row. Status moves only through the lifecycle
 * module (src/lib/campaign-lifecycle.ts); the other writers are creation,
 * the Fundraiser content edit and the Settlement webhook.
 *
 * Kept from the retired dual-write guard (legacy-status-contract 02): the
 * dual-write is gone, but a new Campaign writer still has to appear here,
 * visibly, in the diff.
 */
const WRITE = /(prisma|tx)\.campaign\.(create|update|upsert|createMany|updateMany)\b/;
/** The same writes in Drizzle (drizzle-migration 04): `.insert(campaign)`, `.update(campaignTable)`. */
const DRIZZLE_WRITE = /\.(insert|update)\(\s*(schema\.)?(campaign|campaignTable)\s*\)/;
/** A Campaign table imported under any other name would slip past DRIZZLE_WRITE. */
const OTHER_ALIAS = /\bcampaign as (?!campaignTable\b)\w+[^;]*from ["']@\/db\/schema["']/;

const CAMPAIGN_WRITERS = [
  "src/app/api/campaigns/route.ts",
  "src/app/api/campaigns/[slug]/route.ts",
  // pks-pemenuhan/04: the webhook handler moved out of route.ts into handle-webhook.ts
  // so that two routes (the legacy [provider] URL and [provider]/[merchant], ADR 0027)
  // share it. Same single Settlement writer, new file; route.ts files are now thin.
  "src/app/api/webhooks/[provider]/handle-webhook.ts",
  "src/lib/campaign-lifecycle.ts",
  // The scheduled job (ticket 20): claims a Campaign for its one-time
  // deadline reminder via a predicated UPDATE on deadlineReminderSentAt
  // alone -- it never touches status or lifecycleStatus.
  "src/lib/reminders.ts",
  // Manual Contribution (prd-compliance 34): moves collectedAmount and
  // nothing else, in the same transaction as the ledger entries that credit
  // the money -- an increment on approval and a decrement on the reversal.
  // Never a status, exactly as the Settlement webhook below.
  "src/lib/money/manual-contributions.ts",
];

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walk(full));
    } else if (full.endsWith(".ts") || full.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

describe("Campaign writers", () => {
  it("are exactly the known ones", () => {
    const writers = walk("src")
      .filter((file) => !file.startsWith("src/generated/"))
      .filter((file) => !file.endsWith(".test.ts") && !file.endsWith(".test.tsx"))
      .filter((file) => {
        const source = readFileSync(file, "utf8");
        return WRITE.test(source) || DRIZZLE_WRITE.test(source);
      });

    expect(writers.sort()).toEqual([...CAMPAIGN_WRITERS].sort());
  });

  // Guards the guard: the spellings it recognises, so a writer moving to
  // Drizzle cannot drop out of the list above unnoticed.
  it("sees Drizzle writes, ignores reads, and no file renames the table", () => {
    expect(DRIZZLE_WRITE.test("await tx.update(campaignTable).set({ title })")).toBe(true);
    expect(DRIZZLE_WRITE.test("db.insert(schema.campaign).values(row)")).toBe(true);
    expect(DRIZZLE_WRITE.test("db.select().from(campaignTable)")).toBe(false);
    expect(DRIZZLE_WRITE.test("tx.update(campaignUpdate).set({})")).toBe(false);
    expect(walk("src").filter((file) => OTHER_ALIAS.test(readFileSync(file, "utf8")))).toEqual([]);
  });

  // Reaching the target does not close a Campaign (ADR 0004), and a late
  // Settlement must not overwrite a Suspension or a Cancellation: every
  // Campaign write in the Settlement webhook touches collectedAmount and
  // nothing else.
  it("the Settlement webhook's Campaign writes set only collectedAmount", () => {
    const source = readFileSync("src/app/api/webhooks/[provider]/handle-webhook.ts", "utf8");
    const writes = source.match(new RegExp(`${DRIZZLE_WRITE.source}[\\s\\S]*?;`, "g")) ?? [];

    expect(WRITE.test(source)).toBe(false);
    expect(writes.length).toBeGreaterThan(0);
    for (const write of writes) {
      expect(write).toMatch(/\.set\(\{\s*collectedAmount:\s*sql`[^`]*`\s*\}\)/);
      expect(write).not.toMatch(/\bstatus\b|lifecycleStatus/);
    }
  });

  // The same rule for the other off-gateway door into collectedAmount: money an
  // Admin recorded arriving outside the gateway moves the figure, and must not
  // be able to close, suspend or otherwise touch the Campaign on its way past.
  it("the Manual Contribution module's Campaign writes set only collectedAmount", () => {
    const source = readFileSync("src/lib/money/manual-contributions.ts", "utf8");
    const writes = source.match(new RegExp(`${DRIZZLE_WRITE.source}[\\s\\S]*?;`, "g")) ?? [];

    expect(WRITE.test(source)).toBe(false);
    expect(writes.length).toBe(2);
    for (const write of writes) {
      expect(write).toMatch(/\.set\(\{\s*collectedAmount:\s*sql`[^`]*`\s*\}\)/);
      expect(write).not.toMatch(/\bstatus\b|lifecycleStatus/);
    }
  });
});
