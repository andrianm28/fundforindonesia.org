import { expect, it, vi } from "vitest";
import { inspect } from "node:util";
import { sql } from "drizzle-orm";

const url = process.env.TEST_DATABASE_URL;

/**
 * On its own, not in safeguards.test.ts: hiding query values patches drizzle
 * for the whole process, so a file that already applied it cannot tell
 * whether the application's own `db` does.
 */
it.skipIf(!url)("the application's db bounds lock waits and hides query values", async () => {
  vi.stubEnv("DATABASE_URL", url);
  try {
    const { db } = await import("./index");
    const { getPool } = await import("./pool");
    try {
      const bound = await db.transaction((tx) => tx.execute(sql`SHOW lock_timeout`));
      expect(bound.rows).toEqual([{ lock_timeout: "5s" }]);

      const error = await db.execute(sql`SELECT ${"rahasia"}::text::int`).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({ cause: { code: "22P02" } });
      expect(inspect(error, { depth: 6 })).not.toContain("rahasia");
    } finally {
      await getPool().end();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
