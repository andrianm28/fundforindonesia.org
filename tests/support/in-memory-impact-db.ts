import {
  collectionAccountWithdrawalLegs,
  escrowReleaseLegs,
  manualContributionReceivedLegs,
  manualContributionReversedLegs,
  paymentSettledLegs,
  payoutInstructedLegs,
  refundApprovedLegs,
  refundPaidLegs,
  refundRequestedLegs,
  reverseEntriesLegs,
  type LedgerLeg,
  type LedgerSubject,
  type ManualContributionSubject,
} from '@/lib/money/ledger';
import { Client } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { campaign, donation, ledgerEntry, payment, payout, program, refund, usageReport } from '@/db/schema';
import type { Database } from '@/db';
import type { RealDrizzleDb } from './real-drizzle-db';

/**
 * The rows an Impact test states, and the Postgres they are read from: the
 * test declares only the columns the breakdown reads, `impactDb` fills the
 * rest and writes them into a throwaway database before each read, so the real
 * reader runs its real statements over exactly these rows.
 *
 * The ledger rows are built with the REAL leg builders (paymentSettledLegs,
 * refundRequestedLegs, ...) rather than hand-written, so a fixture is
 * exactly the shape the money layer posts -- a test cannot accidentally
 * describe a movement the ledger would refuse to write. Expected amounts in
 * the tests are worked literals from the PRD (FFI-14), never recomputed by
 * the code under test.
 */

export type CampaignRow = {
  id: string;
  title?: string;
  isDemo?: boolean;
  location?: string | null;
};

export type PaymentRow = {
  id: string;
  /** Set for a Donation-backed Payment; null for a Trip Fee Payment. */
  campaignId?: string | null;
  status?: string;
  /** The beta stamp (ticket rilis-1-benda/92); false when omitted, as the column defaults. */
  sandbox?: boolean;
};

/** A CSR Program: only the columns the Impact reader touches (csr-08). */
export type ProgramRow = {
  id: string;
  location?: string;
  /** Off-books reported figure; no ledger entry stands behind it. */
  reportedAmount?: number;
};

export type RefundRow = { id: string; paymentId: string; status?: string };

export type PayoutRow = {
  id: string;
  campaignId?: string | null;
  amount: number;
  status: string;
};

export type UsageReportRow = {
  payoutId: string;
  beneficiaryCount: number;
  /** An Admin's "dipertanyakan" marker; the report is still a report. */
  disputedAt?: Date | null;
};

export type LedgerRow = {
  transactionId: string;
  account: string;
  direction: 'DEBIT' | 'CREDIT';
  amount: number;
  campaignId: string | null;
  volunteerTripId: string | null;
  programId: string | null;
  paymentId: string | null;
  refundId: string | null;
  payoutId: string | null;
  manualContributionId: string | null;
  providerWithdrawalId: string | null;
};

export type ImpactDbData = {
  campaigns: CampaignRow[];
  programs: ProgramRow[];
  payments: PaymentRow[];
  refunds: RefundRow[];
  payouts: PayoutRow[];
  usageReports: UsageReportRow[];
  ledgerEntries: LedgerRow[];
};

/**
 * The ledger a test feeds in, built from the real leg builders so every
 * transaction is one the money layer would actually post.
 */
