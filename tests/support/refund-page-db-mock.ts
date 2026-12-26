import { Column, getTableName, is, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * `db` from @/db for the Admin Refund page tests: each question the pages ask
 * goes to the vi.fn that answers it, and the queue's condition and order are
 * handed over in the `{ where, orderBy }` shape, read off the real statement. A
 * question it does not know throws. The reads are proven on a real Postgres
 * (refunds.real-db.test.ts).
 */
type Args = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Models = Record<string, any>;

const dialect = new PgDialect();
const text = (condition: SQL) => dialect.sqlToQuery(condition);

/** The relations under the names the fixtures give them. */
function related(row: Args): Args {
  const payment = row.payment as { registration?: { batch: unknown } | null };
  return {
    ...row,
    user_requestedById: row.requestedBy,
    user_approvedById: row.approvedBy,
    user_completedById: row.completedBy,
    user_rejectedById: row.rejectedBy,
    user_failedById: row.failedBy,
    payment: {
      ...payment,
      registration: payment.registration ? { volunteerBatch: payment.registration.batch } : null,
    },
  };
}

const some = (row: unknown) => (row ? [row] : []);
const modelOf = (table: Table) => {
  const name = getTableName(table);
  return name[0]!.toLowerCase() + name.slice(1);
};

/** Every column a select asks for, as `key=Table.column`, nested ones under their key. */
const columnsOf = (fields: object, prefix = ''): string[] =>
  Object.entries(fields).flatMap(([key, value]) =>
    is(value, Column)
      ? [`${prefix}${key}=${getTableName(value.table)}.${value.name}`]
      : columnsOf(value as object, `${prefix}${key}.`),
  );

const onCampaign = 'Campaign on "Campaign"."id" = "Donation"."campaignId"';
const onDonation = 'Donation on "Donation"."id" = "Receipt"."donationId"';
const CAMPAIGN_CARD = 'campaign.id=Campaign.id,campaign.slug=Campaign.slug,campaign.title=Campaign.title,campaign.kind=Campaign.kind';

/**
 * The plain reads the pages make, each as its columns, joins and condition: the
 * answers below take the parameters by position, so anything else throws.
 */
const READS: RegExp[] = [
  [`id=Donation.id,${CAMPAIGN_CARD}`, onCampaign, '"Donation"."id" = $1'],
  [`id=Donation.id,${CAMPAIGN_CARD}`, `${onDonation};${onCampaign}`, '"Receipt"."token" = $1'],
  ['id=Payment.id,amount=Payment.amount', '', '("Payment"."donationId" = $1 and "Payment"."status" = $2)'],
  ['slug=Campaign.slug,title=Campaign.title,creatorId=Campaign.creatorId', '', '"Campaign"."id" = $1'],
  ['id=Campaign.id,slug=Campaign.slug,title=Campaign.title,creatorId=Campaign.creatorId', '', '"Campaign"."id" in (…)'],
  ['slug=VolunteerTrip.slug,title=VolunteerTrip.title,fundraiserId=VolunteerTrip.fundraiserId', '', '"VolunteerTrip"."id" = $1'],
  [
    'id=VolunteerTrip.id,slug=VolunteerTrip.slug,title=VolunteerTrip.title,fundraiserId=VolunteerTrip.fundraiserId',
    '',
    '"VolunteerTrip"."id" in (…)',
  ],
].map((read) => new RegExp(`^${read.join(' | ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('…', '[$\\d, ]+')}$`));

export function refundPageDb(mocks: object) {
  const models = mocks as Models;
  return {
    query: {
      refund: {
        findFirst: async ({ where }: { where: SQL }) => {
          const { sql, params } = text(where);
          if (sql !== '"Refund"."id" = $1') throw new Error(`condition not understood: ${sql}`);
          const row = (await models.refund.findUnique({ where: { id: params[0] } })) as Args | null;
          return row ? related(row) : undefined;
        },
        findMany: async ({ where, orderBy }: { where: SQL; orderBy: SQL }) => {
          const { sql, params } = text(where);
          const order = text(orderBy).sql;
          if (!/^"Refund"\."status" in \([$\d, ]+\)$/.test(sql)) throw new Error(`condition not understood: ${sql}`);
          if (order !== '"Refund"."createdAt" asc') throw new Error(`order not understood: ${order}`);
          const rows = (await models.refund.findMany({
            where: { status: { in: params } },
            orderBy: { createdAt: 'asc' },
          })) as Args[];
          return rows.map(related);
        },
      },
    },
    select: (fields: object) => ({
      from: (table: Table) => {
        const name = modelOf(table);
        let condition: SQL;
        const joins: string[] = [];
        const run = async (): Promise<unknown[]> => {
          const { sql, params } = text(condition);
          const read = [columnsOf(fields).join(), joins.join(';'), sql].join(' | ');
          if (!READS.some((known) => known.test(read))) throw new Error(`read not understood: ${read}`);
          if (name === 'donation') return some(await models.donation.findUnique({ where: { id: params[0] } }));
          if (name === 'receipt') {
            const receipt = (await models.receipt.findUnique({ where: { token: params[0] } })) as { donation: unknown } | null;
            return some(receipt?.donation);
          }
          if (name === 'payment') {
            return some(await models.payment.findFirst({ where: { donationId: params[0], status: params[1] } }));
          }
          if (name !== 'campaign' && name !== 'volunteerTrip') throw new Error(`no answer for ${name}`);
          if (sql.includes(' in (')) return models[name].findMany({ where: { id: { in: params } } });
          return some(await models[name].findUnique({ where: { id: params[0] } }));
        };
        const chain = {
          where: (where: SQL) => ((condition = where), chain),
          innerJoin: (joined: Table, on: SQL) => (joins.push(`${getTableName(joined)} on ${text(on).sql}`), chain),
          orderBy: () => chain,
          limit: () => chain,
          then: (resolve: (rows: unknown[]) => unknown, reject?: (error: unknown) => unknown) => run().then(resolve, reject),
        };
        return chain;
      },
    }),
  };
}
