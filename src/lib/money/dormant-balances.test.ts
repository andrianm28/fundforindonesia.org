import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getTableName, type Table } from 'drizzle-orm';

// The function under test runs its real statements against this double, which
// answers each one by its table. The conditions and the order of those
// statements are proven on Postgres, in read-reports.real-db.test.ts.
const tx = vi.hoisted(() => ({ campaigns: vi.fn(), transitions: vi.fn(), balances: vi.fn() }));

vi.mock('@/db', () => {
  const answer = (table: unknown) => {
    const name = getTableName(table as Table);
    const rows = async () =>
      name === 'Campaign' ? tx.campaigns() : name === 'CampaignStatusChange' ? tx.transitions() : tx.balances();
    const chain = {
      where: () => chain,
      orderBy: () => chain,
      groupBy: () => chain,
      then: (resolve: (found: unknown) => unknown, reject?: (error: unknown) => unknown) => rows().then(resolve, reject),
    };
    return chain;
  };
  const client = { select: () => ({ from: answer }) };
  return { db: { transaction: (run: (handle: typeof client) => unknown) => run(client) } };
});

import { db } from '@/db';
import { dormantBalanceReport } from './dormant-balances';

const NOW = new Date('2026-09-28T00:00:00.000Z');
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * MS_PER_DAY);

function balanceRows(campaignId: string, netCredit: number) {
  return [
    { campaignId, direction: 'CREDIT', total: String(netCredit) },
    { campaignId, direction: 'DEBIT', total: '0' },
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
  tx.transitions.mockResolvedValue([]);
  tx.balances.mockResolvedValue([]);
});

