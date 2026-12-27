import {
  and,
  asc,
  count,
  createTableRelationsHelpers,
  desc,
  eq,
  extractTablesRelationalConfig,
  getTableColumns,
  gt,
  gte,
  inArray,
  is,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  ne,
  normalizeRelation,
  not,
  notInArray,
  One,
  or,
  sql,
  sum,
  exists,
  type SQL,
  type Table,
} from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { Pool, type PoolClient } from 'pg';
import * as relations from '@/db/relations';
import * as schema from '@/db/schema';
import { endPool } from './end-pool';

/**
 * How the real-database tests seed and read rows: `rows.campaign.create({ data })`,
 * `findUniqueOrThrow({ where })` and the like, run by Drizzle. It bypasses the
 * app's `@/db` (own pool, no contact seal), so it can put a database in any
 * state. An argument or operator it does not know, and any it would misread,
 * throws: a condition is never silently dropped.
 *
 * `contains`, `startsWith` and `endsWith` escape nothing: `%` and `_` in the
 * value are wildcards, as they were in Prisma.
 */

type Data = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;
type Args = { where?: Data; data?: Loose; select?: Data; orderBy?: Data | Data[]; take?: number; skip?: number; distinct?: string[]; _sum?: Data };

type Row<T extends Table> = T['$inferSelect'] & Record<string, Loose>;

export type Delegate<T extends Table> = {
  create(args: Args): Promise<Row<T>>;
  createMany(args: Args): Promise<{ count: number }>;
  findUnique(args: Args): Promise<Row<T> | null>;
  findUniqueOrThrow(args: Args): Promise<Row<T>>;
  findFirst(args?: Args): Promise<Row<T> | null>;
  findFirstOrThrow(args?: Args): Promise<Row<T>>;
  findMany(args?: Args): Promise<Row<T>[]>;
  update(args: Args): Promise<Row<T>>;
  updateMany(args: Args): Promise<{ count: number }>;
  delete(args: Args): Promise<Row<T>>;
  deleteMany(args?: Args): Promise<{ count: number }>;
  count(args?: Args): Promise<number>;
  aggregate(args: Args): Promise<{ _sum: Record<string, number | null> }>;
};

type Schema = typeof schema;
type Models = { [K in keyof Schema as Schema[K] extends PgTable ? K : never]: Delegate<Extract<Schema[K], Table>> };

export type Rows = Models & {
  $queryRaw<T = Loose[]>(parts: TemplateStringsArray, ...values: unknown[]): Promise<T>;
  $queryRawUnsafe<T = Loose[]>(statement: string, ...values: unknown[]): Promise<T>;
  $executeRaw(parts: TemplateStringsArray, ...values: unknown[]): Promise<number>;
  $executeRawUnsafe(statement: string, ...values: unknown[]): Promise<number>;
  $transaction<T>(run: (tx: Rows) => Promise<T>, options?: { isolationLevel?: string; timeout?: number; maxWait?: number }): Promise<T>;
  $disconnect(): Promise<void>;
};

const full = { ...schema, ...relations };
const config = extractTablesRelationalConfig(full, createTableRelationsHelpers);

function tableConfig(table: Table) {
  const found = Object.values(config.tables).find((entry) => config.tableNamesMap[`public.${entry.dbName}`] === entry.tsName && schema[entry.tsName as keyof Schema] === (table as unknown));
  if (!found) throw new Error('rows: table is not in the schema');
  return found;
}

/** A relation of `table` as the pairs of columns that join it to the other table. */
function relationOf(table: Table, name: string) {
  const relation = tableConfig(table).relations[name];
  if (!relation) return null;
  const { fields, references } = normalizeRelation(config.tables, config.tableNamesMap, relation);
  return { other: relation.referencedTable as PgTable, fields: fields as PgColumn[], references: references as PgColumn[], one: is(relation, One) };
}

const keyOf = (table: Table, column: PgColumn) =>
  Object.entries(getTableColumns(table)).find(([, candidate]) => candidate.name === column.name)![0];

