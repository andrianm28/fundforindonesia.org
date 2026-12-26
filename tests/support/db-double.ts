import { vi } from 'vitest';
import { getOperators, getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * A stand-in for `db` from @/db in unit tests (drizzle-migration 05): every
 * statement ends in one vi.fn per kind, handed what was asked, so a test says
 * what comes back and asserts what was written and under which condition.
 * Writes still go through src/db/contact-writes.ts, so the seal is real.
 *
 *   vi.mock('@/db', async () => ({ db: (await import('.../db-double')).dbDouble }));
 *
 * Lock, race and access behaviour is not for this: use a real Postgres.
 */

export type Statement = {
  table: string;
  values?: Record<string, unknown> & Record<string, unknown>[];
  where?: SQL;
  fields?: Record<string, unknown>;
  limit?: number;
  offset?: number;
  orderBy?: SQL[];
  /** What an upsert was told to do on a conflict. */
  onConflict?: unknown;
};

/** What a relational query was asked: `columns`, `with`, `where`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type QueryConfig = any;

export const statements = {
  select: vi.fn<(statement: Statement) => Promise<unknown[]>>(),
  insert: vi.fn<(statement: Statement) => Promise<unknown[]>>(),
  update: vi.fn<(statement: Statement) => Promise<unknown[]>>(),
  delete: vi.fn<(statement: Statement) => Promise<unknown[]>>(),
  /** db.query.<table>.findFirst / findMany, handed the table's name and the config. */
  findFirst: vi.fn<(table: string, config: QueryConfig) => Promise<unknown>>(),
  findMany: vi.fn<(table: string, config: QueryConfig) => Promise<unknown[]>>(),
};

function builder(kind: 'select' | 'insert' | 'update' | 'delete', statement: Statement) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const chain: any = {
    from: (table: Table) => ((statement.table = getTableName(table)), chain),
    values: (values: never) => ((statement.values = values), chain),
    set: (values: never) => ((statement.values = values), chain),
    where: (where: SQL) => ((statement.where = where), chain),
    orderBy: (...orderBy: SQL[]) => ((statement.orderBy = orderBy), chain),
    leftJoin: () => chain,
    groupBy: () => chain,
    innerJoin: () => chain,
    onConflictDoNothing: () => chain,
    onConflictDoUpdate: (onConflict: unknown) => ((statement.onConflict = onConflict), chain),
    limit: (limit: number) => ((statement.limit = limit), chain),
    offset: (offset: number) => ((statement.offset = offset), chain),
    returning: (fields?: Record<string, unknown>) => ((statement.fields ??= fields), chain),
    // A test that resets every mock gets no rows, not an undefined promise.
    then: (resolve: (rows: unknown) => unknown, reject: (error: unknown) => unknown) =>
      Promise.resolve(statements[kind](statement))
        .then((rows) => rows ?? [])
        .then(resolve, reject),
  };
  return chain;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const dbDouble: any = {
  select: (fields?: Record<string, unknown>) => builder('select', { table: '', fields }),
  selectDistinct: (fields?: Record<string, unknown>) => builder('select', { table: '', fields }),
  insert: (table: Table) => builder('insert', { table: getTableName(table) }),
  update: (table: Table) => builder('update', { table: getTableName(table) }),
  delete: (table: Table) => builder('delete', { table: getTableName(table) }),
  transaction: async (run: (tx: unknown) => unknown) => run(dbDouble),
  execute: async () => ({ rows: [] }),
  query: new Proxy(
    {},
    {
      get: (_target, table: string) => ({
        findFirst: (config: unknown) => statements.findFirst(table, config),
        findMany: (config: unknown) => statements.findMany(table, config),
      }),
    },
  ),
};

/** A condition as Postgres would be sent it: the text and the parameters. */
export function rendered(where: unknown, table?: unknown): { sql: string; params: unknown[] } {
  const condition = typeof where === 'function' ? where(table, getOperators()) : where;
  const { sql, params } = new PgDialect().sqlToQuery(condition as SQL);
  return { sql, params };
}
