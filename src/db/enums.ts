/**
 * The values of every database enum, as a const object and a union type under
 * the database's own name. src/db/schema.ts builds its pgEnums from these, so
 * the order here is the order in Postgres (schema-parity.test.ts proves it).
 * No imports: client components, the proxy and edge code use this module, and
 * the schema must not follow it into the browser bundle.
 */

/**
 * The four money-and-volume limits the platform watches itself against
 * (PRD §"Anti penyalahgunaan"; CONTEXT.md, Verifikasi Tambahan, Penanda
 * Audit, Penanda Donasi; prd-compliance 38).
 *
 * A separate table from DuplicateSimilarityThreshold on purpose, though the
 * pattern is the same one: both are Admin settings an append-only history
 * answers, but that threshold is a trigram score compared between two
 * Campaigns at review time, and these are rupiah amounts and a Campaign
 * count compared against money that has actually arrived. One place per
 * question, never one place per Admin who typed a number.
 */
export const AbuseThresholdKind = {
  /** Cumulative Gross on one Campaign above which a Verifier reviews it again. */
  CAMPAIGN_REVIEW_GROSS: 'CAMPAIGN_REVIEW_GROSS',
  /** Cumulative Gross on one Campaign above which the Campaign carries an audit marker. */
  CAMPAIGN_AUDIT_GROSS: 'CAMPAIGN_AUDIT_GROSS',
  /** One Donation above which an Admin is pointed at it. Never blocks it. */
  DONATION_REVIEW_AMOUNT: 'DONATION_REVIEW_AMOUNT',
  /** How many Active Campaigns one Fundraiser may run before their first Usage Report. */
  ACTIVE_CAMPAIGNS_PER_FUNDRAISER: 'ACTIVE_CAMPAIGNS_PER_FUNDRAISER',
} as const;
export type AbuseThresholdKind = (typeof AbuseThresholdKind)[keyof typeof AbuseThresholdKind];

export const Assignment = { VERIFIER: 'VERIFIER', ADMIN: 'ADMIN' } as const;
export type Assignment = (typeof Assignment)[keyof typeof Assignment];

export const AssignmentAuditAction = {
  GRANTED: 'GRANTED',
  REVOKED: 'REVOKED',
  /**
   * An ADMIN grant proposed by one Admin, waiting on a different Admin to
   * confirm (ticket 07/20). Recorded so the audit trail shows that a second
   * person was asked, not only the finished grant.
   */
  PROPOSED: 'PROPOSED',
} as const;
export type AssignmentAuditAction = (typeof AssignmentAuditAction)[keyof typeof AssignmentAuditAction];

/**
 * REVOKED clears BankAccount.verifiedAt; REINSTATED sets it again. A
 * separate action from Suspension (ticket 11's answer): clearing a Bank
 * Account's eligibility is not a judgement about a Campaign, and this row
 * carries no CampaignStatusChangeAction.
 */
export const BankAccountRevocationAction = { REVOKED: 'REVOKED', REINSTATED: 'REINSTATED' } as const;
export type BankAccountRevocationAction = (typeof BankAccountRevocationAction)[keyof typeof BankAccountRevocationAction];

export const CampaignFeatureKind = {
  /** "Pilihan Kami" on the home page. */
  PILIHAN: 'PILIHAN',
  /** "Unggulan kategori": featured within the Campaign's own category. */
  UNGGULAN_KATEGORI: 'UNGGULAN_KATEGORI',
} as const;
export type CampaignFeatureKind = (typeof CampaignFeatureKind)[keyof typeof CampaignFeatureKind];

export const CampaignStatus = {
  DRAFT: 'DRAFT',
  SUBMITTED: 'SUBMITTED',
  REJECTED: 'REJECTED',
  ACTIVE: 'ACTIVE',
  SUSPENDED: 'SUSPENDED',
  CANCELLED: 'CANCELLED',
  COMPLETED: 'COMPLETED',
  EXPIRED: 'EXPIRED',
} as const;
export type CampaignStatus = (typeof CampaignStatus)[keyof typeof CampaignStatus];

