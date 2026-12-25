import { and, asc, desc, eq, exists, inArray, isNull, lte, max, sql } from 'drizzle-orm';
import type { Database } from '@/db';
import { updateWithContact } from '@/db/contact-writes';
import { isUniqueViolation } from '@/db/errors';
import {
  company as companyTable,
  companyMembership,
  document as documentTable,
  partnershipInquiry,
  partnershipInquiryStatusChange,
  program as programTable,
  user as userTable,
} from '@/db/schema';
import type { PrismaClient } from '@/generated/prisma/client';
import { readUserEmail } from './contact-fields';
import { unlink } from 'fs/promises';
import { absoluteStoragePath, documentRoot } from './documents';
import type { Mailer } from './mail';
import { createPartnershipInquiry } from './partnership-inquiries';
import {
  INITIAL_INQUIRY_STATUS,
  INQUIRY_STATUS_LABEL,
  type PartnershipBudgetRangeValue,
  type PartnershipInquiryStatusValue,
} from './partnership-inquiry-status';
import { SECTOR_LABEL, slugifyTitle, type SectorValue } from './programs';

/**
 * Tim CSR accounts (ticket E9/01, tahap 2; CONTEXT.md, Tim CSR; owner's
 * decisions of 2026-10-04):
 *
 * (a) The account is a person (an ordinary User) plus a membership in one
 *     company; several people share a company. It is NOT an Assignment: a
 *     Tim CSR holds no role and carries no Campaign, Payout or Verification
 *     Request (ADR 0005).
 * (b) Verification is light and derived: a membership counts only while the
 *     user's email is verified AND its domain equals the company's domain.
 *     Nothing about "verified" is stored, so it cannot outlive either fact.
 *     A free-mail domain can never be a company domain.
 * (c) A verified member files Partnership Inquiries for the company, reads the
 *     company's Inquiries with their status history, and downloads an impact
 *     report of the Programs the company funded.
 * (d) Contact data is kept while the company is active and for two years after
 *     its last activity, then anonymised (anonymiseExpiredCompanies).
 *
 * PRIVACY. Every read here starts from the caller's own verified membership
 * and filters by that membership's company id; there is no function that takes
 * a company id from a caller. A caller who is not a verified member gets
 * CsrNotMemberError, which the routes answer as a literal 404 (owner rule),
 * the same answer for "not a member", "not signed in" and "no such thing".
 *
 * FUNDING LINK. Nothing in the schema ties a company's money to a Program: a
 * ManualContribution names a Program or Campaign but no company. So "the
 * Programs funded by the company" is read as the Programs of the company's own
 * Inquiries that reached DONE ("Selesai"), the only status in which the
 * partnership team has concluded the collaboration. If funding is ever
 * recorded against a company, replace fundedProgramsOf.
 */

// ==================== Refusals ====================

export class InvalidCompanyInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidCompanyInputError';
  }
}

/** Creating a company needs an email address its owner has proven. */
export class CompanyEmailNotVerifiedError extends Error {
  constructor() {
    super('Verifikasi email Anda dulu sebelum mendaftarkan perusahaan.');
    this.name = 'CompanyEmailNotVerifiedError';
  }
}

/** The caller is not a verified member of any company. Always answered as 404. */
export class CsrNotMemberError extends Error {
  constructor() {
    super('Not Found');
    this.name = 'CsrNotMemberError';
  }
}

export function csrErrorToHttp(error: unknown): { status: number; error: string } | null {
  if (error instanceof CsrNotMemberError) return { status: 404, error: 'Not Found' };
  if (error instanceof InvalidCompanyInputError) return { status: 400, error: error.message };
  if (error instanceof CompanyEmailNotVerifiedError) return { status: 403, error: error.message };
  return null;
}

// ==================== Email domain rule ====================