export function ledgerFixture() {
  const rows: LedgerRow[] = [];
  let sequence = 0;

  const post = (
    legs: LedgerLeg[],
    refs: Partial<
      Pick<LedgerRow, 'paymentId' | 'refundId' | 'payoutId' | 'manualContributionId' | 'providerWithdrawalId'>
    >,
  ) => {
    const transactionId = `tx-${++sequence}`;
    for (const leg of legs) {
      rows.push({
        transactionId,
        account: leg.account,
        direction: leg.direction,
        amount: leg.amount,
        campaignId: leg.campaignId ?? null,
        volunteerTripId: leg.volunteerTripId ?? null,
        programId: leg.programId ?? null,
        paymentId: refs.paymentId ?? null,
        refundId: refs.refundId ?? null,
        payoutId: refs.payoutId ?? null,
        manualContributionId: refs.manualContributionId ?? null,
        providerWithdrawalId: refs.providerWithdrawalId ?? null,
      });
    }
  };

  const subject = (campaignId: string): LedgerSubject => ({ type: 'campaign', campaignId });

  // The Manual Contribution builders take the narrower ManualContributionSubject
  // rather than LedgerSubject, so they cannot be handed a trip by accident --
  // the same separation the production code keeps.
  const manualSubject = (campaignId: string): ManualContributionSubject => ({ type: 'campaign', campaignId });

  return {
    rows,
    /** A Donation Settling at the provider (CONTEXT.md, Settlement). */
    settle(opts: {
      paymentId: string;
      campaignId: string;
      gross: number;
      providerFee: number;
      platformFee?: number;
    }) {
      post(
        paymentSettledLegs({
          subject: subject(opts.campaignId),
          grossAmount: opts.gross,
          providerFee: opts.providerFee,
          platformFee: opts.platformFee ?? 0,
        }),
        { paymentId: opts.paymentId },
      );
    },
    /** An Escrow Hold maturing into the withdrawable balance. */
    release(opts: { paymentId: string; campaignId: string; amount: number }) {
      post(escrowReleaseLegs({ subject: subject(opts.campaignId), amount: opts.amount }), {
        paymentId: opts.paymentId,
      });
    },
    /** A Refund freezing the Donor money the moment it is created. */
    refundRequest(opts: {
      refundId: string;
      campaignId: string;
      amount: number;
      source: 'ESCROW_HOLD' | 'CAMPAIGN_BALANCE';
      platformFeePortion: number;
      providerFeePortion: number;
    }) {
      post(
        refundRequestedLegs({
          subject: subject(opts.campaignId),
          amount: opts.amount,
          source: opts.source,
          platformFeePortion: opts.platformFeePortion,
          providerFeePortion: opts.providerFeePortion,
        }),
        { refundId: opts.refundId },
      );
    },
    /** The gross going back to the Donor, plus any shortfall the Campaign cannot cover. */
    refundApproval(opts: {
      refundId: string;
      campaignId: string;
      amount: number;
      source: 'ESCROW_HOLD' | 'CAMPAIGN_BALANCE';
      shortfall: number;
    }) {
      post(
        refundApprovedLegs({
          subject: subject(opts.campaignId),
          amount: opts.amount,
          source: opts.source,
          shortfall: opts.shortfall,
        }),
        { refundId: opts.refundId },
      );
    },
    /**
     * Reject or fail (ticket 49): the exact mirror of every entry this Refund
     * has posted so far, built with the real reverseEntriesLegs.
     */
    refundReversal(opts: { refundId: string }) {
      const posted = rows.filter((r) => r.refundId === opts.refundId);
      post(reverseEntriesLegs(posted as never), { refundId: opts.refundId });
    },
    /** The Refund actually paid to the Donor, which is what drains the Provider Balance. */
    refundPayment(opts: { refundId: string; amount: number }) {
      post(refundPaidLegs({ amount: opts.amount }), { refundId: opts.refundId });
    },
    /** A Payout instructed out of the Campaign Balance. */
    payoutInstruction(opts: { payoutId: string; campaignId: string; amount: number }) {
      post(payoutInstructedLegs({ subject: subject(opts.campaignId), amount: opts.amount }), {
        payoutId: opts.payoutId,
      });
    },
    /** An arbitrary balanced pair, for fixtures the builders above cannot express. */
    raw(
      legs: LedgerLeg[],
      refs: Partial<Pick<LedgerRow, 'paymentId' | 'refundId' | 'payoutId' | 'manualContributionId'>> = {},
    ) {
      post(legs, refs);
    },
    /**
     * A withdrawal from the Provider Balance to the Collection Account
     * (prd-compliance 35), posted with the real leg builder so the fixture is
     * exactly the shape the money layer writes.
     *
     * On the Impact page this movement must change nothing at all, and that is
     * worth a fixture rather than a `raw()` call: both legs are platform-level
     * and carry no Payment, Refund, Payout or Campaign, so none of the six
     * lines has anything to read them from. If a future version of this
     * movement ever acquired one of those, the conservation assertion in
     * impact.ts would start throwing and this fixture is what would show it.
     */
    providerSweep(opts: { providerWithdrawalId: string; amount: number }) {
      post(collectionAccountWithdrawalLegs({ amount: opts.amount }), {
        providerWithdrawalId: opts.providerWithdrawalId,
      });
    },
    /** Money an Admin recorded as arriving outside the gateway, into a Campaign. */
    manualContribution(opts: { manualContributionId: string; campaignId: string; amount: number }) {
      post(
        manualContributionReceivedLegs({
          subject: manualSubject(opts.campaignId),
          amount: opts.amount,
        }),
        { manualContributionId: opts.manualContributionId },
      );
    },
    /** Money an Admin recorded as arriving outside the gateway, into a Program (PROGRAM_BALANCE). */
    programContribution(opts: { manualContributionId: string; programId: string; amount: number }) {
      post(
        manualContributionReceivedLegs({ subject: { type: 'program', programId: opts.programId }, amount: opts.amount }),
        { manualContributionId: opts.manualContributionId },
      );
    },
    /** A Program-targeted Manual Contribution taken back out again. */
    programContributionReversal(opts: { manualContributionId: string; programId: string; amount: number }) {
      post(
        manualContributionReversedLegs({ subject: { type: 'program', programId: opts.programId }, amount: opts.amount }),
        { manualContributionId: opts.manualContributionId },
      );
    },
    /** The same money taken back out again, on a new transaction. */
    manualContributionReversal(opts: { manualContributionId: string; campaignId: string; amount: number }) {
      post(
        manualContributionReversedLegs({
          subject: manualSubject(opts.campaignId),
          amount: opts.amount,
        }),
        { manualContributionId: opts.manualContributionId },
      );
    },
  };
}

