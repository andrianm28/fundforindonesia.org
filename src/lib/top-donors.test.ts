import { describe, it, expect } from 'vitest';
import { dbDouble, statements } from '../../tests/support/db-double';
import { TOP_DONORS_LIMIT, topDonorsForCampaign } from './top-donors';

/**
 * "Donatur teratas" (PKS Pasal 3.7b): the largest PAID Donations of a Campaign,
 * an anonymous Donor never named (ADR 0023; the same rule as the Donation list).
 */

type Row = {
  amount: number;
  isAnonymous: boolean;
  guestName: string | null;
  donor: { name: string } | null;
  // Fields the query must never ask for; present so a leak would show.
  message?: string;
  guestEmailCiphertext?: string;
  createdAt?: Date;
  id?: string;
};

function dbReturning(rows: Row[]) {
  statements.select.mockReset().mockResolvedValue(rows);
  return { db: dbDouble as never };
}

describe('topDonorsForCampaign', () => {
  it('lists the donors in the order the database returns them (amount descending), ranked from 1', async () => {
    const { db } = dbReturning([
      { amount: 500_000, isAnonymous: false, guestName: null, donor: { name: 'Siti' } },
      { amount: 200_000, isAnonymous: false, guestName: 'Budi Tamu', donor: null },
    ]);

    expect(await topDonorsForCampaign(db, 'camp-1')).toEqual([
      { rank: 1, donorName: 'Siti', amount: 500_000 },
      { rank: 2, donorName: 'Budi Tamu', amount: 200_000 },
    ]);
  });

  it('never names an anonymous Donor, registered or guest, and carries nothing that identifies one', async () => {
    const { db } = dbReturning([
      {
        amount: 900_000,
        isAnonymous: true,
        guestName: null,
        donor: { name: 'Rahasia Terdaftar' },
        message: 'doa pribadi',
        id: 'don-secret',
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
      { amount: 800_000, isAnonymous: true, guestName: 'Rahasia Tamu', donor: null, guestEmailCiphertext: 'xyz' },
    ]);

    const result = await topDonorsForCampaign(db, 'camp-1');
    const json = JSON.stringify(result);

    expect(result.map((r) => r.donorName)).toEqual(['Anonim', 'Anonim']);
    for (const leak of ['Rahasia', 'doa pribadi', 'don-secret', 'xyz', '2026-01-01']) {
      expect(json).not.toContain(leak);
    }
    expect(Object.keys(result[0]).sort()).toEqual(['amount', 'donorName', 'rank']);
  });

  it('shows Anonim for a Donor with no name at all', async () => {
    const { db } = dbReturning([{ amount: 1, isAnonymous: false, guestName: null, donor: null }]);
    expect((await topDonorsForCampaign(db, 'c'))[0].donorName).toBe('Anonim');
  });

  // Which Donations count (confirmed, a PAID non-sandbox Payment) and their order
  // are proven on a real Postgres: src/app/api/campaigns/campaign-reads.real-db.test.ts.
  it('takes at most TOP_DONORS_LIMIT and selects no contact or message field', async () => {
    const { db } = dbReturning([]);

    await topDonorsForCampaign(db, 'camp-1');

    const [statement] = statements.select.mock.lastCall!;
    expect(statement.table).toBe('Donation');
    expect(statement.limit).toBe(TOP_DONORS_LIMIT);
    expect(Object.keys(statement.fields!).sort()).toEqual(['amount', 'donor', 'guestName', 'isAnonymous']);
    expect(Object.keys(statement.fields!.donor as object)).toEqual(['name']);
  });
});
