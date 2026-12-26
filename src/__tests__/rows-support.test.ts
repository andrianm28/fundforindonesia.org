// @vitest-environment node
import { afterAll, describe, expect, it } from 'vitest';
import { rowsOver } from '../../tests/support/rows';

/**
 * tests/support/rows.ts throws on what it would misread, rather than drop it.
 * Every case here is refused before a query is sent, so no database is needed.
 */
const rows = rowsOver('postgresql://localhost:1/nowhere');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const loose = rows as any;

afterAll(() => rows.$disconnect());

describe('what the row helper refuses', () => {
  it.each<[string, () => Promise<unknown>, RegExp]>([
    ['distinct with take', () => loose.donation.findMany({ distinct: ['donorId'], take: 2 }), /distinct/],
    ['distinct with skip', () => loose.donation.findMany({ distinct: ['donorId'], skip: 2 }), /distinct/],
    ['distinct on findFirst', () => loose.donation.findFirst({ distinct: ['donorId'] }), /distinct/],
    ['every', () => loose.campaign.findMany({ where: { donations: { every: {} } } }), /some or none/],
    ['some beside every', () => loose.campaign.findMany({ where: { donations: { some: {}, every: {} } } }), /some or none/],
    ['is on a to-one relation', () => loose.donation.findMany({ where: { campaign: { is: {} } } }), /campaign/],
    ['isNot', () => loose.donation.findMany({ where: { campaign: { isNot: {} } } }), /campaign/],
    ['a null relation', () => loose.donation.findMany({ where: { campaign: null } }), /rows: campaign/],
    ['orderBy with sort and nulls', () => loose.campaign.findMany({ orderBy: { deadline: { sort: 'asc', nulls: 'last' } } }), /orderBy/],
    ['orderBy on count', () => loose.campaign.count({ orderBy: { createdAt: 'asc' } }), /orderBy/],
    ['take on count', () => loose.campaign.count({ take: 1 }), /take/],
    ['orderBy on updateMany', () => loose.campaign.updateMany({ data: { title: 'x' }, orderBy: { createdAt: 'asc' } }), /orderBy/],
    ['take on updateMany', () => loose.campaign.updateMany({ data: { title: 'x' }, take: 1 }), /take/],
  ])('%s', async (_, run, message) => {
    await expect(run()).rejects.toThrow(message);
  });
});