export const CampaignStatusChangeAction = {
  SUBMISSION_APPROVED: 'SUBMISSION_APPROVED',
  SUBMISSION_REJECTED: 'SUBMISSION_REJECTED',
  COMPLETED: 'COMPLETED',
  SUSPENDED: 'SUSPENDED',
  SUSPENSION_LIFTED: 'SUSPENSION_LIFTED',
  CANCELLED: 'CANCELLED',
  EXPIRED: 'EXPIRED',
  URGENT_SET: 'URGENT_SET',
  URGENT_CLEARED: 'URGENT_CLEARED',
  SUBMITTED: 'SUBMITTED',
  SUBMISSION_WITHDRAWN: 'SUBMISSION_WITHDRAWN',
  /**
   * An Admin or Verifier named the Collecting Entity of an Active Campaign
   * that had none (prd-compliance 10). Not a status change.
   */
  COLLECTING_ENTITY_ASSIGNED: 'COLLECTING_ENTITY_ASSIGNED',
} as const;
export type CampaignStatusChangeAction = (typeof CampaignStatusChangeAction)[keyof typeof CampaignStatusChangeAction];

export const CampaignTransferStatus = {
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
} as const;
export type CampaignTransferStatus = (typeof CampaignTransferStatus)[keyof typeof CampaignTransferStatus];

/**
 * PENDING until an Admin decides. SUPERSEDED: the Campaign left Active
 * before a decision, so the request lapsed and must be made again.
 */
export const CancellationRequestStatus = {
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  SUPERSEDED: 'SUPERSEDED',
} as const;
export type CancellationRequestStatus = (typeof CancellationRequestStatus)[keyof typeof CancellationRequestStatus];

/**
 * The documents a Verifier checks on every submission (PRD §7.1), edited by
 * an Admin from the panel. Seeded with the "Semua" row by migration; each
 * submission snapshots the active items. Items are deactivated, never
 * deleted. `kind` scopes an item to one Kind (PRD §7.1, ticket 12); null is
 * the "Semua" row, snapshotted for every Kind.
 * Who a checklist item is asked of (the Fundraiser behind the Campaign): a
 * person running it themselves, or an organisation's linked account. Null on
 * the item is both.
 */
export const ChecklistApplicant = { INDIVIDUAL: 'INDIVIDUAL', ORGANISATION: 'ORGANISATION' } as const;
export type ChecklistApplicant = (typeof ChecklistApplicant)[keyof typeof ChecklistApplicant];

export const ConsentDocument = { TERMS: 'TERMS', PRIVACY: 'PRIVACY' } as const;
export type ConsentDocument = (typeof ConsentDocument)[keyof typeof ConsentDocument];

export const EscrowHoldScope = { DEFAULT: 'DEFAULT', CATEGORY: 'CATEGORY' } as const;
export type EscrowHoldScope = (typeof EscrowHoldScope)[keyof typeof EscrowHoldScope];

export const FailedNotificationStatus = {
  /** Waiting for the next attempt at `nextAttemptAt`. */
  PENDING: 'PENDING',
  /** The provider accepted it on a retry. */
  SENT: 'SENT',
  /** Out of attempts. Only an Admin's resend tries it again. */
  DEAD: 'DEAD',
} as const;
export type FailedNotificationStatus = (typeof FailedNotificationStatus)[keyof typeof FailedNotificationStatus];

/** How a Flag ended: the Campaign was suspended, or an Admin dismissed it. */
export const FlagResolution = { SUSPENDED: 'SUSPENDED', DISMISSED: 'DISMISSED' } as const;
export type FlagResolution = (typeof FlagResolution)[keyof typeof FlagResolution];

export const GrantRequestOutcome = {
  PENDING: 'PENDING',
  CONFIRMED: 'CONFIRMED',
  WITHDRAWN: 'WITHDRAWN',
} as const;
export type GrantRequestOutcome = (typeof GrantRequestOutcome)[keyof typeof GrantRequestOutcome];

/**
 * Which money rules a Campaign follows (CONTEXT.md, Kind; ADR 0002, 0013).
 * A deadline is mandatory on every Kind except WAKAF. Fixed once the
 * Campaign leaves Draft (src/lib/subject-guard.ts, requireKindEditable).
 */
