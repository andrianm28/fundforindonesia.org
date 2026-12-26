import { describe, it, expect, vi } from 'vitest';
import {
  InvalidZakatDistributionError,
  ZAKAT_ASNAF,
  recordZakatDistribution,
} from './zakat-distributions';

/**
 * Zakat distribution records (PKS pemenuhan 19, ADR 0028): what is refused
 * before the database is touched. What is recorded, against which remainder,
 * and by one Admin at a time is proven on a real Postgres
 * (src/app/api/admin/zakat/distributions/zakat-distributions.real-db.test.ts);
 * which money counts as received, in money/read-reports.real-db.test.ts.
 */

const ADMIN = { actorId: 'admin-1', now: new Date('2026-11-09T05:00:00.000Z') };

const INPUT = {
  amount: 500_000,
  asnaf: 'FAKIR',
  distributedAt: '2026-11-08',
  recipientSummary: '  25 keluarga di Desa Contoh  ',
  note: 'Paket sembako',
};

describe('recordZakatDistribution', () => {
  it.each([
    ['a zero amount', { amount: 0 }],
    ['a fractional amount', { amount: 1000.5 }],
    ['a negative amount', { amount: -1 }],
    ['an amount that is not a number', { amount: '500000' }],
    ['an asnaf outside the eight', { asnaf: 'LAINNYA' }],
    ['a date that is not a date', { distributedAt: 'kemarin' }],
    ['a date in the future', { distributedAt: '2026-11-11' }],
    ['a blank recipient summary', { recipientSummary: '   ' }],
    ['a recipient summary over 300 characters', { recipientSummary: 'a'.repeat(301) }],
    ['a note over 500 characters', { note: 'a'.repeat(501) }],
  ])('refuses %s and records nothing', async (_why, override) => {
    const db = { transaction: vi.fn() };
    const error = await recordZakatDistribution(db as never, { ...ADMIN, input: { ...INPUT, ...override } }).catch((e) => e);
    expect(error).toBeInstanceOf(InvalidZakatDistributionError);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('knows all eight asnaf', () => {
    expect([...ZAKAT_ASNAF].sort()).toEqual(
      ['AMIL', 'FAKIR', 'FISABILILLAH', 'GHARIM', 'IBNU_SABIL', 'MISKIN', 'MUALAF', 'RIQAB'],
    );
  });
});
