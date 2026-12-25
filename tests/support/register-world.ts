import { afterAll, beforeAll } from 'vitest';
import { asc, sql } from 'drizzle-orm';
import type { Database } from '@/db';
import { insertWithContact } from '@/db/contact-writes';
import * as schema from '@/db/schema';
import { createRealDrizzleDb, TEST_DATABASE_URL, type RealDrizzleDb } from './real-drizzle-db';

/**
 * A real Postgres holding the Verifier's register (drizzle-migration 04): the
 * test names the Partner Organisations, permits, Kind Authorisations and team
 * rows that matter to it; the accounts they point at are filled in.
 */

export type RegisterSeed = {
  users?: Array<{ id: string; name: string; email?: string }>;
  organisations?: Array<typeof schema.partnerOrganisation.$inferInsert & { id: string }>;
  permits?: Array<typeof schema.fundraisingPermit.$inferInsert>;
  kindAuthorisations?: Array<typeof schema.kindAuthorisation.$inferInsert>;
  /** Accounts already on a team, of an organisation of their own. */
  members?: string[];
};

/** The organisation `members` are seeded onto, kept out of `organisations()`. */
const MEMBERS_ORGANISATION = 'org-of-members';

export function setUpRegisterDb(name: string, holder: { db: Database }) {
  let real: RealDrizzleDb | undefined;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) {
      console.warn('[register] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
      return;
    }
    real = await createRealDrizzleDb(`register_${name}`);
    holder.db = real.db;
  }, 120_000);

  afterAll(async () => {
    await real?.drop();
  });

  return {
    async seed(seed: RegisterSeed): Promise<void> {
      const db = holder.db;
      await db.execute(sql`TRUNCATE "User", "PartnerOrganisation" CASCADE`);
      const organisations = [...(seed.organisations ?? [])];
      if (seed.members?.length) {
        organisations.push({ id: MEMBERS_ORGANISATION, name: 'Tim', fundraiserId: 'members-owner', registeredById: 'members-owner' });
      }
      const users = new Map((seed.users ?? []).map((u) => [u.id, u]));
      for (const id of [
        ...organisations.flatMap((o) => [o.fundraiserId, o.registeredById]),
        ...(seed.permits ?? []).map((p) => p.recordedById),
        ...(seed.kindAuthorisations ?? []).map((k) => k.grantedById),
        ...(seed.members ?? []),
        'verifier-1',
        'verifier-2',
      ]) {
        if (!users.has(id)) users.set(id, { id, name: id });
      }
      for (const u of users.values()) {
        await insertWithContact(db, 'user', { id: u.id, name: u.name, email: u.email ?? `${u.id}@example.org` });
      }
      if (organisations.length) await db.insert(schema.partnerOrganisation).values(organisations);
      if (seed.permits?.length) await db.insert(schema.fundraisingPermit).values(seed.permits);
      if (seed.kindAuthorisations?.length) await db.insert(schema.kindAuthorisation).values(seed.kindAuthorisations);
      for (const userId of seed.members ?? []) {
        await db
          .insert(schema.organisationMember)
          .values({ partnerOrganisationId: MEMBERS_ORGANISATION, userId, addedById: 'members-owner' });
      }
    },
    async organisations() {
      const rows = await holder.db.select().from(schema.partnerOrganisation).orderBy(asc(schema.partnerOrganisation.id));
      return rows.filter((row) => row.id !== MEMBERS_ORGANISATION);
    },
    permits: () => holder.db.select().from(schema.fundraisingPermit),
    kindAuthorisations: () => holder.db.select().from(schema.kindAuthorisation),
    audits: () =>
      holder.db.select().from(schema.partnerOrganisationAuditEntry).orderBy(asc(schema.partnerOrganisationAuditEntry.actedAt)),
    pool: () => real!.pool,
  };
}

export { TEST_DATABASE_URL };
