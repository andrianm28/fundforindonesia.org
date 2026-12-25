import { asc, eq, sql } from "drizzle-orm";
import type { Database } from "@/db";
import { whereLookup } from "@/db/contact-writes";
import { isUniqueViolation } from "@/db/errors";
import type { DrizzleReader } from "@/db/reader";
import {
  fundraisingPermit,
  kindAuthorisation,
  organisationMember,
  partnerOrganisation,
  partnerOrganisationAuditEntry,
  user,
  type kind as kindEnum,
  type partnerOrganisationAuditAction,
} from "@/db/schema";
import { DomainError, type PartnerOrganisationErrorCode } from "./domain-errors";
import { parseRecordableKind } from "./campaign-kind";
import { requiresKindAuthorisation } from "./collecting-entity";
import { lookupUserEmail, readResponsiblePersonPhone, sealResponsiblePersonPhone } from "./contact-fields";

/**
 * The Verifier's register of Partner Organisations, their Fundraising
 * Permits and their Kind Authorisations (prd-compliance 10, 11; CONTEXT.md,
 * Partner Organisation, Fundraising Permit, Kind Authorisation). A Verifier
 * registers an organisation after checking its legal documents, linked to
 * the one Fundraiser account that acts for it, sets whether it accepts
 * individual Campaigns, records each Fundraising Permit (number, issuer,
 * Kinds covered, valid from and to), and grants each Kind Authorisation (one
 * Kind, a document reference, valid from and to). Nothing is ever deleted;
 * every registration and change writes a PartnerOrganisationAuditEntry with
 * the actor, the time, and the record before and after, in the same
 * transaction.
 *
 * Callers establish the VERIFIER assignment (the routes do, through
 * withAssignmentCheck); these commands take the acting person's id. As with
 * a Campaign they own, a Verifier never acts on an organisation their own
 * account acts for.
 */

export abstract class PartnerOrganisationError extends DomainError {
  abstract override readonly code: PartnerOrganisationErrorCode;
}

/** A malformed or missing field; `field` names it. */
export class InvalidPartnerOrganisationError extends PartnerOrganisationError {
  readonly code = "PARTNER_ORGANISATION_INVALID";
  constructor(message: string, readonly field?: string) {
    super(message);
    this.name = "InvalidPartnerOrganisationError";
  }
}

export class PartnerOrganisationNotFoundError extends PartnerOrganisationError {
  readonly code = "PARTNER_ORGANISATION_NOT_FOUND";
  constructor() {
    super("Partner Organisation tidak ditemukan.");
    this.name = "PartnerOrganisationNotFoundError";
  }
}

export class FundraisingPermitNotFoundError extends PartnerOrganisationError {
  readonly code = "FUNDRAISING_PERMIT_NOT_FOUND";
  constructor() {
    super("Fundraising Permit tidak ditemukan.");
    this.name = "FundraisingPermitNotFoundError";
  }
}

export class KindAuthorisationNotFoundError extends PartnerOrganisationError {
  readonly code = "KIND_AUTHORISATION_NOT_FOUND";
  constructor() {
    super("Kind Authorisation tidak ditemukan.");
    this.name = "KindAuthorisationNotFoundError";
  }
}

/** The account already acts for a Partner Organisation; one account, one organisation. */
export class FundraiserAlreadyLinkedError extends PartnerOrganisationError {
  readonly code = "FUNDRAISER_ALREADY_LINKED";
  constructor() {
    super("Akun ini sudah bertindak atas nama Partner Organisation lain.");
    this.name = "FundraiserAlreadyLinkedError";
  }
}

/**
 * The account sits on an organisation's team (ticket E4). A team member holds
 * no money access, and the account an organisation acts through holds all of
 * it, so one account cannot be both; remove it from the team first.
 */
export class FundraiserOnOrganisationTeamError extends PartnerOrganisationError {
  readonly code = "FUNDRAISER_ON_ORGANISATION_TEAM";
  constructor() {
    super("Akun ini anggota tim sebuah organisasi dan tidak dapat menjadi akun Fundraiser organisasi. Keluarkan dulu dari tim.");
    this.name = "FundraiserOnOrganisationTeamError";
  }
}

