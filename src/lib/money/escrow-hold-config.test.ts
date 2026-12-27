// @vitest-environment node
import { asc } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { escrowHoldSetting, user } from '@/db/schema';
import {
  resolveEscrowHoldDays,
  setEscrowHoldSetting,
  InvalidEscrowHoldError,
  MIN_ESCROW_HOLD_DAYS,
  MAX_ESCROW_HOLD_DAYS,
} from './escrow-hold-config';
import { ESCROW_HOLD_DAYS } from './escrow';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';
import { sealUserEmail } from '@/lib/contact-fields';

/**
 * Escrow Hold resolution (Category override, then Admin default, then the
 * 7-day fallback) and the append-only writes (ticket 90), on a real Postgres.
 */

type Row = typeof escrowHoldSetting.$inferInsert;

let world: RealDrizzleDb;

beforeAll(async () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[escrow hold config] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
    return;
  }
  useFieldKeys();
  world = await createRealDrizzleDb('escrow_hold');
  await world.db
    .insert(user)
    .values(['admin-1', 'admin-2', 'a'].map((id) => ({ id, name: id, ...sealUserEmail(`${id}@example.test`) })));
}, 120_000);

afterAll(async () => {
  await world?.drop();
}, 60_000);

/** The table holding exactly `seed`. */
async function makeDb(seed: Row[] = []) {
  await world.db.delete(escrowHoldSetting);
  if (seed.length) await world.db.insert(escrowHoldSetting).values(seed);
  return world.db;
}

const rows = () => world.db.select().from(escrowHoldSetting).orderBy(asc(escrowHoldSetting.setAt), asc(escrowHoldSetting.id));

const row = (over: Partial<Row>): Row => ({
  id: 'r',
  scope: 'DEFAULT',
  days: 7,
  setById: 'admin-1',
  setAt: new Date('2026-10-01T00:00:00Z'),
  ...over,
});

describe.skipIf(!TEST_DATABASE_URL)('resolveEscrowHoldDays', () => {
  it('falls back to the 7-day constant when no Admin has set anything', async () => {
    expect(await resolveEscrowHoldDays(await makeDb() as never, { category: 'bencana' })).toBe(ESCROW_HOLD_DAYS);
    expect(ESCROW_HOLD_DAYS).toBe(7);
  });

  it('uses the Admin default over the fallback', async () => {
    const db = await makeDb([row({ days: 10 })]);
    expect(await resolveEscrowHoldDays(db, { category: 'kesehatan' })).toBe(10);
  });

  it('prefers the Category override over the default', async () => {
    const db = await makeDb([row({ days: 10 }), row({ id: 'c', scope: 'CATEGORY', category: 'bencana', days: 3 })]);
    expect(await resolveEscrowHoldDays(db, { category: 'bencana' })).toBe(3);
    expect(await resolveEscrowHoldDays(db, { category: 'kesehatan' })).toBe(10);
  });

  it('reads the Category override of that Category only, and the default from DEFAULT rows only', async () => {
    const newer = new Date('2026-11-01T00:00:00Z');
    const db = await makeDb([
      row({ id: 'd', days: 10 }),
      row({ id: 'c', scope: 'CATEGORY', category: 'bencana', days: 3 }),
      row({ id: 'other', scope: 'CATEGORY', category: 'kesehatan', days: 4, setAt: newer }),
    ]);

    expect(await resolveEscrowHoldDays(db, { category: 'bencana' })).toBe(3);
    expect(await resolveEscrowHoldDays(db)).toBe(10);
  });

  it('takes the newer id of two rows set at the same instant', async () => {
    const db = await makeDb([row({ id: 'a1', days: 4 }), row({ id: 'a2', days: 5 })]);

    expect(await resolveEscrowHoldDays(db)).toBe(5);
  });

  it('reads the latest row for a key, since rows are append-only', async () => {
    const db = await makeDb([
      row({ id: 'old', days: 14, setAt: new Date('2026-10-01T00:00:00Z') }),
      row({ id: 'new', days: 5, setAt: new Date('2026-10-05T00:00:00Z') }),
    ]);
    expect(await resolveEscrowHoldDays(db)).toBe(5);
  });

  it('finds a Category override even when the campaign category carries stray whitespace', async () => {
    const db = await makeDb([row({ id: 'c', scope: 'CATEGORY', category: 'bencana', days: 3 })]);
    expect(await resolveEscrowHoldDays(db, { category: ' bencana ' })).toBe(3);
  });

  it('ignores Category rows when no category is given (Trip Fee)', async () => {
    const db = await makeDb([row({ id: 'c', scope: 'CATEGORY', category: 'bencana', days: 3 })]);
    expect(await resolveEscrowHoldDays(db)).toBe(ESCROW_HOLD_DAYS);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('setEscrowHoldSetting', () => {
  it('inserts a DEFAULT row with the actor, and never touches an earlier row', async () => {
    const db = await makeDb([row({ days: 7 })]);
    await setEscrowHoldSetting(db, { scope: 'DEFAULT', days: 10, actorId: 'admin-2' });

    const stored = await rows();
    expect(stored).toHaveLength(2);
    expect(stored[0]).toMatchObject({ id: 'r', days: 7 });
    expect(stored[1]).toMatchObject({ scope: 'DEFAULT', category: null, days: 10, setById: 'admin-2' });
  });

  it('inserts a CATEGORY row with a trimmed category', async () => {
    const db = await makeDb();
    await setEscrowHoldSetting(db, { scope: 'CATEGORY', category: ' bencana ', days: 2, actorId: 'a' });
    expect((await rows())[0]).toMatchObject({ scope: 'CATEGORY', category: 'bencana', days: 2 });
  });

  it('drops a stray category on a DEFAULT row', async () => {
    const db = await makeDb();
    await setEscrowHoldSetting(db, { scope: 'DEFAULT', category: 'bencana', days: 4, actorId: 'a' });
    expect((await rows())[0].category).toBeNull();
  });

  it.each([0, -1, 0.5, 1.5, MAX_ESCROW_HOLD_DAYS + 1, NaN, '7', null, undefined])(
    'refuses %s days with a domain error and writes nothing',
    async (days) => {
      const db = await makeDb();
      await expect(
        setEscrowHoldSetting(db, { scope: 'DEFAULT', days: days as never, actorId: 'a' }),
      ).rejects.toBeInstanceOf(InvalidEscrowHoldError);
      expect(await rows()).toEqual([]);
    },
  );

  it('accepts exactly the bounds', async () => {
    const db = await makeDb();
    await setEscrowHoldSetting(db, { scope: 'DEFAULT', days: MIN_ESCROW_HOLD_DAYS, actorId: 'a' });
    await setEscrowHoldSetting(db, { scope: 'DEFAULT', days: MAX_ESCROW_HOLD_DAYS, actorId: 'a' });
    expect(await rows()).toHaveLength(2);
  });

  it('refuses CATEGORY without a category, and an unknown scope', async () => {
    const db = await makeDb();
    await expect(setEscrowHoldSetting(db, { scope: 'CATEGORY', days: 3, actorId: 'a' })).rejects.toBeInstanceOf(
      InvalidEscrowHoldError,
    );
    await expect(
      setEscrowHoldSetting(db, { scope: 'CATEGORY', category: '  ', days: 3, actorId: 'a' }),
    ).rejects.toBeInstanceOf(InvalidEscrowHoldError);
    await expect(
      setEscrowHoldSetting(db, { scope: 'CAMPAIGN' as never, days: 3, actorId: 'a' }),
    ).rejects.toBeInstanceOf(InvalidEscrowHoldError);
  });
});
