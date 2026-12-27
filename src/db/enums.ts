/**
 * The values of every database enum, as a const object and a union type under
 * the database's own name. src/db/schema.ts builds its pgEnums from these, so
 * the order here is the order in Postgres (schema-parity.test.ts proves it).
 * No imports: client components, the proxy and edge code use this module, and
 * the schema must not follow it into the browser bundle.
 */

export const AbuseThresholdKind = {
  CAMPAIGN_REVIEW_GROSS: 'CAMPAIGN_REVIEW_GROSS',
  CAMPAIGN_AUDIT_GROSS: 'CAMPAIGN_AUDIT_GROSS',
  DONATION_REVIEW_AMOUNT: 'DONATION_REVIEW_AMOUNT',
  ACTIVE_CAMPAIGNS_PER_FUNDRAISER: 'ACTIVE_CAMPAIGNS_PER_FUNDRAISER',
} as const;
export type AbuseThresholdKind = (typeof AbuseThresholdKind)[keyof typeof AbuseThresholdKind];

export const Assignment = { VERIFIER: 'VERIFIER', ADMIN: 'ADMIN' } as const;
export type Assignment = (typeof Assignment)[keyof typeof Assignment];

export const AssignmentAuditAction = {
  GRANTED: 'GRANTED',
  REVOKED: 'REVOKED',
  PROPOSED: 'PROPOSED',
} as const;
export type AssignmentAuditAction = (typeof AssignmentAuditAction)[keyof typeof AssignmentAuditAction];

export const BankAccountRevocationAction = { REVOKED: 'REVOKED', REINSTATED: 'REINSTATED' } as const;
export type BankAccountRevocationAction = (typeof BankAccountRevocationAction)[keyof typeof BankAccountRevocationAction];

export const CampaignFeatureKind = { PILIHAN: 'PILIHAN', UNGGULAN_KATEGORI: 'UNGGULAN_KATEGORI' } as const;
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
  COLLECTING_ENTITY_ASSIGNED: 'COLLECTING_ENTITY_ASSIGNED',
} as const;
export type CampaignStatusChangeAction = (typeof CampaignStatusChangeAction)[keyof typeof CampaignStatusChangeAction];

export const CampaignTransferStatus = {
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
} as const;
export type CampaignTransferStatus = (typeof CampaignTransferStatus)[keyof typeof CampaignTransferStatus];

export const CancellationRequestStatus = {
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  SUPERSEDED: 'SUPERSEDED',
} as const;
export type CancellationRequestStatus = (typeof CancellationRequestStatus)[keyof typeof CancellationRequestStatus];

export const ChecklistApplicant = { INDIVIDUAL: 'INDIVIDUAL', ORGANISATION: 'ORGANISATION' } as const;
export type ChecklistApplicant = (typeof ChecklistApplicant)[keyof typeof ChecklistApplicant];

export const ConsentDocument = { TERMS: 'TERMS', PRIVACY: 'PRIVACY' } as const;
export type ConsentDocument = (typeof ConsentDocument)[keyof typeof ConsentDocument];

export const EscrowHoldScope = { DEFAULT: 'DEFAULT', CATEGORY: 'CATEGORY' } as const;
export type EscrowHoldScope = (typeof EscrowHoldScope)[keyof typeof EscrowHoldScope];

export const FailedNotificationStatus = { PENDING: 'PENDING', SENT: 'SENT', DEAD: 'DEAD' } as const;
export type FailedNotificationStatus = (typeof FailedNotificationStatus)[keyof typeof FailedNotificationStatus];

export const FlagResolution = { SUSPENDED: 'SUSPENDED', DISMISSED: 'DISMISSED' } as const;
export type FlagResolution = (typeof FlagResolution)[keyof typeof FlagResolution];

export const GrantRequestOutcome = {
  PENDING: 'PENDING',
  CONFIRMED: 'CONFIRMED',
  WITHDRAWN: 'WITHDRAWN',
} as const;
export type GrantRequestOutcome = (typeof GrantRequestOutcome)[keyof typeof GrantRequestOutcome];

export const Kind = { DONATION: 'DONATION', ZAKAT: 'ZAKAT', WAKAF: 'WAKAF', HIBAH: 'HIBAH' } as const;
export type Kind = (typeof Kind)[keyof typeof Kind];

