import type { CampaignStatus, Kind, VerificationRequestKind } from '@/generated/prisma/client';
import { sealBankAccountNumber, sealUserEmail } from '@/lib/contact-fields';
import { drizzleOver } from './in-memory-campaign-drizzle';

/**
 * In-memory stand-in for the database the Campaign lifecycle module
 * (src/lib/campaign-lifecycle.ts) touches: the rows, a PrismaClient over them
 * and a Drizzle one (./in-memory-campaign-drizzle.ts), in the style of
 * the Payout service tests: the real module runs against it, and tests
 * assert on the rows it leaves behind rather than on which methods were
 * called.
 *
 * `$transaction` is real enough to matter: the callback runs against a
 * copy of the data, which is committed only if the callback resolves. A
 * throw discards every write the callback made, so "this write survives a
 * refused command" is observable, not assumed.
 *
 * Lives outside src/ so the static guards that scan src/ for Campaign
 * writers and the legacy `status` column never mistake it for application
 * code. Later lifecycle tickets extend it with the models they add.
 */

export type CampaignRow = {
  id: string;
  slug: string;
  title: string;
  creatorId: string;
  lifecycleStatus: CampaignStatus;
  isUrgent: boolean;
  /** A Demo Campaign's data is fixture data (CONTEXT.md, Demo Campaign). `false` as the column defaults. */
  isDemo?: boolean;
  deadline: Date | null;
  /** Optional so the lifecycle tests need not name it; the list readers filter on it. */
  category?: string;
  kind: Kind;
  targetAmount: number;
  /** The Partner Organisation it collects under; `partner-1` unless a test says otherwise. */
  collectingEntityId: string | null;
  /** True once a Verifier rejected it for good (PKS pasal 3.4); `false` as the column defaults. */
  rejectionFinal?: boolean;
};

export type PartnerOrganisationRow = {
  id: string;
  name: string;
  fundraiserId: string;
  acceptsIndividualCampaigns: boolean;
  registeredById: string;
  registeredAt: Date;
  address?: string | null;
  responsiblePersonName?: string | null;
  responsiblePersonTitle?: string | null;
  responsiblePersonPhoneCiphertext?: string | null;
  responsiblePersonPhoneKeyId?: string | null;
};

export type FundraisingPermitRow = {
  id: string;
  partnerOrganisationId: string;
  number: string;
  issuer: string;
  kinds: Kind[];
  validFrom: Date;
  validTo: Date;
  recordedById: string;
  recordedAt: Date;
};

export type KindAuthorisationRow = {
  id: string;
  partnerOrganisationId: string;
  kind: Kind;
  documentReference: string;
  validFrom: Date;
  validTo: Date;
  grantedById: string;
  grantedAt: Date;
};

export type PartnerOrganisationAuditRow = {
  id: string;
  partnerOrganisationId: string;
  permitId: string | null;
  kindAuthorisationId: string | null;
  action:
    | 'REGISTERED'
    | 'UPDATED'
    | 'PERMIT_RECORDED'
    | 'PERMIT_UPDATED'
    | 'KIND_AUTHORISATION_GRANTED'
    | 'KIND_AUTHORISATION_UPDATED';
  before: unknown;
  after: unknown;
  actedById: string;
  actedAt: Date;
};


/**
 * The slice of a User the lifecycle reads: who a Fundraiser is, to write to
 * them. The address is a ciphertext and a key id (ADR 0012) rather than the
 * plaintext the row used to carry, so a double that offers one cannot pretend a
 * reader still sees it.
 */
export type UserRow = {
  id: string;
  emailCiphertext: string;
  emailKeyId: string;
  name: string;
};

export function userRow(overrides: Partial<UserRow> = {}): UserRow {
  return {
    id: 'creator-1',
    name: 'Siti Fundraiser',
    ...sealUserEmail('creator-1@example.test'),
    ...overrides,
  };
}

export type StatusChangeRow = {
  id: string;
  campaignId: string;
  action: string;
  fromStatus: CampaignStatus | null;
  toStatus: CampaignStatus | null;
  actorId: string | null;
  capacity: string;
  reason: string | null;
  /** On a final SUBMISSION_REJECTED only (PKS pasal 3.4); absent means `false`, as the column defaults. */
  final?: boolean;
  createdAt: Date;
};

export type NotificationRow = {
  id: string;
  type: string;
  title: string;
  message: string;
  userId: string;
  link: string | null;
};

export type CampaignUpdateRow = {
  id: string;
  campaignId: string;
};

export type CancellationRequestRow = {
  id: string;
  campaignId: string;
  requestedById: string;
  reason: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUPERSEDED';
  decidedById: string | null;
  decisionReason: string | null;
  createdAt: Date;
  decidedAt: Date | null;
};

export type CampaignFlagRow = {
  id: string;
  campaignId: string;
  verifierId: string;
  reason: string;
  createdAt: Date;
  resolution: 'SUSPENDED' | 'DISMISSED' | null;
  resolvedById: string | null;
  resolutionReason: string | null;
  resolvedAt: Date | null;
};

/** Only what the lifecycle module reads of a Payout: its Campaign and status. */
/** A Usage Report with the owner of the Campaign its Payout belongs to (C12); read-only here. */
export type UsageReportRow = {
  id: string;
  /** The Fundraiser owning the Payout's Campaign; null for a Volunteer Trip payout. */
  creatorId: string | null;
  sandbox: boolean;
  disputedAt: Date | null;
  /** Whether the Campaign is a Demo Campaign; defaults to false. */
  isDemo?: boolean;
};

export type PayoutRow = {
  id: string;
  campaignId: string | null;
  status: string;
};

export type ChecklistItemRow = {
  id: string;
  label: string;
  required: boolean;
  position: number;
  active: boolean;
  /** Null is the "Semua" row: snapshotted for every Kind (PRD §7.1). */
  kind: Kind | null;
  /** Whether ticking it needs a Document on the Campaign (ticket 64). */
  requiresDocument: boolean;
  /** Which kinds of Verification Request snapshot it; every kind unless narrowed. */
  requestKinds: VerificationRequestKind[];
  /** Null asks both an individual and an organisation's account. */
  applicant: 'INDIVIDUAL' | 'ORGANISATION' | null;
};

/** A private Document's row (ticket 64): only what the lifecycle reads. */
export type DocumentRow = {
  id: string;
  campaignId: string | null;
  partnerOrganisationId: string | null;
  checklistItemId: string | null;
  uploadedById: string;
};

export type VerificationRequestRow = {
  id: string;
  campaignId: string;
  /** Null on an AMOUNT_REVIEW, which the System raises and no person submits. */
  submittedById: string | null;
  submittedAt: Date;
  checklist: unknown;
  outcome: 'PENDING' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN';
  reason: string | null;
  decidedById: string | null;
  decidedAt: Date | null;
  isFirst: boolean;
  collectingEntityId?: string | null;
  /** A change asked for an Active Campaign (target, deadline), or null. */
  proposedChanges?: unknown;
  /** Which of the three kinds of request this is (prd-compliance 38). */
  kind?: 'SUBMISSION' | 'CHANGE' | 'AMOUNT_REVIEW';
  /** The Gross and threshold that raised an AMOUNT_REVIEW, or null. */
  raisedByAmount?: unknown;
  /** When the Fundraiser ticked the truth statement (PKS pasal 3.3); set on a SUBMISSION. */
  truthStatementAcceptedAt?: Date | null;
};

export type ChecklistAuditRow = {
  id: string;
  itemId: string;
  action: 'CREATED' | 'UPDATED';
  before: unknown;
  after: unknown;
  actedById: string;
  actedAt: Date;
};

export type IdentityVerificationRow = {
  id: string;
  userId: string;
  verifierId: string;
  verifiedAt: Date;
  note: string | null;
};

