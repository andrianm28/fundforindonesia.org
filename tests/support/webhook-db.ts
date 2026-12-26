import { getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect, QueryBuilder } from 'drizzle-orm/pg-core';

/**
 * `db` from @/db for the Settlement webhook's unit tests: every statement is
 * handed to the vi.fn that answers that question, in the `{ where }` /
 * `{ where, data }` shape, so a test says what the database answers and asserts
 * what was written and under which condition. Statements outside
 * `transaction` go to the top-level mocks, those inside to the transaction's.
 * `update` answers the row or nothing, as the mock does. A write stamp
 * (createdAt, receivedAt) is left out of `data`. The SQL itself
 * is proven on a real Postgres (webhook-*-real-db.test.ts).
 */
type Args = Record<string, unknown>;
type Models = Record<string, Record<string, (args?: unknown) => unknown> | undefined> & {
  $queryRaw?: (query: unknown) => unknown;
  $transaction?: (run: (tx: unknown) => unknown) => unknown;
};

const dialect = new PgDialect();

/**
 * `{ where }` as the mocks read it, from the SQL the condition renders to.
 * Anything it cannot read throws, so no predicate is dropped unnoticed.
 */
function whereOf(condition: SQL): Args {
  const { sql, params } = dialect.sqlToQuery(condition);
  const value = (n: string) => params[Number(n) - 1];
  const listed = (list: string) => Array.from(list.matchAll(/\$(\d+)/g), (match) => value(match[1]!));
  // Two conditions on one column would silently become the last of them.
  const where: Args = new Proxy({} as Args, {
    set: (target, name, asked) => {
      if (name in target) throw new Error(`two conditions on ${String(name)}: ${sql}`);
      return Reflect.set(target, name, asked);
    },
  });
  const column = '"\\w+"\\."(\\w+)"';
  const read = (pattern: string, take: (...groups: string[]) => void) => {
    rest = rest.replace(new RegExp(pattern, 'g'), (_match, ...groups: string[]) => (take(...groups), ''));
  };
  let rest = sql;
  read(
    'not exists \\(select [^()]*?from "Payment" where \\("Payment"\\."donationId" = "Donation"\\."id" and "Payment"\\."status" in \\(([$\\d, ]+)\\)\\)\\)',
    (list) => (where.payments = { none: { status: { in: listed(list!) } } }),
  );
  // "no value, or this one": the only OR the handler's reads use.
  read(`\\(${column} is null or "\\w+"\\."\\1" = \\$(\\d+)\\)`, (name, n) => (where[name!] = { in: [null, value(n!)] }));
  read(`${column} (=|<=|>=|<>|<|>) \\$(\\d+)`, (name, operator, n) => {
    const key = { '<=': 'lte', '>=': 'gte', '<': 'lt', '>': 'gt', '<>': 'not' }[operator!];
    where[name!] = key ? { [key]: value(n!) } : value(n!);
  });
  read(`${column} in \\(([$\\d, ]+)\\)`, (name, list) => (where[name!] = { in: listed(list!) }));
  // One array parameter (src/db/any-of.ts).
  read(`${column} = any\\(\\$(\\d+)\\)`, (name, n) => (where[name!] = { in: value(n!) }));
  read(`${column} @> \\$(\\d+)`, (name, n) => (where[name!] = { has: value(n!) }));
  read(`${column} is null`, (name) => (where[name!] = null));
  read(`${column} is not null`, (name) => (where[name!] = { not: null }));
  if (rest.replace(/\band\b|[()\s]/g, '')) throw new Error(`condition not understood: ${sql}`);
  return { ...where };
}

const modelOf = (table: Table) => {
  const name = getTableName(table);
  return name[0]!.toLowerCase() + name.slice(1);
};