export const Kind = { DONATION: 'DONATION', ZAKAT: 'ZAKAT', WAKAF: 'WAKAF', HIBAH: 'HIBAH' } as const;
export type Kind = (typeof Kind)[keyof typeof Kind];

export const LedgerAccount = {
  /**
   * Named accounts rather than free strings, so a typo cannot silently create
   * a new account that never balances.
   * settled at the provider, still inside the dispute window
   */
  ESCROW_HOLD: 'ESCROW_HOLD',
  /** owed to a specific campaign, withdrawable now */
  CAMPAIGN_BALANCE: 'CAMPAIGN_BALANCE',
  /** retained by the platform */
  PLATFORM_FEE: 'PLATFORM_FEE',
  /** retained by the payment provider */
  PROVIDER_FEE: 'PROVIDER_FEE',
  /**
   * CONTEXT.md's Provider Balance: the Donors' money sitting at the payment
   * provider under the Merchant Account, debited with the full Gross of
   * every settlement. Debit-normal -- it grows when money arrives and shrinks
   * when money physically leaves the provider. The balance it SHOULD hold is
   * the money still sitting there that the Campaign, the platform and the
   * provider are owed between them, and nothing else (ADR 0011).
   *
   * THREE MOVEMENTS CREDIT IT, and none of them may be skipped when reading
   * what a balance here means:
   *
   *   - a Payout completed by the second Admin (payoutCompletedLegs,
   *     prd-compliance 27, PR #73) -- the money went to the Fundraiser;
   *   - a Refund actually paid to the Donor (refundPaidLegs, prd-compliance
   *     28c, PR #83) -- BUILT BUT NOT YET POSTED: it has no production caller,
   *     because the COMPLETED transition that would call it is ticket 32, so
   *     nothing reaches this account that way today;
   *   - a withdrawal to the Collection Account
   *     (collectionAccountWithdrawalLegs, prd-compliance 35) -- THIS ONE IS IN
   *     THE CODE, and it does post: the money went to the bank, which is the
   *     third and last path out of the pot.
   *
   * Of those three, only the third names the provider it drew on
   * (LedgerEntry.provider), so a per-provider reading of this account is a
   * FLOOR rather than the whole pot for as long as a Payout can be completed
   * without recording which provider paid it. See
   * src/lib/money/ledger.ts's providerBalances, which reports the unnamed
   * remainder as its own bucket rather than folding it into a named one.
   */
  GATEWAY_CLEARING: 'GATEWAY_CLEARING',
  /** money instructed out, not yet confirmed */
  PAYOUT_CLEARING: 'PAYOUT_CLEARING',
  /**
   * The Donor's own claim once a Refund is approved, and the money the
   * platform owes that Donor until the transfer lands: credited the full
   * Gross at approval, debited when the Donor is actually paid
   * (refundPaidLegs). Every returned fee rides out of here rather than
   * staying behind in the Provider Balance, so nothing a Refund hands back
   * is left claimed as money owed to the platform or the provider.
   */
  REFUND_CLEARING: 'REFUND_CLEARING',
  TRIP_BALANCE: 'TRIP_BALANCE',
  /**
   * Money moved out of ESCROW_HOLD or the withdrawable balance the moment a
   * Refund is created -- no longer visible as available, no longer eligible
   * for a Payout, remaining the Donor's right until the (out-of-scope for
   * this ticket) COMPLETED transition. See CONTEXT.md's "Frozen Balance".
   */
  FROZEN_BALANCE: 'FROZEN_BALANCE',
  /**
   * The platform's absorption of whatever a Refund's source didn't cover --
   * the unrecoverable Provider Fee on every Gross refund (ADR 0007), and,
   * when the subject's pool has gone negative, the uncovered shortfall too.
   * Debit-normal, and an expense rather than a pot: the balance is what the
   * platform has spent carrying Refunds, and it is the account that keeps
   * that difference named instead of silently absorbed.
   */
  REFUND_COST: 'REFUND_COST',
  /**
   * CSR money recorded against a Program (CONTEXT.md, Program Balance;
   * Manual Contribution). Withdrawable by no Payout, ever: a Program is not
   * a Campaign, Payout has no Program column, and nothing in this codebase
   * can set one -- asserted in manual-contribution-isolation.test.ts.
   */
  PROGRAM_BALANCE: 'PROGRAM_BALANCE',
  /**
   * Money that arrived outside the payment gateway -- a bank transfer or cash
   * handed over -- and is not yet attributed to a Campaign or a Program. The
   * other side of a Manual Contribution, and the account the money returns to
   * when that contribution is reversed. Platform-level on purpose: until a
   * contribution names its target, the money belongs to nobody in particular,
   * which is exactly why it cannot be read as any subject's balance.
   */
  MANUAL_INTAKE_CLEARING: 'MANUAL_INTAKE_CLEARING',
  /**
   * CONTEXT.md's Collection Account: the rekening penghimpunan the money is
   * swept to from the Merchant Account, and a DIFFERENT THING from it
   * (ADR 0011).
   *
   * DEBIT-NORMAL, and the sweep is the whole reason: the recorded withdrawal
   * DEBITS this account (collectionAccountWithdrawalLegs,
   * src/lib/money/ledger.ts), so the balance is read debits - credits -- the
   * same convention as the Provider Balance a settlement debits, and the one
   * collectionAccountBalance uses. Read credit-normal it would print 0 for a
   * million rupiah that had just reached a bank. That is the only direction
   * this account is read in, and no sentence here describes a second one.
   *
   * No Payout appears here, and that is the shape of the flow rather than a
   * modelling oversight: a Payout is paid out of the Provider Balance by hand
   * in the provider's dashboard (ADR 0006) and never reaches a bank balance.
   * Which is also why this account's balance is the honest answer to "how much
   * of the Donors' money has reached a bank" (prd-compliance 35).
   *
   * Platform-level, carrying no subject id: the Collection Account is the
   * platform's or the Collecting Entity's bank account, not a Campaign's.
   * Which entity owns the account is recorded on the ProviderWithdrawal row
   * that posted here, not on the entry, because one account can receive from
   * more than one withdrawal and the answer changes per withdrawal.
   */
  COLLECTION_ACCOUNT: 'COLLECTION_ACCOUNT',
} as const;
export type LedgerAccount = (typeof LedgerAccount)[keyof typeof LedgerAccount];

