// @vitest-environment node
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { campaign, campaignUpdate, donation, payment, user } from '@/db/schema';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';
import { notifyDonorsOfCampaignUpdate } from './campaign-update-notify';
import { sealDonationGuestEmail, sealUserEmail } from './contact-fields';
import { MockMailer } from './mail';

/**
 * Who is told of a Kabar Terbaru, on a real Postgres: the recipient query, its
 * pages of 200 and one email per address across them.
 */
describe.skipIf(!TEST_DATABASE_URL)('notifyDonorsOfCampaignUpdate -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[campaign update notify] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  const DONORS = 203;
  const donorId = (n: number) => `donor-${String(n).padStart(3, '0')}`;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('update_notify');
    const { db } = world;

    const donors = Array.from({ length: DONORS }, (_, n) => ({
      id: donorId(n),
      name: `Nama ${n}`,
      ...sealUserEmail(`${donorId(n)}@example.test`),
    }));
    await db.insert(user).values(donors);
    const base = { slug: 'c1', title: 'Sumur', description: 'd', story: 's', coverImage: 'x', targetAmount: 1, category: 'k' };
    await db.insert(campaign).values([
      { ...base, id: 'c1', creatorId: donorId(0), lifecycleStatus: 'ACTIVE' },
      { ...base, id: 'c2', slug: 'c2', creatorId: donorId(0), lifecycleStatus: 'ACTIVE' },
    ]);
    await db.insert(campaignUpdate).values([
      { id: 'yesterday', campaignId: 'c1', title: 'Dulu', content: 'x', createdAt: new Date('2026-10-29T16:59:00Z') },
      { id: 'first', campaignId: 'c1', title: 'Kabar', content: 'Isi', createdAt: new Date('2026-10-29T17:00:00Z') },
      { id: 'second', campaignId: 'c1', title: 'Lagi', content: 'Isi', createdAt: new Date('2026-10-30T10:00:00Z') },
    ]);

    const rows: Array<typeof donation.$inferInsert> = [];
    const pays: Array<typeof payment.$inferInsert> = [];
    const give = (id: string, over: Partial<typeof donation.$inferInsert>, pay: Partial<typeof payment.$inferInsert> = {}) => {
      rows.push({ id, campaignId: 'c1', amount: 1, paymentMethod: 'va', paymentStatus: 'confirmed', ...over });
      pays.push({ id: `pay-${id}`, donationId: id, provider: 't', method: 'va', providerRef: id, amount: 1, status: 'PAID', ...pay });
    };
    // Ids sort in this order, so the last three Donors fall on the second page.
    for (let n = 0; n < DONORS; n += 1) give(`d-${donorId(n)}`, { donorId: donorId(n) });
    // A second, anonymous Donation of the first Donor, on the second page.
    give('e-repeat', { donorId: donorId(0), isAnonymous: true });
    give('x-guest', { guestName: 'Tamu', ...sealDonationGuestEmail('tamu@example.test') });
    // None of these makes anyone a recipient.
    await db.insert(user).values(
      ['pending', 'beta', 'unpaid', 'gone', 'elsewhere'].map((id) => ({ id, name: id, ...sealUserEmail(`${id}@example.test`) })),
    );
    give('x-pending', { donorId: 'pending', paymentStatus: 'pending' });
    give('x-beta', { donorId: 'beta' }, { sandbox: true });
    give('x-unpaid', { donorId: 'unpaid' }, { status: 'PENDING' });
    give('x-gone', { donorId: 'gone', anonymisedAt: new Date() });
    give('x-elsewhere', { donorId: 'elsewhere', campaignId: 'c2' });
    await db.insert(donation).values(rows);
    await db.insert(payment).values(pays);
    await db.execute(sql`ANALYZE`);
  }, 120_000);

  afterAll(async () => {
    await world?.drop();
  }, 60_000);

  it('emails each qualifying Donor once across pages, no Guest, the repeat anonymous giver unnamed', async () => {
    const mailer = new MockMailer();

    const result = await notifyDonorsOfCampaignUpdate(world.db, { updateId: 'first' }, mailer);

    expect(result).toEqual({ recipients: DONORS, sent: DONORS });
    expect(new Set(mailer.sent.map((m) => m.to))).toEqual(
      new Set(Array.from({ length: DONORS }, (_, n) => `${donorId(n)}@example.test`)),
    );
    const to = (n: number) => mailer.sent.find((m) => m.to === `${donorId(n)}@example.test`)!;
    expect(to(0).text.startsWith('Halo,')).toBe(true);
    expect(to(202).text.startsWith('Halo Nama 202,')).toBe(true);
  }, 60_000);

  it('emails nothing for a second update on the same WIB day', async () => {
    const mailer = new MockMailer();
    expect(await notifyDonorsOfCampaignUpdate(world.db, { updateId: 'second' }, mailer)).toEqual({ recipients: 0, sent: 0 });
    expect(mailer.sent).toHaveLength(0);
  });
});
