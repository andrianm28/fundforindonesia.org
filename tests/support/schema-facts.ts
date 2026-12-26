/**
 * What src/db/schema.ts and src/db/relations.ts declare about one table, for the
 * guards that pin the shape of money and contact tables. schema-parity.test.ts
 * holds the schema to the migrated database, so these are facts about it too.
 */
import { createTableRelationsHelpers, extractTablesRelationalConfig, getTableColumns, getTableName, is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import * as relations from '@/db/relations';
import * as schema from '@/db/schema';

const tables = Object.values(schema).filter((value): value is Extract<typeof value, PgTable> => is(value, PgTable)) as PgTable[];
const relational = extractTablesRelationalConfig({ ...schema, ...relations }, createTableRelationsHelpers).tables;

/** By the database's own table name, so a renamed export cannot go unnoticed. */
export function table(name: string): PgTable {
  const found = tables.find((t) => getTableName(t) === name);
  if (!found) throw new Error(`src/db/schema.ts has no table ${name}`);
  return found;
}

export const columns = (name: string) => getTableColumns(table(name));

export const columnNames = (name: string) => Object.keys(columns(name));

export function foreignKeys(name: string) {
  return getTableConfig(table(name)).foreignKeys.map((key) => {
    const ref = key.reference();
    return {
      column: ref.columns.map((c) => c.name).join(','),
      target: getTableName(ref.foreignTable),
      onDelete: key.onDelete,
    };
  });
}

/** Every relation field declared on the table in src/db/relations.ts, with the table it reaches. */
export function relationsOf(name: string) {
  const config = Object.values(relational).find((entry) => entry.dbName === name);
  return Object.entries(config?.relations ?? {}).map(([field, relation]) => ({
    field,
    target: getTableName(relation.referencedTable),
  }));
}

/** Every name by which the table can reach something: columns, foreign key targets, relations. */
export function reach(name: string): string[] {
  return [
    ...columnNames(name),
    ...foreignKeys(name).map((key) => key.target),
    ...relationsOf(name).flatMap((relation) => [relation.field, relation.target]),
  ];
}
