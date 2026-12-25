import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { inspect } from "node:util";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import type { Database } from "./index";
import { boundLockWaits, hideQueryValuesInErrors } from "./safeguards";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("Drizzle safeguards (real Postgres)", () => {
  let pool: Pool;
  let db: Database;
  const table = `safeguard_${process.pid}`;

  beforeAll(async () => {
    hideQueryValuesInErrors();
    pool = new Pool({ connectionString: url });
    db = boundLockWaits(drizzle({ client: pool }) as unknown as Database, 200);
    await pool.query(`CREATE TABLE ${table} (id int PRIMARY KEY, name text UNIQUE CHECK (name <> 'terlarang'))`);
    await pool.query(`INSERT INTO ${table} VALUES (1, 'rahasia')`);
  });

  afterAll(async () => {
    await pool.query(`DROP TABLE IF EXISTS ${table}`);
    await pool.end();
  });

  const lockRow = sql.raw(`SELECT id FROM ${table} WHERE id = 1 FOR UPDATE`);

  it("gives up on a lock another session holds, and hands the connection back", async () => {
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT id FROM ${table} WHERE id = 1 FOR UPDATE`);
      await expect(db.transaction((tx) => tx.execute(lockRow))).rejects.toMatchObject({ cause: { code: "55P03" } });
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect(pool.idleCount).toBe(pool.totalCount);
    await expect(db.transaction((tx) => tx.execute(lockRow))).resolves.toMatchObject({ rowCount: 1 });
  });

  it("keeps the caller's isolation level and leaves no timeout on the pooled connection", async () => {
    const level = await db.transaction((tx) => tx.execute(sql`SHOW transaction_isolation`), {
      isolationLevel: "serializable",
    });
    expect(level.rows).toEqual([{ transaction_isolation: "serializable" }]);
    expect((await db.execute(sql`SHOW lock_timeout`)).rows).toEqual([{ lock_timeout: "0" }]);
  });

  it.each([
    ["a unique violation", "rahasia", "23505"],
    ["a check violation", "terlarang", "23514"],
  ])("reports %s without the value that was sent", async (_label, name, code) => {
    const error = await db.execute(sql`INSERT INTO ${sql.raw(table)} VALUES (${2}, ${name})`).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ cause: { code } });
    expect(inspect(error, { depth: 6 })).not.toContain(name);
  });

  it("hides a value Postgres quotes in the message, inside a transaction too", async () => {
    const error = await db
      .transaction((tx) => tx.execute(sql`SELECT ${"rahasia"}::text::int`))
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toMatchObject({ cause: { code: "22P02" } });
    expect(inspect(error, { depth: 6 })).not.toContain("rahasia");
  });

  it("protects the application's own db", async () => {
    vi.stubEnv("DATABASE_URL", url);
    vi.resetModules();
    const globals = globalThis as unknown as { db?: unknown; pgPool?: Pool };
    const before = { db: globals.db, pgPool: globals.pgPool };
    delete globals.db;
    delete globals.pgPool;
    try {
      const { db: appDb } = await import("./index");
      const bound = await appDb.transaction((tx) => tx.execute(sql`SHOW lock_timeout`));
      expect(bound.rows).toEqual([{ lock_timeout: "5s" }]);
      const error = await appDb.execute(sql`SELECT ${"rahasia"}::text::int`).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({ cause: { code: "22P02" } });
      expect(inspect(error, { depth: 6 })).not.toContain("rahasia");
      await (await import("./pool")).getPool().end();
    } finally {
      Object.assign(globals, before);
      vi.unstubAllEnvs();
    }
  });
});
