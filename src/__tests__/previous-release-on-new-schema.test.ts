// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * ops/deploy.sh migrates first and swaps the app second, and when the new app
 * is unhealthy it goes back to the previous image on the NEW schema. The
 * previous release (25cfbd6) knows nothing of merchantEntity (ADR 0027), so
 * what it writes on the money path must still be accepted, or a rollback that
 * reports "healthy" books no payment. These are its two inserts, in the
 * columns that release writes, against every migration in this tree.
 */

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const MIGRATIONS_DIR = 'prisma/migrations';

function databaseUrlFor(database: string): string {
  const [base] = DATABASE_URL!.split('?');
  return `${base.substring(0, base.lastIndexOf('/') + 1)}${database}`;
}

describe.skipIf(!DATABASE_URL)('the previous release writes money rows on the new schema', () => {
  if (!DATABASE_URL) {
    console.warn('[previous release] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  const databaseName = `previous_release_${process.pid}`;
  let db: Client;

  beforeAll(async () => {
    if (!DATABASE_URL) return;
    const admin = new Client({ connectionString: DATABASE_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    await admin.end();
    db = new Client({ connectionString: databaseUrlFor(databaseName) });
    await db.connect();
    const dirs = readdirSync(MIGRATIONS_DIR)
      .filter((d) => !d.startsWith('migration_lock'))
      .sort();
    for (const dir of dirs) await db.query(readFileSync(join(MIGRATIONS_DIR, dir, 'migration.sql'), 'utf8'));
  }, 180_000);

  afterAll(async () => {
    if (!DATABASE_URL) return;
    await db?.end();
    const admin = new Client({ connectionString: DATABASE_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.end();
  }, 60_000);

  it("records a webhook event as the yayasan's, and still refuses a replay", async () => {
    const receive = (id: string) =>
      db.query(
        `INSERT INTO "WebhookEvent" (id, provider, "providerEventId", payload, "receivedAt")
         VALUES ($1, 'sumopod', 'evt-1', '{}', now()) RETURNING "merchantEntity"`,
        [id],
      );
    expect((await receive('we-1')).rows).toEqual([{ merchantEntity: 'YAYASAN' }]);
    await expect(receive('we-2')).rejects.toThrow(/duplicate key/);
  });

  it('posts a balanced ledger transaction, booked to the yayasan', async () => {
    const { rows } = await db.query(
      `INSERT INTO "LedgerEntry" (id, account, direction, amount, "transactionId", "legIndex", provider, "createdAt")
       VALUES ('l-1', 'GATEWAY_CLEARING', 'DEBIT', 50000, 'tx-1', 0, 'sumopod', now()),
              ('l-2', 'ESCROW_HOLD', 'CREDIT', 50000, 'tx-1', 1, 'sumopod', now())
       RETURNING "merchantEntity"`,
    );
    expect(rows).toEqual([{ merchantEntity: 'YAYASAN' }, { merchantEntity: 'YAYASAN' }]);
  });
});
