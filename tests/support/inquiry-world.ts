import { afterAll, beforeAll } from 'vitest';
import { asc, eq, sql } from 'drizzle-orm';
import type { Database } from '@/db';
import { insertWithContact } from '@/db/contact-writes';
import * as schema from '@/db/schema';
import { programOfInquiry, userRow } from './inquiry-rows';
import type { DocumentRow, InquiryChangeRow, InquiryRow, UserRow } from './inquiry-rows';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from './real-drizzle-db';

/**
 * A real Postgres holding Partnership Inquiries, their history and proposals
 * (drizzle-migration 05): who may move one, and what happens when two people do
 * at once, is a matter of the database's predicated write.
 */
export function setUpInquiryDb(name: string, holder: { db: Database }) {
  let real: RealDrizzleDb | undefined;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) {
      console.warn(`[${name}] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.`);
      return;
    }
    useFieldKeys();
    real = await createRealDrizzleDb(`inquiry_${name}`);
    holder.db = real.db;
  }, 120_000);

  afterAll(async () => {
    await real?.drop();
  });

  type Seed = {
    inquiries?: InquiryRow[];
    changes?: InquiryChangeRow[];
    users?: UserRow[];
    /** Users that hold the ADMIN assignment; defaults to every seeded user. */
    adminIds?: string[];
    documents?: DocumentRow[];
  };

  return {
    async reset(seed: Seed = {}): Promise<void> {
      await holder.db.execute(sql`TRUNCATE "User", "Program" CASCADE`);
      const users = seed.users ?? [userRow()];
      for (const { id, name: fullName } of users) {
        await insertWithContact(holder.db, 'user', { id, name: fullName, email: `${id}@example.org` });
      }
      for (const userId of seed.adminIds ?? users.map((u) => u.id)) {
        await holder.db.insert(schema.userAssignment).values({ userId, assignment: 'ADMIN' });
      }
      await holder.db.insert(schema.program).values({
        ...programOfInquiry(),
        problem: 'p',
        beneficiaries: 'b',
        location: 'l',
        activities: 'a',
        budget: 1,
        timeline: 't',
      });
      for (const row of seed.inquiries ?? []) await holder.db.insert(schema.partnershipInquiry).values(row as never);
      for (const row of seed.changes ?? []) await holder.db.insert(schema.partnershipInquiryStatusChange).values(row);
      for (const row of seed.documents ?? []) {
        await holder.db.insert(schema.document).values({ ...row, storagePath: `test/${row.id}` });
      }
    },
    pool: () => real!.pool,
    inquiries: () =>
      holder.db.select().from(schema.partnershipInquiry).orderBy(asc(schema.partnershipInquiry.id)),
    async inquiry(id = 'inquiry-1') {
      const [row] = await holder.db.select().from(schema.partnershipInquiry).where(eq(schema.partnershipInquiry.id, id));
      return row!;
    },
    changes: () =>
      holder.db
        .select()
        .from(schema.partnershipInquiryStatusChange)
        .orderBy(asc(schema.partnershipInquiryStatusChange.actedAt)),
  };
}

export { TEST_DATABASE_URL };
