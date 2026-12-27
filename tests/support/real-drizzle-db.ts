import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Client, Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '@/db/schema';
import * as relations from '@/db/relations';
import type { Database } from '@/db';
import { endPool } from './end-pool';
import { boundLockWaits, hideQueryValuesInErrors } from '@/db/safeguards';

/**
 * A throwaway Postgres database, migrated by prisma/migrations exactly as CI
 * migrates its own, with a Drizzle client over it (drizzle-migration 02).
 *
 * `TEST_DATABASE_URL` names a server the test may create databases on; CI's
 * `test` job sets it, and ci/local.sh's `local_database` helper does too. A
 * file that uses this calls `describe.skipIf(!TEST_DATABASE_URL)` and warns,
 * so a missing database reads as SKIPPED rather than passing.
 *
 * Field-encryption keys are set to fresh random ones, so the seal and the
 * lookup HMAC run for real (ADR 0012).
 */

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const MIGRATIONS_DIR = 'prisma/migrations';

function urlFor(database: string): string {
  const [base] = TEST_DATABASE_URL!.split('?');
  return `${base!.substring(0, base!.lastIndexOf('/') + 1)}${database}`;
}

export function useFieldKeys(): void {
  process.env.FIELD_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  process.env.FIELD_ENCRYPTION_KEY_ID = 'enc-test';
  process.env.FIELD_HMAC_KEY = randomBytes(32).toString('base64');
  process.env.FIELD_HMAC_KEY_ID = 'hmac-test';
}

/** The client `@/db` would be on the database at `url`, with the same two safeguards, for a test that mocks it. */
export function appDrizzleOver(url: string): { db: Database; pool: Pool; schema: typeof schema } {
  const pool = new Pool({ connectionString: url });
  hideQueryValuesInErrors();
  const db = boundLockWaits(drizzle({ client: pool, schema: { ...schema, ...relations } }) as Database);
  return { db, pool, schema };
}

export type RealDrizzleDb = { db: Database; pool: Pool; drop: () => Promise<void> };

export async function createRealDrizzleDb(prefix: string): Promise<RealDrizzleDb> {
  const name = `${prefix}_${process.pid}_${randomBytes(3).toString('hex')}`;
  const admin = new Client({ connectionString: TEST_DATABASE_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();

  const migrator = new Client({ connectionString: urlFor(name) });
  await migrator.connect();
  try {
    const dirs = readdirSync(MIGRATIONS_DIR)
      .filter((dir) => !dir.startsWith('migration_lock'))
      .sort();
    for (const dir of dirs) await migrator.query(readFileSync(join(MIGRATIONS_DIR, dir, 'migration.sql'), 'utf8'));
  } finally {
    await migrator.end();
  }

  const pool = new Pool({ connectionString: urlFor(name) });
  const db = drizzle({ client: pool, schema: { ...schema, ...relations } }) as Database;

  return {
    db,
    pool,
    async drop() {
      await endPool(pool);
      const cleanup = new Client({ connectionString: TEST_DATABASE_URL });
      await cleanup.connect();
      await cleanup.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await cleanup.end();
    },
  };
}
