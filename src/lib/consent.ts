import type { Database } from '@/db';
import { userConsent } from '@/db/schema';
import { LEGAL_DOCS_VERSION } from './site-identity';

/**
 * Persetujuan Syarat Layanan dan Kebijakan Privasi (PKS Pasal 3.1, 3.8): satu
 * baris UserConsent per (pengguna, dokumen, versi), ditulis saat registrasi dan
 * saat pengguna Google pertama kali masuk, tidak pernah diubah.
 */
export const CONSENT_DOCUMENTS = ['TERMS', 'PRIVACY'] as const;

/** Baris persetujuan versi sekarang untuk satu akun, siap disisipkan. */
export function consentRows(userId: string, at: Date = new Date()) {
  return CONSENT_DOCUMENTS.map((document) => ({ userId, document, version: LEGAL_DOCS_VERSION, acceptedAt: at }));
}

/**
 * Persetujuan tertunda: pengguna belum punya baris UserConsent untuk versi
 * dokumen sekarang, untuk TERMS maupun PRIVACY. Berlaku untuk semua jenis akun
 * (Google, password, OTP): akun lama ditanya sekali, dan menaikkan
 * LEGAL_DOCS_VERSION meminta persetujuan ulang dari semua orang.
 */
export function isConsentPending(rows: ReadonlyArray<{ document: string }>): boolean {
  return !CONSENT_DOCUMENTS.every((document) => rows.some((r) => r.document === document));
}

type ConsentClient = {
  userConsent: {
    createMany(args: {
      data: Array<{ userId: string; document: (typeof CONSENT_DOCUMENTS)[number]; version: string; acceptedAt: Date }>;
      skipDuplicates: boolean;
    }): Promise<unknown>;
  };
};

/**
 * Mencatat persetujuan versi sekarang untuk pengguna yang sudah ada; aman dipanggil ulang.
 * Versi Prisma, hanya untuk tests/e2e/seed-e2e.ts; dihapus oleh drizzle-migration 08.
 */
export async function recordConsent(client: ConsentClient, userId: string, at: Date = new Date()): Promise<void> {
  await client.userConsent.createMany({ data: consentRows(userId, at), skipDuplicates: true });
}

/** recordConsent untuk klien Drizzle. */
export async function recordConsentDrizzle(exec: Pick<Database, 'insert'>, userId: string, at: Date = new Date()): Promise<void> {
  await exec.insert(userConsent).values(consentRows(userId, at)).onConflictDoNothing();
}
