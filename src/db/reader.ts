import type { Database } from "./index";

/**
 * What a read needs of a Drizzle client: `db` itself or an open transaction.
 * Type-only import, so a module a browser bundle also reaches (operations.ts
 * exports constants to client components) can name it without pulling in `pg`.
 */
export type DrizzleReader = Pick<Database, "select" | "query">;

/** What a write needs: an open Drizzle transaction, never the pool. */
export type DrizzleTransaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** What a money write needs: `db` itself or an open transaction. */
export type DrizzleWriter = Pick<Database, "select" | "query" | "insert" | "update" | "delete" | "execute">;
