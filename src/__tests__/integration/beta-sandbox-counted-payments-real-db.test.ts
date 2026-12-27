// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, inArray } from 'drizzle-orm';
import { Client } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { donation, ledgerEntry, payment } from '@/db/schema';
import type { PrismaClient } from '@/generated/prisma/client';
import { appDrizzleOver } from '../../../tests/support/real-drizzle-db';
import { endPool } from '../../../tests/support/end-pool';

/**
 * "Payment yang dihitung" (ticket rilis-1-benda/92) against a REAL Postgres.
 *
 * The claim (owner's decision of 2026-10-05): a Campaign that took one beta
 * (sandbox-stamped) Payment and one live Payment shows only the live one on the
 * Impact page, whether the beta marker is on or off -- beta data is excluded
 * permanently -- and the page still reconciles in both modes, because the pools
 * are read without the sandbox Payment's legs.
 * A JS fake cannot show that the conservation law still holds; the real
 * ledger can. Same setup as refund-reject-fail-real-db.test.ts.
 */

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const MIGRATIONS_DIR = 'prisma/migrations';

function databaseUrlFor(database: string): string {
  const [base] = DATABASE_URL!.split('?');
  return `${base.substring(0, base.lastIndexOf('/') + 1)}${database}`;
}

describe.skipIf(!DATABASE_URL)('Payment yang dihitung -- against real Postgres (ticket 92)', () => {
  if (!DATABASE_URL) {
    console.warn(
      '[beta sandbox] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing. ' +
        "CI's `test` job sets it; ci/local.sh's `local_database` helper does too.",
    );
  }

  const databaseName = `beta_sandbox_${process.pid}`;
  let prisma: PrismaClient;
  /** The Drizzle client the report readers use, over the same database. */
  let reads: ReturnType<typeof appDrizzleOver>;
  let ledger: typeof import('@/lib/money/ledger');
  let impact: typeof import('@/lib/money/impact');
  let counted: typeof import('@/lib/money/counted-payment');

  beforeAll(async () => {
    if (!DATABASE_URL) return;
    const admin = new Client({ connectionString: DATABASE_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    await admin.end();

    const url = databaseUrlFor(databaseName);
    const migrator = new Client({ connectionString: url });
    await migrator.connect();
    try {
      const dirs = readdirSync(MIGRATIONS_DIR)
        .filter((d) => !d.startsWith('migration_lock'))
        .sort();
      for (const dir of dirs) await migrator.query(readFileSync(join(MIGRATIONS_DIR, dir, 'migration.sql'), 'utf8'));
    } finally {
      await migrator.end();
    }

    const adapter = new PrismaPg({ connectionString: url });
    const { PrismaClient: RealPrismaClient } = await import('@/generated/prisma/client');
    prisma = new RealPrismaClient({ adapter });
    vi.doMock('@/lib/prisma', () => ({ prisma }));
    reads = appDrizzleOver(url);
    vi.doMock('@/db', () => ({ db: reads.db }));
    ledger = await import('@/lib/money/ledger');
    impact = await import('@/lib/money/impact');
    counted = await import('@/lib/money/counted-payment');
  }, 120_000);

  afterAll(async () => {
    if (!DATABASE_URL) return;
    await prisma?.$disconnect();
    await endPool(reads?.pool);
    const admin = new Client({ connectionString: DATABASE_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.end();
  }, 60_000);

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  let counter = 0;
  const next = () => counter++;

  async function makeCampaign(location: string): Promise<string> {
    const ownerId = `u-${process.pid}-${next()}`;
    await prisma.user.create({
      data: {
        id: ownerId,
        name: 'Test',
        emailHmac: `${ownerId}-hmac`,
        emailHmacKeyId: 'k',
        emailCiphertext: `${ownerId}-c`,
        emailKeyId: 'k',
      },
    });
    const id = `campaign-${process.pid}-${next()}`;
    await prisma.campaign.create({
      data: {
        id,
        slug: id,
        title: `Campaign ${id}`,
        description: 'd',
        story: 's',
        coverImage: 'https://example.com/c.jpg',
        targetAmount: 10_000_000,
        category: 'Zakat Maal',
        kind: 'ZAKAT',
        creatorId: ownerId,
        lifecycleStatus: 'ACTIVE',
        location,
      },
    });
    return id;
  }

  /** A PAID Payment settled into ESCROW_HOLD, stamped sandbox or live, counter incremented as the webhook does. */
  async function seedSettled(campaignId: string, gross: number, sandbox: boolean) {
    const providerFee = Math.floor(gross / 20);
    const platformFee = Math.floor(gross / 40);
    const donationId = `donation-${process.pid}-${next()}`;
    await prisma.donation.create({ data: { id: donationId, amount: gross, paymentMethod: 'bank_transfer', campaignId } });
    const payment = await prisma.payment.create({
      data: {
        donationId,
        provider: 'sumopod',
        method: 'bank_transfer',
        providerRef: `ref-${process.pid}-${next()}`,
        amount: gross,
        providerFee,
        platformFee,
        sandbox,
        status: 'PAID',
      },
    });
    await reads.db.transaction(async (tx) => {
      await ledger.postTransaction(
        tx,
        ledger.paymentSettledLegs({
          subject: { type: 'campaign', campaignId },
          grossAmount: gross,
          providerFee,
          platformFee,
        }),
        { merchantEntity: 'YAYASAN', paymentId: payment.id },
      );
    });
    await prisma.campaign.update({ where: { id: campaignId }, data: { collectedAmount: { increment: gross } } });
    return payment;
  }

  async function impactFor(location: string) {
    const breakdown = await impact.impactBreakdown(reads.db, { location });
    return {
      collected: breakdown.collected,
      lines: Object.fromEntries(breakdown.lines.map((l) => [l.key, l.amount])),
    };
  }

  it('Impact leaves the beta Payment out in the beta and live alike, reconciling both times', async () => {
    const location = `beta-impact-${process.pid}`;
    const campaignId = await makeCampaign(location);
    await seedSettled(campaignId, 400_000, false);
    await seedSettled(campaignId, 100_000, true);

    vi.stubEnv('BETA_SANDBOX', 'true');
    const inBeta = await impactFor(location);
    expect(inBeta.collected).toBe(400_000);
    expect(inBeta.lines.heldInEscrowHold).toBe(400_000 - 20_000 - 10_000);

    vi.stubEnv('BETA_SANDBOX', '');
    const live = await impactFor(location);
    expect(live.collected).toBe(400_000);
    // The live one held in escrow, so the held line is the net of the live one alone.
    expect(live.lines.heldInEscrowHold).toBe(400_000 - 20_000 - 10_000);
  });

  it('a Campaign with only beta Payments reads zero live, and the page does not throw', async () => {
    const location = `beta-only-${process.pid}`;
    const campaignId = await makeCampaign(location);
    await seedSettled(campaignId, 250_000, true);

    vi.stubEnv('BETA_SANDBOX', '');
    const live = await impactFor(location);

    expect(live.collected).toBe(0);
    expect(Object.values(live.lines).every((v) => v === 0)).toBe(true);
  });

  it('the ledger filter drops only the beta Payment legs, and keeps entries that name no Payment at all', async () => {
    const campaignId = await makeCampaign(`beta-ledger-filter-${process.pid}`);
    const live = await seedSettled(campaignId, 400_000, false);
    const beta = await seedSettled(campaignId, 100_000, true);
    // An entry with no paymentId and no refundId (what a Payout or a Manual
    // Contribution leaves): SQL's NOT over a NULL comparison would drop it.
    await reads.db.transaction((tx) =>
      ledger.postTransaction(tx, [
        { account: 'GATEWAY_CLEARING', direction: 'DEBIT', amount: 7_000 },
        { account: 'CAMPAIGN_BALANCE', direction: 'CREDIT', amount: 7_000, campaignId },
      ], { merchantEntity: 'YAYASAN' }),
    );

    vi.stubEnv('BETA_SANDBOX', '');
    const ofCampaign = inArray(
      payment.donationId,
      reads.db.select({ id: donation.id }).from(donation).where(eq(donation.campaignId, campaignId)),
    );
    const keptEntries = async () =>
      reads.db
        .select({ paymentId: ledgerEntry.paymentId })
        .from(ledgerEntry)
        .where(and(eq(ledgerEntry.campaignId, campaignId), await counted.ledgerWithoutUncountedPayments(reads.db, ofCampaign)));
    const kept = await keptEntries();

    expect(kept.some((e) => e.paymentId === beta.id)).toBe(false);
    expect(kept.some((e) => e.paymentId === live.id)).toBe(true);
    expect(kept.some((e) => e.paymentId === null)).toBe(true);

    // The marker does not change what is dropped.
    vi.stubEnv('BETA_SANDBOX', 'true');
    expect((await keptEntries()).some((e) => e.paymentId === beta.id)).toBe(false);
  });

  it('public progress is the stored counter less the beta Gross, marker on or off; "Donasi uji" only with the marker on', async () => {
    const campaignId = await makeCampaign(`beta-progress-${process.pid}`);
    await seedSettled(campaignId, 400_000, false);
    await seedSettled(campaignId, 100_000, true);
    const rows = await prisma.campaign.findMany({ where: { id: campaignId }, select: { id: true, collectedAmount: true } });
    expect(rows[0].collectedAmount).toBe(500_000);

    vi.stubEnv('BETA_SANDBOX', 'true');
    expect((await counted.withCountedCollectedAmount(reads.db, rows))[0].collectedAmount).toBe(400_000);
    expect(await counted.testDonationAmountForCampaign(reads.db, campaignId)).toBe(100_000);

    vi.stubEnv('BETA_SANDBOX', '');
    expect((await counted.withCountedCollectedAmount(reads.db, rows))[0].collectedAmount).toBe(400_000);
    expect(await counted.testDonationAmountForCampaign(reads.db, campaignId)).toBeNull();
  });

  it('countedPaymentCondition selects the same rows the helpers do', async () => {
    const campaignId = await makeCampaign(`beta-where-${process.pid}`);
    await seedSettled(campaignId, 40_000, false);
    await seedSettled(campaignId, 60_000, true);
    const counting = () =>
      reads.db
        .select({ amount: payment.amount })
        .from(payment)
        .innerJoin(donation, eq(donation.id, payment.donationId))
        .where(and(eq(donation.campaignId, campaignId), counted.countedPaymentCondition()));

    vi.stubEnv('BETA_SANDBOX', 'true');
    expect(await counting()).toEqual([{ amount: 40_000 }]);

    vi.stubEnv('BETA_SANDBOX', '');
    expect(await counting()).toEqual([{ amount: 40_000 }]);
  });
});
