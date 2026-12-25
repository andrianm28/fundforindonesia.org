import { describe, it, expect } from 'vitest';
import type { Database } from '@/db';
import { campaign } from '@/db/schema';
import { TEST_DATABASE_URL, setUpPublicWorld } from '../../tests/support/public-world';
import { listableCampaignWhere } from './subject-guard';

const holder = { db: null as unknown as Database };
const world = setUpPublicWorld('guard_zakat', holder);

async function listed(): Promise<string[]> {
  const where = await listableCampaignWhere(holder.db, new Date());
  const rows = await holder.db.select({ id: campaign.id }).from(campaign).where(where);
  return rows.map((r) => r.id).sort();
}

const campaigns = [{ slug: 'zakat', kind: 'ZAKAT' as const }, { slug: 'donasi' }];

describe.skipIf(!TEST_DATABASE_URL)('listableCampaignWhere and the zakat module (ADR 0028)', () => {
  it('leaves a zakat Campaign out of public listings while the module is off, and when it was never set', async () => {
    await world.seed({ campaigns, zakatOn: false });
    expect(await listed()).toEqual(['donasi']);
    await world.seed({ campaigns });
    expect(await listed()).toEqual(['donasi']);
  });

  it('fails closed: a damaged or unreadable setting also leaves it out', async () => {
    await world.seed({ campaigns, settings: [{ key: 'operations', value: { zakat: 'on' } }] });
    expect(await listed()).toEqual(['donasi']);

    await world.seed({ campaigns, zakatOn: true });
    const unreadable = {
      select: holder.db.select.bind(holder.db),
      query: { siteSetting: { findFirst: async () => Promise.reject(new Error('db down')) } },
    } as unknown as Database;
    const where = await listableCampaignWhere(unreadable, new Date());
    const rows = await holder.db.select({ id: campaign.id }).from(campaign).where(where);
    expect(rows).toEqual([{ id: 'donasi' }]);
  });

  it('lists it once the module is on', async () => {
    await world.seed({ campaigns, zakatOn: true });
    expect(await listed()).toEqual(['donasi', 'zakat']);
  });
});
