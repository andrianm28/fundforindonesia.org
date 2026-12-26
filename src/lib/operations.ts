import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import { isDrizzle, type DrizzleReader } from "@/db/reader";
import { MAX_DONATION_AMOUNT, MIN_DONATION_AMOUNT } from "@/lib/donations";
import { formatRupiah } from "@/lib/utils/currency";

/**
 * Setelan operasional: the two switches an Admin flips from the panel
 * (/admin/operasional) without a rebuild, and the only place their shape and
 * defaults are written down (PKS pemenuhan, ticket 01).
 *
 *   donationsOpen  every route that takes money (Donation, its retry, the
 *                  Volunteer Trip Fee) refuses with 503 while this is false.
 *                  It is a SECOND lock beside NEXT_PUBLIC_DONATIONS_ENABLED
 *                  (src/lib/donations.ts): money flows only when the env is
 *                  `true` AND this is open. The panel can close the gate, never
 *                  open one the environment keeps shut. Webhooks are not
 *                  behind it: a payment already under way must still be recorded.
 *   maintenance    public pages show a banner and every non-Admin write route
 *                  refuses with 503 (src/proxy.ts). /admin, /api/admin, the
 *                  webhooks, health and login keep working.
 *   donationPresets  the quick-pick amounts on the donate page (PKS pemenuhan,
 *                  ticket 02): 3 to 8 whole-rupiah values, unique, ascending,
 *                  each at least the minimum donation. A stored value that no
 *                  longer qualifies (or is absent) falls back to the defaults
 *                  for the presets only; the switches keep their stored values.
 *  zakat          the zakat module's switch, nisab and recipient (PKS pemenuhan
 *                  19, ADR 0028). OFF by default and Admin-only. While off,
 *                  every zakat route answers 404 and a zakat checkout is
 *                  refused. It can only be turned on with a nisab, a recipient
 *                  Partner Organisation, and that organisation holding a
 *                  permit and a Kind Authorisation for zakat valid now.
 *
 * One SiteSetting row, key `operations`, kept apart from Pengaturan Laman
 * Publik (src/lib/site-settings.ts): that module's schema does not know this
 * key, so the public-content route cannot write it. The row also carries the
 * change history (who, when, old and new value), newest first and capped, so
 * no schema change is needed. Nothing is seeded: no row means donations open
 * and maintenance off. The Admin's save is in operations-write.ts.
 */

export const OPERATIONS_KEY = "operations";
export const MAX_OPERATIONS_HISTORY = 50;
export const MAX_MAINTENANCE_MESSAGE = 500;

export const MIN_DONATION_PRESETS = 3;
export const MAX_DONATION_PRESETS = 8;
export const DEFAULT_DONATION_PRESETS: readonly number[] = [20000, 50000, 100000, 250000, 500000];

const rupiahList = z.array(z.number());

export const MAX_ZAKAT_NISAB = 10_000_000_000;

const zakatNisab = z
  .number({ error: "Nisab harus berupa angka." })
  .int("Nisab harus bilangan bulat rupiah.")
  .min(1, "Nisab harus lebih dari Rp0.")
  .max(MAX_ZAKAT_NISAB, `Nisab maksimal ${formatRupiah(MAX_ZAKAT_NISAB)}.`);

const DEFAULT_ZAKAT = { enabled: false, nisabAmount: 0, recipientOrganisationId: null as string | null };

// A row written before this section existed has no `zakat` key: it reads as OFF.
const zakatSection = z
  .object({
    enabled: z.boolean(),
    nisabAmount: z.number().int().min(0),
    recipientOrganisationId: z.string().min(1).nullable(),
  })
  .catch(() => ({ ...DEFAULT_ZAKAT }));

const presetAmounts = z
  .array(
    z
      .number({ error: "Nominal preset harus berupa angka." })
      .int("Nominal preset harus bilangan bulat rupiah.")
      .min(MIN_DONATION_AMOUNT, `Nominal preset minimal ${formatRupiah(MIN_DONATION_AMOUNT)}.`)
      .max(MAX_DONATION_AMOUNT, `Nominal preset maksimal ${formatRupiah(MAX_DONATION_AMOUNT)}.`),
    { error: "Preset nominal harus berupa daftar angka." },
  )
  .min(MIN_DONATION_PRESETS, `Preset nominal minimal ${MIN_DONATION_PRESETS} nilai.`)
  .max(MAX_DONATION_PRESETS, `Preset nominal maksimal ${MAX_DONATION_PRESETS} nilai.`)
  .refine((v) => new Set(v).size === v.length, "Preset nominal tidak boleh ada yang sama.")
  .transform((v) => [...v].sort((a, b) => a - b));

const change = z.object({
  field: z.enum([
    "donationsOpen",
    "maintenanceOn",
    "maintenanceMessage",
    "donationPresets",
    "zakatEnabled",
    "zakatNisabAmount",
    "zakatRecipientOrganisationId",
  ]),
  from: z.union([z.boolean(), z.string(), z.number(), z.null(), rupiahList]),
  to: z.union([z.boolean(), z.string(), z.number(), z.null(), rupiahList]),
});

const historyEntry = z.object({
  at: z.string(),
  actorId: z.string(),
  actorName: z.string(),
  changes: z.array(change),
});

const operationsSchema = z.object({
  donationsOpen: z.boolean(),
  maintenance: z.object({ on: z.boolean(), message: z.string().max(MAX_MAINTENANCE_MESSAGE) }),
  donationPresets: presetAmounts.catch(() => [...DEFAULT_DONATION_PRESETS]),
  zakat: zakatSection,
  history: z.array(historyEntry).max(MAX_OPERATIONS_HISTORY),
});

