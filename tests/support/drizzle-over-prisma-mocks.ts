import { getOperators, getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { category } from '@/db/schema';

/**
 * `db` from @/db for a route test that says what the database answers with one
 * vi.fn per question, in the `{ where }` / `{ where, data }` shape: a select of
 * a table is its `findUnique` (an ordered one its `findMany`, a grouped one its
 * `groupBy`, a `{ total }` one its `count`), an insert its `create`, an update
 * its `update`.
 * A creator selected after a write is the `creator` of the row the write's mock
 * returned. A lock or an update outside `transaction` throws. The routes' real
 * SQL is proven on a real Postgres (campaign-writes.real-db.test.ts and
 * campaign-reads.real-db.test.ts).
 */
type Fn = (args?: unknown) => unknown;
export type ModelMocks = Record<string, Record<string, Fn>> & { $transaction?: unknown; $queryRaw?: unknown };

function equalities(condition: SQL): Record<string, unknown> {
  const { sql, params } = new PgDialect().sqlToQuery(condition);
  return Object.fromEntries(
    Array.from(sql.matchAll(/"\w+"\."(\w+)" = \$(\d+)/g), (match) => [match[1]!, params[Number(match[2]) - 1]]),
  );
}

const modelOf = (table: Table) => {
  const name = getTableName(table);
  return name[0]!.toLowerCase() + name.slice(1);
};

export function drizzleOverPrismaMocks(mocks: () => ModelMocks) {
  let written: { creator?: unknown } | undefined;
  const one = (row: unknown) => (row ? [row] : []);
  const statement = (run: () => Promise<unknown[]>) => ({
    then: (resolve: (rows: unknown[]) => unknown, reject?: (error: unknown) => unknown) => run().then(resolve, reject),
  });
  const client = (inTransaction: boolean) => ({
    select: (fields: Record<string, unknown> = {}) => ({
      from: (table: Table) => {
        const model = modelOf(table);
        let condition: SQL;
        let listed = false;
        let grouped = false;
        const chain = {
          where: (where: SQL) => ((condition = where), chain),
          leftJoin: () => chain,
          groupBy: () => ((grouped = true), chain),
          orderBy: () => ((listed = true), chain),
          limit: () => chain,
          offset: () => chain,
          ...statement(async () => {
            if (model === 'user') return one(written?.creator ?? { name: 'Fundraiser' });
            if (grouped) return ((await mocks()[model]!.groupBy!()) ?? []) as unknown[];
            if (listed) return ((await mocks()[model]!.findMany!({ where: equalities(condition) })) ?? []) as unknown[];
            if ('total' in fields) return [{ total: await mocks()[model]!.count!() }];
            return one(await mocks()[model]?.findUnique({ where: equalities(condition) }));
          }),
        };
        return chain;
      },
    }),
    insert: (table: Table) => ({
      values: (data: unknown) => ({
        returning: () =>
          statement(async () => {
            written = (await mocks()[modelOf(table)]!.create({ data })) as { creator?: unknown };
            return one(written);
          }),
      }),
    }),
    update: (table: Table) => {
      if (!inTransaction) throw new Error('this UPDATE is judged under a row lock, so it belongs in the transaction');
      return {
        set: (data: unknown) => ({
          where: (condition: SQL) => ({
            returning: () =>
              statement(async () => {
                written = (await mocks()[modelOf(table)]!.update({ where: equalities(condition), data })) as {
                  creator?: unknown;
                };
                return one(written);
              }),
          }),
        }),
      };
    },
    execute: async (query: SQL) => {
      if (!inTransaction) throw new Error('a row lock taken outside a transaction is released at once');
      await (mocks().$queryRaw as Fn | undefined)?.(query);
      return { rows: [] };
    },
    transaction: async (run: (tx: unknown) => unknown): Promise<unknown> => {
      const transaction = mocks().$transaction as ((callback: () => unknown) => unknown) | undefined;
      const tx = client(true);
      return transaction ? transaction(() => run(tx)) : run(tx);
    },
    query: {
      category: {
        findFirst: async ({ where }: { where: (row: unknown, operators: unknown) => SQL }) =>
          (await mocks().category?.findUnique({ where: equalities(where(category, getOperators())) })) ?? undefined,
      },
      siteSetting: {
        findFirst: async () => (await mocks().siteSetting?.findUnique()) ?? undefined,
      },
    },
  });
  return client(false);
}