/** Providers anyone can open a mailbox on (free or disposable); none of them identifies a company. */
const FREE_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com',
  'googlemail.com',
  'ymail.com',
  'rocketmail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'pm.me',
  'mail.com',
  'gmx.com',
  'gmx.net',
  'zoho.com',
  'yandex.com',
  'yandex.ru',
  'mail.ru',
  'tutanota.com',
  'fastmail.com',
  'web.de',
  'qq.com',
  '163.com',
  '126.com',
  'naver.com',
  // Disposable inboxes: anyone can open one for a minute, which proves nothing.
  'mailinator.com',
  'guerrillamail.com',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamail.biz',
  'sharklasers.com',
  'grr.la',
  '10minutemail.com',
  'temp-mail.org',
  'tempmail.com',
  'yopmail.com',
  'throwawaymail.com',
  'trashmail.com',
  'dispostable.com',
  'getnada.com',
  'maildrop.cc',
  'fakeinbox.com',
  'mailnesia.com',
  'mohmal.com',
  '1secmail.com',
  'emailondeck.com',
  'tempmailo.com',
  'jetable.org',
]);

/** Providers that sell a mailbox under many country suffixes. */
const FREE_MAIL_FAMILIES = ['yahoo', 'hotmail', 'outlook', 'live', 'gmx'] as const;

/** The lowercase domain of an address, or null when it is not one. */
export function emailDomainOf(email: string): string | null {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at <= 0) return null;
  const domain = trimmed.slice(at + 1);
  return /^[^\s@.]+(\.[^\s@.]+)+$/.test(domain) ? domain : null;
}

export function isFreeMailDomain(domain: string): boolean {
  const d = domain.trim().toLowerCase();
  if (FREE_MAIL_DOMAINS.has(d)) return true;
  const labels = d.split('.');
  // yahoo.com, yahoo.co.id, outlook.co.id; but not live.acme.co.id, a company
  // that merely starts with a provider's name.
  const countrySuffix = labels.length === 3 && ['co', 'com', 'net', 'org'].includes(labels[1]);
  return FREE_MAIL_FAMILIES.some((family) => labels[0] === family && (labels.length === 2 || countrySuffix));
}

/** The company domain an address stands for, or a refusal. */
export function companyDomainFor(email: string): string {
  const domain = emailDomainOf(email);
  if (domain === null) throw new InvalidCompanyInputError('Email Anda tidak memiliki domain yang valid.');
  if (isFreeMailDomain(domain)) {
    throw new InvalidCompanyInputError('Gunakan email perusahaan Anda; alamat email gratis seperti Gmail atau Yahoo tidak dapat mewakili perusahaan.');
  }
  return domain;
}

// ==================== Membership ====================

const MAX_COMPANY_NAME_LENGTH = 200;

export type MembershipView = {
  companyId: string;
  companyName: string;
  verified: boolean;
};

type MemberContext = {
  userId: string;
  companyId: string;
  companyName: string;
  userName: string;
  userEmail: string;
};

/**
 * The caller's verified membership, or null. Verified means the user's email
 * is verified, its domain is the company's, and the company is not anonymised.
 */
async function verifiedMemberOf(db: Database, userId: string): Promise<MemberContext | null> {
  const [membership] = await db
    .select({
      companyId: companyTable.id,
      companyName: companyTable.name,
      emailDomain: companyTable.emailDomain,
      anonymisedAt: companyTable.anonymisedAt,
      userName: userTable.name,
      emailVerifiedAt: userTable.emailVerifiedAt,
      emailCiphertext: userTable.emailCiphertext,
      emailKeyId: userTable.emailKeyId,
    })
    .from(companyMembership)
    .innerJoin(companyTable, eq(companyTable.id, companyMembership.companyId))
    .innerJoin(userTable, eq(userTable.id, companyMembership.userId))
    .where(eq(companyMembership.userId, userId))
    .limit(1);
  if (!membership || membership.anonymisedAt !== null || membership.emailVerifiedAt === null) return null;
  const email = readUserEmail(membership);
  if (email === null || emailDomainOf(email) !== membership.emailDomain) return null;
  return {
    userId,
    companyId: membership.companyId,
    companyName: membership.companyName,
    userName: membership.userName,
    userEmail: email,
  };
}

/** Whether the caller is a verified member, for a page deciding between 404 and content. */
export async function isVerifiedMember(db: Database, userId: string): Promise<boolean> {
  return (await verifiedMemberOf(db, userId)) !== null;
}

