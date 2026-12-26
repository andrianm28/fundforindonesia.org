import { getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * `db` from @/db for a route test that says what the database answers with one
 * vi.fn per question, in the `{ where }` / `{ where, data }` shape: a select of
 * a table is its `findUnique`, an insert its `create`, an update its `update`.
 * A creator selected after a write is the `creator` of the row the write's mock
 * returned. The route's real SQL is proven on a real Postgres
 * (campaign-writes.real-db.test.ts).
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
  const db = {
    select: () => ({
      from: (table: Table) => ({
        where: (condition: SQL) =>
          statement(async () => {
            const model = modelOf(table);
            if (model === 'user') return one(written?.creator ?? { name: 'Fundraiser' });
            return one(await mocks()[model]?.findUnique({ where: equalities(condition) }));
          }),
      }),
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
    update: (table: Table) => ({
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
    }),
    execute: async (query: SQL) => {
      await (mocks().$queryRaw as Fn | undefined)?.(query);
      return { rows: [] };
    },
    transaction: async (run: (tx: unknown) => unknown): Promise<unknown> => {
      const transaction = mocks().$transaction as ((callback: () => unknown) => unknown) | undefined;
      return transaction ? transaction(() => run(db)) : run(db);
    },
    query: {
      siteSetting: {
        findFirst: async () => (await mocks().siteSetting?.findUnique()) ?? undefined,
      },
    },
  };
  return db;
}
