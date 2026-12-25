import { afterAll, beforeAll } from 'vitest';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Database } from '@/db';
import { insertWithContact } from '@/db/contact-writes';
import * as relations from '@/db/relations';
import * as schema from '@/db/schema';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from './real-drizzle-db';

/**
 * A real Postgres holding Volunteer Trips, for the public and owner reads
 * (drizzle-migration 04). Every statement run through `holder.db` is recorded.
 */
export function setUpVolunteerReadDb(name: string) {
  let real: RealDrizzleDb | undefined;
  const statements: string[] = [];
  const holder = {} as { db: Database };

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) {
      console.warn(`[${name}] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.`);
      return;
    }
    useFieldKeys();
    real = await createRealDrizzleDb(name);
    holder.db = drizzle({
      client: real.pool,
      schema: { ...schema, ...relations },
      logger: { logQuery: (query) => statements.push(query) },
    }) as Database;
  }, 120_000);

  afterAll(async () => {
    await real?.drop();
  });

  type Trip = Partial<typeof schema.volunteerTrip.$inferInsert>;
  type Batch = Partial<typeof schema.volunteerBatch.$inferInsert>;
  type Registration = Partial<typeof schema.registration.$inferInsert>;

  const user = async (id: string, fullName = id) => {
    await insertWithContact(holder.db, 'user', { id, name: fullName, email: `${id}@example.org` });
  };
  const trip = async (values: Trip = {}) => {
    await holder.db.insert(schema.volunteerTrip).values({
      id: 'trip-1',
      slug: 'mengajar-di-pulau-terpencil',
      title: 'Mengajar di Pulau Terpencil',
      description: 'Mengajar anak-anak selama seminggu.',
      story: 'Cerita perjalanan.',
      coverImage: 'https://example.com/cover.jpg',
      destination: 'Pulau Sebatik',
      itinerary: 'Hari 1: tiba. Hari 2-6: mengajar. Hari 7: pulang.',
      tripFeeAmount: 2_500_000,
      status: 'ACTIVE',
      fundraiserId: 'fundraiser-1',
      ...values,
    });
  };
  const batch = async (values: Batch = {}) => {
    await holder.db.insert(schema.volunteerBatch).values({
      id: 'batch-1',
      tripId: 'trip-1',
      startDate: new Date('2026-12-01T00:00:00Z'),
      endDate: new Date('2026-12-07T00:00:00Z'),
      registrationDeadline: new Date('2026-11-20T00:00:00Z'),
      maxQuota: 20,
      minQuota: 1,
      status: 'OPEN',
      ...values,
    });
  };
  const registration = async (values: Registration & { id: string }) => {
    const volunteerId = values.volunteerId ?? `v-${values.id}`;
    const [known] = (await holder.db.execute(sql`SELECT 1 FROM "User" WHERE id = ${volunteerId}`)).rows;
    if (!known) await user(volunteerId);
    await holder.db.insert(schema.registration).values({
      batchId: 'batch-1',
      status: 'CONFIRMED',
      holdExpiresAt: new Date('2026-09-01T00:00:00Z'),
      ...values,
      volunteerId,
    });
  };

  return {
    db: () => holder.db,
    statements,
    pool: () => real!.pool,
    user,
    trip,
    batch,
    registration,
    /** Starts over with only the Fundraiser every Trip belongs to. */
    async reset(): Promise<void> {
      await holder.db.execute(sql`TRUNCATE "User" CASCADE`);
      await user('fundraiser-1', 'Yayasan Penyelenggara');
      statements.length = 0;
    },
  };
}

export { TEST_DATABASE_URL };
