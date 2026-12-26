import { Column, getTableName, is, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * The Drizzle face of the in-memory Campaign database: the statements the
 * lifecycle builds, run over the same rows, row locks and transaction copy as
 * its Prisma face. A `where` is rendered to the SQL Postgres would be sent and
 * then evaluated; anything it does not understand throws, so a statement never
 * silently matches more than Postgres would.
 *
 * It does not prove that a statement is valid SQL against the real schema:
 * campaign-lifecycle.real-db.test.ts does that.
 */

type Row = Record<string, unknown>;
/** One candidate result row: a record per table in the FROM clause. */
type Scope = Record<string, Row>;

export type DrizzleBackend = {
  /** The rows of a table, by its SQL name; `from` is the statement's first table. */
  rows(table: string, from: string): Row[];
  /** Adds a row with the stand-in's own defaults and returns it, or null when a unique key already holds it. */
  insert(table: string, values: Row): Promise<Row | null>;
  lockRow(table: string, id: string): void;
  /** A competitor that commits just before this predicated Campaign write. */
  beforeCampaignWrite(): void;
  /** A stand-in with its own raw statements answers them; otherwise only a row lock by id is understood. */
  execute?(sql: string, params: unknown[]): unknown[];
};

const dialect = new PgDialect();

function time(value: unknown): unknown {
  return value instanceof Date ? value.getTime() : value;
}

/** A parameter beside a Date column arrives as the ISO text the driver sends. */
function pair(a: unknown, b: unknown): [never, never] {
  if (a instanceof Date && typeof b === 'string') return [a.getTime() as never, Date.parse(b) as never];
  if (b instanceof Date && typeof a === 'string') return [Date.parse(a) as never, b.getTime() as never];
  return [time(a) as never, time(b) as never];
}

function compare(op: string, left: unknown, right: unknown): boolean {
  if (left === null || left === undefined || right === null || right === undefined) return false;
  if (op === '@>') {
    const wanted = Array.isArray(right) ? right : String(right).replace(/^\{|\}$/g, '').split(',').map((v) => v.replace(/^"|"$/g, ''));
    return Array.isArray(left) && wanted.every((v) => (left as unknown[]).includes(v));
  }
  const [a, b] = pair(left, right);
  switch (op) {
    case '=':
      return a === b;
    case '<>':
      return a !== b;
    case '<':
      return a < b;
    case '<=':
      return a <= b;
    case '>':
      return a > b;
    case '>=':
      return a >= b;
    default:
      throw new Error(`in-memory db does not understand the operator ${op}`);
  }
}

function predicate(where: SQL | undefined): (scope: Scope) => boolean {
  if (!where) return () => true;
  const { sql, params } = dialect.sqlToQuery(where);
  const tokens = sql.match(/"\w+"\."\w+"|\$\d+|<>|<=|>=|@>|[=<>(),]|\w+|\S/g) ?? [];
  let at = 0;
  const peek = () => tokens[at]?.toLowerCase();
  const take = () => tokens[at++]!;
  const expect = (token: string) => {
    if (take().toLowerCase() !== token) throw new Error(`in-memory db does not understand: ${sql}`);
  };
  type Node = (scope: Scope) => boolean;
  const operand = (): ((scope: Scope) => unknown) => {
    const token = take();
    const column = /^"(\w+)"\."(\w+)"$/.exec(token);
    if (column) return (scope) => scope[column[1]!]?.[column[2]!];
    if (token.startsWith('$')) return () => params[Number(token.slice(1)) - 1];
    throw new Error(`in-memory db does not understand: ${sql}`);
  };
  const primary = (): Node => {
    if (peek() === '(') {
      take();
      const inner = either();
      expect(')');
      return inner;
    }
    if (peek() === 'not') {
      take();
      const inner = primary();
      return (scope) => !inner(scope);
    }
    if (peek() === 'false') {
      take();
      return () => false;
    }
    const left = operand();
    const op = take().toLowerCase();
    if (op === 'is') {
      const negated = peek() === 'not';
      if (negated) take();
      expect('null');
      return (scope) => (left(scope) ?? null) === null !== negated;
    }
    if (op === 'not') {
      expect('in');
      expect('(');
      const list = [operand()];
      while (peek() === ',') {
        take();
        list.push(operand());
      }
      expect(')');
      return (scope) => !list.some((item) => compare('=', left(scope), item(scope)));
    }
    if (op === 'in') {
      expect('(');
      const list = [operand()];
      while (peek() === ',') {
        take();
        list.push(operand());
      }
      expect(')');
      return (scope) => list.some((item) => compare('=', left(scope), item(scope)));
    }
    if (op === '=' && peek() === 'any') {
      take();
      expect('(');
      const list = operand();
      expect(')');
      return (scope) => (list(scope) as unknown[]).some((item) => compare('=', left(scope), item));
    }
    const right = operand();
    return (scope) => compare(op, left(scope), right(scope));
  };
  const both = (): Node => {
    const parts = [primary()];
    while (peek() === 'and') {
      take();
      parts.push(primary());
    }
    return (scope) => parts.every((part) => part(scope));
  };
  const either = (): Node => {
    const parts = [both()];
    while (peek() === 'or') {
      take();
      parts.push(both());
    }
    return (scope) => parts.some((part) => part(scope));
  };
  const node = either();
  if (at !== tokens.length) throw new Error(`in-memory db does not understand: ${sql}`);
  return node;
}

type Fields = Record<string, unknown>;

/** A plain object of columns, as opposed to an SQL expression. */
function isSelection(field: unknown): field is Fields {
  return typeof field === 'object' && field !== null && Object.getPrototypeOf(field) === Object.prototype;
}

function project(scope: Scope, from: string, fields: Fields | undefined, matched: number): Row {
  if (!fields) return { ...scope[from]! };
  return Object.fromEntries(
    Object.entries(fields).map(([key, field]) => {
      if (is(field, Column)) return [key, scope[getTableName(field.table)]?.[field.name] ?? null];
      // A nested selection, such as `campaign: { id, title }`; a LEFT JOIN that matched nothing is null.
      if (isSelection(field)) {
        const nested = project(scope, from, field, matched);
        return [key, Object.values(nested).every((value) => value === null) ? null : nested];
      }
      // The only expression a lifecycle statement selects is count().
      return [key, matched];
    }),
  );
}

type Order = { table: string; column: string; sign: 1 | -1 };

function ordering(expression: SQL): Order {
  const { sql } = dialect.sqlToQuery(expression);
  const parts = /^"(\w+)"\."(\w+)" (asc|desc)$/.exec(sql);
  if (!parts) throw new Error(`in-memory db does not understand the order ${sql}`);
  return { table: parts[1]!, column: parts[2]!, sign: parts[3] === 'desc' ? -1 : 1 };
}

export function drizzleOver(backend: () => DrizzleBackend) {
  function select(fields: Fields | undefined, distinct: boolean) {
    let from = '';
    const joins: { table: string; on: SQL; left: boolean }[] = [];
    let where: SQL | undefined;
    let orders: Order[] = [];
    let limit: number | undefined;
    let offset = 0;
    const run = () => {
      let scopes: Scope[] = backend().rows(from, from).map((row) => ({ [from]: row }));
      for (const join of joins) {
        const on = predicate(join.on);
        const right = backend().rows(join.table, from);
        scopes = scopes.flatMap((scope) => {
          const found = right.map((row) => ({ ...scope, [join.table]: row })).filter(on);
          return found.length === 0 && join.left ? [scope] : found;
        });
      }
      scopes = scopes.filter(predicate(where));
      scopes.sort((a, b) => {
        for (const { table, column, sign } of orders) {
          const [x, y] = pair(a[table]?.[column], b[table]?.[column]);
          if (x !== y) return x < y ? -sign : sign;
        }
        return 0;
      });
      const counted = Object.values(fields ?? {}).some((field) => !is(field, Column) && !isSelection(field));
      let rows = counted
        ? [project({}, from, fields, scopes.length)]
        : scopes.map((scope) => project(scope, from, fields, 0));
      if (distinct) rows = Array.from(new Map(rows.map((row) => [JSON.stringify(row), row])).values());
      return rows.slice(offset, limit === undefined ? undefined : offset + limit);
    };
    const chain = {
      from(table: Table) {
        from = getTableName(table);
        return chain;
      },
      innerJoin(table: Table, on: SQL) {
        joins.push({ table: getTableName(table), on, left: false });
        return chain;
      },
      leftJoin(table: Table, on: SQL) {
        joins.push({ table: getTableName(table), on, left: true });
        return chain;
      },
      where(condition: SQL | undefined) {
        where = condition;
        return chain;
      },
      orderBy(...expressions: SQL[]) {
        orders = expressions.map(ordering);
        return chain;
      },
      limit(count: number) {
        limit = count;
        return chain;
      },
      offset(count: number) {
        offset = count;
        return chain;
      },
      then<T>(resolve: (rows: Row[]) => T, reject?: (error: unknown) => T) {
        return Promise.resolve().then(run).then(resolve, reject);
      },
    };
    return chain;
  }

  /** What `returning` reads off a written row. */
  function written(row: Row, fields: Fields | undefined): Row {
    if (!fields) return { ...row };
    return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, row[(field as Column).name] ?? null]));
  }

  /** insert and update: nothing runs until the statement is awaited. */
  function write(run: () => Promise<Row[]>) {
    let fields: Fields | undefined;
    let returning = false;
    const statement = {
      returning(wanted?: Fields) {
        returning = true;
        fields = wanted;
        return statement;
      },
      then<T>(resolve: (rows: Row[]) => T, reject?: (error: unknown) => T) {
        return run()
          .then((rows) => (returning ? rows.map((row) => written(row, fields)) : []))
          .then(resolve, reject);
      },
    };
    return { statement, isReturning: () => returning };
  }

  const client = {
    select: (fields?: Fields) => select(fields, false),
    selectDistinct: (fields?: Fields) => select(fields, true),
    insert: (table: Table) => ({
      values(values: Row | Row[]) {
        let ignoreConflict = false;
        const { statement } = write(async () => {
          const written: Row[] = [];
          for (const one of Array.isArray(values) ? values : [values]) {
            const row = await backend().insert(getTableName(table), one);
            if (!row && !ignoreConflict) throw new Error(`unique violation on ${getTableName(table)}`);
            if (row) written.push(row);
          }
          return written;
        });
        return Object.assign(statement, {
          onConflictDoNothing() {
            ignoreConflict = true;
            return statement;
          },
        });
      },
    }),
    update: (table: Table) => ({
      set(values: Row) {
        return {
          where(condition: SQL | undefined) {
            const name = getTableName(table);
            const { statement, isReturning } = write(async () => {
              // Only the status write is made without the row lock, and it asks what it wrote.
              if (name === 'Campaign' && isReturning()) backend().beforeCampaignWrite();
              const matches = predicate(condition);
              const rows = backend().rows(name, name).filter((row) => matches({ [name]: row }));
              const defined = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
              for (const row of rows) Object.assign(row, defined);
              return rows.map((row) => ({ ...row }));
            });
            return statement;
          },
        };
      },
    }),
    async execute(query: SQL) {
      const { sql, params } = dialect.sqlToQuery(query);
      const own = backend().execute;
      if (own) return { rows: own(sql, params) };
      const table = /FROM "(\w+)" WHERE id = \$1 FOR UPDATE/.exec(sql)?.[1];
      if (!table) throw new Error(`in-memory db does not understand: ${sql}`);
      backend().lockRow(table, String(params[0]));
      return { rows: [] };
    },
  };
  return client;
}