function columnOf(table: Table, key: string): PgColumn {
  const column = getTableColumns(table)[key] as PgColumn | undefined;
  if (!column) throw new Error(`rows: ${key} is not a column here`);
  return column;
}

const isOperators = (value: unknown): value is Data =>
  typeof value === 'object' && value !== null && !(value instanceof Date) && !Array.isArray(value);

function operator(column: PgColumn, name: string, value: Loose): SQL {
  switch (name) {
    case 'equals':
      return value === null ? isNull(column) : eq(column, value);
    case 'not':
      if (value === null) return isNotNull(column);
      if (isOperators(value)) return not(and(...Object.entries(value).map(([n, v]) => operator(column, n, v)))!);
      return ne(column, value);
    case 'in':
      return inArray(column, value);
    case 'notIn':
      return notInArray(column, value);
    case 'gt':
      return gt(column, value);
    case 'gte':
      return gte(column, value);
    case 'lt':
      return lt(column, value);
    case 'lte':
      return lte(column, value);
    case 'contains':
      return like(column, `%${value}%`);
    case 'startsWith':
      return like(column, `${value}%`);
    case 'endsWith':
      return like(column, `%${value}`);
    default:
      throw new Error(`rows: unknown operator ${name}`);
  }
}

function conditions(db: NodePgDatabase, table: PgTable, where: Data = {}): SQL | undefined {
  const columns = getTableColumns(table) as Record<string, PgColumn>;
  const all = Object.entries(where).map(([key, value]): SQL | undefined => {
    if (value === undefined) return undefined;
    if (key === 'AND') return and(...[value].flat().map((each) => conditions(db, table, each as Data)));
    if (key === 'OR') return or(...(value as Data[]).map((each) => conditions(db, table, each))) ?? sql`false`;
    if (key === 'NOT') return not(conditions(db, table, value as Data)!);
    const column = columns[key];
    if (column) {
      if (value === null) return isNull(column);
      if (!isOperators(value)) return eq(column, value);
      return and(...Object.entries(value).map(([name, v]) => (v === undefined ? undefined : operator(column, name, v))));
    }
    const relation = relationOf(table, key);
    if (relation) {
      const linked = (inner: Data) =>
        exists(
          db
            .select({ one: sql`1` })
            .from(relation.other)
            .where(
              and(
                ...relation.references.map((reference, i) => eq(reference, relation.fields[i]!)),
                conditions(db, relation.other, inner),
              ),
            ),
        );
      if (!isOperators(value)) throw new Error(`rows: ${key} needs a filter object`);
      if (relation.one) {
        if ('is' in value || 'isNot' in value) throw new Error(`rows: ${key} takes a plain filter, not is or isNot`);
        return linked(value);
      }
      const [quantifier, ...rest] = Object.keys(value);
      if (rest.length === 0 && quantifier === 'some') return linked(value.some as Data);
      if (rest.length === 0 && quantifier === 'none') return not(linked(value.none as Data));
      throw new Error(`rows: ${key} needs some or none, one of them alone`);
    }
    // A compound unique key: { a_b: { a, b } }.
    if (key.includes('_') && isOperators(value)) return conditions(db, table, value);
    throw new Error(`rows: ${key} is not a column or relation here`);
  });
  return and(...all);
}

/** A row as the tests expect it: a NULL list column reads as an empty list. */
function read(table: Table, row: Data): Data {
  for (const [key, column] of Object.entries(getTableColumns(table))) {
    if (key in row && row[key] === null && (column as PgColumn).dataType === 'array') row[key] = [];
  }
  return row;
}

function selection(table: Table, select?: Data) {
  if (!select) return getTableColumns(table);
  return Object.fromEntries(Object.entries(select).filter(([, on]) => on).map(([key, on]) => {
    if (on !== true) throw new Error(`rows: only columns can be selected, not ${key}`);
    return [key, columnOf(table, key)];
  }));
}