/** The Verifier's own account acts, or would act, for this organisation. */
export class OwnPartnerOrganisationError extends PartnerOrganisationError {
  readonly code = "OWN_PARTNER_ORGANISATION_CONFLICT";
  constructor() {
    super(
      "Anda tidak dapat bertindak sebagai Verifier atas Partner Organisation yang diwakili akun Anda sendiri. Tindakan ini harus dilakukan Verifier lain."
    );
    this.name = "OwnPartnerOrganisationError";
  }
}

const MAX_TEXT_LENGTH = 300;

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

type Kind = (typeof kindEnum.enumValues)[number];
type PartnerOrganisationAuditAction = (typeof partnerOrganisationAuditAction.enumValues)[number];
type PartnerOrganisation = typeof partnerOrganisation.$inferSelect;
type KindAuthorisation = typeof kindAuthorisation.$inferSelect;
type FundraisingPermit = Omit<typeof fundraisingPermit.$inferSelect, "kinds"> & { kinds: Kind[] };

/** `kinds` is nullable in Postgres; a permit that names no Kind covers none, as Prisma read it. */
function toPermit(row: typeof fundraisingPermit.$inferSelect): FundraisingPermit {
  return { ...row, kinds: row.kinds ?? [] };
}

function cleanText(raw: unknown, label: string, field: string): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "") throw new InvalidPartnerOrganisationError(`${label} wajib diisi.`, field);
  if (text.length > MAX_TEXT_LENGTH) {
    throw new InvalidPartnerOrganisationError(`${label} maksimal ${MAX_TEXT_LENGTH} karakter.`, field);
  }
  return text;
}

/**
 * An Indonesian telephone number as a Verifier types it: separators (spaces,
 * dashes, dots, brackets) dropped, then `+62`, `62` or `0` followed by 8 to 13
 * digits. Kept as typed otherwise; it is sealed (ADR 0012), never searched.
 */
function cleanPhone(raw: unknown, label: string, field: string): string {
  const typed = typeof raw === "string" ? raw.trim() : "";
  if (typed === "") throw new InvalidPartnerOrganisationError(`${label} wajib diisi.`, field);
  if (typed.length > MAX_TEXT_LENGTH) {
    throw new InvalidPartnerOrganisationError(`${label} maksimal ${MAX_TEXT_LENGTH} karakter.`, field);
  }
  const phone = typed.replace(/[\s\-.()]/g, "");
  if (!/^(\+62|62|0)\d{8,13}$/.test(phone)) {
    throw new InvalidPartnerOrganisationError(`${label} bukan nomor telepon Indonesia yang valid.`, field);
  }
  return phone;
}

function cleanFlag(raw: unknown, label: string, field: string): boolean {
  if (typeof raw !== "boolean") {
    throw new InvalidPartnerOrganisationError(`${label} harus bernilai true atau false.`, field);
  }
  return raw;
}

function cleanDate(raw: unknown, label: string, field: string): Date {
  const date = typeof raw === "string" || raw instanceof Date ? new Date(raw) : new Date(NaN);
  if (Number.isNaN(date.getTime())) {
    throw new InvalidPartnerOrganisationError(`${label} tidak valid.`, field);
  }
  return date;
}

function cleanKinds(raw: unknown): Kind[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new InvalidPartnerOrganisationError("Pilih minimal satu Kind yang dicakup izin.", "kinds");
  }
  const kinds = raw.map((value) => (typeof value === "string" ? parseRecordableKind(value) : null));
  if (kinds.some((kind) => kind === null)) {
    throw new InvalidPartnerOrganisationError("Kind tidak dikenal.", "kinds");
  }
  return Array.from(new Set(kinds as Kind[]));
}

/** The single Kind a Kind Authorisation grants; never `donation`, which needs none. */
function cleanKind(raw: unknown): Kind {
  const kind = typeof raw === "string" ? parseRecordableKind(raw) : null;
  if (!kind) throw new InvalidPartnerOrganisationError("Kind tidak dikenal.", "kind");
  if (!requiresKindAuthorisation(kind)) {
    throw new InvalidPartnerOrganisationError(
      "Kind Authorisation hanya berlaku untuk Zakat, Wakaf, atau Hibah.",
      "kind"
    );
  }
  return kind;
}

