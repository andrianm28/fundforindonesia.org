import { getTableName, is, SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * A Drizzle client over the in-memory money fakes, which answer one question
 * per `model.method({ where, data })` (drizzle-migration 07): a select asks
 * `findUnique` (a list condition `findMany`, a grouped one `groupBy`), an
 * `db.query.<model>.findMany` the same `findMany`, an insert `create` or `createMany`, an update `updateMany`, a raw statement
 * `$queryRaw` with its text, and `transaction` the fake's `$transaction`.
 *
 * It reads only `=`, `<>`, `in`, `is null` and `is not null` joined by `and`,
 * and throws on anything else, or on a column named twice, so a new condition
 * cannot be silently ignored. It does not check ordering, limits or rollback:
 * the real statements are proven on a real Postgres (the *.real-db.test.ts of
 * each command).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fake = Record<string, any>;

const dialect = new PgDialect();

/** The condition as the `where` object the fakes compare. */
function whereOf(condition: SQL | undefined): Record<string, unknown> {
  if (!condition) return {};
  const { sql, params } = dialect.sqlToQuery(condition);
  const value = (placeholder: string) => params[Number(placeholder.slice(1)) - 1];
  const term = /"\w+"\."(\w+)" (?:(=|<>) (\$\d+)|in \(([$\d, ]+)\)|is (not )?null)/g;
  const where: Record<string, unknown> = {};
  for (const [, column, operator, one, list, not] of Array.from(sql.matchAll(term))) {
    if (column! in where) throw new Error(`money-db-mock: two conditions on ${column}: ${sql}`);
    where[column!] = operator
      ? operator === '=' ? value(one!) : { not: value(one!) }
      : list ? { in: list.split(', ').map(value) } : not ? { not: null } : null;
  }
  if (sql.replace(term, '').replace(/ and |[()]/g, '') !== '') throw new Error(`money-db-mock cannot read: ${sql}`);
  return where;
}

const modelOf = (table: Table) => {
  const name = getTableName(table);
  return name[0]!.toLowerCase() + name.slice(1);
};

/** `column + n` and `column - n`, as Prisma's increment and decrement. */
function written(data: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(data).map(([key, value]) => {
      if (!is(value, SQL)) return [key, value];
      const { sql, params } = dialect.sqlToQuery(value);
      const sign = /^"\w+"\."\w+" ([+-]) \$1$/.exec(sql)?.[1];
      if (!sign) throw new Error(`money-db-mock cannot read the value: ${sql}`);
      return [key, { [sign === '+' ? 'increment' : 'decrement']: params[0] }];
    }),
  );
}

/** A fake's Prisma unique violation, as Postgres raises it behind Drizzle. */
async function refused<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown }).code === 'P2002') throw { cause: { code: '23505' } };
    throw error;
  }
}

const lazy = (run: () => Promise<unknown[]>) => ({
  then: (resolve: (rows: unknown[]) => unknown, reject?: (error: unknown) => unknown) => run().then(resolve, reject),
});

function client(fake: () => Fake, inTransaction: boolean): Fake {
  const select = (distinct: boolean) => (fields: Record<string, unknown> = {}) => ({
    from: (table: Table) => {
      const model = () => fake()[modelOf(table)];
      let where: Record<string, unknown> = {};
      let grouped = false;
      const chain = {
        where: (condition?: SQL) => ((where = whereOf(condition)), chain),
        limit: () => chain,
        orderBy: () => chain,
        groupBy: () => ((grouped = true), chain),
        ...lazy(async () => {
          if (grouped) {
            const by = Object.keys(fields).filter((key) => key !== 'amount');
            const buckets = await model().groupBy({ by, where, _sum: { amount: true } });
            // sum() arrives from pg as a string.
            return buckets.map(({ _sum, ...bucket }: Fake) => ({ ...bucket, amount: String(_sum.amount) }));
          }
          const isList = Object.values(where).some((value) => value !== null && typeof value === 'object');
          if (distinct || isList) return model().findMany({ where });
          const read = (!inTransaction && model().findUniqueOrThrow) || model().findUnique || model().findFirst;
          const row = await read({ where });
          return row ? [row] : [];
        }),
      };
      return chain;
    },
  });

  const relational = new Proxy({}, {
    get: (_target, model: string) => ({
      findMany: async ({ where }: { where?: SQL } = {}) => fake()[model].findMany({ where: whereOf(where) }),
    }),
  });

  return {
    query: relational,
    select: select(false),
    selectDistinct: select(true),
    insert: (table: Table) => {
      if (!inTransaction) throw new Error('this INSERT belongs in the transaction');
      return {
        values: (data: unknown) => {
          const run = () =>
            refused(async () => {
              const model = fake()[modelOf(table)];
              if (Array.isArray(data)) {
                await model.createMany({ data });
                return data as unknown[];
              }
              return [await model.create({ data })];
            });
          return { returning: () => lazy(run), ...lazy(run) };
        },
      };
    },
    update: (table: Table) => {
      if (!inTransaction) throw new Error('this UPDATE belongs in the transaction');
      return {
        set: (data: Record<string, unknown>) => ({
          where: (condition: SQL) => {
            const run = async () => {
              const model = fake()[modelOf(table)];
              const args = { where: whereOf(condition), data: written(data) };
              if (!model.updateMany) return [await model.update(args)];
              const { count } = await model.updateMany(args);
              return Array.from({ length: count }, () => ({ id: args.where.id }));
            };
            return { returning: () => lazy(run), ...lazy(run) };
          },
        }),
      };
    },
    execute: async (query: SQL) => {
      if (!inTransaction) throw new Error('a row lock taken outside a transaction is released at once');
      const { sql, params } = dialect.sqlToQuery(query);
      await fake().$queryRaw?.([sql], ...params);
      return { rows: [] };
    },
    transaction: async (run: (tx: unknown) => unknown): Promise<unknown> => {
      const transaction = fake().$transaction as ((callback: (tx: Fake) => unknown) => unknown) | undefined;
      if (!transaction) return run(client(fake, true));
      return transaction((tx) => run(client(() => tx ?? fake(), true)));
    },
  };
}

/** `db`: the fake's reads outside a transaction, and its `$transaction`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const moneyDb = (fake: () => Fake) => client(fake, false) as any;

/** An open transaction over the fake, for a command that takes one. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const moneyTx = (fake: Fake) => client(() => fake, true) as any;