function changes(table: PgTable, data: Data): Data {
  return Object.fromEntries(
    Object.entries(data).map(([key, value]) => {
      const column = columnOf(table, key);
      if (isOperators(value) && column.dataType !== 'json') {
        if ('set' in value) return [key, value.set];
        if ('increment' in value) return [key, sql`${column} + ${value.increment}`];
        if ('decrement' in value) return [key, sql`${column} - ${value.decrement}`];
        if ('push' in value) return [key, sql`array_cat(${column}, ${sql.param([value.push].flat(), column)})`];
        throw new Error(`rows: unknown write on ${key}`);
      }
      return [key, value];
    }),
  );
}

async function insert(db: NodePgDatabase, table: PgTable, data: Data): Promise<Data> {
  const values: Data = {};
  const children: [NonNullable<ReturnType<typeof relationOf>>, Data[]][] = [];
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    const relation = key in getTableColumns(table) ? null : relationOf(table, key);
    if (relation && !relation.one) {
      const nested = value as { create?: Data | Data[] };
      if (!nested.create || Object.keys(nested).length !== 1) throw new Error(`rows: only a nested create, on ${key}`);
      children.push([relation, [nested.create].flat()]);
    } else {
      columnOf(table, key);
      values[key] = value;
    }
  }
  const [row] = (await db.insert(table).values(values as never).returning()) as Data[];
  for (const [relation, list] of children) {
    for (const child of list) {
      const link = Object.fromEntries(
        relation.references.map((reference, i) => [keyOf(relation.other, reference), row![keyOf(table, relation.fields[i]!)]]),
      );
      await insert(db, relation.other, { ...child, ...link });
    }
  }
  return read(table, row!);
}

const KNOWN = new Set(['where', 'data', 'select', 'orderBy', 'take', 'skip', 'distinct', '_sum']);

function delegate(db: NodePgDatabase, table: PgTable): Delegate<PgTable> {
  const checked = (args: Args) => {
    const unknown = Object.keys(args).find((key) => !KNOWN.has(key));
    if (unknown) throw new Error(`rows: unknown argument ${unknown}`);
    return args;
  };
  const filter = (where?: Data) => conditions(db, table, where);
  /** A write of one row needs a condition that selects it. */
  const unique = (where?: Data) => {
    const condition = filter(where);
    if (!condition) throw new Error('rows: a single-row operation needs a where clause');
    return condition;
  };
  const found = <T>(row: T | null): T => {
    if (!row) throw new Error('rows: no such row');
    return row;
  };
  /** For the calls that would otherwise ignore the other arguments. */
  const only = (args: Args, ...used: string[]) => {
    const ignored = Object.keys(checked(args)).find((key) => !used.includes(key));
    if (ignored) throw new Error(`rows: ${ignored} is not applied here`);
    return args;
  };
  const list = async (args: Args = {}) => {
    checked(args);
    // Rows are made distinct after the query, so a LIMIT or OFFSET in it would come first.
    if (args.distinct && (args.take !== undefined || args.skip !== undefined)) {
      throw new Error('rows: distinct cannot be combined with take or skip');
    }
    let query = db.select(selection(table, args.select)).from(table).where(filter(args.where)).$dynamic();
    const order = [args.orderBy ?? []].flat().flatMap((entry) =>
      Object.entries(entry).map(([key, direction]) => {
        if (direction !== 'asc' && direction !== 'desc') throw new Error(`rows: orderBy ${key} takes asc or desc`);
        return (direction === 'desc' ? desc : asc)(columnOf(table, key));
      }),
    );
    if (order.length) query = query.orderBy(...order);
    if (args.take !== undefined) query = query.limit(args.take);
    if (args.skip !== undefined) query = query.offset(args.skip);
    const result = (await query).map((row) => read(table, row as Data));
    if (!args.distinct) return result;
    const seen = new Set<string>();
    return result.filter((row) => {
      const key = JSON.stringify(args.distinct!.map((column) => row[column]));
      return !seen.has(key) && seen.add(key);
    });
  };
  const first = async (args: Args = {}) => (await list({ ...args, take: 1 }))[0] ?? null;
  const single = async (args: Args) => {
    unique(args.where);
    const result = await list(args);
    if (result.length > 1) throw new Error('rows: where selects more than one row');
    return result[0] ?? null;
  };
  const update = (args: Args) =>
    db
      .update(table)
      .set(changes(table, args.data) as never)
      .where(filter(args.where))
      .returning() as unknown as Promise<Data[]>;
  return {
    create: async (args: Args) => insert(db, table, checked(args).data),
    createMany: async (args: Args) => {
      const all = [checked(args).data].flat() as Data[];
      for (const data of all) await insert(db, table, data);
      return { count: all.length };
    },
    findUnique: single,
    findUniqueOrThrow: async (args: Args) => found(await single(args)),
    findFirst: first,
    findFirstOrThrow: async (args?: Args) => found(await first(args)),
    findMany: list,
    update: async (args: Args) => {
      unique(checked(args).where);
      await single({ where: args.where });
      return read(table, found((await update(args))[0] ?? null));
    },
    updateMany: async (args: Args) => ({ count: (await update(only(args, 'where', 'data'))).length }),
    delete: async (args: Args) => {
      const row = found(await single(args));
      await db.delete(table).where(unique(args.where));
      return row;
    },
    deleteMany: async (args: Args = {}) => ({
      count: (await db.delete(table).where(filter(checked(args).where))).rowCount ?? 0,
    }),
    count: async (args: Args = {}) => (await db.select({ n: count() }).from(table).where(filter(only(args, 'where').where)))[0]!.n,
    aggregate: async (args: Args) => {
      const keys = Object.keys(checked(args)._sum ?? {});
      const fields = Object.fromEntries(keys.map((key) => [key, sum(columnOf(table, key))]));
      const [row] = await db.select(fields).from(table).where(filter(args.where));
      return { _sum: Object.fromEntries(keys.map((key) => [key, row![key] === null ? null : Number(row![key])])) };
    },
  } as unknown as Delegate<PgTable>;
}

