import type { Database } from '@/db';
import { identityVerification } from '@/db/schema';

/**
 * Records that a Verifier checked a Fundraiser's identity, on the first
 * approved submission of either kind, a Campaign or a Volunteer Trip
 * (CONTEXT.md, Fundraiser). One row per Fundraiser: the unique userId keeps
 * the first, and the conflict clause makes a later approval, or a second
 * approval racing this one under a different row lock, a no-op rather than
 * an error. Returns whether this call created the row.
 */
export async function recordIdentityVerificationDrizzle(
  tx: Pick<Database, 'insert'>,
  params: { userId: string; verifierId: string; verifiedAt: Date; note?: string | null },
): Promise<boolean> {
  const created = await tx
    .insert(identityVerification)
    .values({
      userId: params.userId,
      verifierId: params.verifierId,
      verifiedAt: params.verifiedAt,
      note: params.note ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: identityVerification.id });
  return created.length > 0;
}
