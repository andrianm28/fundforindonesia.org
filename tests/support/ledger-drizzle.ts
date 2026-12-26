import { getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { DrizzleReader } from '@/db/reader';
import { ledgerGroupBy, valueOf } from './ledger-group-by';

/**
 * A DrizzleReader over a unit test's in-memory rows, for the readers that are
 * Drizzle-only: the ledger's grouped sums, and the recorded sweeps. It
 * understands `=` and `in` conditions and refuses any other, so a new
 * condition cannot be silently ignored. The real statements are proven on a
 * real Postgres (ledger.real-db.test.ts, reconcile.real-db.test.ts).
 */

type Row = Record<string, unknown>;

function wanted(condition: SQL | undefined): Array<[string, unknown[]]> {
  if (!condition) return [];
  const { sql, params } = new PgDialect().sqlToQuery(condition);
  const terms = Array.from(sql.matchAll(/"\w+"\."(\w+)" (?:= (\$\d+)|in \(([$\d, ]+)\))/g));
  const rest = terms.reduce((text, term) => text.replace(term[0], ''), sql);
  if (rest.replace(/ and |[()]/g, '') !== '') throw new Error(`ledger-drizzle cannot read the condition: ${sql}`);
  return terms.map((term) => [
    term[1]!,
    (term[2] ?? term[3]!).split(', ').map((placeholder) => params[Number(placeholder.slice(1)) - 1]),
  ]);
}

export function ledgerReader(ledgerRows: readonly unknown[], sweeps: readonly unknown[] = []): DrizzleReader {
  const select = (fields?: Row) => ({
    from: (table: Table) => {
      let terms: Array<[string, unknown[]]> = [];
      const matching = (rows: readonly unknown[]) =>
        (rows as Row[]).filter((row) => terms.every(([key, values]) => values.includes(valueOf(row, key))));
      const chain = {
        where: (condition?: SQL) => ((terms = wanted(condition)), chain),
        orderBy: async () => {
          if (getTableName(table) !== 'ProviderWithdrawal') throw new Error('ledger-drizzle orders only the sweeps');
          return matching(sweeps).sort((a, b) => (a.recordedAt as Date).getTime() - (b.recordedAt as Date).getTime());
        },
        groupBy: async () => {
          const by = Object.keys(fields!).filter((key) => key !== 'amount');
          const buckets = await ledgerGroupBy(matching(ledgerRows), { matches: () => true })({ by });
          // sum() arrives from pg as a string.
          return buckets.map(({ _sum, ...bucket }) => ({ ...bucket, amount: String(_sum.amount) }));
        },
      };
      // A grouped read without a condition goes straight from `from` to `groupBy`.
      return chain;
    },
  });
  return { select } as unknown as DrizzleReader;
}

/**
 * The same reader, plus the one write `postTransaction` makes: its insert is
 * handed to `createMany`, without the createdAt stamp.
 */
export function ledgerTx(
  ledgerRows: readonly unknown[],
  createMany: (args: { data: never[] }) => Promise<unknown>,
) {
  return {
    ...ledgerReader(ledgerRows),
    insert: () => ({
      values: async (values: Row[]) => {
        const data = values.map((row) => {
          const leg = { ...row };
          delete leg.createdAt;
          return leg;
        });
        await createMany({ data: data as never[] });
      },
    }),
  };
}