const statement = (parts: TemplateStringsArray) => parts.reduce((text, part, i) => `${text}$${i}${part}`);

function over(connection: Pool | PoolClient, close: () => Promise<void>): Rows {
  const db = drizzle({ client: connection });
  const run = async (text: string, values: unknown[]) => connection.query(text, values);
  const client: Data = {
    $queryRaw: async (parts: TemplateStringsArray, ...values: unknown[]) => (await run(statement(parts), values)).rows,
    $queryRawUnsafe: async (text: string, ...values: unknown[]) => (await run(text, values)).rows,
    $executeRaw: async (parts: TemplateStringsArray, ...values: unknown[]) => (await run(statement(parts), values)).rowCount,
    $executeRawUnsafe: async (text: string, ...values: unknown[]) => (await run(text, values)).rowCount,
    $transaction: async (body: (tx: Rows) => Promise<unknown>, options: { isolationLevel?: string } = {}) => {
      const own = await (connection as Pool).connect();
      try {
        const level = options.isolationLevel?.replace(/([a-z])([A-Z])/g, '$1 $2').toUpperCase();
        await own.query(level ? `BEGIN ISOLATION LEVEL ${level}` : 'BEGIN');
        const result = await body(over(own, async () => {}));
        await own.query('COMMIT');
        return result;
      } catch (error) {
        await own.query('ROLLBACK');
        throw error;
      } finally {
        own.release();
      }
    },
    $disconnect: close,
  };
  return new Proxy(client, {
    get(target, property: string) {
      if (property in target || property === 'then') return target[property];
      const table = schema[property as keyof Schema];
      if (!table) throw new Error(`rows: no table ${property}`);
      return delegate(db, table as PgTable);
    },
  }) as unknown as Rows;
}

/** Over a pool of its own for `url`, which `$disconnect` closes, or over a pool the caller closes. */
export function rowsOver(source: string | Pool): Rows {
  if (typeof source !== 'string') return over(source, async () => {});
  const pool = new Pool({ connectionString: source });
  return over(pool, () => endPool(pool));
}
