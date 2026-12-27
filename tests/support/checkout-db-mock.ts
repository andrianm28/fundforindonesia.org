import { getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { COLLECTING_ENTITY_SELECT } from '@/lib/collecting-entity';

/**
 * `db` from @/db for a test of the checkout path that says what the database
 * answers with one vi.fn per question, in the `{ where }` / `{ data }` shape:
 * a relational read is the model's `findFirst` (a Campaign's or a Donation's
 * its `findUnique`), a count its `count`, an insert its `create`, an update its
 * `update` or `updateMany`, a raw statement `$queryRaw`. Campaign rows keep the
 * `collectingEntity.permits` shape the tests write. The real SQL is proven on a
 * real Postgres (checkout.real-db.test.ts).
 *
 * It does not roll back: what a transaction wrote before it threw stays written,
 * so nothing about atomicity can be proven with it. A condition made of anything
 * but equalities joined by `and` throws rather than being read as less.
 */
type Fn = (args?: unknown) => unknown;
export type CheckoutMocks = Record<string, unknown>;

function equalities(condition?: SQL): Record<string, unknown> {
  if (!condition) return {};
  const { sql, params } = new PgDialect().sqlToQuery(condition);
  const equality = /(?:"\w+"\.)?"(\w+)" = \$(\d+)/g;
  if (sql.replace(equality, '').replace(/\band\b|[()\s]/g, '') !== '') {
    throw new Error(`checkout-db-mock cannot read this condition: ${sql}`);
  }
  const asked = Array.from(sql.matchAll(equality), (match) => [match[1]!, params[Number(match[2]) - 1]] as const);
  if (new Set(asked.map(([name]) => name)).size < asked.length) {
    throw new Error(`checkout-db-mock got two conditions on one column: ${sql}`);
  }
  return Object.fromEntries(asked);
}

const modelOf = (table: Table) => {
  const name = getTableName(table);
  return name[0]!.toLowerCase() + name.slice(1);
};

type Entity = { id?: string; name?: string; permits?: unknown[]; kindAuthorisations?: unknown[] };

/** A mocked Campaign's `collectingEntity` as the relation a relational read returns. */
function asRow(campaign: Record<string, unknown>) {
  const { collectingEntity, ...rest } = campaign as { collectingEntity?: Entity | null };
  return {
    ...rest,
    partnerOrganisation: collectingEntity
      ? {
          id: collectingEntity.id,
          name: collectingEntity.name,
          fundraisingPermits: collectingEntity.permits ?? [],
          kindAuthorisations: collectingEntity.kindAuthorisations ?? [],
        }
      : null,
  };
}

/**
 * `lifecycle` is the client a lazy expiry writes through, for a test that keeps
 * its Campaigns in the in-memory database (tests/support/in-memory-campaign-db.ts).
 */
export function checkoutDbOver(mocks: () => CheckoutMocks, lifecycle?: () => { transaction: unknown }) {
  const call = (model: string, method: string, args?: unknown) =>
    (mocks()[model] as Record<string, Fn>)[method]!(args);
  const has = (model: string, method: string) => Boolean((mocks()[model] as Record<string, Fn> | undefined)?.[method]);
  const lazy = <T>(run: () => Promise<T>) => ({
    then: (resolve: (value: T) => unknown, reject?: (error: unknown) => unknown) => run().then(resolve, reject),
  });
  const relational = (model: string, method: string) => ({
    findFirst: async (config: { where?: SQL; columns?: object; with?: object } = {}) => {
      // A Campaign is asked for in Prisma's `select` terms too, for a double that answers by them.
      const select =
        model === 'campaign' ? { ...config.columns, ...(config.with ? COLLECTING_ENTITY_SELECT : {}) } : undefined;
      const row = (await call(model, method, { where: equalities(config.where), ...(select && { select }) })) as Record<
        string,
        unknown
      > | null;
      if (!row) return undefined;
      if (model === 'campaign') return asRow(row);
      if (model === 'donation') return { ...row, campaign: asRow(row.campaign as Record<string, unknown>) };
      return row;
    },
  });

  const client = {
    query: {
      campaign: relational('campaign', 'findUnique'),
      donation: relational('donation', 'findUnique'),
      paymentProviderSetting: relational('paymentProviderSetting', 'findFirst'),
      platformFeeRule: relational('platformFeeRule', 'findFirst'),
      platformFeeThreshold: relational('platformFeeThreshold', 'findFirst'),
      escrowHoldSetting: relational('escrowHoldSetting', 'findFirst'),
      recurringDonation: {
        findMany: async () => {
          const rows = (await call('recurringDonation', 'findMany')) as Array<Record<string, unknown>>;
          return rows.map(({ campaign, donor, cycles, ...row }) => ({
            ...row,
            campaign: asRow(campaign as Record<string, unknown>),
            user: donor,
            recurringDonationCycles: cycles,
          }));
        },
      },
      siteSetting: { findFirst: async () => (await call('siteSetting', 'findUnique')) ?? undefined },
    },
    select: (fields: Record<string, unknown>) => ({
      from: (table: Table) => ({
        where: (where: SQL) =>
          lazy(async () => [
            { [Object.keys(fields)[0]!]: await call(modelOf(table), 'count', { where: equalities(where) }) },
          ]),
      }),
    }),
    insert: (table: Table) => ({
      values: (data: unknown) => {
        const run = async () => [await call(modelOf(table), 'create', { data })];
        return { returning: () => lazy(run), ...lazy(run) };
      },
    }),
    update: (table: Table) => ({
      set: (data: unknown) => ({
        where: (condition: SQL) => {
          const model = modelOf(table);
          const run = async () => {
            const method = has(model, 'update') ? 'update' : 'updateMany';
            const answer = (await call(model, method, { where: equalities(condition), data })) as { count?: number } | undefined;
            // Prisma's updateMany answer: as many rows as it says it changed.
            if (typeof answer?.count === 'number') return Array.from({ length: answer.count }, () => ({}));
            return [answer ?? {}];
          };
          return { returning: () => lazy(run), ...lazy(run) };
        },
      }),
    }),
    execute: async () => ({ rows: (await (mocks().$queryRaw as Fn | undefined)?.()) ?? [] }),
    transaction: async (run: (tx: unknown) => unknown): Promise<unknown> =>
      lifecycle ? (lifecycle().transaction as (callback: typeof run) => Promise<unknown>)(run) : run(client),
  };
  return client;
}