describe('dormantBalanceReport', () => {
  it('lists an Expired Campaign whose deadline passed 61 days ago and still holds a balance, using its deadline as the since-date', async () => {
    tx.campaigns.mockResolvedValue([
      {
        id: 'campaign-1',
        slug: 'sumur-desa',
        title: 'Sumur untuk Desa',
        lifecycleStatus: 'EXPIRED',
        deadline: daysAgo(61),
      },
    ]);
    tx.balances.mockResolvedValue(balanceRows('campaign-1', 2_000_000));

    const rows = await dormantBalanceReport(db, NOW);

    expect(rows).toEqual([
      expect.objectContaining({
        campaignId: 'campaign-1',
        slug: 'sumur-desa',
        title: 'Sumur untuk Desa',
        status: 'EXPIRED',
        since: daysAgo(61),
        daysSince: 61,
        balance: 2_000_000,
      }),
    ]);
  });

  it('excludes a Campaign whose Expired/Completed since-date is under the 60-day threshold', async () => {
    tx.campaigns.mockResolvedValue([
      {
        id: 'campaign-2',
        slug: 'baru-selesai',
        title: 'Baru Selesai',
        lifecycleStatus: 'EXPIRED',
        deadline: daysAgo(10),
      },
    ]);
    tx.balances.mockResolvedValue(balanceRows('campaign-2', 1_000_000));

    const rows = await dormantBalanceReport(db, NOW);

    expect(rows).toEqual([]);
  });

  it('excludes a Campaign whose Campaign Balance has already been paid out to zero', async () => {
    tx.campaigns.mockResolvedValue([
      {
        id: 'campaign-3',
        slug: 'sudah-cair',
        title: 'Sudah Cair',
        lifecycleStatus: 'EXPIRED',
        deadline: daysAgo(90),
      },
    ]);
    tx.balances.mockResolvedValue([
      { campaignId: 'campaign-3', direction: 'CREDIT', total: '2000000' },
      { campaignId: 'campaign-3', direction: 'DEBIT', total: '2000000' },
    ]);

    const rows = await dormantBalanceReport(db, NOW);

    expect(rows).toEqual([]);
  });

  it('excludes an Active Campaign whose deadline has not passed', async () => {
    tx.campaigns.mockResolvedValue([
      {
        id: 'campaign-4',
        slug: 'masih-jalan',
        title: 'Masih Jalan',
        lifecycleStatus: 'ACTIVE',
        deadline: new Date(NOW.getTime() + MS_PER_DAY),
      },
    ]);
    tx.balances.mockResolvedValue(balanceRows('campaign-4', 1_000_000));

    const rows = await dormantBalanceReport(db, NOW);

    expect(rows).toEqual([]);
  });

  it('lists a Completed Campaign using its recorded COMPLETED transition as the since-date, not its deadline', async () => {
    tx.campaigns.mockResolvedValue([
      {
        id: 'campaign-5',
        slug: 'program-wakaf',
        title: 'Program Wakaf',
        lifecycleStatus: 'COMPLETED',
        deadline: null,
      },
    ]);
    tx.transitions.mockResolvedValue([
      { campaignId: 'campaign-5', toStatus: 'COMPLETED', createdAt: daysAgo(75) },
    ]);
    tx.balances.mockResolvedValue(balanceRows('campaign-5', 5_000_000));

    const rows = await dormantBalanceReport(db, NOW);

    expect(rows).toEqual([
      expect.objectContaining({
        campaignId: 'campaign-5',
        status: 'COMPLETED',
        since: daysAgo(75),
        daysSince: 75,
        balance: 5_000_000,
      }),
    ]);
  });

  it('uses the most recent entry into Expired, not the first, for a Campaign that re-entered it', async () => {
    // Expired 200 days ago, Suspended, then lifted back into Expired 65 days
    // ago: the balance has been dormant for 65 days, not 200.
    tx.campaigns.mockResolvedValue([
      { id: 'campaign-8', slug: 'kembali', title: 'Kembali', lifecycleStatus: 'EXPIRED', deadline: daysAgo(200) },
    ]);
    tx.transitions.mockResolvedValue([
      { campaignId: 'campaign-8', toStatus: 'EXPIRED', createdAt: daysAgo(65) },
      { campaignId: 'campaign-8', toStatus: 'EXPIRED', createdAt: daysAgo(200) },
    ]);
    tx.balances.mockResolvedValue(balanceRows('campaign-8', 1_000_000));

    const rows = await dormantBalanceReport(db, NOW);

    expect(rows).toEqual([expect.objectContaining({ campaignId: 'campaign-8', since: daysAgo(65), daysSince: 65 })]);
  });

  it('never reports a Suspended or Cancelled Campaign, whatever its balance and deadline', async () => {
    tx.campaigns.mockResolvedValue([
      { id: 'campaign-9', slug: 'ditangguhkan', title: 'Ditangguhkan', lifecycleStatus: 'SUSPENDED', deadline: daysAgo(120) },
      { id: 'campaign-10', slug: 'dibatalkan', title: 'Dibatalkan', lifecycleStatus: 'CANCELLED', deadline: daysAgo(120) },
    ]);
    tx.balances.mockResolvedValue([
      ...balanceRows('campaign-9', 1_000_000),
      ...balanceRows('campaign-10', 1_000_000),
    ]);

    const rows = await dormantBalanceReport(db, NOW);

    expect(rows).toEqual([]);
  });

  it('sorts rows by longest-dormant first', async () => {
    tx.campaigns.mockResolvedValue([
      { id: 'campaign-6', slug: 'a', title: 'A', lifecycleStatus: 'EXPIRED', deadline: daysAgo(61) },
      { id: 'campaign-7', slug: 'b', title: 'B', lifecycleStatus: 'EXPIRED', deadline: daysAgo(120) },
    ]);
    tx.balances.mockResolvedValue([
      ...balanceRows('campaign-6', 1_000_000),
      ...balanceRows('campaign-7', 1_000_000),
    ]);

    const rows = await dormantBalanceReport(db, NOW);

    expect(rows.map((r) => r.campaignId)).toEqual(['campaign-7', 'campaign-6']);
  });
});