async function requireMember(db: Database, userId: string | null | undefined): Promise<MemberContext> {
  const member = userId ? await verifiedMemberOf(db, userId) : null;
  if (!member) throw new CsrNotMemberError();
  return member;
}

function cleanCompanyName(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new InvalidCompanyInputError('Nama perusahaan wajib diisi.');
  }
  const name = value.trim();
  if (name.length > MAX_COMPANY_NAME_LENGTH) {
    throw new InvalidCompanyInputError(`Nama perusahaan paling panjang ${MAX_COMPANY_NAME_LENGTH} karakter.`);
  }
  return name;
}

/**
 * Puts the user in the company of their own email domain, creating it when
 * there is none.
 *
 * The domain is never taken from the caller: it is the domain of the user's
 * own address, so nobody can join (or name) a company whose domain they do not
 * hold. Creating needs a verified email and a name; joining an existing
 * company needs neither, but an unverified member is not yet verified and sees
 * nothing until the address is confirmed. Repeating the call is harmless.
 */
export async function joinCompany(
  db: Database,
  userId: string,
  input: { companyName?: unknown },
): Promise<MembershipView & { created: boolean }> {
  const [user] = await db
    .select({
      emailVerifiedAt: userTable.emailVerifiedAt,
      emailCiphertext: userTable.emailCiphertext,
      emailKeyId: userTable.emailKeyId,
    })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .limit(1);
  if (!user) throw new CsrNotMemberError();
  // Before any company is looked up or named: an unverified address gets the
  // same refusal whether or not the company exists, so this route cannot be
  // used to find out which companies are on the platform.
  if (user.emailVerifiedAt === null) throw new CompanyEmailNotVerifiedError();
  const email = readUserEmail(user);
  if (email === null) throw new InvalidCompanyInputError('Email Anda tidak memiliki domain yang valid.');
  const domain = companyDomainFor(email);

  const [existing] = await db
    .select({
      id: companyTable.id,
      name: companyTable.name,
      emailDomain: companyTable.emailDomain,
      anonymisedAt: companyTable.anonymisedAt,
    })
    .from(companyMembership)
    .innerJoin(companyTable, eq(companyTable.id, companyMembership.companyId))
    .where(eq(companyMembership.userId, userId))
    .limit(1);
  if (existing) {
    // A membership on a domain that is no longer the user's own, or on an
    // anonymised company, is not theirs to read or to be told about.
    if (existing.emailDomain !== domain || existing.anonymisedAt !== null) throw new CsrNotMemberError();
    return { companyId: existing.id, companyName: existing.name, verified: true, created: false };
  }

  // One transaction for finding or (re)creating the company and adding the
  // member. The company row is locked FOR UPDATE first, which serialises this
  // with the retention job: it cannot anonymise a company between a member
  // being added and the company being counted as active.
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await db.transaction(async (tx) => {
        const { rows } = await tx.execute<{ id: string }>(
          sql`SELECT id FROM "Company" WHERE "emailDomain" = ${domain} FOR UPDATE`,
        );
        let company: typeof companyTable.$inferSelect | undefined;
        if (rows.length > 0) {
          [company] = await tx.select().from(companyTable).where(eq(companyTable.id, rows[0].id)).limit(1);
          if (!company) throw new Error(`Company ${rows[0].id} disappeared while locked`);
        }
        let created = false;
        if (!company || company.anonymisedAt !== null) {
          const name = cleanCompanyName(input.companyName);
          const at = new Date();
          if (company) {
            // A reactivated company starts clean: Inquiries anonymised in its
            // previous life are detached so new members never see them.
            await updateWithContact(tx, 'partnershipInquiry', eq(partnershipInquiry.companyId, company.id), {
              companyId: null,
              updatedAt: at,
            });
            [company] = await tx
              .update(companyTable)
              .set({ name, anonymisedAt: null, updatedAt: at })
              .where(eq(companyTable.id, company.id))
              .returning();
          } else {
            [company] = await tx
              .insert(companyTable)
              .values({ name, emailDomain: domain, createdAt: at, updatedAt: at })
              .returning();
          }
          created = true;
        }
        // The membership row's createdAt is what keeps retention from
        // counting a company just reactivated or joined as idle.
        await tx.insert(companyMembership).values({ companyId: company!.id, userId, createdAt: new Date() });
        return { companyId: company!.id, companyName: company!.name, verified: true, created };
      });
    } catch (error) {
      // Two people founding the same domain at once: the loser retries as a joiner.
      if (isUniqueViolation(error) && attempt === 0) continue;
      throw error;
    }
  }
}