export const LedgerDirection = { DEBIT: 'DEBIT', CREDIT: 'CREDIT' } as const;
export type LedgerDirection = (typeof LedgerDirection)[keyof typeof LedgerDirection];

/**
 * PENDING until a second Admin decides. APPROVED: the money is in the
 * balance. REJECTED: the second Admin declined, and nothing was ever posted
 * -- a decision, not a deletion, so the record and the proof survive.
 * REVERSED: the money has been taken back out by an opposite journal.
 */
export const ManualContributionStatus = {
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  REVERSED: 'REVERSED',
} as const;
export type ManualContributionStatus = (typeof ManualContributionStatus)[keyof typeof ManualContributionStatus];

/**
 * Which of the two Merchant Accounts inside Fund for Indonesia a charge, a
 * ledger movement or a sweep belongs to (ADR 0027, extending ADR 0011).
 * YAYASAN holds donated money (donation, zakat, wakaf/hibah); BADAN_USAHA holds
 * platform/commercial revenue. The list is mirrored in
 * src/lib/payments/merchant.ts (MERCHANT_ENTITIES).
 */
export const MerchantEntity = { YAYASAN: 'YAYASAN', BADAN_USAHA: 'BADAN_USAHA' } as const;
export type MerchantEntity = (typeof MerchantEntity)[keyof typeof MerchantEntity];

/**
 * What a team member of a Partner Organisation may do (ticket E4; CONTEXT.md,
 * Anggota tim). One value on purpose: VIEWER reads the organisation's
 * Campaigns dashboard and nothing else. No value ever carries money access
 * (Payout, Bank Account); those stay with the organisation's primary
 * Fundraiser account (owner decision 2026-10-04).
 */
export const OrganisationMemberRole = { VIEWER: 'VIEWER' } as const;
export type OrganisationMemberRole = (typeof OrganisationMemberRole)[keyof typeof OrganisationMemberRole];

