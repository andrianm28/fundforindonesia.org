import { describe, it, expect, vi } from 'vitest';
import { payment as paymentTable } from '@/db/schema';
import { zakatTransactions, zakatTransactionsCsv, type ZakatTransactionRow } from './zakat-report';

/**
 * The zakat transactions report (PKS pemenuhan 19, ADR 0028): only Donations
 * on zakat Campaigns, so zakat is never mixed into the general donation
 * figures, and every text cell is safe to open in a spreadsheet.
 */

function row(over: Partial<ZakatTransactionRow> = {}): ZakatTransactionRow {
  return {
    donationId: 'don-1',
    paidAt: new Date('2026-11-08T17:30:00.000Z'), // 2026-11-09 00:30 WIB
    amount: 300_000,
    status: 'confirmed',
    paymentMethod: 'qris',
    campaignTitle: 'Zakat melalui Yayasan Contoh',
    recipientName: 'Yayasan Contoh Peduli',
    donorName: 'Sari',
    sandbox: false,
    ...over,
  };
}

const lines = (csv: string) => csv.trimEnd().split('\r\n');

describe('zakatTransactionsCsv', () => {
  it('writes a header, one line per transaction with the WIB date, and a closing total of real confirmed money only', () => {
    const csv = zakatTransactionsCsv([
      row(),
      row({ donationId: 'don-2', amount: 200_000, status: 'pending' }),
      row({ donationId: 'don-3', amount: 100_000, sandbox: true }),
      row({ donationId: 'don-4', amount: 50_000 }),
    ]);
    const out = lines(csv);

    expect(out[0]).toBe('Tanggal (WIB),ID donasi,Nominal,Status,Metode,Campaign zakat,Lembaga penerima,Muzaki,Mode');
    expect(out[1]).toBe('2026-11-09,don-1,300000,confirmed,qris,Zakat melalui Yayasan Contoh,Yayasan Contoh Peduli,Sari,Nyata');
    expect(out[3]).toContain('Uji beta');
    // Pending and beta money is listed but never summed.
    expect(out[5]).toBe('"Total diterima (terkonfirmasi, bukan uji)",,350000,,,,,,');
  });

  it('shows an anonymous muzaki as anonymous, never the name', () => {
    const out = lines(zakatTransactionsCsv([row({ donorName: null })]));
    expect(out[1]).toContain('(anonim)');
    expect(out[1]).not.toContain('Sari');
  });

  it.each(['=HYPERLINK("http://x","klik")', '+1+1', '-2+3', '@SUM(A1)', '\t=1+1', ' =1+1'])(
    'neutralises a text cell that a spreadsheet would run as a formula: %j',
    (hostile) => {
      const csv = zakatTransactionsCsv([row({ campaignTitle: hostile, donorName: hostile, recipientName: hostile })]);
      const line = lines(csv)[1];
      for (const cell of line.split(',')) expect(cell).not.toMatch(/^"?[=+@\-\t]/);
      expect(line).toContain("'");
    },
  );

  it('quotes a cell with a comma, a quote or a line break', () => {
    const line = lines(zakatTransactionsCsv([row({ campaignTitle: 'Zakat, "maal"' })]))[1];
    expect(line).toContain('"Zakat, ""maal"""');
  });

  it('is only a header and a zero total when there is nothing', () => {
    const out = lines(zakatTransactionsCsv([]));
    expect(out).toHaveLength(2);
    expect(out[1]).toBe('"Total diterima (terkonfirmasi, bukan uji)",,0,,,,,,');
  });
});

type Fixture = {
  id: string;
  donor: { name: string } | null;
  campaign: { title: string; collectingEntity: { name: string } | null };
  payments: { sandbox: boolean; paidAt: Date | null }[];
};

/**
 * Answers the report's two statements from one fixture per Donation. Their
 * conditions are proven on Postgres, in money/read-reports.real-db.test.ts.
 */
function reader(fixtures: Fixture[]) {
  const donations = fixtures.map(({ donor, campaign, ...columns }) => ({
    ...columns,
    donorName: donor?.name ?? null,
    campaignTitle: campaign.title,
    recipientName: campaign.collectingEntity?.name ?? null,
  }));
  const payments = fixtures.flatMap((d) => d.payments.map((p) => ({ donationId: d.id, ...p })));
  const joined = { innerJoin: () => joined, leftJoin: () => joined, where: async () => donations };
  const paid = { where: () => ({ orderBy: async () => payments }) };
  return { select: () => ({ from: (table: unknown) => (table === paymentTable ? paid : joined) }) } as never;
}

describe('zakatTransactions', () => {
  it('hides the name of an anonymous muzaki and leaves a missing entity blank, oldest first', async () => {
    const findMany = vi.fn(async () => [
      {
        id: 'don-1',
        amount: 300_000,
        paymentStatus: 'confirmed',
        paymentMethod: 'qris',
        createdAt: new Date('2026-11-08T17:30:00.000Z'),
        isAnonymous: false,
        anonymisedAt: null,
        guestName: null,
        donor: { name: 'Sari' },
        campaign: { title: 'Zakat melalui Yayasan Contoh', collectingEntity: { name: 'Yayasan Contoh Peduli' } },
        payments: [{ sandbox: false, paidAt: new Date('2026-11-08T17:31:00.000Z') }],
      },
      {
        id: 'don-2',
        amount: 100_000,
        paymentStatus: 'confirmed',
        paymentMethod: 'qris',
        createdAt: new Date('2026-11-09T01:00:00.000Z'),
        isAnonymous: true,
        anonymisedAt: null,
        guestName: 'Budi',
        donor: null,
        campaign: { title: 'Zakat melalui Yayasan Contoh', collectingEntity: null },
        payments: [{ sandbox: true, paidAt: null }],
      },
    ]);

    const rows = await zakatTransactions(reader(await findMany()), { from: '2026-11', to: '2026-11' });

    expect(rows).toEqual([
      expect.objectContaining({ donationId: 'don-1', donorName: 'Sari', recipientName: 'Yayasan Contoh Peduli', sandbox: false }),
      // Anonymous on the Campaign page means anonymous here too; a missing entity is blank, not a crash.
      expect.objectContaining({ donationId: 'don-2', donorName: null, recipientName: '', sandbox: true }),
    ]);
  });

  it('keeps a Donation by the date the report shows (when it was paid), not when it was created', async () => {
    const base = {
      amount: 1000,
      paymentStatus: 'confirmed',
      paymentMethod: 'qris',
      isAnonymous: false,
      anonymisedAt: null,
      guestName: null,
      donor: null,
      campaign: { title: 'Z', collectingEntity: null },
    };
    const findMany = vi.fn(async () => [
      // Created in November, paid in December: shown as December, so not in the November report.
      { ...base, id: 'late', createdAt: new Date('2026-11-29T01:00:00.000Z'), payments: [{ sandbox: false, paidAt: new Date('2026-12-02T01:00:00.000Z') }] },
      // Created at the end of October, paid in November: shown as November, so in it.
      { ...base, id: 'early', createdAt: new Date('2026-10-31T16:00:00.000Z'), payments: [{ sandbox: false, paidAt: new Date('2026-11-02T01:00:00.000Z') }] },
      // Never paid: shown by its creation date.
      { ...base, id: 'unpaid', createdAt: new Date('2026-11-01T01:00:00.000Z'), payments: [] },
    ]);

    const rows = await zakatTransactions(reader(await findMany()), { from: '2026-11', to: '2026-11' });

    expect(rows.map((r) => r.donationId)).toEqual(['unpaid', 'early']);
  });

  it('shows the name of neither an anonymised Donor nor a Guest Donor who asked to stay anonymous', async () => {
    const base = {
      id: 'd',
      amount: 1000,
      paymentStatus: 'confirmed',
      paymentMethod: 'qris',
      createdAt: new Date('2026-11-09T01:00:00.000Z'),
      isAnonymous: false,
      donor: null,
      campaign: { title: 'Z', collectingEntity: null },
      payments: [],
    };
    const findMany = vi.fn(async () => [
      { ...base, anonymisedAt: new Date(), guestName: null },
      { ...base, guestName: 'Tamu', anonymisedAt: null },
    ]);
    const rows = await zakatTransactions(reader(await findMany()), { from: '2026-11', to: '2026-11' });
    expect(rows.map((r) => r.donorName)).toEqual([null, 'Tamu']);
  });
});
