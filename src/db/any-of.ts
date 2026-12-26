import { sql, type AnyColumn, type SQL } from "drizzle-orm";

/**
 * `column IN (ids)` and its negation with the whole list in ONE parameter, for
 * id lists that grow with the data: inArray spends one parameter per id and
 * Postgres takes 65,535 per statement (Prisma split such lists by itself). An
 * empty list matches nothing, respectively everything.
 */
export function anyOf(column: AnyColumn, ids: string[]): SQL {
  return sql`${column} = any(${sql.param(ids)})`;
}

export function noneOf(column: AnyColumn, ids: string[]): SQL {
  return sql`${column} <> all(${sql.param(ids)})`;
}