export const PartnerOrganisationAuditAction = {
  REGISTERED: 'REGISTERED',
  UPDATED: 'UPDATED',
  PERMIT_RECORDED: 'PERMIT_RECORDED',
  PERMIT_UPDATED: 'PERMIT_UPDATED',
  KIND_AUTHORISATION_GRANTED: 'KIND_AUTHORISATION_GRANTED',
  KIND_AUTHORISATION_UPDATED: 'KIND_AUTHORISATION_UPDATED',
} as const;
export type PartnerOrganisationAuditAction = (typeof PartnerOrganisationAuditAction)[keyof typeof PartnerOrganisationAuditAction];

/**
 * The budget range a company names on its Inquiry, in rupiah. A choice of
 * range, never a figure: the Program itself takes no money online (ADR 0002).
 */
export const PartnershipBudgetRange = {
  UNDER_50M: 'UNDER_50M',
  FROM_50M_TO_250M: 'FROM_50M_TO_250M',
  FROM_250M_TO_1B: 'FROM_250M_TO_1B',
  OVER_1B: 'OVER_1B',
} as const;
export type PartnershipBudgetRange = (typeof PartnershipBudgetRange)[keyof typeof PartnershipBudgetRange];

/**
 * Where a Partnership Inquiry stands in the CSR pipeline (CONTEXT.md,
 * Partnership Inquiry; pks-pemenuhan/17, PKS Pasal 3.6). Eight stages: Baru,
 * Dihubungi, Proposal, Negosiasi, Disetujui, Berjalan, Selesai, Tidak
 * dilanjutkan. A new Inquiry starts at NEW. The three codes this enum had
 * before map NOT_YET_FOLLOWED_UP -> NEW, IN_PROGRESS -> CONTACTED,
 * DONE -> DONE (migration 20261111170000).
 */
export const PartnershipInquiryStatus = {
  NEW: 'NEW',
  CONTACTED: 'CONTACTED',
  PROPOSAL: 'PROPOSAL',
  NEGOTIATION: 'NEGOTIATION',
  APPROVED: 'APPROVED',
  ONGOING: 'ONGOING',
  DONE: 'DONE',
  DROPPED: 'DROPPED',
} as const;
export type PartnershipInquiryStatus = (typeof PartnershipInquiryStatus)[keyof typeof PartnershipInquiryStatus];

/**
 *
 * Everything below is the money layer. It did not exist: donations carried a
 * free-text `paymentStatus` that an unauthenticated endpoint could set, there
 * was no record of a provider charge, no refunds, no bank accounts, no payout
 * approval, and no ledger. A platform in that state can display totals but
 * cannot answer "where is the money", which is the only question that matters
 * when someone asks.
 *
 * THREE RULES THIS SECTION IS BUILT ON
 *
 * 1. Amounts are Int rupiah, matching Donation.amount and Campaign.targetAmount
 *    already in this schema. IDR has no circulating minor unit, so there is no
 *    cents problem to solve, and Int avoids float entirely. Never introduce a
 *    Float for money here.
 *
 * 2. Status is an enum, never a String. The free-text paymentStatus is what let
 *    "confirmed", "pending" and anything else coexist with no constraint; the
 *    database should refuse an invalid state, not hope callers behave.
 *
 * 3. The ledger is double-entry and append-only. Balances are derived by
 *    summing entries, never stored as a mutable column. Campaign.collectedAmount
 *    stays as a denormalised display figure, but it stops being the source of
 *    truth -- LedgerEntry is.
 */
export const PaymentStatus = {
  /** created at the provider, awaiting the payer */
  PENDING: 'PENDING',
  /** provider confirmed settlement */
  PAID: 'PAID',
  /** payment window closed unpaid */
  EXPIRED: 'EXPIRED',
  /** provider rejected it */
  FAILED: 'FAILED',
  /** fully refunded; partial refunds stay PAID with Refund rows */
  REFUNDED: 'REFUNDED',
} as const;
export type PaymentStatus = (typeof PaymentStatus)[keyof typeof PaymentStatus];

