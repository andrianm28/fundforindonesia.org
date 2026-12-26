import type { PartnershipBudgetRange, PartnershipInquiryStatus, Sector } from '@/generated/prisma/client';
import {
  sealInquiryCompanyAddress,
  sealInquiryCompanyNpwp,
  sealInquiryContactEmail,
  sealInquiryContactPhone,
} from '@/lib/contact-fields';

/**
 * Rows for Partnership Inquiry tests, seeded into a real database
 * (./inquiry-world.ts). The contact, address and NPWP columns hold ciphertext,
 * sealed the way the create path seals them, never plaintext.
 */

export type InquiryRow = {
  id: string;
  programId: string;
  companyName: string;
  contactName: string;
  needs: string;
  status: PartnershipInquiryStatus;
  budgetRange: PartnershipBudgetRange | null;
  periodStart: string | null;
  periodEnd: string | null;
  picId: string | null;
  createdAt: Date;
  updatedAt: Date;
} & Record<string, unknown>;

export type InquiryChangeRow = {
  id: string;
  inquiryId: string;
  fromStatus: PartnershipInquiryStatus;
  toStatus: PartnershipInquiryStatus;
  actedById: string;
  actedAt: Date;
  note: string | null;
  picChanged: boolean;
  picFromId: string | null;
  picToId: string | null;
};

export type UserRow = { id: string; name: string };

export type ProgramOfInquiry = {
  id: string;
  slug: string;
  title: string;
  sector: Sector;
};

export type DocumentRow = {
  id: string;
  partnershipInquiryId: string;
  label: string;
  contentType: string;
  sizeBytes: number;
  uploadedAt: Date;
  checklistItemId: null;
};

export function inquiryRow(
  overrides: Partial<InquiryRow> & { contactEmail?: string; contactPhone?: string | null; companyAddress?: string; companyNpwp?: string } = {},
): InquiryRow {
  const { contactEmail, contactPhone, companyAddress, companyNpwp, ...rest } = overrides;
  return {
    id: 'inquiry-1',
    programId: 'program-1',
    companyName: 'PT Sinar Abadi',
    contactName: 'Rina Wijaya',
    needs: 'Kami ingin mendanai logistic dan mobilitas tim kesehatan untuk 12 bulan.',
    status: 'NEW',
    budgetRange: null,
    periodStart: null,
    periodEnd: null,
    picId: null,
    createdAt: new Date('2026-09-27T00:00:00Z'),
    updatedAt: new Date('2026-09-27T00:00:00Z'),
    ...sealInquiryContactEmail(contactEmail ?? 'rina@sinarabadi.test'),
    ...sealInquiryContactPhone(contactPhone === undefined ? '+62 812 3456 7890' : contactPhone),
    ...sealInquiryCompanyAddress(companyAddress ?? null),
    ...sealInquiryCompanyNpwp(companyNpwp ?? null),
    ...rest,
  };
}

export function inquiryChangeRow(overrides: Partial<InquiryChangeRow> = {}): InquiryChangeRow {
  return {
    id: 'change-1',
    inquiryId: 'inquiry-1',
    fromStatus: 'NEW',
    toStatus: 'CONTACTED',
    actedById: 'admin-1',
    actedAt: new Date('2026-09-28T00:00:00Z'),
    note: null,
    picChanged: false,
    picFromId: null,
    picToId: null,
    ...overrides,
  };
}

export function userRow(overrides: Partial<UserRow> = {}): UserRow {
  return { id: 'admin-1', name: 'Dewi Partnership', ...overrides };
}

export function programOfInquiry(overrides: Partial<ProgramOfInquiry> = {}): ProgramOfInquiry {
  return {
    id: 'program-1',
    slug: 'klinik-keliling-pesisir',
    title: 'Klinik Keliling Pesisir',
    sector: 'HEALTH',
    ...overrides,
  };
}

export function proposalRow(overrides: Partial<DocumentRow> = {}): DocumentRow {
  return {
    id: 'doc-1',
    partnershipInquiryId: 'inquiry-1',
    label: 'Proposal kolaborasi',
    contentType: 'application/pdf',
    sizeBytes: 1234,
    uploadedAt: new Date('2026-09-27T00:00:00Z'),
    checklistItemId: null,
    ...overrides,
  };
}