// ==================== Inquiries ====================

/**
 * A member files an Inquiry for the company, as themselves. `prisma` is only
 * for createPartnershipInquiry, which is still Prisma; drizzle-migration 05
 * removes it.
 */
export async function submitCompanyInquiry(
  db: Database,
  prisma: PrismaClient,
  userId: string | null | undefined,
  input: {
    programId: unknown;
    needs: unknown;
    contactPhone?: unknown;
    /** pks-pemenuhan/17: the same optional fields the public form takes. */
    budgetRange?: unknown;
    periodStart?: unknown;
    periodEnd?: unknown;
    companyAddress?: unknown;
    companyNpwp?: unknown;
  },
  mailer?: Mailer,
  proposal?: { bytes: Uint8Array; declaredType: string; size: number },
) {
  const member = await requireMember(db, userId);
  return createPartnershipInquiry(
    prisma,
    {
      programId: input.programId,
      companyName: member.companyName,
      contactName: member.userName,
      contactEmail: member.userEmail,
      contactPhone: input.contactPhone,
      needs: input.needs,
      budgetRange: input.budgetRange,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      companyAddress: input.companyAddress,
      companyNpwp: input.companyNpwp,
    },
    mailer,
    undefined,
    { companyId: member.companyId, proposal, uploadedById: member.userId },
  );
}

export type CompanyInquiryView = {
  id: string;
  program: { id: string; slug: string; title: string; sector: SectorValue };
  needs: string;
  contactName: string;
  budgetRange: PartnershipBudgetRangeValue | null;
  periodStart: string | null;
  periodEnd: string | null;
  status: PartnershipInquiryStatusValue;
  statusLabel: string;
  createdAt: Date;
  /** Oldest first; begins with the submission itself. Never names who moved it. */
  history: Array<{ status: PartnershipInquiryStatusValue; label: string; at: Date }>;
};

/**
 * The company's own Inquiries, newest first, each with its status history.
 * Contact email and phone are not part of the view, and neither is the
 * partnership team member who moved a status.
 */
export async function listCompanyInquiries(
  db: Database,
  userId: string | null | undefined,
): Promise<{ companyName: string; inquiries: CompanyInquiryView[] }> {
  const member = await requireMember(db, userId);
  const rows = await db.query.partnershipInquiry.findMany({
    where: eq(partnershipInquiry.companyId, member.companyId),
    orderBy: [desc(partnershipInquiry.createdAt), desc(partnershipInquiry.id)],
    columns: {
      id: true,
      needs: true,
      contactName: true,
      budgetRange: true,
      periodStart: true,
      periodEnd: true,
      status: true,
      createdAt: true,
    },
    with: {
      program: { columns: { id: true, slug: true, title: true, sector: true } },
      partnershipInquiryStatusChanges: {
        orderBy: [asc(partnershipInquiryStatusChange.actedAt), asc(partnershipInquiryStatusChange.id)],
        columns: { fromStatus: true, toStatus: true, actedAt: true },
      },
    },
  });
  return {
    companyName: member.companyName,
    inquiries: rows.map((row) => ({
      id: row.id,
      program: row.program,
      needs: row.needs,
      contactName: row.contactName,
      budgetRange: row.budgetRange,
      periodStart: row.periodStart,
      periodEnd: row.periodEnd,
      status: row.status,
      statusLabel: INQUIRY_STATUS_LABEL[row.status],
      createdAt: row.createdAt,
      history: [
        { status: INITIAL_INQUIRY_STATUS, label: INQUIRY_STATUS_LABEL[INITIAL_INQUIRY_STATUS], at: row.createdAt },
        // Only changes of stage: a PIC assignment or an internal note is the
        // partnership team's own, and the company sees neither.
        ...row.partnershipInquiryStatusChanges
          .filter((c) => c.fromStatus !== c.toStatus)
          .map((c) => ({ status: c.toStatus, label: INQUIRY_STATUS_LABEL[c.toStatus], at: c.actedAt })),
      ],
    })),
  };
}