export function makeImpactDb(overrides: Partial<ImpactDbData> = {}) {
  const data: ImpactDbData = {
    campaigns: [],
    programs: [],
    payments: [],
    refunds: [],
    payouts: [],
    usageReports: [],
    ledgerEntries: [],
    ...overrides,
  };
  return { data };
}

/**
 * Replaces everything in the database with `data`. Triggers are off for this
 * one connection (session_replication_role), so a fixture needs no parent rows
 * it does not name and the append-only ledger can be emptied.
 */
async function seed(url: string, data: ImpactDbData): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('SET session_replication_role = replica');
    const db = drizzle({ client });
    await db.execute(
      sql`TRUNCATE "Campaign", "Donation", "Payment", "Refund", "Payout", "UsageReport", "Program", "LedgerEntry" CASCADE`,
    );
    const insert = async <T extends Parameters<typeof db.insert>[0]>(table: T, rows: T['$inferInsert'][]) => {
      if (rows.length > 0) await db.insert(table).values(rows);
    };
    await insert(
      campaign,
      data.campaigns.map((c) => ({
        id: c.id, slug: c.id, title: c.title ?? c.id, description: 'd', story: 's', coverImage: '/a.jpg',
        targetAmount: 1, category: 'bencana', creatorId: 'u', isDemo: c.isDemo ?? false, location: c.location ?? null,
      })),
    );
    // A Payment reaches its Campaign through its Donation; one with none is a Trip Fee Payment.
    await insert(
      donation,
      data.payments.flatMap((p) =>
        p.campaignId == null ? [] : [{ id: `donation-of-${p.id}`, campaignId: p.campaignId, amount: 1, paymentMethod: 'qris' }],
      ),
    );
    await insert(
      payment,
      data.payments.map((p) => ({
        id: p.id,
        donationId: p.campaignId == null ? null : `donation-of-${p.id}`,
        registrationId: p.campaignId == null ? `registration-of-${p.id}` : null,
        provider: 'p', method: 'qris', providerRef: p.id, amount: 1, sandbox: p.sandbox ?? false,
      })),
    );
    await insert(
      refund,
      data.refunds.map((r) => ({
        id: r.id, paymentId: r.paymentId, amount: 1, reason: 'r', requestedById: 'u',
        status: r.status as typeof refund.$inferInsert.status,
      })),
    );
    await insert(
      payout,
      data.payouts.map((p) => ({
        id: p.id, campaignId: p.campaignId ?? null, amount: p.amount, bankAccountId: 'b', description: 'd',
        requestedById: 'u', status: p.status as typeof payout.$inferInsert.status,
      })),
    );
    await insert(
      usageReport,
      data.usageReports.map((r) => ({
        id: `report-of-${r.payoutId}`, payoutId: r.payoutId, beneficiaryCount: r.beneficiaryCount,
        narrative: 'n', lineItems: [], submittedById: 'u', disputedAt: r.disputedAt ?? null,
      })),
    );
    await insert(
      program,
      data.programs.map((p) => ({
        id: p.id, slug: p.id, title: p.id, sector: 'HEALTH' as const, problem: 'p', beneficiaries: 'b',
        activities: 'a', budget: 1, timeline: 't', location: p.location ?? '', reportedAmount: p.reportedAmount ?? 0,
      })),
    );
    const legs = new Map<string, number>();
    await insert(
      ledgerEntry,
      data.ledgerEntries.map((row) => {
        const legIndex = legs.get(row.transactionId) ?? 0;
        legs.set(row.transactionId, legIndex + 1);
        return { ...(row as unknown as typeof ledgerEntry.$inferInsert), legIndex };
      }),
    );
  } finally {
    await client.end();
  }
}

/** `db` from @/db for a test: every transaction first writes the rows the test holds at that moment. */
export function impactDb(world: () => RealDrizzleDb, held: () => ImpactDbData) {
  return {
    transaction: async <T>(run: Parameters<Database['transaction']>[0]) => {
      await seed(world().pool.options.connectionString!, held());
      return (await world().db.transaction(run)) as T;
    },
  };
}