const withoutStamps = (values: Args) => {
  const data = { ...values };
  delete data.createdAt;
  delete data.receivedAt;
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

const some = (row: unknown) => (row ? [row] : []);
const counted = (result: unknown) => Array.from({ length: (result as { count: number }).count }, () => ({}));
const statement = (run: () => Promise<unknown>) => ({
  then: (resolve: (value: unknown) => unknown, reject?: (error: unknown) => unknown) => run().then(resolve, reject),
});

/** The test's Payment (Prisma relation names) as the relational query answers it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function paymentShape(payment: any) {
  if (!payment) return undefined;
  const { donation, registration } = payment;
  return {
    ...payment,
    donation: donation && {
      ...donation,
      user: donation.donor,
      campaign: { ...donation.campaign, partnerOrganisation: donation.campaign.collectingEntity },
    },
    registration: registration && {
      ...registration,
      volunteerBatch: { ...registration.batch, volunteerTrip: registration.batch.trip },
    },
  };
}

export function webhookDb(outer: Models) {
  const clients = new WeakMap<object, ReturnType<typeof client>>();

  function client(models: Models) {
    const model = (name: string) => models[name]!;
    return {
      select: (fields?: Args) => ({
        from: (table: Table) => {
          const name = modelOf(table);
          let condition: SQL | undefined;
          let joined = false;
          const chain = {
            where: (where: SQL) => ((condition = where), chain),
            innerJoin: () => ((joined = true), chain),
            orderBy: () => chain,
            limit: () => chain,
            // So a subquery renders as the SQL Drizzle would build.
            getSQL: () => new QueryBuilder().select(fields as never).from(table as never).where(condition).getSQL(),
            ...statement(async () => {
              const where = condition && whereOf(condition);
              const args = where && { where };
              if (name === 'abuseThreshold') return model(name).findMany!(args);
              if (name === 'verificationChecklistItem') return model(name).findMany!(args);
              if (name === 'verificationRequest') return some(await model(name).findFirst!(args));
              if (name === 'payment' && joined) return model(name).findMany!(args);
              if (name === 'campaign') {
                return some(await model(name)[fields ? 'findUnique' : 'findUniqueOrThrow']!(args));
              }
              if (name === 'partnerOrganisation') return some(await model(name).findUnique!(args));
              if (name === 'webhookEvent') return some(await model(name).findUniqueOrThrow!(args));
              return some(await model(name).findUnique!(fields ? { where, select: flags(fields) } : { where }));
            }),
          };
          return chain;
        },
      }),
      insert: (table: Table) => ({
        values: (values: Args | Args[]) => {
          const name = modelOf(table);
          const run = () =>
            asDrizzle(async () => {
              if (Array.isArray(values)) return model(name).createMany!({ data: values.map(withoutStamps) });
              return model(name).create!({ data: withoutStamps(values) });
            });
          return {
            ...statement(run),
            returning: () => statement(async () => some(await run())),
            onConflictDoNothing: () => ({
              returning: () =>
                statement(async () => {
                  const key = 'donationId' in (values as Args) ? 'donationId' : 'campaignId';
                  return some(
                    await model(name).upsert!({ where: { [key]: (values as Args)[key] }, create: values, update: {} }),
                  );
                }),
            }),
          };
        },
      }),
      update: (table: Table) => ({
        set: (values: Args) => ({
          where: (condition: SQL) => ({
            returning: () =>
              statement(async () => {
                const name = modelOf(table);
                const where = whereOf(condition);
                if (name === 'payment') return counted(await asDrizzle(() => model(name).updateMany!({ where, data: values })));
                if (name === 'campaign') {
                  const [increment] = dialect.sqlToQuery(values.collectedAmount as SQL).params;
                  return counted(await model(name).updateMany!({ where, data: { collectedAmount: { increment } } }));
                }
                if (name === 'donation' && values.paymentStatus === 'failed') {
                  return counted(await model(name).updateMany!({ where, data: values }));
                }
                return some(await model(name).update!({ where, data: values }));
              }),
          }),
        }),
      }),
      execute: async () => ({ rows: (await models.$queryRaw?.(undefined)) ?? [] }),
      query: {
        payment: {
          findFirst: async ({ where }: { where: SQL }) =>
            paymentShape(await model('payment').findUnique!({ where: whereOf(where) })),
        },
        donation: {
          findFirst: async ({ where }: { where: SQL }) =>
            (await model('donation').findUnique!({ where: whereOf(where) })) ?? undefined,
        },
      },
      transaction: async (run: (tx: unknown) => unknown): Promise<unknown> =>
        outer.$transaction!(async (tx: unknown) => run(on(tx as object))),
    };
  }

  /** The one client over a transaction's mocks, so a test can name it. */
  function on(tx: object) {
    let existing = clients.get(tx);
    if (!existing) clients.set(tx, (existing = client(tx as Models)));
    return existing;
  }

  return { db: client(outer), on };
}

const flags = (fields: Args) => Object.fromEntries(Object.keys(fields).map((name) => [name, true]));