export const PayoutStatus = {
  /**
   * A payout is money leaving the platform, so it gets an explicit approval
   * step that cannot be skipped by a status write.
   * campaigner is filling it in
   */
  DRAFT: 'DRAFT',
  /** awaiting review */
  SUBMITTED: 'SUBMITTED',
  /** reviewed, not yet sent */
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  /** instructed to the bank */
  PROCESSING: 'PROCESSING',
  /** funds confirmed out */
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  /**
   * PKS Pasal 4.5 (pks-pemenuhan/12): an Admin read a DRAFT Payout and sent it
   * back with a reason; the Fundraiser fixes it and resubmits, which puts it
   * back to DRAFT. No money moves either way: approvePayout accepts DRAFT
   * only, so a Payout in this state cannot be approved, and nothing here
   * writes a ledger row.
   */
  REVISION_REQUESTED: 'REVISION_REQUESTED',
} as const;
export type PayoutStatus = (typeof PayoutStatus)[keyof typeof PayoutStatus];

export const PlatformFeeScope = { KIND: 'KIND', CATEGORY: 'CATEGORY', CAMPAIGN: 'CAMPAIGN' } as const;
export type PlatformFeeScope = (typeof PlatformFeeScope)[keyof typeof PlatformFeeScope];

export const ProfileType = { INDIVIDUAL: 'INDIVIDUAL', ORGANISATION: 'ORGANISATION' } as const;
export type ProfileType = (typeof ProfileType)[keyof typeof ProfileType];

/**
 * How often a recurring donation is billed (PKS pasal 4.7; ticket
 * pks-pemenuhan 18). One bill per period, counted from the start date.
 */
export const RecurringDonationPeriod = {
  MONTHLY: 'MONTHLY',
  QUARTERLY: 'QUARTERLY',
  SEMIANNUAL: 'SEMIANNUAL',
  YEARLY: 'YEARLY',
} as const;
export type RecurringDonationPeriod = (typeof RecurringDonationPeriod)[keyof typeof RecurringDonationPeriod];

export const RecurringDonationStatus = { ACTIVE: 'ACTIVE', STOPPED: 'STOPPED' } as const;
export type RecurringDonationStatus = (typeof RecurringDonationStatus)[keyof typeof RecurringDonationStatus];

export const RefundStatus = {
  REQUESTED: 'REQUESTED',
  PROCESSING: 'PROCESSING',
  COMPLETED: 'COMPLETED',
  REJECTED: 'REJECTED',
  AWAITING_DONOR_DETAILS: 'AWAITING_DONOR_DETAILS',
  APPROVED: 'APPROVED',
  FAILED: 'FAILED',
} as const;
export type RefundStatus = (typeof RefundStatus)[keyof typeof RefundStatus];

export const RegistrationStatus = {
  HOLD: 'HOLD',
  CONFIRMED: 'CONFIRMED',
  EXPIRED: 'EXPIRED',
  CANCELLED: 'CANCELLED',
} as const;
export type RegistrationStatus = (typeof RegistrationStatus)[keyof typeof RegistrationStatus];

/**
 * How CSR Programs are grouped for the portfolio (CONTEXT.md, Sector).
 * Fixed in code: there is no Admin panel, table, or API that adds, removes,
 * or renames a value. Deliberately a separate enum from Campaign's Category
 * model -- the two groupings answer different questions (CSR collaboration
 * area vs. donation appeal theme) and must never share a type or a table.
 */
export const Sector = {
  HEALTH: 'HEALTH',
  EDUCATION: 'EDUCATION',
  ENVIRONMENT: 'ENVIRONMENT',
  DISABILITY_INCLUSION: 'DISABILITY_INCLUSION',
} as const;
export type Sector = (typeof Sector)[keyof typeof Sector];

/**
 * The capacity a person acted in (ADR 0005). One person may hold several
 * assignments; the record says which one this change was made under.
 * SYSTEM is a change nobody made by hand: lazy expiry, and Urgent dropping
 * because the Campaign left Active.
 */
export const StatusChangeCapacity = {
  FUNDRAISER: 'FUNDRAISER',
  VERIFIER: 'VERIFIER',
  ADMIN: 'ADMIN',
  SYSTEM: 'SYSTEM',
} as const;
export type StatusChangeCapacity = (typeof StatusChangeCapacity)[keyof typeof StatusChangeCapacity];