// ==================== Impact report ====================

export type ImpactReportProgram = {
  title: string;
  sector: SectorValue;
  location: string;
  beneficiaries: string;
  problem: string;
  activities: string;
  budget: number;
  timeline: string;
  kpis: string[];
  impactReport: string | null;
  reportedAmount: number;
  reportedAsOf: Date | null;
};

export type CompanyImpactReport = {
  companyName: string;
  generatedAt: Date;
  programs: ImpactReportProgram[];
};

/**
 * The Programs the company is taken to have funded: those of its own Inquiries
 * that reached DONE (see FUNDING LINK above). Program columns are selected by
 * name; nothing that can carry a donor (reportedNote, Manual Contributions,
 * Donations) is read.
 */
async function fundedProgramsOf(db: Database, companyId: string): Promise<ImpactReportProgram[]> {
  const rows = await db
    .select({
      title: programTable.title,
      sector: programTable.sector,
      location: programTable.location,
      beneficiaries: programTable.beneficiaries,
      problem: programTable.problem,
      activities: programTable.activities,
      budget: programTable.budget,
      timeline: programTable.timeline,
      kpis: programTable.kpis,
      impactReport: programTable.impactReport,
      reportedAmount: programTable.reportedAmount,
      reportedAsOf: programTable.reportedAsOf,
    })
    .from(programTable)
    .where(
      exists(
        db
          .select({ id: partnershipInquiry.id })
          .from(partnershipInquiry)
          .where(
            and(
              eq(partnershipInquiry.programId, programTable.id),
              eq(partnershipInquiry.companyId, companyId),
              eq(partnershipInquiry.status, 'DONE'),
            ),
          ),
      ),
    )
    .orderBy(asc(programTable.title), asc(programTable.id));
  // A NULL list reads as empty, as Prisma read it.
  return rows.map((row) => ({ ...row, kpis: row.kpis ?? [] }));
}

export async function buildCompanyImpactReport(
  db: Database,
  userId: string | null | undefined,
  now: Date = new Date(),
): Promise<CompanyImpactReport> {
  const member = await requireMember(db, userId);
  return { companyName: member.companyName, generatedAt: now, programs: await fundedProgramsOf(db, member.companyId) };
}

function rupiah(amount: number): string {
  return `Rp${amount.toLocaleString('id-ID')}`;
}

/** The report as a Markdown document: Program facts only. */
export function renderImpactReportMarkdown(report: CompanyImpactReport): string {
  const lines = [
    `# Laporan Dampak Program: ${report.companyName}`,
    '',
    `Dibuat ${report.generatedAt.toISOString().slice(0, 10)}. Memuat Program yang kolaborasinya dengan ${report.companyName} telah selesai; hanya data Program, tanpa data donatur.`,
    '',
  ];
  if (report.programs.length === 0) {
    lines.push('Belum ada Program dengan kolaborasi yang selesai.', '');
  }
  for (const program of report.programs) {
    lines.push(
      `## ${program.title}`,
      '',
      `- Sektor: ${SECTOR_LABEL[program.sector]}`,
      `- Lokasi: ${program.location}`,
      `- Penerima manfaat: ${program.beneficiaries}`,
      `- Anggaran: ${rupiah(program.budget)}`,
      `- Jadwal: ${program.timeline}`,
    );
    if (program.reportedAsOf) {
      lines.push(`- Total dana yang tercatat pada Program ini (bukan kontribusi perusahaan): ${rupiah(program.reportedAmount)} (per ${program.reportedAsOf.toISOString().slice(0, 10)})`);
    }
    lines.push('', '### Masalah', '', program.problem, '', '### Kegiatan', '', program.activities, '');
    if (program.kpis.length > 0) {
      lines.push('### KPI', '', ...program.kpis.map((k) => `- ${k}`), '');
    }
    lines.push('### Laporan dampak', '', program.impactReport ?? 'Belum ada laporan dampak untuk Program ini.', '');
  }
  return lines.join('\n');
}

