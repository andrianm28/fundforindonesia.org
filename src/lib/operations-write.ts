import { and, eq } from "drizzle-orm";
import type { Database } from "@/db";
import { isUniqueViolation } from "@/db/errors";
import { siteSetting } from "@/db/schema";
import { holdsValidKindAuthorisation, holdsValidPermit } from "@/lib/collecting-entity";
import {
  InvalidOperationsError,
  MAX_OPERATIONS_HISTORY,
  OPERATIONS_KEY,
  OperationsConflictError,
  OperationsCorruptError,
  patchSchema,
  readOperations,
  type Operations,
  type OperationsHistoryEntry,
} from "@/lib/operations";

/** Apart from operations.ts because client components import that module, and this one imports the schema. */

/**
 * The recipient of zakat must be an existing Partner Organisation (a verified
 * institution: only a Verifier registers one). Turning the module ON also
 * needs it to hold, now, a Fundraising Permit covering zakat and a zakat Kind
 * Authorisation: the legal prerequisites of PKS Pasal 12(2) put on record
 * (ADR 0028). The donation path judges the same two again at each checkout.
 */
async function requireLicensedRecipient(
  db: Database,
  organisationId: string,
  now: Date,
  mustBeLicensed: boolean,
): Promise<void> {
  const found = await db.query.partnerOrganisation.findFirst({
    where: (row, { eq }) => eq(row.id, organisationId),
    columns: { id: true },
    with: {
      fundraisingPermits: { columns: { kinds: true, validFrom: true, validTo: true } },
      kindAuthorisations: { columns: { kind: true, validFrom: true, validTo: true } },
    },
  });
  const org = found && {
    permits: found.fundraisingPermits.map((p) => ({ ...p, kinds: p.kinds ?? [] })),
    kindAuthorisations: found.kindAuthorisations,
  };
  if (!org) throw new InvalidOperationsError("Lembaga penerima zakat tidak ditemukan.");
  if (mustBeLicensed && !(holdsValidPermit(org, "ZAKAT", now) && holdsValidKindAuthorisation(org, "ZAKAT", now))) {
    throw new InvalidOperationsError(
      "Penanda zakat hanya bisa dihidupkan bila lembaga penerima memegang izin pengumpulan dan Kind Authorisation zakat yang berlaku saat ini.",
    );
  }
}

/**
 * An Admin changes one or more switches. Validated here so the route and any
 * later caller agree. A patch that changes nothing writes nothing, and so
 * adds no history entry.
 */