function requireWindow(validFrom: Date, validTo: Date): void {
  if (validTo.getTime() < validFrom.getTime()) {
    throw new InvalidPartnerOrganisationError("Akhir masa berlaku tidak boleh sebelum awalnya.", "validTo");
  }
}

// ==================== Audit ====================

/**
 * What an audit entry records of an organisation. The responsible person's
 * phone is a sealed field (ADR 0012) and never enters an audit row; a change to
 * it is recorded as `responsiblePersonPhoneChanged` on the `after` side only.
 */
type OrganisationState = Pick<
  PartnerOrganisation,
  "name" | "fundraiserId" | "acceptsIndividualCampaigns" | "address" | "responsiblePersonName" | "responsiblePersonTitle"
> & { responsiblePersonPhoneChanged?: true };

type PermitState = { number: string; issuer: string; kinds: Kind[]; validFrom: string; validTo: string };

type KindAuthorisationState = { kind: Kind; documentReference: string; validFrom: string; validTo: string };

function organisationState(organisation: OrganisationState): OrganisationState {
  return {
    name: organisation.name,
    fundraiserId: organisation.fundraiserId,
    acceptsIndividualCampaigns: organisation.acceptsIndividualCampaigns,
    address: organisation.address ?? null,
    responsiblePersonName: organisation.responsiblePersonName ?? null,
    responsiblePersonTitle: organisation.responsiblePersonTitle ?? null,
  };
}

function permitState(permit: Pick<FundraisingPermit, "number" | "issuer" | "kinds" | "validFrom" | "validTo">): PermitState {
  return {
    number: permit.number,
    issuer: permit.issuer,
    kinds: [...permit.kinds],
    validFrom: permit.validFrom.toISOString(),
    validTo: permit.validTo.toISOString(),
  };
}

function kindAuthorisationState(
  authorisation: Pick<KindAuthorisation, "kind" | "documentReference" | "validFrom" | "validTo">
): KindAuthorisationState {
  return {
    kind: authorisation.kind,
    documentReference: authorisation.documentReference,
    validFrom: authorisation.validFrom.toISOString(),
    validTo: authorisation.validTo.toISOString(),
  };
}

async function audit(
  tx: Tx,
  entry: {
    organisationId: string;
    permitId?: string;
    kindAuthorisationId?: string;
    action: PartnerOrganisationAuditAction;
    before: OrganisationState | PermitState | KindAuthorisationState | null;
    after: OrganisationState | PermitState | KindAuthorisationState;
    actorId: string;
    now: Date;
  }
): Promise<void> {
  await tx.insert(partnerOrganisationAuditEntry).values({
    partnerOrganisationId: entry.organisationId,
    permitId: entry.permitId ?? null,
    kindAuthorisationId: entry.kindAuthorisationId ?? null,
    action: entry.action,
    before: entry.before ?? undefined,
    after: entry.after,
    actedById: entry.actorId,
    actedAt: entry.now,
  });
}

function same(a: object, b: object): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Locks the organisation row, then reads it, so `before` is the state a
 * change replaces and a permit is never recorded against one being edited.
 */
async function lockOrganisation(tx: Tx, organisationId: string, actorId: string): Promise<PartnerOrganisation> {
  await tx.execute(sql`SELECT id FROM "PartnerOrganisation" WHERE id = ${organisationId} FOR UPDATE`);
  const [organisation] = await tx.select().from(partnerOrganisation).where(eq(partnerOrganisation.id, organisationId)).limit(1);
  if (!organisation) throw new PartnerOrganisationNotFoundError();
  if (organisation.fundraiserId === actorId) throw new OwnPartnerOrganisationError();
  return organisation;
}

/**
 * An organisation as the Verifier's register shows it: the sealed phone columns
 * are dropped and the number decrypted for them, the way the fundraiser's email
 * is (ADR 0012). The only way a row of this table leaves the server, so a
 * ciphertext never reaches a response.
 */
