import type { Database } from "./index";

/**
 * What a read needs of a Drizzle client: `db` itself or an open transaction.
 * Type-only import, so a module a browser bundle also reaches (operations.ts
 * exports constants to client components) can name it without pulling in `pg`.
 */
export type DrizzleReader = Pick<Database, "select" | "query">;

/** What a write needs: an open Drizzle transaction, never the pool. */
export type DrizzleTransaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * What a money write needs: `db` itself or an open transaction. `select` stays
 * in it so isDrizzle can tell it from a Prisma client.
 */
export type DrizzleWriter = Pick<Database, "select" | "query" | "insert" | "update" | "delete" | "execute">;

/**
 * Tells the two clients apart in the few helpers that public pages already
 * call with Drizzle while money code still calls them inside a Prisma
 * transaction (drizzle-migration 03; the Prisma branch goes with tickets
 * 05-07). `select` is a method of every Drizzle client, the build-time stand-in
 * included, and never one of a Prisma client.
 */
export function isDrizzle(db: object): db is DrizzleReader {
  return typeof (db as { select?: unknown }).select === "function";
}