export function impactReportFilename(companyName: string): string {
  return `laporan-dampak-${slugifyTitle(companyName)}.md`;
}

// ==================== Retention ====================

/** Contact data is kept this long after a company's last activity. */
export const COMPANY_RETENTION_YEARS = 2;

const ANONYMISED_NAME = '[dianonimkan]';
const ANONYMISED_KEY_ID = 'anonymised';

export type CompanyRetentionResult = {
  consideredCount: number;
  anonymisedCount: number;
  /** Inquiries of the public form (no company) anonymised on their own, by age. */
  anonymisedInquiryCount?: number;
};

/** How many public-form Inquiries one transaction anonymises. */
const PUBLIC_INQUIRY_BATCH = 200;

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * How long a retention transaction waits for one lock. It had a Prisma
 * `timeout` of this length, so a lock wait could last that long; without this
 * it would give up after LOCK_TIMEOUT_MS (src/db/safeguards.ts).
 */
const RETENTION_LOCK_TIMEOUT_MS = 30_000;

async function waitForRetentionLocks(tx: Tx): Promise<void> {
  await tx.execute(sql.raw(`set local lock_timeout = ${RETENTION_LOCK_TIMEOUT_MS}`));
}

/**
 * Anonymises the given Inquiries and erases their proposal files. The
 * proposal is the company's own text and letterhead, so it goes with the
 * contact data; the Document row stays (documents are never deleted, decision
 * 03, and Document_one_owner / onDelete Restrict forbid dropping it under the
 * Inquiry), with its path and size as metadata and no bytes behind it. A read
 * of it then finds no file and answers the same 404 as for any missing
 * document. Files go before the row update inside the transaction, and a file
 * already gone is fine, so a rerun after a failed commit finishes the job.
 *
 * The contact columns are NOT NULL, so the email columns take placeholders and
 * `contactAnonymisedAt` marks the rows; the HMAC placeholder is unique per row
 * so nothing links two anonymised rows.
 */
