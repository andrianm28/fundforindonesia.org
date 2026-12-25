import {
  requireFieldKeys,
  sealBankAccountNumber,
  sealDonationGuestEmail,
  sealDonationGuestPhone,
  sealInquiryContactEmail,
  sealInquiryContactPhone,
  sealUserEmail,
  sealUserPhone,
} from './contact-fields';

/**
 * The write-side half of ADR 0012 that does not depend on an ORM: given the
 * values a caller wants to write to User, BankAccount, Donation or
 * PartnershipInquiry, replace every plaintext contact detail with its sealed
 * columns and drop the plaintext.
 *
 * Two boundaries use it. src/lib/field-protection.ts installs it as a Prisma
 * client hook, and src/db/contact-writes.ts is the Drizzle repository that
 * every Drizzle write to those four tables goes through (drizzle-migration 02).
 * Drizzle has no client hook, so there the repository is the boundary and a
 * guard test keeps writes from going around it.
 */

type Data = Record<string, unknown>;

/**
 * The keys a write seals with, or null when the environment has none. Not
 * `requireFieldKeys`: a write that carries no contact detail must still work on
 * a deployment mid-migration, and the seal is where a missing key is refused.
 */
export function loadKeys() {
  try {
    return requireFieldKeys();
  } catch {
    return null;
  }
}

/**
 * Which contact fields each model has, and the seal for each. The names are the
 * columns those fields were written to while the plaintext existed, which is
 * also the additional authenticated data they are encrypted under: a ciphertext
 * already in the database decrypts only under the name it was sealed with, so
 * these are fixed (see src/lib/contact-fields.ts, which readers use and which
 * holds the same table).
 */
const FIELDS = {
  user: {
    email: sealUserEmail,
    phone: sealUserPhone,
  },
  bankAccount: {
    accountNumber: sealBankAccountNumber,
  },
  donation: {
    guestEmail: sealDonationGuestEmail,
    guestPhone: sealDonationGuestPhone,
  },
  partnershipInquiry: {
    contactEmail: sealInquiryContactEmail,
    contactPhone: sealInquiryContactPhone,
  },
} as const;

export type ContactModel = keyof typeof FIELDS;

/** Every seal in the table, as one callable shape: a plaintext in, columns out. */
type Sealer = (value: string | null) => Data;

export function protectContactWrite(keys: ReturnType<typeof loadKeys>, model: ContactModel, data: Data): Data {
  const out: Data = { ...data };
  const fields = FIELDS[model] as Record<string, Sealer>;

  for (const [column, seal] of Object.entries(fields)) {
    // Absent and `undefined` both mean "not written": an explicit undefined
    // must not become a sealed null (it would clear a phone, or break the
    // NOT NULL email).
    if (!(column in data)) continue;
    if (data[column] === undefined) {
      delete out[column];
      continue;
    }
    const value = scalarWrite(data[column]);
    if (!keys) {
      throw new Error(
        `Cannot store ${model}.${column}: field encryption is not configured, and the plaintext column is gone (ADR 0012). Set FIELD_ENCRYPTION_KEY, FIELD_ENCRYPTION_KEY_ID, FIELD_HMAC_KEY and FIELD_HMAC_KEY_ID.`,
      );
    }
    delete out[column];
    Object.assign(out, seal(typeof value === 'string' ? value : null));
  }

  return out;
}

/** The value a write sets, whether given bare or as Prisma's `{ set: value }`. */
function scalarWrite(value: unknown): unknown {
  if (value && typeof value === 'object' && 'set' in value) return (value as { set: unknown }).set;
  return value;
}