export function toRegisterView<
  T extends Pick<PartnerOrganisation, "responsiblePersonPhoneCiphertext" | "responsiblePersonPhoneKeyId">,
>(organisation: T): Omit<T, "responsiblePersonPhoneCiphertext" | "responsiblePersonPhoneKeyId"> & {
  responsiblePersonPhone: string | null;
} {
  const { responsiblePersonPhoneCiphertext, responsiblePersonPhoneKeyId, ...rest } = organisation;
  return {
    ...rest,
    responsiblePersonPhone: readResponsiblePersonPhone({ responsiblePersonPhoneCiphertext, responsiblePersonPhoneKeyId }),
  };
}

// ==================== Commands ====================

/**
 * Registers a Partner Organisation, linked to the account registered under
 * `fundraiserEmail`, which must not already act for another one.
 */
export async function registerPartnerOrganisation(
  db: Database,
  params: {
    actorId: string;
    name: unknown;
    fundraiserEmail: unknown;
    acceptsIndividualCampaigns: unknown;
    /** Address and the person responsible, recorded at registration (PKS pasal 3.2). */
    address: unknown;
    responsiblePersonName: unknown;
    responsiblePersonTitle: unknown;
    responsiblePersonPhone: unknown;
    now?: Date;
  }
): Promise<PartnerOrganisation> {
  const name = cleanText(params.name, "Nama Partner Organisation", "name");
  const address = cleanText(params.address, "Alamat organisasi", "address");
  const responsiblePersonName = cleanText(params.responsiblePersonName, "Nama penanggung jawab", "responsiblePersonName");
  const responsiblePersonTitle = cleanText(params.responsiblePersonTitle, "Jabatan penanggung jawab", "responsiblePersonTitle");
  const responsiblePersonPhone = cleanPhone(params.responsiblePersonPhone, "Telepon penanggung jawab", "responsiblePersonPhone");
  const email = cleanText(params.fundraiserEmail, "Email akun Fundraiser", "fundraiserEmail");
  const acceptsIndividualCampaigns = cleanFlag(
    params.acceptsIndividualCampaigns,
    "Menaungi Campaign perorangan",
    "acceptsIndividualCampaigns"
  );
  const now = params.now ?? new Date();

  try {
    return await db.transaction(async (tx) => {
      // Through the lookup HMAC, so the Verifier's address finds the account
      // however they typed it, and no account's address is decrypted to be
      // compared (ADR 0012).
      const [account] = await tx
        .select({ id: user.id })
        .from(user)
        .where(whereLookup("user", lookupUserEmail(email)))
        .limit(1);
      if (!account) {
        throw new InvalidPartnerOrganisationError("Tidak ada akun dengan email itu.", "fundraiserEmail");
      }
      if (account.id === params.actorId) throw new OwnPartnerOrganisationError();
      const [linked] = await tx
        .select({ id: partnerOrganisation.id })
        .from(partnerOrganisation)
        .where(eq(partnerOrganisation.fundraiserId, account.id))
        .limit(1);
      if (linked) throw new FundraiserAlreadyLinkedError();
      const [onTeam] = await tx
        .select({ id: organisationMember.id })
        .from(organisationMember)
        .where(eq(organisationMember.userId, account.id))
        .limit(1);
      if (onTeam) throw new FundraiserOnOrganisationTeamError();
      const [organisation] = await tx
        .insert(partnerOrganisation)
        .values({
          name,
          fundraiserId: account.id,
          acceptsIndividualCampaigns,
          registeredById: params.actorId,
          registeredAt: now,
          address,
          responsiblePersonName,
          responsiblePersonTitle,
          ...sealResponsiblePersonPhone(responsiblePersonPhone),
        })
        .returning();
      await audit(tx, {
        organisationId: organisation!.id,
        action: "REGISTERED",
        before: null,
        after: organisationState(organisation!),
        actorId: params.actorId,
        now,
      });
      return organisation!;
    });
  } catch (error) {
    // Two registrations of one account racing: the unique fundraiserId keeps the first.
    if (isUniqueViolation(error)) {
      throw new FundraiserAlreadyLinkedError();
    }
    throw error;
  }
}

