import { getTableColumns } from 'drizzle-orm';
import { describe, it, expect } from 'vitest';
import * as enums from '@/db/enums';
import * as schema from '@/db/schema';
import { columnNames, columns, foreignKeys, reach, relationsOf } from '../../tests/support/schema-facts';

/**
 * Ticket 01's structural invariant: a Program is a CSR catalog item, never a
 * money subject. No Donation, Payment, Refund, or Payout may reach a Program
 * (no foreign key, no relation, no scalar), and the fixed Sector enum lives
 * apart from Campaign's Category table. This test reads src/db/schema.ts
 * and src/db/relations.ts, so a later ticket that wires a Program id into any money model
 * fails here before it can take money online.
 *
 * ONE DELIBERATE EXCEPTION, added by prd-compliance 34. A Program can hold
 * CSR money that crossed the platform's own account, credited to the
 * PROGRAM_BALANCE ledger account (CONTEXT.md, Program Balance; PRD FFI-07c).
 * That is a Manual Contribution -- money an Admin recorded with proof of
 * transfer and a second Admin approved -- and it is not online money:
 *
 *  - PROGRAM_BALANCE is the only account a Program id can appear beside, and
 *    it is a leaf: nothing credits it but a Manual Contribution, and nothing
 *    spends it at all.
 *  - LedgerEntry carries the Program id as a BARE SCALAR with no foreign
 *    key, so no money table holds a relation to Program and Program itself
 *    never has to name a ledger. The referential guarantee comes from
 *    ManualContribution.programId, a real foreign key written in the same
 *    transaction.
 *  - ManualContribution is the one model with a Program foreign key, and it
 *    is not a Donation, Payment, Refund or Payout: it cannot take money
 *    online, cannot be refunded, and cannot be paid out.
 *
 * The exception is a hole of exactly this shape. A later ticket that adds a
 * Program id to any other model, or a second program-scoped account, fails
 * the assertions below rather than quietly widening it.
 */
const reaching = (name: string, pattern: RegExp) => reach(name).filter((n) => pattern.test(n));

describe('Program money isolation (ticket 01)', () => {
  it('defines Sector as exactly the four fixed values', () => {
    const values = ['HEALTH', 'EDUCATION', 'ENVIRONMENT', 'DISABILITY_INCLUSION'];
    expect(Object.values(enums.Sector)).toEqual(values);
    expect(schema.sector.enumValues).toEqual(values);
  });

  it('gives Program a sector field and an off-books reported figure, but no Kind', () => {
    expect(columns('Program').sector.getSQLType()).toBe('Sector');
    expect(columns('Program').reportedAmount.getSQLType()).toBe('integer');
    expect(reaching('Program', /kind/i)).toEqual([]);
  });

  it.each(['Donation', 'Payment', 'Refund', 'Payout'])(
    'lets no %s reach a Program',
    (model) => {
      expect(reaching(model, /program/i)).toEqual([]);
    },
  );

  it('lets LedgerEntry name a Program only as the bare column that scopes PROGRAM_BALANCE', () => {
    // The one column, a plain scalar. A foreign key or relation here would put
    // the word "ledger" on a catalog row.
    expect(columns('LedgerEntry').programId.getSQLType()).toBe('text');
    expect(columns('LedgerEntry').programId.notNull).toBe(false);
    expect(foreignKeys('LedgerEntry').filter((key) => key.target === 'Program')).toEqual([]);
    expect(relationsOf('LedgerEntry').filter((r) => r.target === 'Program')).toEqual([]);
    expect(relationsOf('Program').filter((r) => r.target === 'LedgerEntry')).toEqual([]);
  });

  it('makes PROGRAM_BALANCE the only account a Program can hold money in', () => {
    expect(schema.ledgerAccount.enumValues).toEqual(Object.values(enums.LedgerAccount));
    expect(schema.ledgerAccount.enumValues.filter((value) => value.includes('PROGRAM'))).toEqual(['PROGRAM_BALANCE']);
  });

  it('keeps the ManualContribution relation one-directional: money names a Program, never the reverse', () => {
    // Exactly two tables carry a Program column, and only one of them treats
    // it as a foreign key. ManualContribution is a write; LedgerEntry's is the
    // bare scope column the assertion above pins.
    const models = ['Donation', 'Payment', 'Refund', 'Payout', 'LedgerEntry', 'ManualContribution'];
    expect(models.filter((m) => columnNames(m).includes('programId'))).toEqual(['LedgerEntry', 'ManualContribution']);

    // A real foreign key means the database refuses a contribution against a
    // Program that does not exist. It lives here and nowhere else.
    expect(models.filter((m) => foreignKeys(m).some((key) => key.target === 'Program'))).toEqual(['ManualContribution']);

    // The back-relation is inert: a list, with no other money table named.
    expect(relationsOf('Program')).toContainEqual({ field: 'manualContributions', target: 'ManualContribution' });
  });

  it('lets no Program reach back into money, escrow, or payout code', () => {
    expect(reaching('Program', /donation|payment|payout|ledger|escrow|refund/i)).toEqual([]);
  });

  it('keeps Sector (Program) structurally separate from Category (Campaign)', () => {
    expect(getTableColumns(schema.category).id).toBeDefined();
    expect(reaching('Program', /categor/i)).toEqual([]);
    expect(reaching('Campaign', /sector/i)).toEqual([]);
  });
});

