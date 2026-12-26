import { getTableColumns, getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * `db` from @/db for the Payout and Usage Report unit tests: every statement is
 * handed to the vi.fn that answers that question, in the `{ where }` /
 * `{ where, data }` shape, so a test says what the database answers and asserts
 * what was written and under which condition. Statements outside `transaction`
 * go to the top-level mocks, those inside to the transaction's. A write stamp
 * (createdAt, updatedAt, checkedAt) is left out of `data`. A condition it
 * cannot read, or a column named twice, throws. It does not check ordering,
 * limits or rollback: the SQL itself is proven on a real Postgres
 * (payouts.real-db.test.ts).
 */
type Args = Record<string, unknown>;
type Fn = (...args: unknown[]) => unknown;
type Models = Record<string, Record<string, Fn>>;

const dialect = new PgDialect();

function whereOf(condition: SQL | undefined): Args | undefined {
  if (!condition) return undefined;
  const { sql, params } = dialect.sqlToQuery(condition);
  const where: Args = {};
  const put = (name: string, value: unknown) => {
    if (name in where) throw new Error(`two conditions on ${name}: ${sql}`);
    where[name] = value;
  };
  const column = '"\\w+"\\."(\\w+)"';
  let rest = sql;
  const read = (pattern: string, take: (...groups: string[]) => void) => {
    rest = rest.replace(new RegExp(pattern, 'g'), (_match, ...groups: string[]) => (take(...groups), ''));
  };
  // The Usage Report gate's one OR; its decoys are on a real database.
  read('\\("UsageReport"\\."id" is null or "UsageReport"\\."disputedAt" is not null\\)', () => {});
  read(`${column} = \\$(\\d+)`, (name, n) => put(name!, params[Number(n) - 1]));
  read(`${column} is null`, (name) => put(name!, null));
  read(`${column} is not null`, (name) => put(name!, { not: null }));
  if (rest.replace(/\band\b|[()\s]/g, '')) throw new Error(`condition not understood: ${sql}`);
  return where;
}

const modelOf = (table: Table) => {
  const name = getTableName(table);
  return name[0]!.toLowerCase() + name.slice(1);
};

/** The columns a selection asked for, as a Prisma `select`; a nested object is a relation. */
function selectOf(fields: Args): Args {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      value && typeof value === 'object' && !('table' in value) && !('queryChunks' in value)
        ? { select: selectOf(value as Args) }
        : true,
    ]),
  );
}

const withoutStamps = (values: Args) => {
  const data = { ...values };
  delete data.createdAt;
  delete data.updatedAt;
  delete data.checkedAt;
  return data;
};

/** A mock's Prisma-shaped unique violation as Drizzle raises it. */
async function asDrizzle<T>(call: () => T): Promise<Awaited<T>> {
  try {
    return await call();
  } catch (error) {
    if ((error as { code?: unknown }).code === 'P2002') throw new Error('duplicate', { cause: { code: '23505' } });
    throw error;
  }
}

const some = (row: unknown) => (row ? [{ ...(row as Args) }] : []);
const statement = (run: () => Promise<unknown>) => ({
  then: (resolve: (value: unknown) => unknown, reject?: (error: unknown) => unknown) => run().then(resolve, reject),
});