/**
 * Renames an organisation or changes whether it accepts individual
 * Campaigns: `name` and `acceptsIndividualCampaigns`, at least one. Its
 * linked account never changes here. A change that leaves it as it was
 * writes no audit entry. Campaigns already naming it keep it; a Campaign
 * still to be approved is judged against the new setting.
 */
export async function updatePartnerOrganisation(
  db: Database,
  params: {
    actorId: string;
    organisationId: string;
    changes: {
      name?: unknown;
      acceptsIndividualCampaigns?: unknown;
      address?: unknown;
      responsiblePersonName?: unknown;
      responsiblePersonTitle?: unknown;
      responsiblePersonPhone?: unknown;
    };
    now?: Date;
  }
): Promise<PartnerOrganisation> {
  const { changes } = params;
  const data: Partial<Pick<OrganisationState, "name" | "acceptsIndividualCampaigns" | "address" | "responsiblePersonName" | "responsiblePersonTitle">> = {};
  if (changes.name !== undefined) data.name = cleanText(changes.name, "Nama Partner Organisation", "name");
  if (changes.acceptsIndividualCampaigns !== undefined) {
    data.acceptsIndividualCampaigns = cleanFlag(
      changes.acceptsIndividualCampaigns,
      "Menaungi Campaign perorangan",
      "acceptsIndividualCampaigns"
    );
  }
  if (changes.address !== undefined) data.address = cleanText(changes.address, "Alamat organisasi", "address");
  if (changes.responsiblePersonName !== undefined) {
    data.responsiblePersonName = cleanText(changes.responsiblePersonName, "Nama penanggung jawab", "responsiblePersonName");
  }
  if (changes.responsiblePersonTitle !== undefined) {
    data.responsiblePersonTitle = cleanText(changes.responsiblePersonTitle, "Jabatan penanggung jawab", "responsiblePersonTitle");
  }
  // Sealed with a fresh random nonce each time, so the ciphertext cannot say
  // whether a number is new: the current one is read back inside the
  // transaction and compared with what was typed.
  const typedPhone =
    changes.responsiblePersonPhone !== undefined
      ? cleanPhone(changes.responsiblePersonPhone, "Telepon penanggung jawab", "responsiblePersonPhone")
      : undefined;
  if (Object.keys(data).length === 0 && typedPhone === undefined) {
    throw new InvalidPartnerOrganisationError("Tidak ada perubahan untuk Partner Organisation.");
  }
  const now = params.now ?? new Date();

  return db.transaction(async (tx) => {
    const current = await lockOrganisation(tx, params.organisationId, params.actorId);
    const before = organisationState(current);
    // The same number typed again is no change: no re-seal, no audit entry.
    const phone = typedPhone !== undefined && typedPhone !== readResponsiblePersonPhone(current) ? typedPhone : undefined;
    if (phone === undefined && same(before, { ...before, ...data })) return current;
    const [organisation] = await tx
      .update(partnerOrganisation)
      .set({ ...data, ...(phone !== undefined && sealResponsiblePersonPhone(phone)) })
      .where(eq(partnerOrganisation.id, current.id))
      .returning();
    await audit(tx, {
      organisationId: current.id,
      action: "UPDATED",
      before,
      after: { ...organisationState(organisation!), ...(phone !== undefined && { responsiblePersonPhoneChanged: true as const }) },
      actorId: params.actorId,
      now,
    });
    return organisation!;
  });
}

/** Records a Fundraising Permit the organisation holds. */
export async function recordFundraisingPermit(
  db: Database,
  params: {
    actorId: string;
    organisationId: string;
    number: unknown;
    issuer: unknown;
    kinds: unknown;
    validFrom: unknown;
    validTo: unknown;
    now?: Date;
  }
): Promise<FundraisingPermit> {
  const number = cleanText(params.number, "Nomor izin", "number");
  const issuer = cleanText(params.issuer, "Penerbit izin", "issuer");
  const kinds = cleanKinds(params.kinds);
  const validFrom = cleanDate(params.validFrom, "Awal masa berlaku", "validFrom");
  const validTo = cleanDate(params.validTo, "Akhir masa berlaku", "validTo");
  requireWindow(validFrom, validTo);
  const now = params.now ?? new Date();

  return db.transaction(async (tx) => {
    const organisation = await lockOrganisation(tx, params.organisationId, params.actorId);
    const [row] = await tx
      .insert(fundraisingPermit)
      .values({
        partnerOrganisationId: organisation.id,
        number,
        issuer,
        kinds,
        validFrom,
        validTo,
        recordedById: params.actorId,
        recordedAt: now,
      })
      .returning();
    const permit = toPermit(row!);
    await audit(tx, {
      organisationId: organisation.id,
      permitId: permit.id,
      action: "PERMIT_RECORDED",
      before: null,
      after: permitState(permit),
      actorId: params.actorId,
      now,
    });
    return permit;
  });
}