/**
 * The same invariant one step along (ticket 05): a Partnership Inquiry is a
 * conversation about a Program, not an entity that can hold money or be paid.
 * ADR 0002 says the whole of a Campaign's online money lives on the Campaign;
 * an Inquiry is not a Campaign, so it must reach none of it either.
 */
describe('PartnershipInquiry money isolation (ticket 05)', () => {
  it('points at one Program, optionally one Company and one PIC, plus the log of its own follow-up steps', () => {
    // The Program, the optional Company a Tim CSR member filed it for (a name
    // and an email domain, never money) and the optional PIC, an Admin User who
    // owns the follow-up -- a person, never an account that holds money. The
    // follow-up trail and the proposal PDF point AT the Inquiry.
    expect(foreignKeys('PartnershipInquiry').map((key) => key.target).sort()).toEqual(['Company', 'Program', 'User']);
    expect(relationsOf('PartnershipInquiry').map((r) => r.target).sort()).toEqual(
      ['Company', 'Document', 'PartnershipInquiryStatusChange', 'Program', 'User'],
    );
    expect(reaching('Company', /amount|balance|kind|escrow|ledger/i)).toEqual([]);
  });

  it.each(['Donation', 'Payment', 'Refund', 'Payout', 'LedgerEntry'])(
    'is named by no %s',
    (model) => {
      expect(reaching(model, /partnershipinquiry/i)).toEqual([]);
    },
  );

  it('carries no money column and no Kind of its own', () => {
    expect(reaching('PartnershipInquiry', /amount|balance|kind|escrow|ledger/i)).toEqual([]);
  });

  it('starts every Inquiry at Baru, with the eight stages of PKS Pasal 3.6', () => {
    expect(columns('PartnershipInquiry').status.getSQLType()).toBe('PartnershipInquiryStatus');
    expect(columns('PartnershipInquiry').status.default).toBe('NEW');
    expect(schema.partnershipInquiryStatus.enumValues).toEqual([
      'NEW',
      'CONTACTED',
      'PROPOSAL',
      'NEGOTIATION',
      'APPROVED',
      'ONGOING',
      'DONE',
      'DROPPED',
    ]);
  });
});

/**
 * One step along (ticket 06): recording who followed an Inquiry up, and when,
 * reaches no money either. A follow-up status says where the partnership
 * team's conversation stands; it never says a Program may be given to, and
 * nothing may turn a logged follow-up into money moved.
 */
describe('PartnershipInquiryStatusChange money isolation (ticket 06)', () => {
  it('names only the Inquiry it belongs to, the person who moved it and the PICs it moved between', () => {
    // pks-pemenuhan/17: a change may also record the PIC it took the Inquiry from
    // and gave it to -- two more people, still no money.
    expect(foreignKeys('PartnershipInquiryStatusChange').map((key) => `${key.column}>${key.target}`).sort()).toEqual([
      'actedById>User',
      'inquiryId>PartnershipInquiry',
      'picFromId>User',
      'picToId>User',
    ]);
    expect(reaching('PartnershipInquiryStatusChange', /amount|balance|escrow|ledger/i)).toEqual([]);
    // A follow-up records who and when; it decides nothing on its own.
    expect(reaching('PartnershipInquiryStatusChange', /kind|program|capacity|reason/i)).toEqual([]);
  });

  it('never loses a follow-up to a delete of the Inquiry or of the person', () => {
    // The Inquiry and the actor are never deleted out from under the log. The
    // two PIC pointers are only names for display and may be cleared to null
    // when that person is removed; the row itself, with who acted and when, stays.
    expect(
      Object.fromEntries(foreignKeys('PartnershipInquiryStatusChange').map((key) => [key.column, key.onDelete])),
    ).toEqual({ inquiryId: 'restrict', actedById: 'restrict', picFromId: 'set null', picToId: 'set null' });
  });
});
