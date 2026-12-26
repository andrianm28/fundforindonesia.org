import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import type { PrismaClient } from '@/generated/prisma/client';
import { bankAccount, campaign, category, payout, payoutAccountReveal, user, volunteerTrip } from '@/db/schema';
import { readBankAccountNumber, sealBankAccountNumber, sealUserEmail } from '@/lib/contact-fields';
import { lockAndLoad } from '@/lib/subject-guard';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';
import { revealPayoutAccountNumber } from './payout-reveal';

/**
 * The reveal on a real Postgres: the rules, the audit row in the same
 * transaction, and the subject lock shared with the Prisma Payout commands.
 */
vi.mock('@/lib/contact-fields', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/contact-fields')>();
  return { ...actual, readBankAccountNumber: vi.fn(actual.readBankAccountNumber) };
});

const NUMBER = '1234567890';
const OTHER_NUMBER = '9998887770';

describe.skipIf(!TEST_DATABASE_URL)('revealPayoutAccountNumber -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[payout reveal] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;
  let prisma: PrismaClient;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('payout_reveal');
    const { PrismaClient: Client } = await import('@/generated/prisma/client');
    prisma = new Client({ adapter: new PrismaPg({ connectionString: world.pool.options.connectionString }) });
    const { db } = world;
    await db.insert(user).values(
      ['fundraiser', 'other-fundraiser', 'approver', 'admin'].map((id) => ({
        id, name: id, ...sealUserEmail(`${id}@example.test`),
      })),
    );
    await db.insert(category).values({ slug: 'bencana', name: 'Bencana Alam', icon: 'x' });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await world?.drop();
  });

  let serial = 0;
  let ids: { campaign: string; trip: string; account: string; otherAccount: string };

  beforeEach(async () => {
    const { db } = world;
    const n = ++serial;
    ids = { campaign: `c${n}`, trip: `t${n}`, account: `acc${n}`, otherAccount: `aaa${n}` };
    const text = { description: 'd', story: 's', coverImage: '/uploads/a.jpg' };
    const row = { ...text, targetAmount: 1_000_000, category: 'bencana', lifecycleStatus: 'ACTIVE' as const };
    // The decoys (another owner, another status, another account) sort first.
    await db.insert(campaign).values([
      { ...row, id: `a${n}`, slug: `a${n}`, title: 'lain', creatorId: 'admin', lifecycleStatus: 'SUSPENDED' },
      { ...row, id: ids.campaign, slug: ids.campaign, title: 'sumur', creatorId: 'fundraiser' },
    ]);
    const trip = { ...text, destination: 'x', itinerary: 'x', tripFeeAmount: 100_000 };
    await db.insert(volunteerTrip).values([
      { ...trip, id: `a${n}`, slug: `a${n}`, title: 'lain', fundraiserId: 'admin', status: 'SUSPENDED' },
      { ...trip, id: ids.trip, slug: ids.trip, title: 'trip', fundraiserId: 'fundraiser', status: 'ACTIVE' },
    ]);
    await db.insert(bankAccount).values(
      [[ids.otherAccount, OTHER_NUMBER], [ids.account, NUMBER]].map(([id, number]) => ({
        id: id!, ownerId: 'fundraiser', bankCode: 'BCA', accountName: 'Budi', verifiedAt: new Date('2026-10-01'),
        ...sealBankAccountNumber(number!),
      })),
    );
    await addPayout('aaaa', { bankAccountId: ids.otherAccount });
    vi.mocked(readBankAccountNumber).mockClear();
  });

  afterEach(() => vi.unstubAllEnvs());

  async function addPayout(prefix: string, over: Record<string, unknown> = {}) {
    const id = `${prefix}${serial}`;
    await world.db.insert(payout).values({
      id, campaignId: ids.campaign, bankAccountId: ids.account, amount: 100_000, description: 'd',
      status: 'APPROVED', requestedById: 'fundraiser', approvedById: 'approver', ...over,
    });
    return id;
  }

  const reveals = (payoutId: string) =>
    world.db
      .select({ payoutId: payoutAccountReveal.payoutId, revealedById: payoutAccountReveal.revealedById })
      .from(payoutAccountReveal)
      .where(eq(payoutAccountReveal.payoutId, payoutId))
      .orderBy(asc(payoutAccountReveal.revealedAt));

  const reveal = (payoutId: string, revealedById = 'admin') =>
    revealPayoutAccountNumber(world.db, { payoutId, revealedById });

  async function expectRefused(payoutId: string, name: string, revealedById = 'admin') {
    await expect(reveal(payoutId, revealedById)).rejects.toMatchObject({ name });
    expect(readBankAccountNumber).not.toHaveBeenCalled();
    expect(await reveals(payoutId)).toEqual([]);
  }

  it("returns this Payout's own number, writes one audit row, and logs the number nowhere", async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const id = await addPayout('p');

    expect(await reveal(id)).toBe(NUMBER);

    expect(await reveals(id)).toEqual([{ payoutId: id, revealedById: 'admin' }]);
    expect(await reveals(`aaaa${serial}`)).toEqual([]);
    expect(JSON.stringify(logs.flatMap((spy) => spy.mock.calls))).not.toContain(NUMBER);
    logs.forEach((spy) => spy.mockRestore());
  });

  it('writes a row for every successful reveal, and reveals a Trip Payout under its Trip', async () => {
    const id = await addPayout('p', { campaignId: null, volunteerTripId: ids.trip });

    expect(await reveal(id)).toBe(NUMBER);
    expect(await reveal(id)).toBe(NUMBER);

    expect(await reveals(id)).toHaveLength(2);
  });

  it('refuses the requester, the approver, and an APPROVED Payout with no approver', async () => {
    const id = await addPayout('p');
    await expectRefused(id, 'TwoPersonRuleError', 'fundraiser');
    await expectRefused(id, 'TwoPersonRuleError', 'approver');
    await expectRefused(await addPayout('q', { approvedById: null }), 'TwoPersonRuleError');
  });

  it.each(['DRAFT', 'REVISION_REQUESTED', 'COMPLETED', 'REJECTED', 'FAILED'] as const)('refuses a %s Payout', async (status) => {
    await expectRefused(await addPayout('p', { status }), 'InvalidPayoutStatusError');
  });

  it('refuses an unknown Payout', async () => {
    await expect(reveal('nope')).rejects.toMatchObject({ name: 'PayoutNotFoundError' });
    expect(readBankAccountNumber).not.toHaveBeenCalled();
  });

  it('refuses a destination that lost its verification or changed owner', async () => {
    const id = await addPayout('p');
    await world.db.update(bankAccount).set({ verifiedAt: null }).where(eq(bankAccount.id, ids.account));
    await expectRefused(id, 'BankAccountNotEligibleError');
    await world.db.update(bankAccount).set({ verifiedAt: new Date(), ownerId: 'other-fundraiser' }).where(eq(bankAccount.id, ids.account));
    await expectRefused(id, 'BankAccountNotEligibleError');
  });

  it.each(['SUSPENDED', 'CANCELLED'] as const)('refuses while the Campaign is %s', async (lifecycleStatus) => {
    const id = await addPayout('p');
    await world.db.update(campaign).set({ lifecycleStatus }).where(eq(campaign.id, ids.campaign));
    await expectRefused(id, 'PayoutNotAllowedForStatusError');
  });

  it('refuses while the Trip is SUSPENDED', async () => {
    const id = await addPayout('p', { campaignId: null, volunteerTripId: ids.trip });
    await world.db.update(volunteerTrip).set({ status: 'SUSPENDED' }).where(eq(volunteerTrip.id, ids.trip));
    await expectRefused(id, 'PayoutNotAllowedForStatusError');
  });

  it("refuses the subject's own Fundraiser acting as Admin", async () => {
    // Requested by somebody else, so only the ownership rule can refuse.
    await world.db.update(bankAccount).set({ ownerId: 'other-fundraiser' }).where(eq(bankAccount.id, ids.account));
    const id = await addPayout('p', { requestedById: 'other-fundraiser' });
    await expectRefused(id, 'OwnSubjectConflictError', 'fundraiser');
  });

  it('refuses a beta Payout once the platform is live', async () => {
    vi.stubEnv('BETA_SANDBOX', '');
    await expectRefused(await addPayout('p', { sandbox: true }), 'SandboxRowInLiveModeError');
  });

  it('leaves no audit row when the number cannot be read', async () => {
    const id = await addPayout('p');
    await world.db.update(bankAccount).set({ accountNumberKeyId: 'kunci-tak-dikenal' }).where(eq(bankAccount.id, ids.account));
    await expect(reveal(id)).rejects.toThrow();
    expect(await reveals(id)).toEqual([]);
  });

  it.each(['campaign', 'trip'] as const)(
    'waits for the %s lock another command holds, then refuses the Payout it marked failed',
    async (kind) => {
      const id = await addPayout('p', kind === 'trip' ? { campaignId: null, volunteerTripId: ids.trip } : {});
      const subject =
        kind === 'trip'
          ? ({ type: 'trip', tripId: ids.trip } as const)
          : ({ type: 'campaign', campaignId: ids.campaign } as const);
      let pending: Promise<unknown> | undefined;

      await world.db.transaction(async (tx) => {
        await lockAndLoad(tx, subject, new Date());
        pending = reveal(id).catch((error: unknown) => error);
        // Until the reveal is queued behind this lock.
        let waiting = 0;
        while (waiting === 0) {
          const result = await world.pool.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          );
          waiting = result.rows[0].n as number;
        }
        await tx.update(payout).set({ status: 'FAILED' }).where(eq(payout.id, id));
      });

      expect(await pending).toMatchObject({ name: 'InvalidPayoutStatusError' });
      expect(readBankAccountNumber).not.toHaveBeenCalled();
      expect(await reveals(id)).toEqual([]);
    },
  );
});
