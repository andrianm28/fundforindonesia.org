import { eq, sql } from 'drizzle-orm';
import type { Database } from '@/db';
import { organisationMember } from '@/db/schema';
import { TeamMemberMoneyAccessError } from './money/errors';

/**
 * The one question the money layer asks about an organisation's team (ticket
 * E4; CONTEXT.md, Anggota tim): is this person on one? A person on a Partner
 * Organisation's team holds no money access (owner decision 2026-10-04): they
 * cannot request a Payout or add or change a Bank Account. The primary
 * Fundraiser account of the organisation is never a team row, so it is
 * unaffected.
 *
 * Kept apart from ./organisation-team.ts, which sends mail and reads
 * Campaigns, so the Payout and Bank Account commands depend on this one
 * query and nothing else. The check reads `OrganisationMember.userId`, the
 * unique key, so it is a single index lookup.
 */

/**
 * The same check inside the transaction that does the money write, after a
 * row lock on the User. Accepting an invitation takes the same lock before it
 * creates the membership (./organisation-team.ts), so a Payout request or Bank
 * Account write and an accept for one person cannot interleave: either the
 * accept commits first and this refuses, or this commits first and the accept
 * then runs after it.
 */
export async function requireNotTeamMemberLockedDrizzle(
  tx: Parameters<Parameters<Database['transaction']>[0]>[0],
  userId: string,
): Promise<void> {
  await tx.execute(sql`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`);
  const [member] = await tx
    .select({ id: organisationMember.id })
    .from(organisationMember)
    .where(eq(organisationMember.userId, userId));
  if (member) throw new TeamMemberMoneyAccessError();
}
