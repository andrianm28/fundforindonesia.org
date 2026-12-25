import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

/**
 * A Guest Donor who later registers finds their past gifts waiting, and nobody
 * can claim anyone else's (prd-compliance 23; CONTEXT.md, Guest Donor; ADR
 * 0012). What is protected here: the match is the stored HMAC against the
 * stored HMAC (no address is decrypted), only an account whose address was
 * confirmed by link may claim, and a Donation whose HMAC was cleared
 * (anonymised, PR #172) cannot match, by HMAC and by `anonymisedAt` both.
 */

vi.mock('@/db', async () => ({ db: (await import('../../tests/support/db-double')).dbDouble }));

import { claimGuestDonations } from './guest-donation-claim';
import { donation } from '@/db/schema';
import { whereLookup } from '@/db/contact-writes';
import { rendered, statements, type Statement } from '../../tests/support/db-double';
import { lookupDonationGuestEmail, sealUserEmail } from './contact-fields';

const select = statements.select as unknown as Mock;
const updateDonations = statements.update as unknown as Mock;
let user: unknown;
let found: unknown[];
const findDonations = vi.fn();

const account = (overrides: Record<string, unknown> = {}) => ({
  id: 'user-1',
  ...sealUserEmail('sari@test.com'),
  emailVerifiedAt: new Date('2026-10-02T00:00:00Z'),
  ...overrides,
});

beforeEach(() => {
  vi.resetAllMocks();
  user = undefined;
  found = [];
  updateDonations.mockResolvedValue([]);
  select.mockImplementation(async (statement: Statement) => {
    if (statement.table === 'User') return user ? [user] : [];
    return findDonations(statement);
  });
  findDonations.mockImplementation(async () => found);
});

describe('claimGuestDonations', () => {
  it('an unverified account claims nothing, however the email matches', async () => {
    user = account({ emailVerifiedAt: null });

    const result = await claimGuestDonations('user-1');

    expect(result).toEqual({ verified: false, claimed: 0 });
    expect(findDonations).not.toHaveBeenCalled();
    expect(updateDonations).not.toHaveBeenCalled();
  });

  it('claims nothing for an account that does not exist', async () => {
    user = undefined;

    expect(await claimGuestDonations('ghost')).toEqual({ verified: false, claimed: 0 });
    expect(updateDonations).not.toHaveBeenCalled();
  });

  it('matches guest Donations through the stored HMAC and key id, never a decrypted scan', async () => {
    user = account();
    found = [{ id: 'd1' }, { id: 'd2' }];
    updateDonations.mockResolvedValue([{ id: 'd1' }, { id: 'd2' }]);

    const result = await claimGuestDonations('user-1');

    const lookup = rendered(whereLookup('donation', lookupDonationGuestEmail('sari@test.com')), donation).params;
    const [read] = findDonations.mock.calls[0]!;
    expect(rendered(read.where).sql).toBe(
      '("Donation"."donorId" is null and "Donation"."anonymisedAt" is null and ("Donation"."guestEmailHmac" = $1 and "Donation"."guestEmailHmacKeyId" = $2))',
    );
    expect(rendered(read.where).params).toEqual(lookup);
    // Ids only: no guest name, message or ciphertext is read for the claim.
    expect(Object.keys(read.fields!)).toEqual(['id']);
    // Same four conditions as the read: a row linked, anonymised or re-keyed
    // in between no longer matches.
    const [write] = updateDonations.mock.calls[0]!;
    expect(rendered(write.where).sql).toBe(
      '("Donation"."id" in ($1, $2) and ("Donation"."donorId" is null and "Donation"."anonymisedAt" is null and ("Donation"."guestEmailHmac" = $3 and "Donation"."guestEmailHmacKeyId" = $4)))',
    );
    expect(rendered(write.where).params).toEqual(['d1', 'd2', ...lookup]);
    expect(write.values).toEqual({ donorId: 'user-1' });
    expect(Object.keys(write.fields!)).toEqual(['id']);
    expect(result).toEqual({ verified: true, claimed: 2 });
  });

  it('an account with no readable email matches nothing', async () => {
    user = account({ emailCiphertext: null });

    expect(await claimGuestDonations('user-1')).toEqual({ verified: true, claimed: 0 });
    expect(findDonations).not.toHaveBeenCalled();
    expect(updateDonations).not.toHaveBeenCalled();
  });

  it('writes nothing when there is nothing to claim', async () => {
    user = account();
    found = [];

    expect(await claimGuestDonations('user-1')).toEqual({ verified: true, claimed: 0 });
    expect(updateDonations).not.toHaveBeenCalled();
  });
});
