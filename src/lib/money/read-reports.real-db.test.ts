// @vitest-environment node
import { Client } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  campaign,
  campaignStatusChange,
  donation,
  ledgerEntry,
  partnerOrganisation,
  payment,
  payout,
  program,
  refund,
  usageReport,
  user,
  zakatDistribution,
} from '@/db/schema';
import { sealUserEmail } from '@/lib/contact-fields';
import {
  campaignTransferLegs,
  payoutCompletedLegs,
  type LedgerLeg,
} from '@/lib/money/ledger';
import { ledgerFixture } from '../../../tests/support/in-memory-impact-db';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';
import { impactBreakdown } from './impact';
import { ledgerWhereWithoutUncountedPayments, ledgerWithoutUncountedPayments } from './counted-payment';
import { standingRefundCondition, STANDING_REFUND_WHERE } from './refund-standing';
import { dormantBalanceReport } from './dormant-balances';
import { financeRecap } from './finance-recap';
import { readProgramMoney } from '@/lib/program-money';
import { zakatTransactions } from '@/lib/zakat-report';
import { listZakatDistributions, zakatPosition } from '@/lib/zakat-distributions';

/**
 * The reports that only read money, on a real Postgres. Every literal below was
 * recorded from the Prisma readers over these same rows. Beside the counted rows
 * sit decoys that a reader's conditions keep out (not every condition has one).
 * The process runs ahead of UTC so a date bound in local time would move a row
 * across its boundary.
 */
process.env.TZ = 'Asia/Jakarta';

const NOW = new Date('2026-12-15T00:00:00.000Z');
const at = (iso: string) => new Date(iso);