export const VerificationChecklistAuditAction = { CREATED: 'CREATED', UPDATED: 'UPDATED' } as const;
export type VerificationChecklistAuditAction = (typeof VerificationChecklistAuditAction)[keyof typeof VerificationChecklistAuditAction];

export const VerificationOutcome = {
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  WITHDRAWN: 'WITHDRAWN',
} as const;
export type VerificationOutcome = (typeof VerificationOutcome)[keyof typeof VerificationOutcome];

/**
 * One submission of a Campaign to a Verifier (CONTEXT.md, Verification
 * Request; FFI-05). Every submit creates a new row, so the history of
 * refusals survives; nothing is ever deleted. At most one is PENDING per
 * Campaign: only a Draft or Rejected Campaign can be submitted, and
 * submitting makes it Submitted, both under the Campaign row lock.
 * What a Verification Request is for. Two of the three are asked for by a
 * Fundraiser and decided by a Verifier; the third is raised by the System
 * because a Campaign's money crossed a threshold (prd-compliance 38).
 */
export const VerificationRequestKind = {
  /**
   * Submitted from a Draft or Rejected Campaign. The only kind that moves
   * the Campaign to Active or back to Rejected.
   */
  SUBMISSION: 'SUBMISSION',
  /**
   * An Active Campaign asking for a new target or deadline; it keeps
   * running on its old values until the request is decided (ticket 12).
   */
  CHANGE: 'CHANGE',
  /**
   * The extra Verifier review a Campaign earns by crossing the cumulative
   * Gross threshold (CONTEXT.md, Verifikasi Tambahan). Raised by the
   * System, so it moves no status either way and the Fundraiser cannot
   * withdraw it: a review the person under review could cancel is not a
   * review.
   */
  AMOUNT_REVIEW: 'AMOUNT_REVIEW',
} as const;
export type VerificationRequestKind = (typeof VerificationRequestKind)[keyof typeof VerificationRequestKind];

export const VolunteerBatchStatus = {
  OPEN: 'OPEN',
  CLOSED: 'CLOSED',
  CANCELLED: 'CANCELLED',
  COMPLETED: 'COMPLETED',
} as const;
export type VolunteerBatchStatus = (typeof VolunteerBatchStatus)[keyof typeof VolunteerBatchStatus];

export const VolunteerTripStatus = {
  DRAFT: 'DRAFT',
  SUBMITTED: 'SUBMITTED',
  REJECTED: 'REJECTED',
  ACTIVE: 'ACTIVE',
  SUSPENDED: 'SUSPENDED',
  CANCELLED: 'CANCELLED',
  COMPLETED: 'COMPLETED',
} as const;
export type VolunteerTripStatus = (typeof VolunteerTripStatus)[keyof typeof VolunteerTripStatus];

/**
 * What a Volunteer Trip status change was: the Fundraiser submitting it for
 * review, a Verifier approving or rejecting that submission, or an Admin
 * suspending the Trip and lifting that Suspension (ticket 38).
 */
export const VolunteerTripStatusChangeAction = {
  SUBMITTED: 'SUBMITTED',
  SUBMISSION_APPROVED: 'SUBMISSION_APPROVED',
  SUBMISSION_REJECTED: 'SUBMISSION_REJECTED',
  SUSPENDED: 'SUSPENDED',
  SUSPENSION_LIFTED: 'SUSPENSION_LIFTED',
} as const;
export type VolunteerTripStatusChangeAction = (typeof VolunteerTripStatusChangeAction)[keyof typeof VolunteerTripStatusChangeAction];

/**
 * The eight asnaf, the groups of people zakat may be given to (QS At-Taubah 60).
 * Used only to classify a Zakat Distribution record.
 */
export const ZakatAsnaf = {
  FAKIR: 'FAKIR',
  MISKIN: 'MISKIN',
  AMIL: 'AMIL',
  MUALAF: 'MUALAF',
  RIQAB: 'RIQAB',
  GHARIM: 'GHARIM',
  FISABILILLAH: 'FISABILILLAH',
  IBNU_SABIL: 'IBNU_SABIL',
} as const;
export type ZakatAsnaf = (typeof ZakatAsnaf)[keyof typeof ZakatAsnaf];
