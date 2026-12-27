import { randomBytes } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { DrizzleReader, DrizzleTransaction } from '@/db/reader';
import { registration, user, volunteerCertificate, volunteerTrip } from '@/db/schema';
import { RegistrationStatus } from '@/generated/prisma/client';
import { CertificateNameMissingError } from '@/lib/volunteer-trip-errors';

/**
 * Sertifikat Keikutsertaan (ticket 37; prd-audit/issues/10). The only place a
 * certificate is created: completeBatch calls `issueCertificates` inside its
 * own transaction, so a certificate exists exactly when the Batch was
 * completed with that Volunteer marked attended.
 */

const CODE_BYTES = 16;
/** base64url of 16 bytes, no padding: 22 characters of [A-Za-z0-9_-]. */
const CODE_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/**
 * An unguessable public reference: 128 random bits from the OS CSPRNG. It is
 * the only thing standing between the public page and a stranger, so it is
 * never derived from an id, a counter or a time.
 */
export function generateCertificateCode(): string {
  return randomBytes(CODE_BYTES).toString('base64url');
}

/** Cheap shape check, so a malformed code is a 404 without touching the database. */
export function isWellFormedCertificateCode(code: string): boolean {
  return CODE_PATTERN.test(code);
}

/** Everything the public page may show, and nothing else. */
export type PublicCertificate = {
  code: string;
  volunteerName: string;
  tripTitle: string;
  destination: string;
  batchStartDate: Date;
  batchEndDate: Date;
  organizerName: string;
  issuedAt: Date;
};

/**
 * The public page's one read. Selects only the frozen copy on the certificate
 * row: it never joins the Registration, the Volunteer or the Trip, so no
 * email, phone or later profile change can reach the page. A malformed code
 * and an unknown code are the same null.
 */
export async function getCertificateByCode(db: DrizzleReader, code: string): Promise<PublicCertificate | null> {
  if (!isWellFormedCertificateCode(code)) return null;
  const [certificate] = await db
    .select({
      code: volunteerCertificate.code,
      volunteerName: volunteerCertificate.volunteerName,
      tripTitle: volunteerCertificate.tripTitle,
      destination: volunteerCertificate.destination,
      batchStartDate: volunteerCertificate.batchStartDate,
      batchEndDate: volunteerCertificate.batchEndDate,
      organizerName: volunteerCertificate.organizerName,
      issuedAt: volunteerCertificate.issuedAt,
    })
    .from(volunteerCertificate)
    .where(eq(volunteerCertificate.code, code))
    .limit(1);
  return certificate ?? null;
}

/**
 * Issue a certificate for each of `registrationIds`, which the caller has
 * already proved are CONFIRMED Registrations of `batch` marked attended; it
 * checks that itself too, and throws if any id is not a CONFIRMED
 * Registration of the Batch, or if the rows written differ from the rows
 * asked for. Idempotent on the unique Registration: an existing certificate
 * is left as it was (name frozen at the first issue), never replaced or
 * duplicated. Writes no Refund and no ledger row.
 *
 * A blank Volunteer or organizer name refuses with CertificateNameMissingError
 * rather than freezing an empty name: a certificate cannot be corrected, and
 * the throw rolls back the whole `completeBatch` so the Batch stays OPEN.
 */
export async function issueCertificates(
  tx: DrizzleTransaction,
  params: {
    registrationIds: readonly string[];
    batch: { id: string; tripId: string; startDate: Date; endDate: Date };
    now: Date;
  },
): Promise<void> {
  const { batch, now } = params;
  const registrationIds = [...new Set(params.registrationIds)];
  if (registrationIds.length === 0) return;

  const [trip] = await tx
    .select({ fundraiserId: volunteerTrip.fundraiserId, title: volunteerTrip.title, destination: volunteerTrip.destination })
    .from(volunteerTrip)
    .where(eq(volunteerTrip.id, batch.tripId));
  if (!trip) throw new Error('No VolunteerTrip found');
  const registrations = await tx
    .select({ id: registration.id, volunteerId: registration.volunteerId })
    .from(registration)
    .where(
      and(
        inArray(registration.id, registrationIds),
        eq(registration.batchId, batch.id),
        eq(registration.status, RegistrationStatus.CONFIRMED),
      ),
    );
  if (registrations.length !== registrationIds.length) {
    throw new Error(
      'Sertifikat tidak diterbitkan: daftar hadir memuat Registration yang bukan CONFIRMED pada Batch ini.',
    );
  }

  const people = await tx
    .select({ id: user.id, name: user.name })
    .from(user)
    .where(inArray(user.id, [...new Set([trip.fundraiserId, ...registrations.map((r) => r.volunteerId)])]));
  const nameOf = new Map(people.map((p) => [p.id, p.name?.trim() ?? '']));

  const organizerName = nameOf.get(trip.fundraiserId) ?? '';
  if (organizerName === '') throw new CertificateNameMissingError('organizer');
  for (const r of registrations) {
    if ((nameOf.get(r.volunteerId) ?? '') === '') throw new CertificateNameMissingError('volunteer', r.id);
  }

  const existing = await tx
    .select({ registrationId: volunteerCertificate.registrationId })
    .from(volunteerCertificate)
    .where(inArray(volunteerCertificate.registrationId, registrationIds));
  const issued = new Set(existing.map((c) => c.registrationId));
  const toIssue = registrations.filter((r) => !issued.has(r.id));

  // An empty VALUES is not SQL; nothing to issue writes nothing.
  const written =
    toIssue.length === 0
      ? []
      : await tx
          .insert(volunteerCertificate)
          .values(
            toIssue.map((r) => ({
              registrationId: r.id,
              code: generateCertificateCode(),
              volunteerName: nameOf.get(r.volunteerId) as string,
              tripTitle: trip.title,
              destination: trip.destination,
              batchStartDate: batch.startDate,
              batchEndDate: batch.endDate,
              organizerName,
              issuedAt: now,
            })),
          )
          .onConflictDoNothing()
          .returning({ id: volunteerCertificate.id });
  const count = written.length;
  if (count !== toIssue.length) {
    throw new Error(`Sertifikat tidak lengkap: ${count} dari ${toIssue.length} baris terbit.`);
  }
}