describe.skipIf(!TEST_DATABASE_URL)('money reports -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[money reports] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;
  let empty: RealDrizzleDb;
  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    world = await createRealDrizzleDb('money_reports');
    empty = await createRealDrizzleDb('money_reports_empty');
    await seed(world.pool.options.connectionString!);
  }, 120_000);

  afterAll(async () => {
    await world?.drop();
    await empty?.drop();
  });

  it('the Prisma twins still in use judge these rows as the Drizzle ones do', async () => {
    const { PrismaClient } = await import('@/generated/prisma/client');
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: world.pool.options.connectionString }) });
    try {
      expect(await zakatPosition(prisma, 'org-z')).toEqual(await zakatPosition(world.db, 'org-z'));
      expect(await zakatPosition(prisma, 'org-other')).toEqual(await zakatPosition(world.db, 'org-other'));

      const left = await prisma.ledgerEntry.findMany({
        where: await ledgerWhereWithoutUncountedPayments(prisma, {}),
        select: { id: true },
      });
      const right = await world.db
        .select({ id: ledgerEntry.id })
        .from(ledgerEntry)
        .where(await ledgerWithoutUncountedPayments(world.db, undefined));
      expect(right.map((r) => r.id).sort()).toEqual(left.map((r) => r.id).sort());
      expect(right.length).toBeLessThan(await prisma.ledgerEntry.count());

      const standing = await prisma.refund.findMany({ where: STANDING_REFUND_WHERE, select: { id: true } });
      const same = await world.db.select({ id: refund.id }).from(refund).where(standingRefundCondition());
      expect(same.map((r) => r.id).sort()).toEqual(standing.map((r) => r.id).sort());
    } finally {
      await prisma.$disconnect();
    }
  });

  it('impact: the whole platform, a location, and no rows at all', async () => {
    const all = await impactBreakdown(world.db);
    const { lines, notes, ...figures } = all;
    expect({ ...figures, lines: lines.map((l) => `${l.key}=${l.amount}`), notes: notes.length }).toMatchInlineSnapshot(`
      {
        "beneficiaries": 47,
        "collected": 412000,
        "csr": null,
        "disbursedNotYetCompleted": 20000,
        "lines": [
          "disbursedToFundraisers=56000",
          "returnedToDonors=108000",
          "heldInEscrowHold=94000",
          "availableInCampaignBalance=130400",
          "platformFeeRetained=14750",
          "providerFeeKept=8850",
        ],
        "location": null,
        "manualContributions": 46000,
        "notes": 4,
        "platformCost": {
          "uncoveredRefunds": 2000,
          "unrecoveredProviderFee": 3150,
        },
      }
    `);
    const bali = await impactBreakdown(world.db, { location: ' bali ' });
    expect([bali.collected, bali.lines.map((l) => l.amount), bali.csr, bali.beneficiaries]).toMatchInlineSnapshot(`
      [
        150000,
        [
          20000,
          98000,
          44000,
          -20000,
          5000,
          3000,
        ],
        {
          "inTheBooks": 10000,
          "outsideTheBooks": 90,
          "programCount": 1,
        },
        7,
      ]
    `);
    const jabar = await impactBreakdown(world.db, { location: 'jawa' });
    expect([jabar.collected, jabar.lines.map((l) => l.amount), jabar.csr, jabar.beneficiaries]).toMatchInlineSnapshot(`
      [
        241000,
        [
          30000,
          10000,
          50000,
          135400,
          9750,
          5850,
        ],
        {
          "inTheBooks": 45000,
          "outsideTheBooks": 900,
          "programCount": 1,
        },
        40,
      ]
    `);
    const none = await impactBreakdown(empty.db);
    expect([none.collected, none.lines.map((l) => l.amount), none.csr, none.beneficiaries, none.manualContributions]).toMatchInlineSnapshot(`
      [
        0,
        [
          0,
          0,
          0,
          0,
          0,
          0,
        ],
        {
          "inTheBooks": 0,
          "outsideTheBooks": 0,
          "programCount": 0,
        },
        0,
        0,
      ]
    `);
  });

  it('program money: each Program, a missing one', async () => {
    const figures = [];
    for (const id of ['p-jabar', 'p-bali', 'p-broken', 'missing']) figures.push(await readProgramMoney(world.db, id));
    expect(figures).toMatchInlineSnapshot(`
      [
        {
          "inTheBooks": 45000,
          "outsideTheBooks": {
            "amount": 900,
            "asOf": 2026-09-30T00:00:00.000Z,
          },
          "reconciled": true,
        },
        {
          "inTheBooks": 10000,
          "outsideTheBooks": {
            "amount": 90,
            "asOf": null,
          },
          "reconciled": true,
        },
        {
          "reconciled": false,
        },
        {
          "inTheBooks": 0,
          "outsideTheBooks": {
            "amount": 0,
            "asOf": null,
          },
          "reconciled": true,
        },
      ]
    `);
  });

  it('finance recap: every month, one WIB month, and no rows', async () => {
    const recap = await financeRecap(world.db, { from: '2026-09', to: '2026-12' });
    expect(recap.rows.map(compact)).toMatchInlineSnapshot(`
      [
        "period=2026-09 campaignId=c-jabar kind=DONATION campaignTitle=Sumur Desa donasiDiterima=200000 biayaPenyedia=3000 biayaPlatform=5000 danaBersih=192000",
        "period=2026-10 campaignId=c-demo kind=DONATION campaignTitle=Contoh donasiDiterima=80000 biayaPenyedia=3000 biayaPlatform=5000 danaBersih=72000",
        "period=2026-10 campaignId=c-jabar kind=DONATION campaignTitle=Sumur Desa refundDisetujui=6000 refundTertahan=10000 biayaPlatformDikembalikan=400",
        "period=2026-10 campaignId=c-bali kind=WAKAF campaignTitle=Atap Sekolah donasiDiterima=100000 biayaPenyedia=3000 biayaPlatform=5000 danaBersih=92000 refundDisetujui=100000 biayaPlatformDikembalikan=5000",
        "period=2026-10 campaignId=c-zakat kind=ZAKAT campaignTitle=Zakat Maal donasiDiterima=50000 biayaPenyedia=3000 biayaPlatform=5000 danaBersih=42000",
        "period=2026-11 campaignId=null kind=null campaignTitle=null kontribusiManual=55000",
        "period=2026-11 campaignId=c-recent kind=DONATION campaignTitle=Baru Lewat kontribusiManual=3000",
        "period=2026-11 campaignId=c-demo kind=DONATION campaignTitle=Contoh payout=2000",
        "period=2026-11 campaignId=c-suspended kind=DONATION campaignTitle=Ditangguhkan kontribusiManual=5000",
        "period=2026-11 campaignId=c-expired kind=DONATION campaignTitle=Lewat Tenggat kontribusiManual=1000",
        "period=2026-11 campaignId=c-completed kind=DONATION campaignTitle=Selesai kontribusiManual=2000",
        "period=2026-11 campaignId=c-zero kind=DONATION campaignTitle=Sudah Cair kontribusiManual=6000 payout=6000",
        "period=2026-11 campaignId=c-jabar kind=DONATION campaignTitle=Sumur Desa kontribusiManual=25000 refundDisetujui=-6000 biayaPlatformDikembalikan=-150 payout=30000",
        "period=2026-11 campaignId=c-boundary kind=DONATION campaignTitle=Tepat Enam Puluh kontribusiManual=4000",
        "period=2026-11 campaignId=c-bali kind=WAKAF campaignTitle=Atap Sekolah payout=20000",
      ]
    `);
    expect(compact(recap.totals)).toMatchInlineSnapshot(`"donasiDiterima=430000 biayaPenyedia=12000 biayaPlatform=20000 danaBersih=398000 kontribusiManual=101000 refundDisetujui=100000 refundTertahan=10000 biayaPlatformDikembalikan=5250 payout=58000"`);
    expect((await financeRecap(world.db, { from: '2026-10', to: '2026-10' })).rows.map(compact)).toMatchInlineSnapshot(`
      [
        "period=2026-10 campaignId=c-demo kind=DONATION campaignTitle=Contoh donasiDiterima=80000 biayaPenyedia=3000 biayaPlatform=5000 danaBersih=72000",
        "period=2026-10 campaignId=c-jabar kind=DONATION campaignTitle=Sumur Desa refundDisetujui=6000 refundTertahan=10000 biayaPlatformDikembalikan=400",
        "period=2026-10 campaignId=c-bali kind=WAKAF campaignTitle=Atap Sekolah donasiDiterima=100000 biayaPenyedia=3000 biayaPlatform=5000 danaBersih=92000 refundDisetujui=100000 biayaPlatformDikembalikan=5000",
        "period=2026-10 campaignId=c-zakat kind=ZAKAT campaignTitle=Zakat Maal donasiDiterima=50000 biayaPenyedia=3000 biayaPlatform=5000 danaBersih=42000",
      ]
    `);
    expect((await financeRecap(empty.db, { from: '2026-09', to: '2026-12' })).rows).toEqual([]);
  });

  it('dormant balances', async () => {
    // Money in another account of a dormant Campaign is not its balance.
    await world.db.insert(ledgerEntry).values({
      account: 'FROZEN_BALANCE', direction: 'CREDIT', amount: 777, campaignId: 'c-expired', transactionId: 'frozen', legIndex: 0,
    });
    expect(await dormantBalanceReport(world.db, NOW)).toMatchInlineSnapshot(`
      [
        {
          "balance": 1000,
          "campaignId": "c-expired",
          "daysSince": 105,
          "since": 2026-09-01T00:00:00.000Z,
          "slug": "c-expired",
          "status": "EXPIRED",
          "title": "Lewat Tenggat",
        },
        {
          "balance": 2000,
          "campaignId": "c-completed",
          "daysSince": 96,
          "since": 2026-09-10T00:00:00.000Z,
          "slug": "c-completed",
          "status": "COMPLETED",
          "title": "Selesai",
        },
        {
          "balance": 4000,
          "campaignId": "c-boundary",
          "daysSince": 60,
          "since": 2026-10-16T00:00:00.000Z,
          "slug": "c-boundary",
          "status": "EXPIRED",
          "title": "Tepat Enam Puluh",
        },
      ]
    `);
    expect(await dormantBalanceReport(empty.db, NOW)).toEqual([]);
  });

  it('zakat: transactions at the month boundaries, position and distributions', async () => {
    expect(await zakatTransactions(world.db, { from: '2026-11', to: '2026-11' })).toMatchInlineSnapshot(`
      [
        {
          "amount": 2000,
          "campaignTitle": "Zakat Maal",
          "donationId": "z-first",
          "donorName": "Sari",
          "paidAt": 2026-10-31T17:00:00.000Z,
          "paymentMethod": "qris",
          "recipientName": "Yayasan Zakat",
          "sandbox": false,
          "status": "confirmed",
        },
        {
          "amount": 4000,
          "campaignTitle": "Zakat Maal",
          "donationId": "z-paid-in",
          "donorName": "Tamu",
          "paidAt": 2026-11-02T00:00:00.000Z,
          "paymentMethod": "qris",
          "recipientName": "Yayasan Zakat",
          "sandbox": false,
          "status": "confirmed",
        },
        {
          "amount": 64000,
          "campaignTitle": "Zakat Maal",
          "donationId": "z-gone",
          "donorName": null,
          "paidAt": 2026-11-10T00:00:00.000Z,
          "paymentMethod": "qris",
          "recipientName": "Yayasan Zakat",
          "sandbox": false,
          "status": "confirmed",
        },
        {
          "amount": 128000,
          "campaignTitle": "Zakat Maal",
          "donationId": "z-pending",
          "donorName": null,
          "paidAt": 2026-11-11T00:00:00.000Z,
          "paymentMethod": "qris",
          "recipientName": "Yayasan Zakat",
          "sandbox": false,
          "status": "pending",
        },
        {
          "amount": 256000,
          "campaignTitle": "Zakat Maal",
          "donationId": "z-beta",
          "donorName": null,
          "paidAt": 2026-11-12T00:00:00.000Z,
          "paymentMethod": "qris",
          "recipientName": "Yayasan Zakat",
          "sandbox": true,
          "status": "confirmed",
        },
        {
          "amount": 512000,
          "campaignTitle": "Zakat Lain",
          "donationId": "z-other",
          "donorName": null,
          "paidAt": 2026-11-13T00:00:00.000Z,
          "paymentMethod": "qris",
          "recipientName": "Yayasan Lain",
          "sandbox": false,
          "status": "confirmed",
        },
        {
          "amount": 16000,
          "campaignTitle": "Zakat Maal",
          "donationId": "z-last",
          "donorName": null,
          "paidAt": 2026-11-30T16:59:59.999Z,
          "paymentMethod": "qris",
          "recipientName": "Yayasan Zakat",
          "sandbox": false,
          "status": "confirmed",
        },
      ]
    `);
    expect(await zakatPosition(world.db, 'org-z')).toMatchInlineSnapshot(`
      {
        "distributed": 2400,
        "received": 62300,
        "remaining": 59900,
      }
    `);
    expect(await zakatPosition(empty.db, 'org-z')).toEqual({ received: 0, distributed: 0, remaining: 0 });
    expect(await listZakatDistributions(world.db, 'org-z')).toMatchInlineSnapshot(`
      [
        {
          "amount": 700,
          "asnaf": "FAKIR",
          "distributedAt": 2026-11-03T00:00:00.000Z,
          "id": "zd-2",
          "note": "n",
          "recipientSummary": "s",
          "recordedAt": 2026-11-03T00:00:00.000Z,
          "recordedBy": {
            "name": "Ana",
          },
        },
        {
          "amount": 900,
          "asnaf": "FAKIR",
          "distributedAt": 2026-11-01T00:00:00.000Z,
          "id": "zd-3",
          "note": null,
          "recipientSummary": "s",
          "recordedAt": 2026-11-06T00:00:00.000Z,
          "recordedBy": {
            "name": "Ana",
          },
        },
        {
          "amount": 500,
          "asnaf": "FAKIR",
          "distributedAt": 2026-11-01T00:00:00.000Z,
          "id": "zd-1",
          "note": null,
          "recipientSummary": "s",
          "recordedAt": 2026-11-05T00:00:00.000Z,
          "recordedBy": {
            "name": "Ana",
          },
        },
        {
          "amount": 300,
          "asnaf": "FAKIR",
          "distributedAt": 2026-11-01T00:00:00.000Z,
          "id": "zd-4",
          "note": null,
          "recipientSummary": "s",
          "recordedAt": 2026-11-04T00:00:00.000Z,
          "recordedBy": {
            "name": "Ana",
          },
        },
      ]
    `);
    expect(await zakatTransactions(empty.db, { from: '2026-11', to: '2026-11' })).toEqual([]);
  });
});

