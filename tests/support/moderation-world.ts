import { bankAccount, campaign, category, donation, payment, prayer, user } from '@/db/schema';
import { sealUserEmail } from '@/lib/contact-fields';
import type { Database } from '@/db';

/**
 * Rows for the moderation and oversight real-database tests: Users, Campaigns,
 * and a Prayer with the Donation and Payment behind it.
 */

export async function addUser(db: Database, id: string, name: string, over: Partial<typeof user.$inferInsert> = {}) {
  await db.insert(user).values({ id, name, ...sealUserEmail(`${id}@example.test`), ...over });
}

export async function addCategory(db: Database) {
  await db.insert(category).values({ slug: 'bencana', name: 'Bencana Alam', icon: 'x' });
}

export async function addCampaign(
  db: Database,
  id: string,
  title: string,
  over: Partial<typeof campaign.$inferInsert> = {},
) {
  await db.insert(campaign).values({
    id,
    slug: id,
    title,
    description: 'd',
    story: 's',
    coverImage: '/uploads/a.jpg',
    targetAmount: 1_000_000,
    category: 'bencana',
    creatorId: 'owner',
    lifecycleStatus: 'ACTIVE',
    ...over,
  });
}

export async function addDonation(
  db: Database,
  id: string,
  campaignId: string,
  over: Partial<typeof donation.$inferInsert> = {},
  payments: Array<Partial<typeof payment.$inferInsert>> = [{}],
) {
  await db.insert(donation).values({
    id,
    campaignId,
    amount: 50_000,
    paymentMethod: 'bank_transfer',
    paymentStatus: 'confirmed',
    ...over,
  });
  for (const [index, attempt] of payments.entries()) {
    await db.insert(payment).values({
      id: `${id}-pay-${index}`,
      donationId: id,
      provider: 'sumopod',
      method: 'bank_transfer',
      providerRef: `${id}-ref-${index}`,
      amount: 50_000,
      status: 'PAID',
      sandbox: false,
      ...attempt,
    });
  }
}

/** A Prayer on its own Donation, settled with real money unless `settled` says otherwise. */
export async function addPrayer(
  db: Database,
  id: string,
  campaignId: string,
  over: Partial<typeof prayer.$inferInsert> = {},
  settled: { paymentStatus?: 'pending' | 'confirmed'; sandbox?: boolean } = {},
) {
  await addDonation(db, `don-${id}`, campaignId, { paymentStatus: settled.paymentStatus ?? 'confirmed' }, [
    { sandbox: settled.sandbox ?? false },
  ]);
  await db.insert(prayer).values({ id, campaignId, donationId: `don-${id}`, text: `doa ${id}`, ...over });
}

export async function addBankAccount(db: Database, id: string, ownerId: string) {
  await db.insert(bankAccount).values({
    id,
    ownerId,
    bankCode: 'bca',
    accountName: 'a',
    accountNumberCiphertext: 'c',
    accountNumberKeyId: 'k',
  });
}
