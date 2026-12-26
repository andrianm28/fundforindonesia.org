import { getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { payoutDb, payoutTx } from './payout-db-mock';

/**
 * `db` from @/db for the escrow sweep's unit tests: every statement the sweep
 * sends is handed to the vi.fn that answers that question, in the `{ where }` /
 * `{ where, data }` shape. A condition it cannot read, or a column named twice,
 * throws, so none is dropped unnoticed. It does not check ordering, the SQL of
 * a LIMIT (the count is only passed on as `take`) or rollback: the SQL itself
 * is proven on a real Postgres (src/lib/money/escrow.real-db.test.ts).
 */
type Args = Record<string, unknown>;
type Fn = (args?: unknown) => Promise<unknown>;
type Models = Record<string, Record<string, Fn>> & {
  $queryRaw?: (query: unknown) => Promise<unknown>;
  $transaction?: (run: (tx: unknown) => unknown) => Promise<unknown>;
};

const dialect = new PgDialect();

function whereOf(condition: SQL): Record<string, unknown> {
  const { sql, params } = dialect.sqlToQuery(condition);
  const value = (n: string) => params[Number(n) - 1];
  const where: Record<string, unknown> = {};
  const rest = sql
    .replace(/"(\w+)"\."(\w+)" (= any\(\$(\d+)\)|(=|<=) \$(\d+)|in \(([$\d, ]+)\)|is null)/g, (...m: string[]) => {
      const [, table, column, test, anyParam, operator, param, list] = m;
      // The joined columns keep their table, so they cannot pass for a Payment's own.
      const key = table === 'Donation' || table === 'VolunteerBatch' ? `${table}.${column}` : column!;
      if (key in where) throw new Error(`two conditions on ${key}: ${sql}`);
      if (test === 'is null') where[key] = null;
      else if (anyParam) where[key] = { in: value(anyParam) };
      else if (list) where[key] = { in: Array.from(list.matchAll(/\$(\d+)/g), (p) => value(p[1]!)) };
      else where[key] = operator === '<=' ? { lte: new Date(value(param!) as string) } : value(param!);
      return '';
    });
  if (rest.replace(/\band\b|[()\s]/g, '')) throw new Error(`condition not understood: ${sql}`);
  return where;
}

type MaturedRow = { donation: { campaignId: string } | null; registration: { batch: { tripId: string } } | null };

export function escrowDb(outer: unknown) {
  function client(models: Models): Record<string, unknown> {
    const model = (table: Table) => {
      const name = getTableName(table);
      return models[name[0]!.toLowerCase() + name.slice(1)]!;
    };

    async function read(table: Table, condition: SQL, limit: number | undefined) {
      const name = getTableName(table);
      const where = whereOf(condition);
      if (name === 'Payment') {
        const { 'Donation.campaignId': campaignId, 'VolunteerBatch.tripId': tripId, ...own } = where;
        const rows = (await model(table).findMany!({
          where: {
            ...own,
            ...(campaignId ? { donation: { campaignId } } : {}),
            ...(tripId ? { registration: { batch: { tripId } } } : {}),
          },
          take: limit,
        })) as MaturedRow[];
        return rows.map((row) => ({
          ...row,
          campaignId: row.donation?.campaignId ?? null,
          tripId: row.registration?.batch.tripId ?? null,
        }));
      }
      if (name === 'Campaign' || name === 'VolunteerTrip') {
        const row = await model(table).findUnique!({ where });
        return row ? [row] : [];
      }
      return model(table).findMany!({ where });
    }

    return {
      select: () => ({
        from: (table: Table) => {
          let condition: SQL;
          let limit: number | undefined;
          const chain = {
            where: (where: SQL) => ((condition = where), chain),
            leftJoin: () => chain,
            orderBy: () => chain,
            limit: (count: number) => ((limit = count), chain),
            then: (resolve: (rows: unknown) => unknown, reject?: (error: unknown) => unknown) =>
              read(table, condition, limit).then(resolve, reject),
          };
          return chain;
        },
      }),
      insert: (table: Table) => ({
        values: async (rows: Args[]) => {
          await model(table).createMany!({ data: rows.map((row) => ({ ...row, createdAt: undefined })) });
        },
      }),
      update: (table: Table) => ({
        set: (data: Args) => ({
          where: (condition: SQL) => {
            const run = async () => {
              const { count } = (await model(table).updateMany!({ where: whereOf(condition), data })) as { count: number };
              return Array.from({ length: count }, () => ({}));
            };
            return {
              returning: run,
              then: (resolve: (rows: unknown) => unknown, reject?: (error: unknown) => unknown) => run().then(resolve, reject),
            };
          },
        }),
      }),
      // The row lock, as the `$queryRaw` strings it was.
      execute: async (query: SQL) => {
        await models.$queryRaw?.([dialect.sqlToQuery(query).sql]);
      },
      transaction: (run: (tx: unknown) => unknown) => models.$transaction!((tx) => run(client(tx as Models))),
    };
  }

  return client(outer as Models);
}

type Client = {
  select: (fields?: Args) => { from: (table: Table) => unknown };
  update: (table: Table) => unknown;
  transaction: (run: (tx: unknown) => unknown) => Promise<unknown>;
};

/**
 * `db` for a Payout route test, which runs the sweep before the request: the
 * Payment statements are the sweep's, everything else is the Payout's.
 */
export function payoutRouteDb(mocks: object) {
  const models = mocks as Models;
  const isSweeps = (table: Table) => ['Payment', 'Refund'].includes(getTableName(table));
  const hybrid = (payouts: Client, sweep: Client): Client => ({
    ...payouts,
    select: (fields?: Args) => ({
      from: (table: Table) => (isSweeps(table) ? sweep : payouts).select(fields).from(table),
    }),
    update: (table: Table) => (isSweeps(table) ? sweep : payouts).update(table),
  });
  const outer = hybrid(payoutDb(mocks) as Client, escrowDb(mocks) as Client);
  return {
    ...outer,
    transaction: (run: (tx: unknown) => unknown) =>
      models.$transaction!((tx) => run(hybrid(payoutTx(tx as object) as Client, escrowDb(tx) as Client))),
  };
}