/** A Bank Account (ticket 16; ADR 0018). The number is sealed, like a User's email (ADR 0012). */
export type BankAccountRow = {
  id: string;
  ownerId: string;
  bankCode: string;
  accountName: string;
  accountNumberCiphertext: string;
  accountNumberKeyId: string;
  verifiedAt: Date | null;
  createdAt: Date;
};

/** One submission of a Bank Account to a Verifier (ticket 16; ADR 0018). */
export type BankAccountVerificationRequestRow = {
  id: string;
  bankAccountId: string;
  outcome: 'PENDING' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN';
  checkedBankCode: string | null;
  documentedAccountName: string | null;
  note: string | null;
  submittedById: string;
  submittedAt: Date;
  decidedById: string | null;
  decidedAt: Date | null;
};

/** One revoke or reinstate of a Bank Account's verification (ticket 11). */
export type BankAccountRevocationRow = {
  id: string;
  bankAccountId: string;
  action: 'REVOKED' | 'REINSTATED';
  reason: string;
  actorId: string;
  createdAt: Date;
};

/** Every table the stand-in holds; what the interleave hooks receive. */
export type CampaignDbData = Data;

type Data = {
  campaigns: CampaignRow[];
  statusChanges: StatusChangeRow[];
  notifications: NotificationRow[];
  campaignUpdates: CampaignUpdateRow[];
  cancellationRequests: CancellationRequestRow[];
  payouts: PayoutRow[];
  campaignFlags: CampaignFlagRow[];
  checklistItems: ChecklistItemRow[];
  checklistAudits: ChecklistAuditRow[];
  documents: DocumentRow[];
  verificationRequests: VerificationRequestRow[];
  identityVerifications: IdentityVerificationRow[];
  partnerOrganisations: PartnerOrganisationRow[];
  fundraisingPermits: FundraisingPermitRow[];
  kindAuthorisations: KindAuthorisationRow[];
  partnerOrganisationAudits: PartnerOrganisationAuditRow[];
  bankAccounts: BankAccountRow[];
  bankAccountVerificationRequests: BankAccountVerificationRequestRow[];
  bankAccountRevocations: BankAccountRevocationRow[];
};

type Where = Record<string, unknown>;

/**
 * Evaluates the slice of a Prisma `where` the Campaign readers use: plain
 * equality (null included), AND / OR / NOT, and the `in`, `not`, `gt`, `gte`,
 * `lt`, `lte` and `contains` (with `mode: 'insensitive'`) filters. Anything
 * else throws, so a reader never silently matches more than Postgres would.
 */
function matches(row: Record<string, unknown>, where: Where): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value === undefined) return true;
    if (key === 'AND') return asList(value).every((w) => matches(row, w));
    if (key === 'OR') return asList(value).some((w) => matches(row, w));
    if (key === 'NOT') return !asList(value).some((w) => matches(row, w));
    return matchesField(row[key], value);
  });
}

function asList(value: unknown): Where[] {
  return (Array.isArray(value) ? value : [value]) as Where[];
}

function comparable(value: unknown): number | string {
  return value instanceof Date ? value.getTime() : (value as number | string);
}

function matchesField(actual: unknown, filter: unknown): boolean {
  if (filter === null || typeof filter !== 'object' || filter instanceof Date) {
    return comparable(actual) === comparable(filter) || actual === filter;
  }
  const { mode, ...ops } = filter as Record<string, unknown>;
  return Object.entries(ops).every(([op, operand]) => {
    if (operand === undefined) return true;
    switch (op) {
      case 'equals':
        return matchesField(actual, operand);
      case 'in':
        return (operand as unknown[]).includes(actual);
      case 'has':
        return Array.isArray(actual) && actual.includes(operand);
      case 'gt':
        return actual !== null && actual !== undefined && comparable(actual) > comparable(operand);
      case 'gte':
        return actual !== null && actual !== undefined && comparable(actual) >= comparable(operand);
      case 'lt':
        return actual !== null && actual !== undefined && comparable(actual) < comparable(operand);
      case 'lte':
        return actual !== null && actual !== undefined && comparable(actual) <= comparable(operand);
      case 'not':
        return !matchesField(actual, operand);
      case 'contains': {
        if (typeof actual !== 'string') return false;
        return mode === 'insensitive'
          ? actual.toLowerCase().includes(String(operand).toLowerCase())
          : actual.includes(String(operand));
      }
      default:
        throw new Error(`in-memory db does not understand the filter ${op}`);
    }
  });
}

function clone(data: Data): Data {
  return {
    campaigns: data.campaigns.map((c) => ({ ...c })),
    statusChanges: data.statusChanges.map((s) => ({ ...s })),
    notifications: data.notifications.map((n) => ({ ...n })),
    campaignUpdates: data.campaignUpdates.map((u) => ({ ...u })),
    cancellationRequests: data.cancellationRequests.map((r) => ({ ...r })),
    payouts: data.payouts.map((p) => ({ ...p })),
    campaignFlags: data.campaignFlags.map((f) => ({ ...f })),
    checklistItems: data.checklistItems.map((i) => ({ ...i })),
    checklistAudits: data.checklistAudits.map((a) => ({ ...a })),
    documents: data.documents.map((d) => ({ ...d })),
    verificationRequests: data.verificationRequests.map((r) => ({ ...r })),
    identityVerifications: data.identityVerifications.map((v) => ({ ...v })),
    partnerOrganisations: data.partnerOrganisations.map((o) => ({ ...o })),
    fundraisingPermits: data.fundraisingPermits.map((p) => ({ ...p, kinds: [...p.kinds] })),
    kindAuthorisations: data.kindAuthorisations.map((k) => ({ ...k })),
    partnerOrganisationAudits: data.partnerOrganisationAudits.map((a) => ({ ...a })),
    bankAccounts: data.bankAccounts.map((a) => ({ ...a })),
    bankAccountVerificationRequests: data.bankAccountVerificationRequests.map((r) => ({ ...r })),
    bankAccountRevocations: data.bankAccountRevocations.map((r) => ({ ...r })),
  };
}

/**
 * The Partner Organisation every default Campaign collects under: linked to
 * `partner-fundraiser-1`, accepting individual Campaigns.
 */