export const LedgerAccount = {
  ESCROW_HOLD: 'ESCROW_HOLD',
  CAMPAIGN_BALANCE: 'CAMPAIGN_BALANCE',
  PLATFORM_FEE: 'PLATFORM_FEE',
  PROVIDER_FEE: 'PROVIDER_FEE',
  GATEWAY_CLEARING: 'GATEWAY_CLEARING',
  PAYOUT_CLEARING: 'PAYOUT_CLEARING',
  REFUND_CLEARING: 'REFUND_CLEARING',
  TRIP_BALANCE: 'TRIP_BALANCE',
  FROZEN_BALANCE: 'FROZEN_BALANCE',
  REFUND_COST: 'REFUND_COST',
  PROGRAM_BALANCE: 'PROGRAM_BALANCE',
  MANUAL_INTAKE_CLEARING: 'MANUAL_INTAKE_CLEARING',
  COLLECTION_ACCOUNT: 'COLLECTION_ACCOUNT',
} as const;
export type LedgerAccount = (typeof LedgerAccount)[keyof typeof LedgerAccount];

export const LedgerDirection = { DEBIT: 'DEBIT', CREDIT: 'CREDIT' } as const;
export type LedgerDirection = (typeof LedgerDirection)[keyof typeof LedgerDirection];

export const ManualContributionStatus = {
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  REVERSED: 'REVERSED',
} as const;
export type ManualContributionStatus = (typeof ManualContributionStatus)[keyof typeof ManualContributionStatus];

export const MerchantEntity = { YAYASAN: 'YAYASAN', BADAN_USAHA: 'BADAN_USAHA' } as const;
export type MerchantEntity = (typeof MerchantEntity)[keyof typeof MerchantEntity];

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

export const PartnershipBudgetRange = {
  UNDER_50M: 'UNDER_50M',
  FROM_50M_TO_250M: 'FROM_50M_TO_250M',
  FROM_250M_TO_1B: 'FROM_250M_TO_1B',
  OVER_1B: 'OVER_1B',
} as const;
export type PartnershipBudgetRange = (typeof PartnershipBudgetRange)[keyof typeof PartnershipBudgetRange];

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

export const PaymentStatus = {
  PENDING: 'PENDING',
  PAID: 'PAID',
  EXPIRED: 'EXPIRED',
  FAILED: 'FAILED',
  REFUNDED: 'REFUNDED',
} as const;
export type PaymentStatus = (typeof PaymentStatus)[keyof typeof PaymentStatus];

export const PayoutStatus = {
  DRAFT: 'DRAFT',
  SUBMITTED: 'SUBMITTED',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  PROCESSING: 'PROCESSING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  REVISION_REQUESTED: 'REVISION_REQUESTED',
} as const;
export type PayoutStatus = (typeof PayoutStatus)[keyof typeof PayoutStatus];

export const PlatformFeeScope = { KIND: 'KIND', CATEGORY: 'CATEGORY', CAMPAIGN: 'CAMPAIGN' } as const;
export type PlatformFeeScope = (typeof PlatformFeeScope)[keyof typeof PlatformFeeScope];

export const ProfileType = { INDIVIDUAL: 'INDIVIDUAL', ORGANISATION: 'ORGANISATION' } as const;
export type ProfileType = (typeof ProfileType)[keyof typeof ProfileType];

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

export const Sector = {
  HEALTH: 'HEALTH',
  EDUCATION: 'EDUCATION',
  ENVIRONMENT: 'ENVIRONMENT',
  DISABILITY_INCLUSION: 'DISABILITY_INCLUSION',
} as const;
export type Sector = (typeof Sector)[keyof typeof Sector];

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

export const VerificationRequestKind = {
  SUBMISSION: 'SUBMISSION',
  CHANGE: 'CHANGE',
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

export const VolunteerTripStatusChangeAction = {
  SUBMITTED: 'SUBMITTED',
  SUBMISSION_APPROVED: 'SUBMISSION_APPROVED',
  SUBMISSION_REJECTED: 'SUBMISSION_REJECTED',
  SUSPENDED: 'SUSPENDED',
  SUSPENSION_LIFTED: 'SUSPENSION_LIFTED',
} as const;
export type VolunteerTripStatusChangeAction = (typeof VolunteerTripStatusChangeAction)[keyof typeof VolunteerTripStatusChangeAction];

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
