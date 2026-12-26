import { afterAll, beforeAll } from 'vitest';
import { asc, eq, sql } from 'drizzle-orm';
import type { Database } from '@/db';
import { insertWithContact } from '@/db/contact-writes';
import * as schema from '@/db/schema';
import type { bankAccountRevocationRow, bankAccountRow, bankAccountVerificationRequestRow } from './in-memory-campaign-db';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from './real-drizzle-db';

/**
 * A real Postgres holding Bank Accounts, their requests and revocations
 * (drizzle-migration 05): who may do what to a Payout's destination is a
 * matter of locks and conditional writes, which a stand-in cannot show. Rows
 * are seeded with the same factories the in-memory double used.
 */
export function setUpBankAccountDb(name: string, holder: { db: Database }) {
  let real: RealDrizzleDb | undefined;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) {
      console.warn(`[${name}] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.`);
      return;
    }
    useFieldKeys();
    real = await createRealDrizzleDb(`bank_${name}`);
    holder.db = real.db;
  }, 120_000);

  afterAll(async () => {
    await real?.drop();
  });

  const NAMES: Record<string, string> = {
    'owner-1': 'Siti Fundraiser',
    'verifier-1': 'Verifier',
    'verifier-2': 'Verifier Kedua',
    'someone-else': 'Orang Lain',
  };

  type Seed = {
    users?: Array<{ id: string; name: string }>;
    bankAccounts?: ReturnType<typeof bankAccountRow>[];
    bankAccountVerificationRequests?: ReturnType<typeof bankAccountVerificationRequestRow>[];
    bankAccountRevocations?: ReturnType<typeof bankAccountRevocationRow>[];
    /** Users that sit on a Partner Organisation's team. */
    organisationMembers?: Array<{ userId: string }>;
  };

  return {
    async reset(seed: Seed = {}): Promise<void> {
      await holder.db.execute(sql`TRUNCATE "User" CASCADE`);
      const names = {
        ...Object.fromEntries((seed.organisationMembers ?? []).map(({ userId }) => [userId, userId])),
        ...NAMES,
        ...Object.fromEntries((seed.users ?? []).map((u) => [u.id, u.name])),
      };
      for (const [id, fullName] of Object.entries(names)) {
        await insertWithContact(holder.db, 'user', { id, name: fullName, email: `${id}@example.org` });
      }
      for (const row of seed.bankAccounts ?? []) await holder.db.insert(schema.bankAccount).values(row as never);
      for (const row of seed.bankAccountVerificationRequests ?? []) {
        await holder.db.insert(schema.bankAccountVerificationRequest).values(row as never);
      }
      for (const row of seed.bankAccountRevocations ?? []) {
        await holder.db.insert(schema.bankAccountRevocation).values(row as never);
      }
      if (seed.organisationMembers?.length) {
        await insertWithContact(holder.db, 'user', { id: 'org-owner', name: 'Yayasan', email: 'org@example.org' });
        const [organisation] = await holder.db
          .insert(schema.partnerOrganisation)
          .values({ name: 'Yayasan', fundraiserId: 'org-owner', registeredById: 'verifier-1' })
          .returning({ id: schema.partnerOrganisation.id });
        await holder.db.insert(schema.organisationMember).values(
          seed.organisationMembers.map(({ userId }) => ({
            userId,
            partnerOrganisationId: organisation!.id,
            addedById: 'org-owner',
          })),
        );
      }
    },
    pool: () => real!.pool,
    accounts: () => holder.db.select().from(schema.bankAccount).orderBy(asc(schema.bankAccount.id)),
    async account(id: string) {
      const [row] = await holder.db.select().from(schema.bankAccount).where(eq(schema.bankAccount.id, id));
      return row!;
    },
    requests: () =>
      holder.db
        .select()
        .from(schema.bankAccountVerificationRequest)
        .orderBy(asc(schema.bankAccountVerificationRequest.submittedAt)),
    revocations: () =>
      holder.db.select().from(schema.bankAccountRevocation).orderBy(asc(schema.bankAccountRevocation.createdAt)),
    notifications: () => holder.db.select().from(schema.notification),
  };
}

export { TEST_DATABASE_URL };
