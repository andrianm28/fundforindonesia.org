// @vitest-environment node
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addUser } from '../../../tests/support/moderation-world';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';
import { setEscrowHoldSetting } from './escrow-hold-config';
import { setPlatformFeeRule, setPlatformFeeThreshold } from './platform-fee-config';

/** `setAt` is stamped by the command: the column's default follows the session's time zone. */
describe.skipIf(!TEST_DATABASE_URL)('money settings stamps -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[money settings stamps] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('money_settings_stamps');
    await addUser(world.db, 'admin', 'Admin');
  }, 120_000);
  afterAll(async () => {
    await world?.drop();
  }, 60_000);

  type Tx = Parameters<Parameters<RealDrizzleDb['db']['transaction']>[0]>[0];

  it.each([
    ['a Platform Fee rule', (tx: Tx) => setPlatformFeeRule(tx, { scope: 'KIND', kind: 'DONATION', percentBps: 100, actorId: 'admin' })],
    ['a Platform Fee threshold', (tx: Tx) => setPlatformFeeThreshold(tx, { amount: 1_000, actorId: 'admin' })],
    ['an Escrow Hold setting', (tx: Tx) => setEscrowHoldSetting(tx, { scope: 'DEFAULT', days: 3, actorId: 'admin' })],
  ])('%s is stamped in UTC on a session in Asia/Jakarta', async (_name, set) => {
    const before = Date.now();
    const row = await world.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL TIME ZONE 'Asia/Jakarta'`);
      return set(tx);
    });

    expect(row.setAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(row.setAt.getTime()).toBeLessThanOrEqual(Date.now());
  });
});