export async function setOperations(
  db: Database,
  params: { patch: unknown; actorId: string; actorName: string; now?: Date },
): Promise<Operations> {
  const parsed = patchSchema.safeParse(params.patch);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new InvalidOperationsError(first.message);
  }
  const patch = parsed.data;
  if (Object.keys(patch).length === 0) {
    throw new InvalidOperationsError("Tidak ada perubahan yang dikirim.");
  }

  const { operations: current, version, corrupt } = await readOperations(db);
  if (corrupt) {
    // Saving would write defaults over the unreadable row: reset donationsOpen
    // and wipe the history. Refuse instead and leave the row for repair.
    console.error("operations_row_corrupt", { key: OPERATIONS_KEY, actorId: params.actorId });
    throw new OperationsCorruptError();
  }
  const next: Operations = structuredClone(current);
  const changes: OperationsHistoryEntry["changes"] = [];

  if (patch.donationsOpen !== undefined && patch.donationsOpen !== current.donationsOpen) {
    next.donationsOpen = patch.donationsOpen;
    changes.push({ field: "donationsOpen", from: current.donationsOpen, to: patch.donationsOpen });
  }
  if (patch.maintenanceOn !== undefined && patch.maintenanceOn !== current.maintenance.on) {
    next.maintenance.on = patch.maintenanceOn;
    changes.push({ field: "maintenanceOn", from: current.maintenance.on, to: patch.maintenanceOn });
  }
  if (patch.maintenanceMessage !== undefined && patch.maintenanceMessage !== current.maintenance.message) {
    next.maintenance.message = patch.maintenanceMessage;
    changes.push({ field: "maintenanceMessage", from: current.maintenance.message, to: patch.maintenanceMessage });
  }

  if (patch.donationPresets !== undefined && !sameList(patch.donationPresets, current.donationPresets)) {
    next.donationPresets = patch.donationPresets;
    changes.push({ field: "donationPresets", from: current.donationPresets, to: patch.donationPresets });
  }

  if (patch.zakatNisabAmount !== undefined && patch.zakatNisabAmount !== current.zakat.nisabAmount) {
    next.zakat.nisabAmount = patch.zakatNisabAmount;
    changes.push({ field: "zakatNisabAmount", from: current.zakat.nisabAmount, to: patch.zakatNisabAmount });
  }
  if (
    patch.zakatRecipientOrganisationId !== undefined &&
    patch.zakatRecipientOrganisationId !== current.zakat.recipientOrganisationId
  ) {
    next.zakat.recipientOrganisationId = patch.zakatRecipientOrganisationId;
    changes.push({
      field: "zakatRecipientOrganisationId",
      from: current.zakat.recipientOrganisationId,
      to: patch.zakatRecipientOrganisationId,
    });
  }
  if (patch.zakatEnabled !== undefined && patch.zakatEnabled !== current.zakat.enabled) {
    next.zakat.enabled = patch.zakatEnabled;
    changes.push({ field: "zakatEnabled", from: current.zakat.enabled, to: patch.zakatEnabled });
  }

  // The recipient is validated whenever it changes or the module is being
  // turned on; the licence check applies whenever the module ends up on.
  const zakatTouched = changes.some((c) => c.field === "zakatEnabled" || c.field === "zakatRecipientOrganisationId");
  if (next.zakat.enabled && zakatTouched) {
    if (next.zakat.nisabAmount <= 0) throw new InvalidOperationsError("Isi nisab lebih dulu sebelum menghidupkan penanda zakat.");
    if (next.zakat.recipientOrganisationId === null) {
      throw new InvalidOperationsError("Pilih lembaga penerima zakat lebih dulu sebelum menghidupkan penanda zakat.");
    }
  }
  const recipientChanged = changes.some((c) => c.field === "zakatRecipientOrganisationId");
  // Turning OFF needs no check of anyone; only a recipient being set, or the module ending up on, does.
  if (next.zakat.recipientOrganisationId !== null && (recipientChanged || (next.zakat.enabled && zakatTouched))) {
    await requireLicensedRecipient(db, next.zakat.recipientOrganisationId, params.now ?? new Date(), next.zakat.enabled);
  }

  if (changes.length === 0) return current;

  next.history = [
    {
      at: (params.now ?? new Date()).toISOString(),
      actorId: params.actorId,
      actorName: params.actorName,
      changes,
    },
    ...current.history,
  ].slice(0, MAX_OPERATIONS_HISTORY);

  // Compare-and-set against the version read above, so two Admins saving at
  // once cannot overwrite each other's history entry or flip a switch back:
  // the second one is refused and reloads. No row yet: the create loses to a
  // concurrent first write through the primary key.
  const saved = { value: next, updatedById: params.actorId, updatedAt: new Date() };
  if (version === null) {
    try {
      await db.insert(siteSetting).values({ key: OPERATIONS_KEY, ...saved });
    } catch (error) {
      if (isUniqueViolation(error)) throw new OperationsConflictError();
      throw error;
    }
  } else {
    const updated = await db
      .update(siteSetting)
      .set(saved)
      .where(and(eq(siteSetting.key, OPERATIONS_KEY), eq(siteSetting.updatedAt, version)))
      .returning({ key: siteSetting.key });
    if (updated.length === 0) throw new OperationsConflictError();
  }
  return next;
}

function sameList(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((n, i) => n === b[i]);
}