async function anonymiseInquiries(tx: Tx, inquiryIds: string[], now: Date): Promise<void> {
  if (inquiryIds.length === 0) return;
  const documents = await tx
    .select({ storagePath: documentTable.storagePath })
    .from(documentTable)
    .where(inArray(documentTable.partnershipInquiryId, inquiryIds));
  const root = documentRoot();
  if (root) {
    for (const { storagePath } of documents) {
      const full = absoluteStoragePath(root, storagePath);
      if (!full) continue;
      try {
        await unlink(full);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  // One statement for every Inquiry; the HMAC placeholder is unique per row.
  await tx.execute(sql`
    UPDATE "PartnershipInquiry"
    SET "contactName" = ${ANONYMISED_NAME},
        "contactEmailHmac" = 'anonymised:' || "id",
        "contactEmailHmacKeyId" = ${ANONYMISED_KEY_ID},
        "contactEmailCiphertext" = '',
        "contactEmailKeyId" = ${ANONYMISED_KEY_ID},
        "contactPhoneCiphertext" = NULL,
        "contactPhoneKeyId" = NULL,
        "companyAddressCiphertext" = NULL,
        "companyAddressKeyId" = NULL,
        "companyNpwpCiphertext" = NULL,
        "companyNpwpKeyId" = NULL,
        "contactAnonymisedAt" = ${sql.param(now, partnershipInquiry.contactAnonymisedAt)}
    WHERE "id" IN (${sql.join(
      inquiryIds.map((id) => sql`${id}`),
      sql`, `,
    )}) AND "contactAnonymisedAt" IS NULL`);
}

/**
 * Anonymises every company whose last activity is more than two years old, judged again under a row lock
 * (decision 2026-10-04 (d)). "Active" is read from what is on record, because
 * logins are not tracked: the last activity is the latest of the company's
 * creation, a member joining, and an Inquiry being filed.
 *
 * Per company, in one transaction: its memberships are removed (the people
 * keep their own accounts), and every Inquiry's contact name, email and phone
 * are replaced, and so are the company's address and NPWP, and the proposal
 * files are erased (see anonymiseInquiries). The Inquiry, its Program and its
 * status history stay: they hold no person. Idempotent.
 *
 * Inquiries that belong to no company (the public form has no account) have
 * no company's "last activity" to wait on, so each is anonymised the same way,
 * by itself, once it was filed more than two years ago.
 */
export async function anonymiseExpiredCompanies(
  db: Database,
  now: Date = new Date(),
): Promise<CompanyRetentionResult> {
  const cutoff = new Date(now);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - COMPANY_RETENTION_YEARS);

  const candidates = await db
    .select({ id: companyTable.id })
    .from(companyTable)
    .where(and(isNull(companyTable.anonymisedAt), lte(companyTable.createdAt, cutoff)));

  let anonymisedCount = 0;
  for (const candidate of candidates) {
    const done = await db.transaction(async (tx) => {
      await waitForRetentionLocks(tx);
      // Lock the company, then judge it again: a member may have joined or an
      // Inquiry been filed since the candidate list was read, and a join
      // holds the same lock.
      const { rows: locked } = await tx.execute<{ id: string }>(
        sql`SELECT id FROM "Company" WHERE id = ${candidate.id} AND "anonymisedAt" IS NULL FOR UPDATE`,
      );
      if (locked.length === 0) return false;
      const [company] = await tx
        .select({ createdAt: companyTable.createdAt })
        .from(companyTable)
        .where(eq(companyTable.id, candidate.id))
        .limit(1);
      if (!company) throw new Error(`Company ${candidate.id} disappeared while locked`);
      const [lastInquiry] = await tx
        .select({ createdAt: max(partnershipInquiry.createdAt) })
        .from(partnershipInquiry)
        .where(eq(partnershipInquiry.companyId, candidate.id));
      const [lastMember] = await tx
        .select({ createdAt: max(companyMembership.createdAt) })
        .from(companyMembership)
        .where(eq(companyMembership.companyId, candidate.id));
      const lastActivity = Math.max(
        company.createdAt.getTime(),
        lastInquiry?.createdAt?.getTime() ?? 0,
        lastMember?.createdAt?.getTime() ?? 0,
      );
      if (lastActivity > cutoff.getTime()) return false;

      await tx.delete(companyMembership).where(eq(companyMembership.companyId, candidate.id));
      const inquiries = await tx
        .select({ id: partnershipInquiry.id })
        .from(partnershipInquiry)
        .where(and(eq(partnershipInquiry.companyId, candidate.id), isNull(partnershipInquiry.contactAnonymisedAt)));
      await anonymiseInquiries(tx, inquiries.map((i) => i.id), now);
      await tx.update(companyTable).set({ anonymisedAt: now, updatedAt: new Date() }).where(eq(companyTable.id, candidate.id));
      return true;
    });
    if (done) anonymisedCount += 1;
  }

  let anonymisedInquiryCount = 0;
  for (;;) {
    const batch = await db
      .select({ id: partnershipInquiry.id })
      .from(partnershipInquiry)
      .where(
        and(
          isNull(partnershipInquiry.companyId),
          isNull(partnershipInquiry.contactAnonymisedAt),
          lte(partnershipInquiry.createdAt, cutoff),
        ),
      )
      .orderBy(asc(partnershipInquiry.createdAt))
      .limit(PUBLIC_INQUIRY_BATCH);
    if (batch.length === 0) break;
    await db.transaction(async (tx) => {
      await waitForRetentionLocks(tx);
      await anonymiseInquiries(tx, batch.map((i) => i.id), now);
    });
    anonymisedInquiryCount += batch.length;
    if (batch.length < PUBLIC_INQUIRY_BATCH) break;
  }
  return { consideredCount: candidates.length, anonymisedCount, anonymisedInquiryCount };
}