export function partnerOrganisationRow(overrides: Partial<PartnerOrganisationRow> = {}): PartnerOrganisationRow {
  return {
    id: 'partner-1',
    name: 'Yayasan Contoh Peduli',
    fundraiserId: 'partner-fundraiser-1',
    acceptsIndividualCampaigns: true,
    registeredById: 'verifier-1',
    registeredAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

/** A permit of `partner-1` covering every Kind from 2020 through 2099. */
export function fundraisingPermitRow(overrides: Partial<FundraisingPermitRow> = {}): FundraisingPermitRow {
  return {
    id: 'permit-1',
    partnerOrganisationId: 'partner-1',
    number: '001/PUB/2026',
    issuer: 'Kementerian Sosial',
    kinds: ['DONATION', 'ZAKAT', 'WAKAF', 'HIBAH'],
    validFrom: new Date('2020-01-01T00:00:00Z'),
    validTo: new Date('2099-12-31T23:59:59Z'),
    recordedById: 'verifier-1',
    recordedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

/**
 * A Kind Authorisation of `partner-1` for wakaf, covering 2020 through 2099.
 */
export function kindAuthorisationRow(overrides: Partial<KindAuthorisationRow> = {}): KindAuthorisationRow {
  return {
    id: 'kind-authorisation-1',
    partnerOrganisationId: 'partner-1',
    kind: 'WAKAF',
    documentReference: 'SK Pengukuhan Nazhir 001/2026',
    validFrom: new Date('2020-01-01T00:00:00Z'),
    validTo: new Date('2099-12-31T23:59:59Z'),
    grantedById: 'verifier-1',
    grantedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

/**
 * Applies a Prisma `select` or `include` to a Campaign row, joining its
 * Collecting Entity with its permits and Kind Authorisations when asked for,
 * as COLLECTING_ENTITY_SELECT reads it.
 */
function shapeCampaign(
  data: Data,
  row: CampaignRow,
  shape: { select?: Record<string, unknown>; include?: Record<string, unknown> },
): Record<string, unknown> {
  const joined = (): Record<string, unknown> | null => {
    const entity = data.partnerOrganisations.find((o) => o.id === row.collectingEntityId);
    if (!entity) return null;
    return {
      ...entity,
      permits: data.fundraisingPermits
        .filter((p) => p.partnerOrganisationId === entity.id)
        .map((p) => ({ ...p, kinds: [...p.kinds] })),
      kindAuthorisations: data.kindAuthorisations.filter((k) => k.partnerOrganisationId === entity.id).map((k) => ({ ...k })),
    };
  };
  if (shape.select) {
    return Object.fromEntries(
      Object.keys(shape.select)
        .filter((key) => shape.select![key])
        .map((key) => [key, key === 'collectingEntity' ? joined() : row[key as keyof CampaignRow]]),
    );
  }
  if (shape.include?.collectingEntity) return { ...row, collectingEntity: joined() };
  return { ...row };
}

export function checklistItemRow(overrides: Partial<ChecklistItemRow> = {}): ChecklistItemRow {
  return {
    id: 'item-1',
    label: 'Rencana anggaran',
    required: true,
    position: 1,
    active: true,
    kind: null,
    requiresDocument: false,
    requestKinds: ['SUBMISSION', 'CHANGE', 'AMOUNT_REVIEW'],
    applicant: null,
    ...overrides,
  };
}

export function documentRow(overrides: Partial<DocumentRow> = {}): DocumentRow {
  return {
    id: 'document-1',
    campaignId: 'campaign-1',
    partnerOrganisationId: null,
    checklistItemId: 'item-1',
    uploadedById: 'fundraiser-1',
    ...overrides,
  };
}

export function verificationRequestRow(
  overrides: Partial<VerificationRequestRow> = {},
): VerificationRequestRow {
  return {
    id: 'verification-1',
    campaignId: 'campaign-1',
    submittedById: 'creator-1',
    submittedAt: new Date('2026-09-24T08:00:00Z'),
    checklist: [],
    outcome: 'PENDING',
    reason: null,
    decidedById: null,
    decidedAt: null,
    isFirst: true,
    proposedChanges: null,
    kind: 'SUBMISSION',
    raisedByAmount: null,
    ...overrides,
  };
}

/** A Bank Account owned by `creator-1`, unverified, sealed with a fixed test number. */
export function bankAccountRow(overrides: Partial<BankAccountRow> = {}): BankAccountRow {
  return {
    id: 'bank-account-1',
    ownerId: 'owner-1',
    bankCode: 'bca',
    accountName: 'Siti Fundraiser',
    verifiedAt: null,
    createdAt: new Date('2026-09-24T08:00:00Z'),
    ...sealBankAccountNumber('1234567890'),
    ...overrides,
  };
}

/** A PENDING BankAccountVerificationRequest on `bank-account-1`. */
export function bankAccountVerificationRequestRow(
  overrides: Partial<BankAccountVerificationRequestRow> = {},
): BankAccountVerificationRequestRow {
  return {
    id: 'bank-account-verification-1',
    bankAccountId: 'bank-account-1',
    outcome: 'PENDING',
    checkedBankCode: null,
    documentedAccountName: null,
    note: null,
    submittedById: 'owner-1',
    submittedAt: new Date('2026-09-24T08:00:00Z'),
    decidedById: null,
    decidedAt: null,
    ...overrides,
  };
}

/** A REVOKED row on `bank-account-1` (ticket 11). */
export function bankAccountRevocationRow(
  overrides: Partial<BankAccountRevocationRow> = {},
): BankAccountRevocationRow {
  return {
    id: 'bank-account-revocation-1',
    bankAccountId: 'bank-account-1',
    action: 'REVOKED',
    reason: 'Rekening dilaporkan bermasalah.',
    actorId: 'verifier-1',
    createdAt: new Date('2026-09-28T08:00:00Z'),
    ...overrides,
  };
}

/** Sorts rows by a single-field Prisma `orderBy`, keeping insertion order for ties. */
function ordered<T>(rows: T[], orderBy?: Record<string, 'asc' | 'desc'>): T[] {
  if (!orderBy) return rows;
  const [[field, direction]] = Object.entries(orderBy);
  const sign = direction === 'desc' ? -1 : 1;
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const x = comparable((a.row as Record<string, unknown>)[field]);
      const y = comparable((b.row as Record<string, unknown>)[field]);
      return (x < y ? -sign : x > y ? sign : 0) || a.index - b.index;
    })
    .map(({ row }) => row);
}

export function cancellationRequestRow(
  overrides: Partial<CancellationRequestRow> = {},
): CancellationRequestRow {
  return {
    id: 'request-1',
    campaignId: 'campaign-1',
    requestedById: 'creator-1',
    reason: 'Pasien sudah sembuh sebelum dana terkumpul.',
    status: 'PENDING',
    decidedById: null,
    decisionReason: null,
    createdAt: new Date('2026-09-24T08:00:00Z'),
    decidedAt: null,
    ...overrides,
  };
}

export function campaignFlagRow(overrides: Partial<CampaignFlagRow> = {}): CampaignFlagRow {
  return {
    id: 'flag-1',
    campaignId: 'campaign-1',
    verifierId: 'verifier-1',
    reason: 'Foto pasien diambil dari berita lama.',
    createdAt: new Date('2026-09-24T08:00:00Z'),
    resolution: null,
    resolvedById: null,
    resolutionReason: null,
    resolvedAt: null,
    ...overrides,
  };
}

export function campaignRow(overrides: Partial<CampaignRow> = {}): CampaignRow {
  return {
    id: 'campaign-1',
    slug: 'bantu-korban-banjir',
    title: 'Bantu Korban Banjir',
    creatorId: 'creator-1',
    lifecycleStatus: 'SUBMITTED',
    isUrgent: false,
    isDemo: false,
    deadline: null,
    kind: 'DONATION',
    targetAmount: 50_000_000,
    collectingEntityId: 'partner-1',
    ...overrides,
  };
}

export function makeCampaignDb(
  seed: {
    campaigns?: CampaignRow[];
    statusChanges?: StatusChangeRow[];
    campaignUpdates?: CampaignUpdateRow[];
    cancellationRequests?: CancellationRequestRow[];
    payouts?: PayoutRow[];
    campaignFlags?: CampaignFlagRow[];
    checklistItems?: ChecklistItemRow[];
    /** Uploaded Documents (ticket 64); defaults to none. */
    documents?: DocumentRow[];
    verificationRequests?: VerificationRequestRow[];
    identityVerifications?: IdentityVerificationRow[];
    /** Defaults to `partner-1` alone, so a default Campaign has a Collecting Entity. */
    partnerOrganisations?: PartnerOrganisationRow[];
    /** Defaults to `permit-1` alone, covering every Kind until 2099. */
    fundraisingPermits?: FundraisingPermitRow[];
    /** Defaults to none: only zakat, wakaf and hibah Campaigns need one. */
    kindAuthorisations?: KindAuthorisationRow[];
    /** The abuse thresholds an Admin has set (prd-compliance 38); empty means the PRD's numbers. */
    abuseThresholds?: { kind: string; value: number; setAt: string }[];
    /** Read-only, so kept outside the transactional copy; defaults to the Fundraiser of campaignRow(). */
    users?: UserRow[];
    /** Usage Reports (C12), read-only; defaults to none. */
    usageReports?: UsageReportRow[];
    /** Bank Accounts (ticket 16); defaults to none. */
    bankAccounts?: BankAccountRow[];
    /** BankAccountVerificationRequest rows (ticket 16); defaults to none. */
    bankAccountVerificationRequests?: BankAccountVerificationRequestRow[];
    /** BankAccountRevocation rows (ticket 11); defaults to none. */
    bankAccountRevocations?: BankAccountRevocationRow[];
    /**
     * People on a Partner Organisation's team (ticket E4); defaults to none.
     * Read-only, like the Users, so outside the transactional copy.
     */
    organisationMembers?: { userId: string; partnerOrganisationId?: string }[];
  } = {},
) {
  const users = (seed.users ?? [userRow()]).map((u) => ({ ...u }));
  const organisationMembers = (seed.organisationMembers ?? []).map((m) => ({ ...m }));
  let committed: Data = {
    campaigns: (seed.campaigns ?? []).map((c) => ({ ...c })),
    statusChanges: (seed.statusChanges ?? []).map((s) => ({ ...s })),
    notifications: [],
    campaignUpdates: (seed.campaignUpdates ?? []).map((u) => ({ ...u })),
    cancellationRequests: (seed.cancellationRequests ?? []).map((r) => ({ ...r })),
    payouts: (seed.payouts ?? []).map((p) => ({ ...p })),
    campaignFlags: (seed.campaignFlags ?? []).map((f) => ({ ...f })),
    checklistItems: (seed.checklistItems ?? []).map((i) => ({ ...i })),
    checklistAudits: [],
    documents: (seed.documents ?? []).map((d) => ({ ...d })),
    verificationRequests: (seed.verificationRequests ?? []).map((r) => ({ ...r })),
    identityVerifications: (seed.identityVerifications ?? []).map((v) => ({ ...v })),
    partnerOrganisations: (seed.partnerOrganisations ?? [partnerOrganisationRow()]).map((o) => ({ ...o })),
    fundraisingPermits: (seed.fundraisingPermits ?? [fundraisingPermitRow()]).map((p) => ({ ...p, kinds: [...p.kinds] })),
    kindAuthorisations: (seed.kindAuthorisations ?? []).map((k) => ({ ...k })),
    partnerOrganisationAudits: [],
    bankAccounts: (seed.bankAccounts ?? []).map((a) => ({ ...a })),
    bankAccountVerificationRequests: (seed.bankAccountVerificationRequests ?? []).map((r) => ({ ...r })),
    bankAccountRevocations: (seed.bankAccountRevocations ?? []).map((r) => ({ ...r })),
  };
  // The abuse threshold history is read-only here, like the Users below, so it
  // sits outside the transactional copy.
  const abuseThresholds = (seed.abuseThresholds ?? []).map((t) => ({ ...t }));
  // Row locks taken with `SELECT ... FOR UPDATE`, in order, as
  // "<Table>:<id>". Observable because taking the lock IS the behaviour
  // that serialises two Admins deciding against the same Campaign.
  const rowLocks: string[] = [];
  // Runs once, just before the next row lock is granted, against the
  // COMMITTED data: a writer that held the lock and committed first.
  let pendingLockInterleave: ((data: Data) => void) | null = null;
  let nextId = 1;
  // Runs once, immediately before the next Campaign write, against the
  // COMMITTED data: a concurrent request that committed between our read
  // and our write. Used to prove the status predicate, not to script calls.
  // Only a writer without the Campaign row lock can meet this schedule in
  // Postgres (lazy expiry); a lifecycle command holds the lock from before
  // its read, so model its competitors with beforeNextRowLock instead.
  let pendingInterleave: ((data: Data) => void) | null = null;

  function runCampaignInterleave(getData: () => Data) {
    if (!pendingInterleave) return;
    const interleave = pendingInterleave;
    pendingInterleave = null;
    interleave(committed);
    // The concurrent writer committed; our working copy must see it, exactly
    // as a row-level predicate in Postgres would.
    for (const row of getData().campaigns) {
      const fresh = committed.campaigns.find((c) => c.id === row.id);
      if (fresh) Object.assign(row, fresh);
    }
  }

  function lockRow(getData: () => Data, table: string, id: string) {
    if (pendingLockInterleave) {
      const interleave = pendingLockInterleave;
      pendingLockInterleave = null;
      interleave(committed);
      // Waiting for the lock let the other writer commit; every read after the
      // lock sees it, rows it changed and rows it added, as READ COMMITTED
      // does in Postgres. Every lifecycle command takes this lock before its
      // first read or write, so there is nothing of our own in the working
      // copy for this to overwrite.
      Object.assign(getData(), clone(committed));
    }
    rowLocks.push(`${table}:${id}`);
  }

  /** What the Drizzle face reads and writes: the same rows as the Prisma one. */
  function drizzleBackend(getData: () => Data) {
    const prismaLike = client(getData) as unknown as Record<string, Record<string, (args: unknown) => Promise<unknown>>>;
    const tables: Record<string, () => unknown[]> = {
      Campaign: () => getData().campaigns,
      CampaignStatusChange: () => getData().statusChanges,
      Notification: () => getData().notifications,
      CampaignUpdate: () => getData().campaignUpdates,
      CancellationRequest: () => getData().cancellationRequests,
      Payout: () => getData().payouts,
      CampaignFlag: () => getData().campaignFlags,
      VerificationChecklistItem: () => getData().checklistItems,
      Document: () => getData().documents,
      VerificationRequest: () => getData().verificationRequests,
      IdentityVerification: () => getData().identityVerifications,
      PartnerOrganisation: () => getData().partnerOrganisations,
      FundraisingPermit: () => getData().fundraisingPermits,
      KindAuthorisation: () => getData().kindAuthorisations,
      User: () => users,
      AbuseThreshold: () => abuseThresholds,
      // As on the Prisma face: no Payment is seeded, so no beta Gross.
      Payment: () => [],
      Donation: () => [],
    };
    // Usage Reports are seeded with what their Payout and Campaign say.
    const reports = seed.usageReports ?? [];
    const behindReports: Record<string, () => unknown[]> = {
      UsageReport: () => reports.map((r) => ({ ...r, payoutId: r.id })),
      Payout: () => reports.map((r) => ({ id: r.id, campaignId: r.creatorId === null ? null : r.id })),
      Campaign: () => reports.map((r) => ({ id: r.id, creatorId: r.creatorId, isDemo: r.isDemo ?? false })),
    };
    return {
      rows(table: string, from: string) {
        const source = (from === 'UsageReport' ? behindReports : tables)[table];
        if (!source) throw new Error(`in-memory db has no table ${table}`);
        return source() as Record<string, unknown>[];
      },
      async insert(table: string, values: Record<string, unknown>) {
        if (table === 'IdentityVerification') {
          const made = (await prismaLike.identityVerification.createMany({ data: [values], skipDuplicates: true })) as {
            count: number;
          };
          return made.count ? { ...getData().identityVerifications.at(-1)! } : null;
        }
        const model = table[0]!.toLowerCase() + table.slice(1);
        return (await prismaLike[model]!.create({ data: values })) as Record<string, unknown>;
      },
      lockRow: (table: string, id: string) => lockRow(getData, table, id),
      beforeCampaignWrite: () => runCampaignInterleave(getData),
    };
  }

  function client(getData: () => Data) {
    return {
      campaign: {
        findUnique: async ({ where, select, include }: { where: Where; select?: Record<string, unknown>; include?: Record<string, unknown> }) => {
          const row = getData().campaigns.find((c) => matches(c, where));
          return row ? shapeCampaign(getData(), row, { select, include }) : null;
        },
        // What the public list readers call. Order is insertion order; the
        // readers' tests assert on which Campaigns come back, not the order.
        findMany: async ({ where = {}, skip = 0, take, select, omit }: { where?: Where; skip?: number; take?: number; select?: Record<string, boolean>; omit?: Record<string, boolean> }) => {
          const rows = getData().campaigns.filter((c) => matches(c, where));
          const page = rows.slice(skip, take === undefined ? undefined : skip + take);
          if (omit) {
            return page.map((row) =>
              Object.fromEntries(Object.entries(row).filter(([key]) => !omit[key])),
            );
          }
          if (!select) return page.map((row) => ({ ...row }));
          return page.map((row) =>
            Object.fromEntries(
              Object.keys(select).filter((key) => select[key]).map((key) => [key, row[key as keyof CampaignRow]]),
            ),
          );
        },
        count: async ({ where = {} }: { where?: Where } = {}) =>
          getData().campaigns.filter((c) => matches(c, where)).length,
        // What the catalogue's Demo Campaign decision asks (subject-guard's
        // showDemoCampaigns): is there one Campaign matching, and which.
        findFirst: async ({ where = {}, select }: { where?: Where; select?: Record<string, boolean> } = {}) => {
          const row = getData().campaigns.find((c) => matches(c, where));
          if (!row) return null;
          if (!select) return { ...row };
          return Object.fromEntries(
            Object.keys(select).filter((key) => select[key]).map((key) => [key, row[key as keyof CampaignRow]]),
          );
        },
        findUniqueOrThrow: async ({ where, select }: { where: Where; select?: Record<string, boolean> }) => {
          const row = getData().campaigns.find((c) => matches(c, where));
          if (!row) throw new Error('No Campaign found');
          if (!select) return { ...row };
          return Object.fromEntries(
            Object.keys(select).filter((key) => select[key]).map((key) => [key, row[key as keyof CampaignRow]]),
          );
        },
        updateMany: async ({ where, data }: { where: Where; data: Partial<CampaignRow> }) => {
          runCampaignInterleave(getData);
          const rows = getData().campaigns.filter((c) => matches(c, where));
          for (const row of rows) Object.assign(row, data);
          return { count: rows.length };
        },
        // A write to the row the caller holds locked. No competitor can
        // commit in between, so it does not consult beforeNextCampaignWrite.
        update: async ({ where, data }: { where: { id: string }; data: Partial<CampaignRow> }) => {
          const row = getData().campaigns.find((c) => c.id === where.id);
          if (!row) throw new Error('No Campaign found');
          Object.assign(row, data);
          return { ...row };
        },
      },
      campaignStatusChange: {
        create: async ({ data }: { data: Omit<StatusChangeRow, 'id' | 'createdAt' | 'reason'> & { reason?: string | null; createdAt?: Date } }) => {
          const row: StatusChangeRow = {
            id: `change-${nextId++}`,
            reason: null,
            createdAt: new Date(),
            ...data,
          };
          getData().statusChanges.push(row);
          return { ...row };
        },
        // Ordered by createdAt only. Equal timestamps fall back to insertion
        // order, which Postgres does not promise: tests that depend on "the
        // latest" row seed distinct timestamps rather than rely on this.
        findFirst: async ({ where, orderBy }: { where: Where; orderBy?: { createdAt: 'asc' | 'desc' } }) => {
          const rows = getData().statusChanges.filter((s) => matches(s, where));
          const direction = orderBy?.createdAt === 'asc' ? 1 : -1;
          const sorted = rows
            .map((row, index) => ({ row, index }))
            .sort((a, b) => direction * (a.row.createdAt.getTime() - b.row.createdAt.getTime() || a.index - b.index));
          return sorted.length > 0 ? { ...sorted[0].row } : null;
        },
      },
      campaignUpdate: {
        count: async ({ where }: { where: Where }) =>
          getData().campaignUpdates.filter((u) => matches(u, where)).length,
      },
      cancellationRequest: {
        findUnique: async ({ where }: { where: Where }) => {
          const row = getData().cancellationRequests.find((r) => matches(r, where));
          return row ? { ...row } : null;
        },
        findFirst: async ({ where }: { where: Where }) => {
          const row = getData().cancellationRequests.find((r) => matches(r, where));
          return row ? { ...row } : null;
        },
        findUniqueOrThrow: async ({ where }: { where: Where }) => {
          const row = getData().cancellationRequests.find((r) => matches(r, where));
          if (!row) throw new Error('No CancellationRequest found');
          return { ...row };
        },
        create: async ({ data }: { data: Pick<CancellationRequestRow, 'campaignId' | 'requestedById' | 'reason'> & { createdAt?: Date } }) => {
          const row: CancellationRequestRow = {
            id: `request-${nextId++}`,
            status: 'PENDING',
            decidedById: null,
            decisionReason: null,
            createdAt: new Date(),
            decidedAt: null,
            ...data,
          };
          getData().cancellationRequests.push(row);
          return { ...row };
        },
        update: async ({ where, data }: { where: Where; data: Partial<CancellationRequestRow> }) => {
          const row = getData().cancellationRequests.find((r) => matches(r, where));
          if (!row) throw new Error('No CancellationRequest found');
          Object.assign(row, data);
          return { ...row };
        },
        updateMany: async ({ where, data }: { where: Where; data: Partial<CancellationRequestRow> }) => {
          const rows = getData().cancellationRequests.filter((r) => matches(r, where));
          for (const row of rows) Object.assign(row, data);
          return { count: rows.length };
        },
      },
      campaignFlag: {
        findUnique: async ({ where }: { where: Where }) => {
          const row = getData().campaignFlags.find((f) => matches(f, where));
          return row ? { ...row } : null;
        },
        findUniqueOrThrow: async ({ where }: { where: Where }) => {
          const row = getData().campaignFlags.find((f) => matches(f, where));
          if (!row) throw new Error('No CampaignFlag found');
          return { ...row };
        },
        create: async ({ data }: { data: Pick<CampaignFlagRow, 'campaignId' | 'verifierId' | 'reason'> & { createdAt?: Date } }) => {
          const row: CampaignFlagRow = {
            id: `flag-${nextId++}`,
            createdAt: new Date(),
            resolution: null,
            resolvedById: null,
            resolutionReason: null,
            resolvedAt: null,
            ...data,
          };
          getData().campaignFlags.push(row);
          return { ...row };
        },
        update: async ({ where, data }: { where: Where; data: Partial<CampaignFlagRow> }) => {
          const row = getData().campaignFlags.find((f) => matches(f, where));
          if (!row) throw new Error('No CampaignFlag found');
          Object.assign(row, data);
          return { ...row };
        },
        updateMany: async ({ where, data }: { where: Where; data: Partial<CampaignFlagRow> }) => {
          const rows = getData().campaignFlags.filter((f) => matches(f, where));
          for (const row of rows) Object.assign(row, data);
          return { count: rows.length };
        },
      },
      verificationChecklistItem: {
        findMany: async ({ where = {}, orderBy }: { where?: Where; orderBy?: Record<string, 'asc' | 'desc'> } = {}) =>
          ordered(getData().checklistItems.filter((i) => matches(i, where)), orderBy).map((i) => ({ ...i })),
        findUnique: async ({ where }: { where: Where }) => {
          const row = getData().checklistItems.find((i) => matches(i, where));
          return row ? { ...row } : null;
        },
        create: async ({ data }: { data: Omit<ChecklistItemRow, 'id' | 'active' | 'kind' | 'requiresDocument' | 'requestKinds' | 'applicant'> & { active?: boolean; kind?: Kind | null; requiresDocument?: boolean } }) => {
          const row: ChecklistItemRow = { id: `item-${nextId++}`, active: true, kind: null, requiresDocument: false, requestKinds: ['SUBMISSION', 'CHANGE', 'AMOUNT_REVIEW'], applicant: null, ...data };
          getData().checklistItems.push(row);
          return { ...row };
        },
        update: async ({ where, data }: { where: { id: string }; data: Partial<ChecklistItemRow> }) => {
          const row = getData().checklistItems.find((i) => i.id === where.id);
          if (!row) throw new Error('No VerificationChecklistItem found');
          Object.assign(row, data);
          return { ...row };
        },
      },
      document: {
        // `distinct` on one column, the only shape the lifecycle asks for.
        findMany: async ({ where = {}, distinct }: { where?: Where; distinct?: (keyof DocumentRow)[] } = {}) => {
          const rows = getData().documents.filter((d) => matches(d, where));
          if (!distinct?.length) return rows.map((d) => ({ ...d }));
          const seen = new Set<string>();
          return rows
            .filter((d) => {
              const key = distinct.map((k) => String(d[k])).join('|');
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            })
            .map((d) => ({ ...d }));
        },
      },
      verificationChecklistAuditEntry: {
        create: async ({ data }: { data: Omit<ChecklistAuditRow, 'id' | 'actedAt' | 'before'> & { before?: unknown; actedAt?: Date } }) => {
          // An omitted (or undefined) `before` is SQL NULL, as Prisma writes it.
          const row: ChecklistAuditRow = { id: `audit-${nextId++}`, actedAt: new Date(), ...data, before: data.before ?? null };
          getData().checklistAudits.push(row);
          return { ...row };
        },
      },
      verificationRequest: {
        create: async ({ data }: { data: Pick<VerificationRequestRow, 'campaignId' | 'checklist' | 'isFirst' | 'collectingEntityId'> & { submittedById?: string | null; submittedAt?: Date; proposedChanges?: unknown; kind?: VerificationRequestRow['kind']; raisedByAmount?: unknown; truthStatementAcceptedAt?: Date } }) => {
          const row: VerificationRequestRow = {
            id: `verification-${nextId++}`,
            submittedById: 'creator-1',
            submittedAt: new Date(),
            outcome: 'PENDING',
            reason: null,
            decidedById: null,
            decidedAt: null,
            proposedChanges: null,
            kind: 'SUBMISSION',
            raisedByAmount: null,
            ...data,
          };
          getData().verificationRequests.push(row);
          return { ...row };
        },
        // `include: { campaign }` joins the request's Campaign row, as the
        // Verifier queue reads it; any nested include is the caller's to fill.
        findMany: async ({ where = {}, orderBy, include }: { where?: Where; orderBy?: Record<string, 'asc' | 'desc'>; include?: { campaign?: unknown } } = {}) =>
          ordered(getData().verificationRequests.filter((r) => matches(r, where)), orderBy).map((r) => {
            if (!include?.campaign) return { ...r };
            const campaign = getData().campaigns.find((c) => c.id === r.campaignId);
            return { ...r, campaign: campaign ? { ...campaign } : null };
          }),
        // The lifecycle's "the one open request of this Campaign" and the
        // amount review's "has this Campaign already had one" reads.
        findFirst: async ({ where = {}, orderBy }: { where?: Where; orderBy?: Record<string, 'asc' | 'desc'> } = {}) => {
          const rows = ordered(getData().verificationRequests.filter((r) => matches(r, where)), orderBy);
          return rows.length > 0 ? { ...rows[0] } : null;
        },
        findUnique: async ({ where }: { where: Where }) => {
          const row = getData().verificationRequests.find((r) => matches(r, where));
          return row ? { ...row } : null;
        },
        count: async ({ where = {} }: { where?: Where } = {}) =>
          getData().verificationRequests.filter((r) => matches(r, where)).length,
        updateMany: async ({ where, data }: { where: Where; data: Partial<VerificationRequestRow> }) => {
          const rows = getData().verificationRequests.filter((r) => matches(r, where));
          for (const row of rows) Object.assign(row, data);
          return { count: rows.length };
        },
      },
      identityVerification: {
        // `skipDuplicates` is ON CONFLICT DO NOTHING on the unique userId.
        createMany: async ({ data, skipDuplicates }: { data: Omit<IdentityVerificationRow, 'id'>[]; skipDuplicates?: boolean }) => {
          let count = 0;
          for (const input of data) {
            if (getData().identityVerifications.some((v) => v.userId === input.userId)) {
              if (skipDuplicates) continue;
              throw new Error('Unique constraint failed on IdentityVerification.userId');
            }
            getData().identityVerifications.push({ id: `identity-${nextId++}`, ...input });
            count += 1;
          }
          return { count };
        },
      },
      partnerOrganisation: {
        findUnique: async (
          { where, include }: { where: Where; include?: { permits?: unknown; kindAuthorisations?: unknown } },
        ) => {
          const row = getData().partnerOrganisations.find((o) => matches(o, where));
          if (!row) return null;
          if (!include?.permits && !include?.kindAuthorisations) return { ...row };
          return {
            ...row,
            ...(include?.permits
              ? {
                  permits: getData().fundraisingPermits
                    .filter((p) => p.partnerOrganisationId === row.id)
                    .map((p) => ({ ...p, kinds: [...p.kinds] })),
                }
              : {}),
            ...(include?.kindAuthorisations
              ? {
                  kindAuthorisations: getData()
                    .kindAuthorisations.filter((k) => k.partnerOrganisationId === row.id)
                    .map((k) => ({ ...k })),
                }
              : {}),
          };
        },
        findMany: async ({ where = {}, orderBy }: { where?: Where; orderBy?: Record<string, 'asc' | 'desc'>; select?: unknown; include?: unknown } = {}) =>
          ordered(getData().partnerOrganisations.filter((o) => matches(o, where)), orderBy).map((o) => ({ ...o })),
        create: async ({ data }: { data: Omit<PartnerOrganisationRow, 'id' | 'registeredAt'> & { registeredAt?: Date } }) => {
          if (getData().partnerOrganisations.some((o) => o.fundraiserId === data.fundraiserId)) {
            throw new Error('Unique constraint failed on PartnerOrganisation.fundraiserId');
          }
          const row: PartnerOrganisationRow = { id: `partner-${nextId++}`, registeredAt: new Date(), ...data };
          getData().partnerOrganisations.push(row);
          return { ...row };
        },
        update: async ({ where, data }: { where: { id: string }; data: Partial<PartnerOrganisationRow> }) => {
          const row = getData().partnerOrganisations.find((o) => o.id === where.id);
          if (!row) throw new Error('No PartnerOrganisation found');
          Object.assign(row, data);
          return { ...row };
        },
      },
      fundraisingPermit: {
        findUnique: async ({ where }: { where: Where }) => {
          const row = getData().fundraisingPermits.find((p) => matches(p, where));
          return row ? { ...row, kinds: [...row.kinds] } : null;
        },
        create: async ({ data }: { data: Omit<FundraisingPermitRow, 'id' | 'recordedAt'> & { recordedAt?: Date } }) => {
          const row: FundraisingPermitRow = { id: `permit-${nextId++}`, recordedAt: new Date(), ...data, kinds: [...data.kinds] };
          getData().fundraisingPermits.push(row);
          return { ...row, kinds: [...row.kinds] };
        },
        update: async ({ where, data }: { where: { id: string }; data: Partial<FundraisingPermitRow> }) => {
          const row = getData().fundraisingPermits.find((p) => p.id === where.id);
          if (!row) throw new Error('No FundraisingPermit found');
          Object.assign(row, data);
          return { ...row, kinds: [...row.kinds] };
        },
      },
      kindAuthorisation: {
        findUnique: async ({ where }: { where: Where }) => {
          const row = getData().kindAuthorisations.find((k) => matches(k, where));
          return row ? { ...row } : null;
        },
        create: async ({ data }: { data: Omit<KindAuthorisationRow, 'id' | 'grantedAt'> & { grantedAt?: Date } }) => {
          const row: KindAuthorisationRow = { id: `kind-authorisation-${nextId++}`, grantedAt: new Date(), ...data };
          getData().kindAuthorisations.push(row);
          return { ...row };
        },
        update: async ({ where, data }: { where: { id: string }; data: Partial<KindAuthorisationRow> }) => {
          const row = getData().kindAuthorisations.find((k) => k.id === where.id);
          if (!row) throw new Error('No KindAuthorisation found');
          Object.assign(row, data);
          return { ...row };
        },
      },
      partnerOrganisationAuditEntry: {
        create: async ({ data }: { data: Omit<PartnerOrganisationAuditRow, 'id' | 'actedAt' | 'before' | 'permitId' | 'kindAuthorisationId'> & { before?: unknown; permitId?: string | null; kindAuthorisationId?: string | null; actedAt?: Date } }) => {
          const row: PartnerOrganisationAuditRow = {
            id: `partner-audit-${nextId++}`,
            actedAt: new Date(),
            ...data,
            permitId: data.permitId ?? null,
            kindAuthorisationId: data.kindAuthorisationId ?? null,
            before: data.before ?? null,
          };
          getData().partnerOrganisationAudits.push(row);
          return { ...row };
        },
      },
      organisationMember: {
        findUnique: async ({ where }: { where: { userId: string } }) =>
          organisationMembers.find((m) => m.userId === where.userId) ?? null,
      },
      bankAccount: {
        findUnique: async (
          { where, select }: { where: Where; select?: Record<string, unknown> },
        ) => {
          const row = getData().bankAccounts.find((a) => matches(a, where));
          if (!row) return null;
          if (!select) return { ...row };
          return Object.fromEntries(
            Object.keys(select)
              .filter((key) => select[key])
              .map((key) => [
                key,
                key === 'owner'
                  ? (() => {
                      const owner = users.find((u) => u.id === row.ownerId);
                      const ownerSelect = select.owner as Record<string, boolean> | true;
                      if (!owner) return null;
                      if (ownerSelect === true) return { ...owner };
                      return Object.fromEntries(
                        Object.keys(ownerSelect).filter((k) => ownerSelect[k]).map((k) => [k, owner[k as keyof UserRow]]),
                      );
                    })()
                  : row[key as keyof BankAccountRow],
              ]),
          );
        },
        findMany: async (
          {
            where = {},
            orderBy,
            select,
          }: { where?: Where; orderBy?: Record<string, 'asc' | 'desc'>; select?: Record<string, unknown> } = {},
        ) =>
          ordered(getData().bankAccounts.filter((a) => matches(a, where)), orderBy).map((a) => {
            if (!select) return { ...a };
            return Object.fromEntries(
              Object.keys(select)
                .filter((key) => select[key])
                .map((key) => [
                  key,
                  key === 'owner'
                    ? (() => {
                        const owner = users.find((u) => u.id === a.ownerId);
                        if (!owner) return null;
                        const raw = select.owner as Record<string, boolean> | true | { select: Record<string, boolean> };
                        if (raw === true) return { ...owner };
                        const ownerSelect: Record<string, boolean> =
                          'select' in raw ? (raw as { select: Record<string, boolean> }).select : raw;
                        return Object.fromEntries(
                          Object.keys(ownerSelect).filter((k) => ownerSelect[k]).map((k) => [k, owner[k as keyof UserRow]]),
                        );
                      })()
                    : a[key as keyof BankAccountRow],
                ]),
            );
          }),
        create: async ({ data }: { data: Omit<BankAccountRow, 'id' | 'verifiedAt' | 'createdAt'> & { verifiedAt?: Date | null; createdAt?: Date } }) => {
          const row: BankAccountRow = { id: `bank-account-${nextId++}`, verifiedAt: null, createdAt: new Date(), ...data };
          getData().bankAccounts.push(row);
          return { ...row };
        },
        updateMany: async ({ where, data }: { where: Where; data: Partial<BankAccountRow> }) => {
          const rows = getData().bankAccounts.filter((a) => matches(a, where));
          for (const row of rows) Object.assign(row, data);
          return { count: rows.length };
        },
        delete: async ({ where }: { where: { id: string } }) => {
          const data = getData();
          const index = data.bankAccounts.findIndex((a) => a.id === where.id);
          if (index === -1) throw new Error('No BankAccount found');
          const [row] = data.bankAccounts.splice(index, 1);
          return { ...row };
        },
      },
      bankAccountVerificationRequest: {
        findUnique: async ({ where }: { where: Where }) => {
          const row = getData().bankAccountVerificationRequests.find((r) => matches(r, where));
          return row ? { ...row } : null;
        },
        findFirst: async ({ where = {}, orderBy }: { where?: Where; orderBy?: Record<string, 'asc' | 'desc'> } = {}) => {
          const rows = ordered(getData().bankAccountVerificationRequests.filter((r) => matches(r, where)), orderBy);
          return rows.length > 0 ? { ...rows[0] } : null;
        },
        findMany: async (
          { where = {}, orderBy, include }: { where?: Where; orderBy?: Record<string, 'asc' | 'desc'>; include?: { bankAccount?: unknown } } = {},
        ) =>
          ordered(getData().bankAccountVerificationRequests.filter((r) => matches(r, where)), orderBy).map((r) => {
            if (!include?.bankAccount) return { ...r };
            const account = getData().bankAccounts.find((a) => a.id === r.bankAccountId);
            const owner = account ? users.find((u) => u.id === account.ownerId) : undefined;
            return { ...r, bankAccount: account ? { ...account, owner: owner ? { ...owner } : null } : null };
          }),
        count: async ({ where = {} }: { where?: Where } = {}) =>
          getData().bankAccountVerificationRequests.filter((r) => matches(r, where)).length,
        create: async (
          { data }: { data: Pick<BankAccountVerificationRequestRow, 'bankAccountId' | 'submittedById'> & { submittedAt?: Date; outcome?: BankAccountVerificationRequestRow['outcome'] } },
        ) => {
          const row: BankAccountVerificationRequestRow = {
            id: `bank-account-verification-${nextId++}`,
            outcome: 'PENDING',
            checkedBankCode: null,
            documentedAccountName: null,
            note: null,
            submittedAt: new Date(),
            decidedById: null,
            decidedAt: null,
            ...data,
          };
          getData().bankAccountVerificationRequests.push(row);
          return { ...row };
        },
        updateMany: async ({ where, data }: { where: Where; data: Partial<BankAccountVerificationRequestRow> }) => {
          const rows = getData().bankAccountVerificationRequests.filter((r) => matches(r, where));
          for (const row of rows) Object.assign(row, data);
          return { count: rows.length };
        },
      },
      bankAccountRevocation: {
        findFirst: async ({ where = {}, orderBy }: { where?: Where; orderBy?: Record<string, 'asc' | 'desc'> } = {}) => {
          const rows = ordered(getData().bankAccountRevocations.filter((r) => matches(r, where)), orderBy);
          return rows.length > 0 ? { ...rows[0] } : null;
        },
        findMany: async ({ where = {}, orderBy }: { where?: Where; orderBy?: Record<string, 'asc' | 'desc'> } = {}) =>
          ordered(getData().bankAccountRevocations.filter((r) => matches(r, where)), orderBy).map((r) => ({ ...r })),
        create: async ({
          data,
        }: {
          data: Pick<BankAccountRevocationRow, 'bankAccountId' | 'action' | 'reason' | 'actorId'> & { createdAt?: Date };
        }) => {
          const row: BankAccountRevocationRow = {
            id: `bank-account-revocation-${nextId++}`,
            createdAt: new Date(),
            ...data,
          };
          getData().bankAccountRevocations.push(row);
          return { ...row };
        },
      },
      user: {
        findUnique: async ({ where }: { where: Where }) => {
          const row = users.find((u) => matches(u, where));
          return row ? { ...row } : null;
        },
        findUniqueOrThrow: async ({ where }: { where: Where }) => {
          const row = users.find((u) => matches(u, where));
          if (!row) throw new Error('No User found');
          return { ...row };
        },
        // How an account is found by its address now: the lookup HMAC, never a
        // unique field on the address (ADR 0012 dropped the plaintext column,
        // and the HMAC is the only thing an equality search can use).
        findFirst: async ({ where }: { where: Where }) => {
          const row = users.find((u) => matches(u, where));
          return row ? { ...row } : null;
        },
      },
      usageReport: {
        // Answers only the shape fundraisersExemptFromActiveLimit asks.
        findMany: async ({ where }: { where: { sandbox: boolean; disputedAt: null; payout: { campaign: { isDemo: boolean; creatorId: { in: string[] } } } } }) =>
          (seed.usageReports ?? [])
            .filter((r) => r.sandbox === where.sandbox && r.disputedAt === where.disputedAt)
            .filter((r) => (r.isDemo ?? false) === where.payout.campaign.isDemo)
            .filter((r) => r.creatorId !== null && where.payout.campaign.creatorId.in.includes(r.creatorId))
            .map((r) => ({ payout: { campaign: { creatorId: r.creatorId } } })),
      },
      payout: {
        count: async ({ where }: { where: Where }) =>
          getData().payouts.filter((p) => matches(p, where)).length,
      },
      // No Platform Fee rule or threshold is ever seeded here (prd-compliance
      // 17): resolvePlatformFeeBasis always reads null and falls back to
      // 0 bps / 0 threshold, which is exactly right for tests that are not
      // themselves about the Platform Fee -- see platform-fee-config.test.ts
      // and route.test.ts under src/app/api/donations/ and src/app/api/
      // admin/platform-fee/ for the module's own coverage.
      platformFeeRule: {
        findFirst: async () => null,
      },
      escrowHoldSetting: { findFirst: async () => null },
      platformFeeThreshold: {
        findFirst: async () => null,
      },
      // No Admin provider choice is seeded (prd-compliance 39): with none, the
      // deployment's PAYMENT_PROVIDER applies, which is what every test that is
      // not about the choice needs.
      paymentProviderSetting: {
        findFirst: async () => null,
      },
      // No Payment is seeded here, so the public progress figure has no beta
      // Gross to take back out of a Campaign's counter (counted-payment.ts).
      payment: {
        findMany: async () => [],
      },
      // No abuse threshold is seeded unless a test says so (prd-compliance
      // 38); with none, resolveAbuseThresholds answers the PRD's own numbers,
      // which is what every test that is not about the thresholds needs. Same
      // argument as the Platform Fee rows above.
      abuseThreshold: {
        findMany: async ({ orderBy }: { orderBy?: { setAt: string } } = {}) => {
          const rows = [...abuseThresholds];
          if (orderBy?.setAt === 'desc') rows.sort((a, b) => b.setAt.localeCompare(a.setAt));
          return rows;
        },
      },
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join('?');
        const table = /FROM "(\w+)" WHERE id = \? FOR UPDATE/.exec(sql)?.[1];
        if (!table) throw new Error(`in-memory db does not understand: ${sql}`);
        lockRow(getData, table, String(values[0]));
        return [{ id: values[0] }];
      },
      // Only `LOCK TABLE "<Table>" IN SHARE ROW EXCLUSIVE MODE`, recorded as
      // "<Table>:*". The stand-in runs one command at a time, so the lock
      // itself has nothing to serialise; taking it is what is observable.
      $executeRaw: async (strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        const table = /^LOCK TABLE "(\w+)" IN SHARE ROW EXCLUSIVE MODE$/.exec(sql)?.[1];
        if (!table) throw new Error(`in-memory db does not understand: ${sql}`);
        rowLocks.push(`${table}:*`);
        return 0;
      },
      notification: {
        create: async ({ data }: { data: Omit<NotificationRow, 'id' | 'link'> & { link?: string | null } }) => {
          const row: NotificationRow = { id: `notification-${nextId++}`, link: null, ...data };
          getData().notifications.push(row);
          return { ...row };
        },
      },
    };
  }

  const prisma = {
    ...client(() => committed),
    $transaction: async <T>(callback: (tx: unknown) => Promise<T>): Promise<T> => {
      const working = clone(committed);
      const result = await callback(client(() => working));
      committed = working;
      return result;
    },
  };

  const committedBackend = () => drizzleBackend(() => committed);
  const db = {
    ...drizzleOver(committedBackend),
    async transaction<T>(callback: (tx: unknown) => Promise<T>): Promise<T> {
      const working = clone(committed);
      const result = await callback(drizzleOver(() => drizzleBackend(() => working)));
      committed = working;
      return result;
    },
  };

  return {
    prisma,
    /** The same database for code on Drizzle (`@/db`). */
    db,
    /** Committed rows only: what a later request would see. */
    get campaigns() {
      return committed.campaigns;
    },
    get statusChanges() {
      return committed.statusChanges;
    },
    get notifications() {
      return committed.notifications;
    },
    get cancellationRequests() {
      return committed.cancellationRequests;
    },
    get campaignFlags() {
      return committed.campaignFlags;
    },
    get verificationRequests() {
      return committed.verificationRequests;
    },
    get checklistItems() {
      return committed.checklistItems;
    },
    get checklistAudits() {
      return committed.checklistAudits;
    },
    get documents() {
      return committed.documents;
    },
    get identityVerifications() {
      return committed.identityVerifications;
    },
    get partnerOrganisations() {
      return committed.partnerOrganisations;
    },
    get fundraisingPermits() {
      return committed.fundraisingPermits;
    },
    get kindAuthorisations() {
      return committed.kindAuthorisations;
    },
    get partnerOrganisationAudits() {
      return committed.partnerOrganisationAudits;
    },
    get bankAccounts() {
      return committed.bankAccounts;
    },
    get bankAccountVerificationRequests() {
      return committed.bankAccountVerificationRequests;
    },
    get bankAccountRevocations() {
      return committed.bankAccountRevocations;
    },
    bankAccount(id = 'bank-account-1') {
      const row = committed.bankAccounts.find((a) => a.id === id);
      if (!row) throw new Error(`no bank account ${id}`);
      return row;
    },
    campaignFlag(id = 'flag-1') {
      const row = committed.campaignFlags.find((f) => f.id === id);
      if (!row) throw new Error(`no campaign flag ${id}`);
      return row;
    },
    /** Every row lock taken, committed or not, as "<Table>:<id>". */
    get rowLocks() {
      return rowLocks;
    },
    cancellationRequest(id = 'request-1') {
      const row = committed.cancellationRequests.find((r) => r.id === id);
      if (!row) throw new Error(`no cancellation request ${id}`);
      return row;
    },
    campaign(id = 'campaign-1') {
      const row = committed.campaigns.find((c) => c.id === id);
      if (!row) throw new Error(`no campaign ${id}`);
      return row;
    },
    /**
     * Simulate another request committing a change just before our next
     * predicated Campaign write (`updateMany`). A plain `update` of a locked
     * row does not consult it, since no competitor can commit inside the lock.
     */
    beforeNextCampaignWrite(interleave: (data: Data) => void) {
      pendingInterleave = interleave;
    },
    /** Simulate another request committing while we wait for the next row lock. */
    beforeNextRowLock(interleave: (data: Data) => void) {
      pendingLockInterleave = interleave;
    },
  };
}
