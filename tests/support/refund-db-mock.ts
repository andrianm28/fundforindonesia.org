import { getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * A Drizzle client for the Refund command unit tests: every statement is handed
 * to the vi.fn that answers that question, in the `{ where }` /
 * `{ where, data }` shape, so a test says what the database answers and asserts
 * what was written and under which condition. Statements outside `transaction`
 * go to the top-level mocks, those inside to the transaction's. A write stamp
 * (createdAt, updatedAt) is left out of `data`. A condition it cannot read
 * throws. The SQL itself is proven on a real Postgres (refunds.real-db.test.ts).
 */
type Args = Record<string, unknown>;
type Fn = (...args: unknown[]) => unknown;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Models = Record<string, any>;

const dialect = new PgDialect();

export function whereOf(condition: SQL | undefined): Args {
  if (!condition) return {};
  const { sql, params } = dialect.sqlToQuery(condition);
  const value = (n: string) => params[Number(n) - 1];
  const where: Args = {};
  const column = '"\\w+"\\."(\\w+)"';
  // The subquery naming the subject's Payments is cut out: the mocks answer for one subject only.
  let rest = sql.replace(/"Refund"\."paymentId" in \$\d+/, '');
  const read = (pattern: string, take: (...groups: string[]) => void) => {
    rest = rest.replace(new RegExp(pattern, 'g'), (_match, ...groups: string[]) => (take(...groups), ''));
  };
  const put = (name: string, next: unknown) => {
    if (name in where) throw new Error(`two conditions on ${name}: ${sql}`);
    where[name] = next;
  };
  const list = (placeholders: string) => placeholders.split(', ').map((p) => value(p.slice(1)));
  read(`${column} = \\$(\\d+)`, (name, n) => put(name!, value(n!)));
  read(`${column} <> \\$(\\d+)`, (name, n) => put(name!, { not: value(n!) }));
  read(`${column} not in \\(([$\\d, ]+)\\)`, (name, values) => put(name!, { notIn: list(values!) }));
  read(`${column} in \\(([$\\d, ]+)\\)`, (name, values) => put(name!, { in: list(values!) }));
  if (rest.replace(/\band\b|[()\s]/g, '')) throw new Error(`condition not understood: ${sql}`);
  return where;
}

/** A claim on one status reads as that status, a claim on several as `{ in }`. */
function claimWhere(where: Args): Args {
  const status = where.status as { in?: unknown[] } | undefined;
  return status?.in?.length === 1 ? { ...where, status: status.in[0] } : where;
}

const modelOf = (table: Table) => {
  const name = getTableName(table);
  return name[0]!.toLowerCase() + name.slice(1);
};

const withoutStamps = (values: Args) => {
  const data = { ...values };
  delete data.createdAt;
  delete data.updatedAt;
  return data;
};

const some = (row: unknown) => (row ? [{ ...(row as Args) }] : []);
const statement = (run: () => Promise<unknown>) => ({
  then: (resolve: (value: unknown) => unknown, reject?: (error: unknown) => unknown) => run().then(resolve, reject),
});

/** The emails' relational rows, from the names the fixtures use. */
export function related(row: Args): Args {
  const payment = row.payment as Args;
  const donation = payment.donation as Args | null | undefined;
  const registration = payment.registration as (Args & { batch: { trip: Args } }) | null | undefined;
  return {
    ...row,
    payment: {
      ...payment,
      donation: donation ? { ...donation, user: donation.donor } : null,
      registration: registration
        ? { user: registration.volunteer, volunteerBatch: { volunteerTrip: registration.batch.trip } }
        : null,
    },
  };
}

function client(models: Models, inTransaction: boolean) {
  // The Payment a Refund row was read with, for the read that follows it.
  let embedded: { id: unknown; payment: Args } | undefined;

  /** A route's "whose is this" read: the Payment or Refund and the subject it belongs to. */
  async function ownership(name: string, fields: Args, where: Args): Promise<unknown[]> {
    type Links = { donation?: { campaignId: string } | null; registration?: { batch: { tripId: string } } | null };
    const row = (await models[name].findUnique({ where })) as (Args & Links & { payment?: Links }) | null | undefined;
    if (!row) return [];
    const links: Links = name === 'refund' ? row.payment! : row;
    return [
      'campaignId' in fields
        ? { ...('id' in fields ? { id: row.id } : {}), campaignId: links.donation?.campaignId ?? null }
        : { tripId: links.registration?.batch.tripId ?? null },
    ];
  }

  const select = (fields?: Args) => ({
    from: (table: Table) => {
      const name = modelOf(table);
      let condition: SQL | undefined;
      let grouped = false;
      const run = async (): Promise<unknown[]> => {
        if (fields && ('campaignId' in fields || 'tripId' in fields) && (name === 'refund' || name === 'payment')) {
          return ownership(name, fields, whereOf(condition));
        }
        if (name === 'campaign' || name === 'volunteerTrip') {
          return some(await models[name].findUnique({ where: whereOf(condition) }));
        }
        if (name === 'campaignTransfer') return [{ total: await models[name].count({ where: whereOf(condition) }) }];
        const where = whereOf(condition);
        if (name === 'payment') {
          const payment =
            embedded && embedded.id === where.id ? embedded.payment : await models.payment.findUniqueOrThrow({ where });
          if (!payment) return [];
          const registration = payment.registration as { batch: unknown } | null | undefined;
          return [{ payment, donation: payment.donation ?? null, batch: registration?.batch ?? null }];
        }
        if (name === 'ledgerEntry') {
          if (!grouped) return models.ledgerEntry.findMany({ where });
          const buckets = (await models.ledgerEntry.groupBy({ by: ['direction'], where, _sum: { amount: true } })) as Array<
            { direction: string; _sum: { amount: number } }
          >;
          // sum() arrives from pg as a string.
          return buckets.map((bucket) => ({ direction: bucket.direction, amount: String(bucket._sum.amount) }));
        }
        if (name !== 'refund') throw new Error(`refund-db-mock cannot select from ${name}`);
        if (typeof where.id !== 'string') return models.refund.findMany({ where });
        const read = inTransaction ? models.refund.findUnique : models.refund.findUniqueOrThrow;
        const row = (await read({ where })) as (Args & { payment?: Args }) | null | undefined;
        if (row?.payment) embedded = { id: row.paymentId, payment: row.payment };
        return some(row);
      };
      const chain = {
        where: (where: SQL) => ((condition = where), chain),
        leftJoin: () => chain,
        innerJoin: () => chain,
        orderBy: () => chain,
        groupBy: () => ((grouped = true), chain),
        ...statement(run),
      };
      return chain;
    },
  });

  return {
    select,
    insert: (table: Table) => ({
      values: (values: Args | Args[]) => {
        const name = modelOf(table);
        const run = async () =>
          Array.isArray(values)
            ? models[name].createMany({ data: values.map(withoutStamps) })
            : models[name].create({ data: withoutStamps(values) });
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
                const where = claimWhere(whereOf(condition));
                const { count } = (await models[modelOf(table)].updateMany({ where, data })) as { count: number };
                return count ? [{ id: where.id }] : [];
              }),
          }),
        }),
      };
    },
    execute: async (query: SQL) => {
      if (!inTransaction) throw new Error('a row lock taken outside a transaction is released at once');
      const { sql, params } = dialect.sqlToQuery(query);
      return { rows: (await (models.$queryRaw as Fn)([sql], ...params)) as unknown[] };
    },
    query: {
      refund: {
        findFirst: async ({ where }: { where: SQL }) => {
          const row = (await models.refund.findUnique({ where: whereOf(where) })) as Args | null;
          return row ? related(row) : undefined;
        },
      },
    },
  };
}

/** A transaction client over one mock transaction, for a command that takes the caller's. */
export function refundTx(tx: object) {
  return client(tx as Models, true) as never;
}

/** `db` over the whole mock: `$transaction` supplies each transaction's own mocks. */
export function refundDb(mocks: object) {
  const outer = mocks as Models;
  return {
    ...client(outer, false),
    transaction: async (run: (tx: unknown) => unknown): Promise<unknown> => outer.$transaction((tx: object) => run(refundTx(tx))),
  } as never;
}