export const patchSchema = z
  .object({
    donationsOpen: z.boolean().optional(),
    maintenanceOn: z.boolean().optional(),
    maintenanceMessage: z
      .string()
      .trim()
      .max(MAX_MAINTENANCE_MESSAGE, `Pesan maksimal ${MAX_MAINTENANCE_MESSAGE} karakter.`)
      .optional(),
    donationPresets: presetAmounts.optional(),
    zakatEnabled: z.boolean().optional(),
    zakatNisabAmount: zakatNisab.optional(),
    zakatRecipientOrganisationId: z.string().trim().min(1, "Lembaga penerima zakat tidak valid.").nullable().optional(),
  })
  .strict();

export type Operations = z.infer<typeof operationsSchema>;
export type OperationsHistoryEntry = z.infer<typeof historyEntry>;
export type OperationsPatch = z.infer<typeof patchSchema>;

export const DEFAULT_OPERATIONS: Operations = {
  donationsOpen: true,
  maintenance: { on: false, message: "" },
  donationPresets: [...DEFAULT_DONATION_PRESETS],
  zakat: { ...DEFAULT_ZAKAT },
  history: [],
};

export class OperationsConflictError extends Error {
  constructor() {
    super("Setelan berubah, muat ulang halaman lalu coba lagi.");
    this.name = "OperationsConflictError";
  }
}

export class InvalidOperationsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidOperationsError";
  }
}

/** The stored row exists but no longer parses; a save would overwrite what cannot be read. */
export class OperationsCorruptError extends Error {
  constructor() {
    super(
      "Setelan operasional tersimpan dalam keadaan rusak, sehingga tidak bisa disimpan dari panel. Perbaiki baris 'operations' di database lebih dulu.",
    );
    this.name = "OperationsCorruptError";
  }
}

/** Drizzle for the public readers and the panel; Prisma for the money routes and transactions tickets 06-07 still move. */
export type OperationsDb = PrismaSettingDb | DrizzleReader;

type PrismaSettingDb = Pick<PrismaClient, "siteSetting">;

async function operationsRow(db: OperationsDb): Promise<{ value: unknown; updatedAt: Date } | null> {
  if (!isDrizzle(db)) return db.siteSetting.findUnique({ where: { key: OPERATIONS_KEY } });
  return (await db.query.siteSetting.findFirst({ where: (row, { eq }) => eq(row.key, OPERATIONS_KEY) })) ?? null;
}

/** The row as stored (null: never written) with what it parses to, and its version. */
export async function readOperations(db: OperationsDb): Promise<{
  operations: Operations;
  version: Date | null;
  corrupt: boolean;
}> {
  const row = await operationsRow(db);
  if (!row) return { operations: structuredClone(DEFAULT_OPERATIONS), version: null, corrupt: false };
  const parsed = operationsSchema.safeParse(row.value);
  return {
    operations: parsed.success ? parsed.data : structuredClone(DEFAULT_OPERATIONS),
    version: row.updatedAt,
    corrupt: !parsed.success,
  };
}

/**
 * The switches in force with whether the stored row was unreadable. Reads
 * still fall back to the defaults (the donation switch is not guessed from a
 * damaged row), but a caller that shows an Admin the state can say it is damaged.
 */
export async function resolveOperationsState(db: OperationsDb): Promise<{ operations: Operations; corrupt: boolean }> {
  const { operations, corrupt } = await readOperations(db);
  return { operations, corrupt };
}

/** The switches in force: the stored row if it parses, else the defaults. */
export async function resolveOperations(db: OperationsDb): Promise<Operations> {
  return (await readOperations(db)).operations;
}

/**
 * The same read for a public page: a database that cannot be reached must not
 * take the page down with it, so a failure shows the defaults.
 */
export async function resolveOperationsOrDefaults(db: OperationsDb): Promise<Operations> {
  try {
    return await resolveOperations(db);
  } catch {
    return structuredClone(DEFAULT_OPERATIONS);
  }
}

/** The quick-pick amounts for the donate page; the defaults if they cannot be read. */
export async function resolveDonationPresetsOrDefaults(db: OperationsDb): Promise<number[]> {
  return (await resolveOperationsOrDefaults(db)).donationPresets;
}

/**
 * Whether an Admin has switched donations off. Read by every route that takes
 * money. It fails CLOSED: if the row cannot be read, the money route refuses
 * (the database is needed to take the donation anyway, and an unreadable
 * switch is not a reason to guess "open").
 */
export async function donationsSwitchedOff(db: OperationsDb): Promise<boolean> {
  try {
    return !(await resolveOperations(db)).donationsOpen;
  } catch {
    return true;
  }
}

/**
 * Whether the zakat module is on. Read by every zakat route and by the
 * donation path before it takes a zakat checkout. It fails CLOSED: an
 * unreadable row means off, because the module's default is off.
 */
export async function zakatSwitchedOn(db: OperationsDb): Promise<boolean> {
  try {
    return (await resolveOperations(db)).zakat.enabled;
  } catch {
    return false;
  }
}

export function operationsErrorToHttp(error: unknown): { status: number; error: string } | null {
  if (error instanceof InvalidOperationsError) return { status: 400, error: error.message };
  if (error instanceof OperationsCorruptError) return { status: 422, error: error.message };
  if (error instanceof OperationsConflictError) return { status: 409, error: error.message };
  return null;
}

/** What a visitor and a refused write are told while maintenance is on and no message was set. */
export const MAINTENANCE_DEFAULT_MESSAGE =
  "Situs sedang dalam pemeliharaan. Silakan coba lagi beberapa saat lagi.";