/**
 * Corrects or renews a permit: any of `number`, `issuer`, `kinds`,
 * `validFrom` and `validTo`, at least one. A change that leaves it as it
 * was writes no audit entry. Campaigns under it are judged against the new
 * window from the next read, since accepting Donations is computed lazily.
 */
export async function updateFundraisingPermit(
  db: Database,
  params: {
    actorId: string;
    organisationId: string;
    permitId: string;
    changes: { number?: unknown; issuer?: unknown; kinds?: unknown; validFrom?: unknown; validTo?: unknown };
    now?: Date;
  }
): Promise<FundraisingPermit> {
  const { changes } = params;
  const data: Partial<Pick<FundraisingPermit, "number" | "issuer" | "kinds" | "validFrom" | "validTo">> = {};
  if (changes.number !== undefined) data.number = cleanText(changes.number, "Nomor izin", "number");
  if (changes.issuer !== undefined) data.issuer = cleanText(changes.issuer, "Penerbit izin", "issuer");
  if (changes.kinds !== undefined) data.kinds = cleanKinds(changes.kinds);
  if (changes.validFrom !== undefined) data.validFrom = cleanDate(changes.validFrom, "Awal masa berlaku", "validFrom");
  if (changes.validTo !== undefined) data.validTo = cleanDate(changes.validTo, "Akhir masa berlaku", "validTo");
  if (Object.keys(data).length === 0) {
    throw new InvalidPartnerOrganisationError("Tidak ada perubahan untuk Fundraising Permit.");
  }
  const now = params.now ?? new Date();

  return db.transaction(async (tx) => {
    const organisation = await lockOrganisation(tx, params.organisationId, params.actorId);
    const [found] = await tx.select().from(fundraisingPermit).where(eq(fundraisingPermit.id, params.permitId)).limit(1);
    if (!found || found.partnerOrganisationId !== organisation.id) throw new FundraisingPermitNotFoundError();
    const current = toPermit(found);
    const next = { ...current, ...data };
    requireWindow(next.validFrom, next.validTo);
    const before = permitState(current);
    if (same(before, permitState(next))) return current;
    const [row] = await tx.update(fundraisingPermit).set(data).where(eq(fundraisingPermit.id, current.id)).returning();
    const permit = toPermit(row!);
    await audit(tx, {
      organisationId: organisation.id,
      permitId: permit.id,
      action: "PERMIT_UPDATED",
      before,
      after: permitState(permit),
      actorId: params.actorId,
      now,
    });
    return permit;
  });
}

/**
 * Grants a Kind Authorisation the organisation holds for one non-donation
 * Kind (prd-compliance 11; CONTEXT.md, Kind Authorisation).
 */
export async function grantKindAuthorisation(
  db: Database,
  params: {
    actorId: string;
    organisationId: string;
    kind: unknown;
    documentReference: unknown;
    validFrom: unknown;
    validTo: unknown;
    now?: Date;
  }
): Promise<KindAuthorisation> {
  const kind = cleanKind(params.kind);
  const documentReference = cleanText(params.documentReference, "Rujukan dokumen", "documentReference");
  const validFrom = cleanDate(params.validFrom, "Awal masa berlaku", "validFrom");
  const validTo = cleanDate(params.validTo, "Akhir masa berlaku", "validTo");
  requireWindow(validFrom, validTo);
  const now = params.now ?? new Date();

  return db.transaction(async (tx) => {
    const organisation = await lockOrganisation(tx, params.organisationId, params.actorId);
    const [authorisation] = await tx
      .insert(kindAuthorisation)
      .values({
        partnerOrganisationId: organisation.id,
        kind,
        documentReference,
        validFrom,
        validTo,
        grantedById: params.actorId,
        grantedAt: now,
      })
      .returning();
    await audit(tx, {
      organisationId: organisation.id,
      kindAuthorisationId: authorisation!.id,
      action: "KIND_AUTHORISATION_GRANTED",
      before: null,
      after: kindAuthorisationState(authorisation!),
      actorId: params.actorId,
      now,
    });
    return authorisation!;
  });
}