function client(models: Models, inTransaction: boolean) {
  const model = (name: string) => models[name]!;

  const select = (fields?: Args) => ({
    from: (table: Table) => {
      const name = modelOf(table);
      let condition: SQL | undefined;
      let ordered = false;
      let grouped = false;
      const run = async (): Promise<unknown[]> => {
        const where = whereOf(condition)!;
        if (name === 'ledgerEntry') {
          if (!grouped) return (await model(name).findMany!({ where })) as unknown[];
          const buckets = (await model(name).groupBy!({ by: ['direction'], where, _sum: { amount: true } })) as Array<
            { direction: string; _sum: { amount: number } }
          >;
          return buckets.map((bucket) => ({ direction: bucket.direction, amount: String(bucket._sum.amount) }));
        }
        if (fields && 'total' in fields) return [{ total: await model(name).count!({ where }) }];
        const args = { where, ...(fields ? { select: selectOf(fields) } : {}) };
        if (name === 'bankAccount' && ordered) return (await model(name).findMany!(args)) as unknown[];
        // The oldest Payout still blocking the next one (the Usage Report gate).
        if (name === 'payout' && ordered) return some(await model(name).findFirst!({ where }));
        if (name === 'payout' && !fields && !inTransaction) {
          const read = model(name).findUniqueOrThrow ?? model(name).findUnique!;
          return some(await read({ where }));
        }
        const found = some(await model(name).findUnique!(name === 'payout' ? { where } : args)) as Args[];
        // `{ payout, bankAccount }`: the row and its joined destination.
        if (fields && 'payout' in fields && 'bankAccount' in fields) {
          return found.map((row) => ({ payout: row, bankAccount: row.bankAccount ?? null }));
        }
        return found;
      };
      const chain = {
        where: (where: SQL) => ((condition = where), chain),
        innerJoin: () => chain,
        leftJoin: () => chain,
        orderBy: () => ((ordered = true), chain),
        groupBy: () => ((grouped = true), chain),
        limit: () => chain,
        ...statement(run),
      };
      return chain;
    },
  });

  return {
    select,
    selectDistinct: (fields: Args) => ({
      from: (table: Table) => ({
        where: async (condition: SQL) =>
          model(modelOf(table)).findMany!({
            where: whereOf(condition),
            select: selectOf(fields),
            distinct: Object.keys(fields),
          }),
      }),
    }),
    insert: (table: Table) => ({
      values: (values: Args | Args[]) => {
        const name = modelOf(table);
        const run = () =>
          asDrizzle(async () =>
            Array.isArray(values)
              ? model(name).createMany!({ data: values.map(withoutStamps) })
              : model(name).create!({ data: withoutStamps(values) }),
          );
        return { ...statement(run), returning: () => statement(async () => some(await run())) };
      },
    }),
    update: (table: Table) => {
      if (!inTransaction) throw new Error('an UPDATE judged under a row lock belongs in the transaction');
      return {
        set: (data: Args) => ({
          where: (condition: SQL) => ({
            returning: () =>
              statement(async () => {
                const name = modelOf(table);
                const where = whereOf(condition)!;
                if (name !== 'payout') return some(await model(name).update!({ where, data }));
                const { count } = (await model(name).updateMany!({ where, data })) as { count: number };
                return count ? [{ id: where.id }] : [];
              }),
          }),
        }),
      };
    },
    execute: async (query: SQL) => {
      if (!inTransaction) throw new Error('a row lock taken outside a transaction is released at once');
      const { sql, params } = dialect.sqlToQuery(query);
      return { rows: (await (models.$queryRaw as unknown as Fn)([sql], ...params)) ?? [] };
    },
    query: {
      payout: {
        findMany: async (args: { where: SQL; columns: Args; with: Record<string, { columns: Args; limit?: number }> }) => {
          const table = (await import('@/db/schema')).payout;
          if (Object.keys(args.columns).some((key) => !(key in getTableColumns(table)))) throw new Error('unknown column');
          const relation = (columns: Args, order: string, direction: 'asc' | 'desc', take?: number) => ({
            select: columns,
            ...(take ? { take } : {}),
            orderBy: { [order]: direction },
          });
          const { documents, usageReports, payoutBalanceChecks } = args.with;
          const select: Args = { ...args.columns };
          if (documents) select.documents = relation(documents.columns, 'uploadedAt', 'asc');
          if (usageReports) select.usageReport = { select: usageReports.columns };
          if (payoutBalanceChecks) {
            select.balanceChecks = relation(payoutBalanceChecks.columns, 'checkedAt', 'desc', payoutBalanceChecks.limit);
          }
          const rows = (await model('payout').findMany!({ where: whereOf(args.where), select })) as Args[];
          return rows.map((row) => {
            const { usageReport, balanceChecks, ...rest } = row;
            return {
              ...rest,
              ...(usageReports ? { usageReports: usageReport ? [usageReport] : [] } : {}),
              ...(payoutBalanceChecks ? { payoutBalanceChecks: balanceChecks ?? [] } : {}),
            };
          });
        },
      },
    },
  };
}

/** A transaction client over one mock transaction, for a command that takes the caller's. */
export function payoutTx(tx: object) {
  return client(tx as Models, true) as never;
}

/** `db` over the whole mock: `$transaction` supplies each transaction's own mocks. */
export function payoutDb(mocks: object) {
  const outer = mocks as Models & { $transaction?: (run: (tx: object) => unknown) => unknown };
  return {
    ...client(outer, false),
    transaction: async (run: (tx: unknown) => unknown): Promise<unknown> =>
      outer.$transaction ? outer.$transaction((tx) => run(payoutTx(tx))) : run(payoutTx(outer)),
  } as never;
}