/** The non-zero figures of a recap row, in one string. */
function compact(row: object): string {
  return Object.entries(row)
    .filter(([, value]) => value !== 0)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/**
 * Referential triggers are off for this one connection (session_replication_role),
 * so the seed holds only the rows the reports read.
 */
async function seed(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  await client.query('SET session_replication_role = replica');
  const db = drizzle({ client });

  await db.insert(user).values([
    { id: 'u-sari', name: 'Sari', ...sealUserEmail('sari@example.test') },
    { id: 'u-ana', name: 'Ana', ...sealUserEmail('ana@example.test') },
  ]);
  await db.insert(partnerOrganisation).values([
    { id: 'org-z', name: 'Yayasan Zakat', fundraiserId: 'u-ana', registeredById: 'u-ana' },
    { id: 'org-other', name: 'Yayasan Lain', fundraiserId: 'u-sari', registeredById: 'u-ana' },
  ]);

  const row = (id: string, title: string, over: Partial<typeof campaign.$inferInsert> = {}) => ({
    id, slug: id, title, description: 'd', story: 's', coverImage: '/a.jpg', targetAmount: 1_000_000,
    category: 'bencana', creatorId: 'u-ana', lifecycleStatus: 'ACTIVE' as const, ...over,
  });
  await db.insert(campaign).values([
    row('c-jabar', 'Sumur Desa', { location: 'Jawa Barat', deadline: at('2027-06-01T00:00:00Z') }),
    row('c-bali', 'Atap Sekolah', { location: 'Bali', kind: 'WAKAF' }),
    row('c-zakat', 'Zakat Maal', { location: 'Bali', kind: 'ZAKAT', collectingEntityId: 'org-z' }),
    row('c-zakat-other', 'Zakat Lain', { kind: 'ZAKAT', collectingEntityId: 'org-other' }),
    row('c-demo', 'Contoh', { location: 'Jawa Barat', isDemo: true, lifecycleStatus: 'COMPLETED' }),
    row('c-expired', 'Lewat Tenggat', { deadline: at('2026-09-01T00:00:00Z') }),
    row('c-completed', 'Selesai', { lifecycleStatus: 'COMPLETED' }),
    row('c-recent', 'Baru Lewat', { lifecycleStatus: 'EXPIRED', deadline: at('2026-12-01T00:00:00Z') }),
    row('c-boundary', 'Tepat Enam Puluh', { lifecycleStatus: 'EXPIRED', deadline: at('2026-10-16T00:00:00Z') }),
    row('c-sandbox', 'Uang Uji', { lifecycleStatus: 'COMPLETED' }),
    row('c-suspended', 'Ditangguhkan', { lifecycleStatus: 'SUSPENDED', deadline: at('2026-01-01T00:00:00Z') }),
    row('c-zero', 'Sudah Cair', { lifecycleStatus: 'COMPLETED' }),
  ]);
  const change = (id: string, campaignId: string, toStatus: 'COMPLETED' | 'EXPIRED' | 'ACTIVE', createdAt: string) => ({
    id, campaignId, toStatus, action: 'COMPLETED' as const, capacity: 'ADMIN' as const, createdAt: at(createdAt),
  });
  await db.insert(campaignStatusChange).values([
    change('sc-1', 'c-completed', 'COMPLETED', '2026-08-01T00:00:00Z'),
    change('sc-2', 'c-completed', 'COMPLETED', '2026-09-10T00:00:00Z'),
    change('sc-3', 'c-completed', 'ACTIVE', '2026-12-14T00:00:00Z'),
    change('sc-4', 'c-sandbox', 'COMPLETED', '2026-08-01T00:00:00Z'),
    change('sc-5', 'c-zero', 'COMPLETED', '2026-08-01T00:00:00Z'),
    change('sc-6', 'c-demo', 'COMPLETED', '2026-08-01T00:00:00Z'),
  ]);

  const gift = (id: string, campaignId: string, createdAt: string, over: Partial<typeof donation.$inferInsert> = {}) => ({
    id, campaignId, amount: 100_000, paymentMethod: 'qris', paymentStatus: 'confirmed' as const, createdAt: at(createdAt), ...over,
  });
  await db.insert(donation).values([
    gift('d-jabar', 'c-jabar', '2026-10-02T00:00:00Z'),
    gift('d-bali', 'c-bali', '2026-10-03T00:00:00Z'),
    gift('d-beta', 'c-jabar', '2026-10-04T00:00:00Z'),
    // Zakat around the WIB month of November (2026-10-31T17:00Z to 2026-11-30T17:00Z).
    gift('z-before', 'c-zakat', '2026-10-31T16:59:59.999Z', { amount: 1_000, donorId: 'u-sari' }),
    gift('z-first', 'c-zakat', '2026-10-31T17:00:00.000Z', { amount: 2_000, donorId: 'u-sari' }),
    gift('z-paid-in', 'c-zakat', '2026-10-30T00:00:00Z', { amount: 4_000, guestName: 'Tamu' }),
    gift('z-paid-out', 'c-zakat', '2026-11-29T00:00:00Z', { amount: 8_000 }),
    gift('z-last', 'c-zakat', '2026-11-30T16:59:59.999Z', { amount: 16_000, isAnonymous: true, donorId: 'u-sari' }),
    gift('z-after', 'c-zakat', '2026-11-30T17:00:00.000Z', { amount: 32_000 }),
    gift('z-gone', 'c-zakat', '2026-11-10T00:00:00Z', { amount: 64_000, guestName: 'Hilang', anonymisedAt: at('2026-11-20T00:00:00Z') }),
    gift('z-pending', 'c-zakat', '2026-11-11T00:00:00Z', { amount: 128_000, paymentStatus: 'pending' }),
    gift('z-beta', 'c-zakat', '2026-11-12T00:00:00Z', { amount: 256_000 }),
    gift('z-other', 'c-zakat-other', '2026-11-13T00:00:00Z', { amount: 512_000 }),
    gift('z-not', 'c-bali', '2026-11-14T00:00:00Z', { amount: 1_024_000 }),
  ]);
  const paid = (id: string, donationId: string, paidAt: string | null, over: Partial<typeof payment.$inferInsert> = {}) => ({
    id, donationId, amount: 100_000, provider: 'p', method: 'qris', providerRef: id, status: 'PAID' as const,
    paidAt: paidAt ? at(paidAt) : null, createdAt: at('2026-10-01T00:00:00Z'), ...over,
  });
  await db.insert(payment).values([
    paid('pay-jabar', 'd-jabar', '2026-10-02T00:00:00Z'),
    paid('pay-bali', 'd-bali', '2026-10-03T00:00:00Z', { status: 'REFUNDED' }),
    paid('pay-beta', 'd-beta', '2026-10-04T00:00:00Z', { sandbox: true }),
    paid('pay-z-before', 'z-before', '2026-10-31T16:59:59.999Z'),
    // Two Payments on one Donation: the newest one is the one shown.
    paid('pay-z-first-old', 'z-first', null, { status: 'EXPIRED', sandbox: true, createdAt: at('2026-10-31T17:00:00Z') }),
    paid('pay-z-first', 'z-first', '2026-10-31T17:00:00Z', { createdAt: at('2026-10-31T18:00:00Z') }),
    paid('pay-z-paid-in', 'z-paid-in', '2026-11-02T00:00:00Z'),
    paid('pay-z-paid-out', 'z-paid-out', '2026-12-02T00:00:00Z'),
    paid('pay-z-last', 'z-last', '2026-11-30T16:59:59.999Z'),
    paid('pay-z-after', 'z-after', '2026-11-30T17:00:00Z'),
    paid('pay-z-pending', 'z-pending', null, { status: 'PENDING' }),
    paid('pay-z-beta', 'z-beta', '2026-11-12T00:00:00Z', { sandbox: true }),
    paid('pay-z-other', 'z-other', '2026-11-13T00:00:00Z'),
  ]);
  const back = (id: string, paymentId: string, amount: number, status: 'REQUESTED' | 'APPROVED' | 'PROCESSING' | 'COMPLETED' | 'REJECTED' | 'FAILED') => ({
    id, paymentId, amount, status, reason: 'r', requestedById: 'u-ana',
  });
  await db.insert(refund).values([
    back('r-req', 'pay-jabar', 10_000, 'REQUESTED'),
    back('r-done', 'pay-bali', 100_000, 'COMPLETED'),
    back('r-rejected', 'pay-jabar', 5_000, 'REJECTED'),
    back('r-failed', 'pay-jabar', 6_000, 'FAILED'),
    back('r-beta', 'pay-beta', 7_000, 'APPROVED'),
    back('r-z-approved', 'pay-z-first', 100, 'APPROVED'),
    back('r-z-processing', 'pay-z-first', 200, 'PROCESSING'),
    back('r-z-completed', 'pay-z-paid-in', 400, 'COMPLETED'),
    back('r-z-requested', 'pay-z-first', 800, 'REQUESTED'),
    back('r-z-beta', 'pay-z-beta', 1_600, 'APPROVED'),
    back('r-z-other', 'pay-z-other', 3_200, 'APPROVED'),
  ]);

  const out = (id: string, campaignId: string | null, amount: number, status: 'APPROVED' | 'COMPLETED' | 'FAILED', sandbox = false) => ({
    id, campaignId, amount, status, sandbox, bankAccountId: 'bank', description: 'd', requestedById: 'u-ana',
  });
  await db.insert(payout).values([
    out('po-done', 'c-jabar', 30_000, 'COMPLETED'),
    out('po-approved', 'c-bali', 20_000, 'APPROVED'),
    out('po-failed', 'c-jabar', 4_000, 'FAILED'),
    out('po-beta', 'c-jabar', 3_000, 'APPROVED', true),
    out('po-demo', 'c-demo', 2_000, 'COMPLETED'),
    out('po-zero', 'c-zero', 6_000, 'COMPLETED'),
  ]);
  await db.insert(usageReport).values(
    [['po-done', 40], ['po-approved', 7], ['po-failed', 100], ['po-beta', 200], ['po-demo', 400]].map(([payoutId, count]) => ({
      id: `ur-${payoutId}`, payoutId: payoutId as string, beneficiaryCount: count as number, narrative: 'n', lineItems: [], submittedById: 'u-ana',
    })),
  );
  const sector = { sector: 'HEALTH' as const, problem: 'p', beneficiaries: 'b', activities: 'a', budget: 1, timeline: 't' };
  await db.insert(program).values([
    { id: 'p-jabar', slug: 'p-jabar', title: 'A', location: 'Jawa Barat', reportedAmount: 900, reportedAsOf: at('2026-09-30T00:00:00Z'), ...sector },
    { id: 'p-bali', slug: 'p-bali', title: 'B', location: 'Bali', reportedAmount: 90, ...sector },
    { id: 'p-broken', slug: 'p-broken', title: 'C', location: 'Papua', reportedAmount: 9, ...sector },
  ]);
  await db.insert(zakatDistribution).values(
    [
      ['zd-1', 'org-z', 500, '2026-11-01', '2026-11-05'],
      ['zd-2', 'org-z', 700, '2026-11-03', '2026-11-03'],
      ['zd-3', 'org-z', 900, '2026-11-01', '2026-11-06'],
      // Same day as zd-1 and zd-3, inserted last but recorded first: neither
      // insertion order nor its reverse is the expected one.
      ['zd-4', 'org-z', 300, '2026-11-01', '2026-11-04'],
      ['zd-x', 'org-other', 1_100, '2026-11-02', '2026-11-02'],
    ].map(([id, organisationId, amount, distributedAt, recordedAt]) => ({
      id: id as string, organisationId: organisationId as string, amount: amount as number,
      asnaf: 'FAKIR' as const, recipientSummary: 's', note: id === 'zd-2' ? 'n' : null, recordedById: 'u-ana',
      distributedAt: at(`${distributedAt}T00:00:00Z`), recordedAt: at(`${recordedAt}T00:00:00Z`),
    })),
  );

  await db.insert(ledgerEntry).values(ledgerRows());
  await client.end();
}

/** The journals, built by the real leg builders, then dated and stamped by their transaction. */
function ledgerRows(): Array<typeof ledgerEntry.$inferInsert> {
  const ledger = ledgerFixture();
  const when: Array<{ count: number; at: string; sandbox: boolean; transactionId?: string }> = [];
  const post = (createdAt: string, journal: () => void, options: { sandbox?: boolean; transactionId?: string } = {}) => {
    journal();
    when.push({ count: ledger.rows.length, at: createdAt, sandbox: options.sandbox ?? false, transactionId: options.transactionId });
  };
  const fees = { providerFee: 3_000, platformFee: 5_000 };
  const raw = (legs: LedgerLeg[], refs = {}) => () => ledger.raw(legs, refs);

  // WIB months turn at 17:00Z on the last day.
  post('2026-09-30T16:59:59.999Z', () => ledger.settle({ paymentId: 'pay-jabar', campaignId: 'c-jabar', gross: 200_000, ...fees }));
  post('2026-09-30T17:00:00.000Z', () => ledger.settle({ paymentId: 'pay-bali', campaignId: 'c-bali', gross: 100_000, ...fees }));
  post('2026-10-05T00:00:00Z', () => ledger.settle({ paymentId: 'pay-z-first', campaignId: 'c-zakat', gross: 50_000, ...fees }));
  post('2026-10-05T00:00:00Z', () => ledger.settle({ paymentId: 'pay-beta', campaignId: 'c-jabar', gross: 70_000, ...fees }), { sandbox: true });
  // A beta Payment's legs that carry no sandbox stamp are still left out.
  post('2026-08-05T00:00:00Z', () => ledger.settle({ paymentId: 'pay-beta', campaignId: 'c-jabar', gross: 9_000, ...fees }));
  post('2026-10-05T00:00:00Z', () => ledger.release({ paymentId: 'pay-beta', campaignId: 'c-jabar', amount: 62_000 }));
  post('2026-10-05T00:00:00Z', () => ledger.settle({ paymentId: 'pay-demo', campaignId: 'c-demo', gross: 80_000, ...fees }));
  post('2026-10-06T00:00:00Z', () => ledger.release({ paymentId: 'pay-jabar', campaignId: 'c-jabar', amount: 150_000 }));
  post('2026-10-07T00:00:00Z', () => ledger.refundRequest({ refundId: 'r-req', campaignId: 'c-jabar', amount: 10_000, source: 'CAMPAIGN_BALANCE', platformFeePortion: 250, providerFeePortion: 150 }));
  post('2026-10-08T00:00:00Z', () => ledger.refundRequest({ refundId: 'r-done', campaignId: 'c-bali', amount: 100_000, source: 'ESCROW_HOLD', platformFeePortion: 5_000, providerFeePortion: 3_000 }));
  post('2026-10-09T00:00:00Z', () => ledger.refundApproval({ refundId: 'r-done', campaignId: 'c-bali', amount: 100_000, source: 'ESCROW_HOLD', shortfall: 2_000 }));
  post('2026-10-31T16:59:59.999Z', () => ledger.refundPayment({ refundId: 'r-done', amount: 100_000 }), { transactionId: 'refund-completed-r-done' });
  post('2026-10-10T00:00:00Z', () => ledger.refundRequest({ refundId: 'r-failed', campaignId: 'c-jabar', amount: 6_000, source: 'CAMPAIGN_BALANCE', platformFeePortion: 150, providerFeePortion: 90 }));
  post('2026-10-11T00:00:00Z', () => ledger.refundApproval({ refundId: 'r-failed', campaignId: 'c-jabar', amount: 6_000, source: 'CAMPAIGN_BALANCE', shortfall: 0 }));
  post('2026-11-02T00:00:00Z', () => ledger.refundReversal({ refundId: 'r-failed' }), { transactionId: 'refund-failed-r-failed' });
  post('2026-11-03T00:00:00Z', () => ledger.payoutInstruction({ payoutId: 'po-done', campaignId: 'c-jabar', amount: 30_000 }));
  post('2026-11-04T00:00:00Z', () => ledger.payoutInstruction({ payoutId: 'po-approved', campaignId: 'c-bali', amount: 20_000 }));
  post('2026-11-04T00:00:00Z', raw(payoutCompletedLegs({ amount: 30_000 }), { payoutId: 'po-done' }));
  post('2026-11-05T00:00:00Z', () => ledger.payoutInstruction({ payoutId: 'po-failed', campaignId: 'c-jabar', amount: 4_000 }));
  post('2026-11-06T00:00:00Z', raw([
    { account: 'PAYOUT_CLEARING', direction: 'DEBIT', amount: 4_000 },
    { account: 'CAMPAIGN_BALANCE', direction: 'CREDIT', amount: 4_000, campaignId: 'c-jabar' },
  ], { payoutId: 'po-failed' }));
  post('2026-11-07T00:00:00Z', () => ledger.payoutInstruction({ payoutId: 'po-beta', campaignId: 'c-jabar', amount: 3_000 }), { sandbox: true });
  post('2026-11-07T00:00:00Z', () => ledger.payoutInstruction({ payoutId: 'po-demo', campaignId: 'c-demo', amount: 2_000 }));
  post('2026-11-08T00:00:00Z', () => ledger.manualContribution({ manualContributionId: 'mc-jabar', campaignId: 'c-jabar', amount: 25_000 }));
  post('2026-11-08T00:00:00Z', () => ledger.manualContribution({ manualContributionId: 'mc-reversed', campaignId: 'c-bali', amount: 11_000 }));
  post('2026-11-09T00:00:00Z', () => ledger.manualContributionReversal({ manualContributionId: 'mc-reversed', campaignId: 'c-bali', amount: 11_000 }));
  post('2026-11-10T00:00:00Z', () => ledger.programContribution({ manualContributionId: 'mc-p1', programId: 'p-jabar', amount: 45_000 }));
  post('2026-11-10T00:00:00Z', () => ledger.programContribution({ manualContributionId: 'mc-p2', programId: 'p-bali', amount: 15_000 }));
  post('2026-11-11T00:00:00Z', () => ledger.programContributionReversal({ manualContributionId: 'mc-p2', programId: 'p-bali', amount: 5_000 }));
  post('2026-11-10T00:00:00Z', () => ledger.programContribution({ manualContributionId: 'mc-beta', programId: 'p-jabar', amount: 99_000 }), { sandbox: true });
  post('2026-11-12T00:00:00Z', raw([
    { account: 'PROGRAM_BALANCE', direction: 'CREDIT', amount: 500, programId: 'p-broken' } as unknown as LedgerLeg,
    { account: 'MANUAL_INTAKE_CLEARING', direction: 'DEBIT', amount: 500 },
  ]));
  post('2026-11-13T00:00:00Z', raw(campaignTransferLegs({ sourceCampaignId: 'c-bali', targetCampaignId: 'c-zakat', amount: 12_000 })));
  post('2026-11-14T00:00:00Z', () => ledger.providerSweep({ providerWithdrawalId: 'wd-1', amount: 40_000 }));
  // Balances of the finished Campaigns, one of them beta money only.
  for (const [index, id] of ['c-expired', 'c-completed', 'c-recent', 'c-boundary', 'c-suspended', 'c-zero', 'c-sandbox'].entries()) {
    post('2026-11-15T00:00:00Z', () => ledger.manualContribution({ manualContributionId: `mc-${id}`, campaignId: id, amount: 1_000 * (index + 1) }), { sandbox: id === 'c-sandbox' });
  }
  // Old enough and rich enough to be dormant, but a Demo Campaign.
  post('2026-08-01T00:00:00Z', () => ledger.manualContribution({ manualContributionId: 'mc-demo', campaignId: 'c-demo', amount: 9_000 }));
  post('2026-11-16T00:00:00Z', () => ledger.payoutInstruction({ payoutId: 'po-zero', campaignId: 'c-zero', amount: 6_000 }));
  // A beta Refund's legs that carry no sandbox stamp are still left out.
  post('2026-08-05T00:00:00Z', () => ledger.refundRequest({ refundId: 'r-beta', campaignId: 'c-jabar', amount: 7_000, source: 'CAMPAIGN_BALANCE', platformFeePortion: 175, providerFeePortion: 105 }));
  // Sandbox-stamped legs naming a counted Payment, Refund and Payout.
  post('2026-08-06T00:00:00Z', () => ledger.settle({ paymentId: 'pay-jabar', campaignId: 'c-jabar', gross: 33_000, ...fees }), { sandbox: true });
  post('2026-08-06T00:00:00Z', () => ledger.refundRequest({ refundId: 'r-done', campaignId: 'c-bali', amount: 34_000, source: 'ESCROW_HOLD', platformFeePortion: 850, providerFeePortion: 510 }), { sandbox: true });
  post('2026-08-06T00:00:00Z', () => ledger.refundApproval({ refundId: 'r-done', campaignId: 'c-bali', amount: 34_000, source: 'ESCROW_HOLD', shortfall: 1_300 }), { sandbox: true });
  post('2026-08-06T00:00:00Z', () => ledger.payoutInstruction({ payoutId: 'po-done', campaignId: 'c-jabar', amount: 35_000 }), { sandbox: true });
  post('2026-12-31T17:00:00.000Z', () => ledger.settle({ paymentId: 'pay-jabar', campaignId: 'c-jabar', gross: 16_000, ...fees }));

  let start = 0;
  return when.flatMap((journal, index) => {
    const rows = ledger.rows.slice(start, journal.count);
    start = journal.count;
    return rows.map((leg, legIndex) => ({
      ...(leg as unknown as typeof ledgerEntry.$inferInsert),
      transactionId: journal.transactionId ?? `tx-${index}`,
      legIndex,
      sandbox: journal.sandbox,
      createdAt: at(journal.at),
    }));
  });
}