/**
 * Corrects or renews a Kind Authorisation: any of `kind`, `documentReference`,
 * `validFrom` and `validTo`, at least one. A change that leaves it as it was
 * writes no audit entry. Renewal reopens Donations for its Kind immediately,
 * since accepting Donations is computed lazily.
 */
export async function updateKindAuthorisation(
  db: Database,
  params: {
    actorId: string;
    organisationId: string;
    kindAuthorisationId: string;
    changes: { kind?: unknown; documentReference?: unknown; validFrom?: unknown; validTo?: unknown };
    now?: Date;
  }
): Promise<KindAuthorisation> {
  const { changes } = params;
  const data: Partial<Pick<KindAuthorisation, "kind" | "documentReference" | "validFrom" | "validTo">> = {};
  if (changes.kind !== undefined) data.kind = cleanKind(changes.kind);
  if (changes.documentReference !== undefined) {
    data.documentReference = cleanText(changes.documentReference, "Rujukan dokumen", "documentReference");
  }
  if (changes.validFrom !== undefined) data.validFrom = cleanDate(changes.validFrom, "Awal masa berlaku", "validFrom");
  if (changes.validTo !== undefined) data.validTo = cleanDate(changes.validTo, "Akhir masa berlaku", "validTo");
  if (Object.keys(data).length === 0) {
    throw new InvalidPartnerOrganisationError("Tidak ada perubahan untuk Kind Authorisation.");
  }
  const now = params.now ?? new Date();

  return db.transaction(async (tx) => {
    const organisation = await lockOrganisation(tx, params.organisationId, params.actorId);
    const [current] = await tx
      .select()
      .from(kindAuthorisation)
      .where(eq(kindAuthorisation.id, params.kindAuthorisationId))
      .limit(1);
    if (!current || current.partnerOrganisationId !== organisation.id) throw new KindAuthorisationNotFoundError();
    const next = { ...current, ...data };
    requireWindow(next.validFrom, next.validTo);
    const before = kindAuthorisationState(current);
    if (same(before, kindAuthorisationState(next))) return current;
    const [authorisation] = await tx.update(kindAuthorisation).set(data).where(eq(kindAuthorisation.id, current.id)).returning();
    await audit(tx, {
      organisationId: organisation.id,
      kindAuthorisationId: authorisation!.id,
      action: "KIND_AUTHORISATION_UPDATED",
      before,
      after: kindAuthorisationState(authorisation!),
      actorId: params.actorId,
      now,
    });
    return authorisation!;
  });
}

// ==================== Reads ====================

export type SponsorOption = { id: string; name: string };

/**
 * What the Campaign creation form offers `userId` as Collecting Entity: the
 * organisation their account acts for, which every Campaign of theirs
 * collects under, or else the organisations accepting individual
 * Campaigns, by name.
 */
export async function sponsorOptionsFor(
  db: DrizzleReader,
  userId: string
): Promise<{ own: SponsorOption | null; sponsors: SponsorOption[] }> {
  const columns = { id: partnerOrganisation.id, name: partnerOrganisation.name };
  const [own] = await db.select(columns).from(partnerOrganisation).where(eq(partnerOrganisation.fundraiserId, userId)).limit(1);
  if (own) return { own, sponsors: [] };
  const sponsors = await db
    .select(columns)
    .from(partnerOrganisation)
    .where(eq(partnerOrganisation.acceptsIndividualCampaigns, true))
    .orderBy(asc(partnerOrganisation.name));
  return { own: null, sponsors };
}
