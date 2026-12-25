import { sql } from "drizzle-orm";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { PgPreparedQuery } from "drizzle-orm/pg-core";
import type { Database } from "./index";

/**
 * Two protections Prisma gave every call site and Drizzle does not (ADR 0029).
 */

/**
 * How long a transaction waits for one lock. Prisma ended an interactive
 * transaction after 5 seconds; without a bound, one stuck session would leave
 * every request behind it holding a connection of the shared pool, forever.
 */
export const LOCK_TIMEOUT_MS = 5_000;

/** Give up on a lock after LOCK_TIMEOUT_MS (SQLSTATE 55P03) and roll back. */
export function boundLockWaits(db: Database, timeoutMs = LOCK_TIMEOUT_MS): Database {
  const transaction = db.transaction.bind(db) as Database["transaction"];
  db.transaction = ((run, config) =>
    transaction(async (tx) => {
      await tx.execute(sql.raw(`set local lock_timeout = ${timeoutMs}`));
      return run(tx);
    }, config)) as Database["transaction"];
  return db;
}

type QueryWithCache = (this: unknown, query: string, params: unknown[], run: () => Promise<unknown>) => Promise<unknown>;

const PATCHED = Symbol.for("ffi.drizzle.query-values-hidden");

/**
 * Keep the values of a failed query out of its error. Drizzle puts them in
 * both `message` and `params`, and Postgres quotes the row in `detail`, so a
 * plain `console.error(error)` would log addresses, names and token hashes.
 * The statement, SQLSTATE and constraint name stay. src/db/safeguards.test.ts
 * fails if a drizzle upgrade moves the method this wraps.
 */
export function hideQueryValuesInErrors(): void {
  const prototype = PgPreparedQuery.prototype as unknown as { queryWithCache: QueryWithCache; [PATCHED]?: true };
  if (prototype[PATCHED]) return;
  const original = prototype.queryWithCache;
  prototype.queryWithCache = async function (query, params, run) {
    try {
      return await original.call(this, query, params, run);
    } catch (error) {
      if (error instanceof DrizzleQueryError) {
        const { cause } = error;
        if (cause && "detail" in cause) delete (cause as { detail?: unknown }).detail;
        throw new DrizzleQueryError(error.query, ["[disembunyikan]"], cause);
      }
      throw error;
    }
  };
  prototype[PATCHED] = true;
}
