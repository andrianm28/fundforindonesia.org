import { afterAll, beforeAll } from 'vitest';
import { asc, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Database } from '@/db';
import { insertWithContact } from '@/db/contact-writes';
import * as relations from '@/db/relations';
import * as schema from '@/db/schema';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from './real-drizzle-db';

/**
 * A real Postgres holding users and their assignments (drizzle-migration 04).
 * Every statement run through `holder.db` is recorded, so a test can say which
 * statements a command did not run.
 */
export function setUpAssignmentDb(name: string, holder: { db: Database }) {
  let real: RealDrizzleDb | undefined;
  const statements: string[] = [];

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) {
      console.warn(`[${name}] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.`);
      return;
    }
    useFieldKeys();
    real = await createRealDrizzleDb(`assignment_${name}`);
    holder.db = drizzle({
      client: real.pool,
      schema: { ...schema, ...relations },
      logger: { logQuery: (query) => statements.push(query) },
    }) as Database;
  }, 120_000);

  afterAll(async () => {
    await real?.drop();
  });

  type Held = [userId: string, assignment: 'VERIFIER' | 'ADMIN'];
  type Request = Partial<typeof schema.assignmentGrantRequest.$inferInsert> & { userId: string; proposedById: string };

  return {
    /** Starts over with the four accounts every test names, and what it says they hold. */
    async reset(seed: { held?: Held[]; requests?: Request[] } = {}): Promise<void> {
      await holder.db.execute(sql`TRUNCATE "User" CASCADE`);
      const names: Record<string, string> = {
        'admin-1': 'Admin One',
        'admin-2': 'Admin Two',
        'admin-3': 'Admin Three',
        'user-2': 'User Two',
      };
      for (const [id, fullName] of Object.entries(names)) {
        await insertWithContact(holder.db, 'user', { id, name: fullName, email: `${id}@example.org` });
      }
      for (const [userId, assignment] of seed.held ?? []) {
        await holder.db.insert(schema.userAssignment).values({ userId, assignment });
      }
      for (const request of seed.requests ?? []) await holder.db.insert(schema.assignmentGrantRequest).values(request);
      statements.length = 0;
    },
    statements,
    pool: () => real!.pool,
    held: async () =>
      (await holder.db.select().from(schema.userAssignment)).map((row) => `${row.userId}:${row.assignment}`).sort(),
    requests: () => holder.db.select().from(schema.assignmentGrantRequest),
    audits: () => holder.db.select().from(schema.assignmentAuditEntry).orderBy(asc(schema.assignmentAuditEntry.actedAt)),
    notifications: () => holder.db.select().from(schema.notification),
  };
}

export { TEST_DATABASE_URL };
