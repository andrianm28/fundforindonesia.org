import { createHash, randomBytes } from 'node:crypto';
import { and, asc, count, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { Database } from '@/db';
import { isUniqueViolation } from '@/db/errors';
import type { DrizzleReader } from '@/db/reader';
import { campaign, organisationInvitation, organisationMember, partnerOrganisation, user } from '@/db/schema';
import {
  readInvitationEmail,
  readUserEmail,
  sealInvitationEmail,
  lookupInvitationEmail,
} from './contact-fields';
import { sendReportingFailure } from './mail';
import { organisationInvitationEmail } from './mail/organisation-invitation';
import { publicUrl } from './public-url';

/**
 * The team of a Partner Organisation (ticket E4; CONTEXT.md, Anggota tim; owner
 * decision 2026-10-04):
 *
 * (a) The organisation's primary Fundraiser account
 *     (`PartnerOrganisation.fundraiserId`) stays the owner. It invites people
 *     by email, revokes invitations and removes members. It is never a team row.
 * (b) A team member is an ordinary User with an `OrganisationMember` row, one
 *     team per person. It is NOT an Assignment (ADR 0005). The only role is
 *     VIEWER: it reads the organisation's Campaigns dashboard and nothing else.
 * (c) NO MONEY ACCESS. A member cannot request a Payout or add or change a
 *     Bank Account. That is enforced where the money is handled, not here and
 *     not in the UI: `requestPayout` (./money/payouts.ts) and the Bank Account
 *     commands (./bank-account-verification.ts) call `requireNotTeamMember`
 *     (./organisation-member-guard.ts). Payout approval and completion are
 *     untouched: they never consult a team, so the two-person rule and the
 *     segregation of duties are what they were.
 * (d) An invitation carries a random token of which only the SHA-256 is
 *     stored, expires after INVITATION_TTL_MS, is spent once, and can be
 *     revoked. Accepting needs a signed-in account whose VERIFIED email equals
 *     the invited address; the address is sealed like every contact (ADR 0012).
 *
 * PRIVACY. Every function here starts from the caller's own id and finds the
 * organisation through the caller's own ownership or membership; none takes an
 * organisation id from a caller, and an id of a member or invitation (to
 * remove or revoke) is only honoured inside the caller's own organisation.
 * Every caller who may not do the thing, signed in or not, gets
 * OrganisationTeamNotFoundError, which routes answer as a literal 404 (owner
 * rule), so a stranger cannot tell "no such organisation" from "not yours".
 */

// ==================== Refusals ====================

/** Not the organisation's owner (or member, where members may read). Always answered as 404. */
export class OrganisationTeamNotFoundError extends Error {
  constructor() {
    super('Not Found');
    this.name = 'OrganisationTeamNotFoundError';
  }
}

/** A malformed invitation request; `field` names the input. */
export class InvalidTeamInputError extends Error {
  constructor(
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = 'InvalidTeamInputError';
  }
}

/** The invited address is not verified on the accepting account yet. */
export class InvitationEmailNotVerifiedError extends Error {
  constructor() {
    super('Verifikasi email Anda dulu sebelum menerima undangan ini.');
    this.name = 'InvitationEmailNotVerifiedError';
  }
}

/** The account is already on a team, or is an organisation's own Fundraiser account. */
export class AlreadyOnTeamError extends Error {
  constructor() {
    super('Akun ini sudah terhubung dengan sebuah organisasi.');
    this.name = 'AlreadyOnTeamError';
  }
}

/** Too many pending invitations or members. */
export class TeamLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TeamLimitError';
  }
}

export function teamErrorToHttp(error: unknown): { status: number; error: string } | null {
  if (error instanceof OrganisationTeamNotFoundError) return { status: 404, error: 'Not Found' };
  if (error instanceof InvalidTeamInputError) return { status: 400, error: error.message };
  if (error instanceof InvitationEmailNotVerifiedError) return { status: 403, error: error.message };
  if (error instanceof AlreadyOnTeamError || error instanceof TeamLimitError) return { status: 409, error: error.message };
  return null;
}

// ==================== Limits ====================

/** A week: long enough for an inbox, short enough that a forgotten link dies. */
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_PENDING_INVITATIONS = 20;
export const MAX_TEAM_MEMBERS = 25;

const TOKEN_BYTES = 32;
/** base64url of TOKEN_BYTES random bytes: 43 characters, no padding. */
const TOKEN_LENGTH = Math.ceil((TOKEN_BYTES * 4) / 3);
const TOKEN_PATTERN = new RegExp(`^[A-Za-z0-9_-]{${TOKEN_LENGTH}}$`);
const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
const MAX_EMAIL_LENGTH = 254;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function normaliseEmail(raw: unknown): string {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (email === '' || email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) {
    throw new InvalidTeamInputError('Masukkan alamat email yang valid.', 'email');
  }
  return email;
}

// ==================== Access ====================

export type OrganisationAccess = {
  organisationId: string;
  organisationName: string;
  /** OWNER: the primary Fundraiser account. MEMBER: a VIEWER on the team. */
  access: 'OWNER' | 'MEMBER';
};

/**
 * The organisation the caller belongs to and how, or null. The one place a
 * caller's organisation is found; everything below starts here.
 */
export async function organisationAccessOf(db: DrizzleReader, userId: string | null | undefined): Promise<OrganisationAccess | null> {
  if (!userId) return null;
  const [owned] = await db
    .select({ id: partnerOrganisation.id, name: partnerOrganisation.name })
    .from(partnerOrganisation)
    .where(eq(partnerOrganisation.fundraiserId, userId))
    .limit(1);
  if (owned) return { organisationId: owned.id, organisationName: owned.name, access: 'OWNER' };
  const [member] = await db
    .select({ id: partnerOrganisation.id, name: partnerOrganisation.name })
    .from(organisationMember)
    .innerJoin(partnerOrganisation, eq(partnerOrganisation.id, organisationMember.partnerOrganisationId))
    .where(eq(organisationMember.userId, userId))
    .limit(1);
  if (!member) return null;
  return { organisationId: member.id, organisationName: member.name, access: 'MEMBER' };
}

async function requireOwner(db: DrizzleReader, userId: string | null | undefined): Promise<OrganisationAccess> {
  const access = await organisationAccessOf(db, userId);
  if (!access || access.access !== 'OWNER') throw new OrganisationTeamNotFoundError();
  return access;
}

/** The invitations to this address, by its lookup HMAC under every configured key (ADR 0012). */
function invitedAddressIs(email: string) {
  const condition = or(
    ...lookupInvitationEmail(email).OR.map((branch) =>
      and(eq(organisationInvitation.emailHmac, branch.emailHmac), eq(organisationInvitation.emailHmacKeyId, branch.emailHmacKeyId)),
    ),
  );
  // `or()` of nothing is no condition at all, which would match every address.
  if (!condition) throw new Error('lookupInvitationEmail gave no lookup branch');
  return condition;
}

/** An invitation of this organisation that is neither accepted nor revoked. */
function openInvitationOf(organisationId: string) {
  return and(
    eq(organisationInvitation.partnerOrganisationId, organisationId),
    isNull(organisationInvitation.acceptedAt),
    isNull(organisationInvitation.revokedAt),
  );
}

// ==================== Inviting ====================

export type InvitationResult = { id: string; expiresAt: Date; delivered: boolean };

/**
 * The owner invites an address. Any pending invitation to the same address is
 * revoked first, so a resend kills the old link. The mail is best effort: a
 * message that cannot be sent leaves the invitation in place, reported with
 * `delivered: false`, so the owner can revoke it or invite again.
 */
export async function inviteMember(
  db: Database,
  userId: string | null | undefined,
  input: { email: unknown },
  now: Date = new Date(),
): Promise<InvitationResult> {
  const { organisationId, organisationName } = await requireOwner(db, userId);
  const email = normaliseEmail(input.email);
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  const expiresAt = new Date(now.getTime() + INVITATION_TTL_MS);

  const invitation = await db.transaction(async (tx) => {
    // The same lock the owner row gives every invite of this organisation, so
    // two invitations racing past the limit cannot both slip through.
    await tx.execute(sql`SELECT id FROM "PartnerOrganisation" WHERE id = ${organisationId} FOR UPDATE`);
    await tx
      .update(organisationInvitation)
      .set({ revokedAt: now })
      .where(and(openInvitationOf(organisationId), invitedAddressIs(email)));
    const [{ pending }] = await tx
      .select({ pending: count() })
      .from(organisationInvitation)
      .where(and(openInvitationOf(organisationId), gt(organisationInvitation.expiresAt, now)));
    if (pending >= MAX_PENDING_INVITATIONS) {
      throw new TeamLimitError(`Maksimal ${MAX_PENDING_INVITATIONS} undangan yang masih menunggu. Cabut sebagian dulu.`);
    }
    const [created] = await tx
      .insert(organisationInvitation)
      .values({
        partnerOrganisationId: organisationId,
        invitedById: userId!,
        ...sealInvitationEmail(email),
        tokenHash: hashToken(token),
        expiresAt,
        // Set here, as Prisma's client did, not left to the column default.
        createdAt: new Date(),
      })
      .returning({ id: organisationInvitation.id, expiresAt: organisationInvitation.expiresAt });
    return created!;
  });

  const delivered = await sendReportingFailure(
    organisationInvitationEmail({
      to: email,
      organisationName,
      acceptUrl: publicUrl(`/akun/organisasi/terima?token=${token}`),
      expiresOn: expiresAt.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta' }),
    }),
    { mail: 'organisation_invitation', invitationId: invitation.id },
  );
  return { id: invitation.id, expiresAt: invitation.expiresAt, delivered };
}

/** The owner withdraws a pending invitation of their own organisation. Another organisation's is a 404. */
export async function revokeInvitation(
  db: Database,
  userId: string | null | undefined,
  invitationId: string,
  now: Date = new Date(),
): Promise<void> {
  const { organisationId } = await requireOwner(db, userId);
  const revoked = await db
    .update(organisationInvitation)
    .set({ revokedAt: now })
    .where(and(eq(organisationInvitation.id, invitationId), openInvitationOf(organisationId)))
    .returning({ id: organisationInvitation.id });
  if (revoked.length !== 1) throw new OrganisationTeamNotFoundError();
}

/** The owner removes a member of their own organisation; their access ends with the row. */
export async function removeMember(db: Database, userId: string | null | undefined, memberId: string): Promise<void> {
  const { organisationId } = await requireOwner(db, userId);
  const removed = await db
    .delete(organisationMember)
    .where(and(eq(organisationMember.id, memberId), eq(organisationMember.partnerOrganisationId, organisationId)))
    .returning({ id: organisationMember.id });
  if (removed.length !== 1) throw new OrganisationTeamNotFoundError();
}

// ==================== Reading the team ====================

export type TeamView = {
  organisationName: string;
  members: Array<{ id: string; name: string; email: string | null; role: 'VIEWER'; since: Date }>;
  invitations: Array<{ id: string; email: string | null; status: 'PENDING' | 'EXPIRED'; expiresAt: Date; createdAt: Date }>;
};

/** The owner's view of the team: members, and invitations still waiting (or lapsed). */
export async function listTeam(db: Database, userId: string | null | undefined, now: Date = new Date()): Promise<TeamView> {
  const { organisationId, organisationName } = await requireOwner(db, userId);
  const [members, invitations] = await Promise.all([
    db
      .select({
        id: organisationMember.id,
        role: organisationMember.role,
        createdAt: organisationMember.createdAt,
        name: user.name,
        emailCiphertext: user.emailCiphertext,
        emailKeyId: user.emailKeyId,
      })
      .from(organisationMember)
      .innerJoin(user, eq(user.id, organisationMember.userId))
      .where(eq(organisationMember.partnerOrganisationId, organisationId))
      .orderBy(asc(organisationMember.createdAt)),
    db
      .select({
        id: organisationInvitation.id,
        expiresAt: organisationInvitation.expiresAt,
        createdAt: organisationInvitation.createdAt,
        emailCiphertext: organisationInvitation.emailCiphertext,
        emailKeyId: organisationInvitation.emailKeyId,
      })
      .from(organisationInvitation)
      .where(openInvitationOf(organisationId))
      .orderBy(desc(organisationInvitation.createdAt)),
  ]);
  return {
    organisationName,
    members: members.map((m) => ({
      id: m.id,
      name: m.name,
      email: readUserEmail(m),
      role: m.role,
      since: m.createdAt,
    })),
    invitations: invitations.map((i) => ({
      id: i.id,
      email: readInvitationEmail(i),
      status: i.expiresAt.getTime() > now.getTime() ? ('PENDING' as const) : ('EXPIRED' as const),
      expiresAt: i.expiresAt,
      createdAt: i.createdAt,
    })),
  };
}

// ==================== Accepting ====================

class AcceptRefused extends Error {}

/**
 * Spends an invitation for the signed-in account. Every refusal about the LINK
 * (malformed, unknown, spent, revoked, expired, issued for another address) is
 * the same OrganisationTeamNotFoundError, so a caller learns nothing by
 * guessing and a stranger holding someone else's link learns nothing about
 * the organisation. Only the holder of the invited address is told that
 * verifying the email is what is missing.
 */
export async function acceptInvitation(
  db: Database,
  userId: string,
  token: unknown,
  now: Date = new Date(),
): Promise<{ organisationName: string }> {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) throw new OrganisationTeamNotFoundError();

  try {
    return await db.transaction(async (tx) => {
      const [invitation] = await tx
        .select({
          id: organisationInvitation.id,
          partnerOrganisationId: organisationInvitation.partnerOrganisationId,
          invitedById: organisationInvitation.invitedById,
          role: organisationInvitation.role,
          acceptedAt: organisationInvitation.acceptedAt,
          revokedAt: organisationInvitation.revokedAt,
          expiresAt: organisationInvitation.expiresAt,
          emailCiphertext: organisationInvitation.emailCiphertext,
          emailKeyId: organisationInvitation.emailKeyId,
          organisationName: partnerOrganisation.name,
        })
        .from(organisationInvitation)
        .innerJoin(partnerOrganisation, eq(partnerOrganisation.id, organisationInvitation.partnerOrganisationId))
        .where(eq(organisationInvitation.tokenHash, hashToken(token)))
        .limit(1);
      if (!invitation || invitation.acceptedAt || invitation.revokedAt || invitation.expiresAt.getTime() <= now.getTime()) {
        throw new AcceptRefused();
      }

      // Same lock the money commands take before they read membership (./organisation-member-guard.ts).
      await tx.execute(sql`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`);
      const [account] = await tx
        .select({ emailVerifiedAt: user.emailVerifiedAt, emailCiphertext: user.emailCiphertext, emailKeyId: user.emailKeyId })
        .from(user)
        .where(eq(user.id, userId))
        .limit(1);
      const accountEmail = account ? readUserEmail(account) : null;
      const invitedEmail = readInvitationEmail(invitation);
      if (!account || accountEmail === null || invitedEmail === null || accountEmail.trim().toLowerCase() !== invitedEmail) {
        throw new AcceptRefused();
      }
      if (account.emailVerifiedAt === null) throw new InvitationEmailNotVerifiedError();

      const [ownsOne] = await tx
        .select({ id: partnerOrganisation.id })
        .from(partnerOrganisation)
        .where(eq(partnerOrganisation.fundraiserId, userId))
        .limit(1);
      const [onTeam] = ownsOne
        ? []
        : await tx.select({ id: organisationMember.id }).from(organisationMember).where(eq(organisationMember.userId, userId)).limit(1);
      if (ownsOne || onTeam) {
        throw new AlreadyOnTeamError();
      }
      await tx.execute(sql`SELECT id FROM "PartnerOrganisation" WHERE id = ${invitation.partnerOrganisationId} FOR UPDATE`);
      const [{ members }] = await tx
        .select({ members: count() })
        .from(organisationMember)
        .where(eq(organisationMember.partnerOrganisationId, invitation.partnerOrganisationId));
      if (members >= MAX_TEAM_MEMBERS) {
        throw new TeamLimitError('Tim organisasi ini sudah penuh.');
      }

      // The guard is in the where: of two opens of one link exactly one updates a row.
      const spent = await tx
        .update(organisationInvitation)
        .set({ acceptedAt: now, acceptedById: userId })
        .where(
          and(
            eq(organisationInvitation.id, invitation.id),
            isNull(organisationInvitation.acceptedAt),
            isNull(organisationInvitation.revokedAt),
            gt(organisationInvitation.expiresAt, now),
          ),
        )
        .returning({ id: organisationInvitation.id });
      if (spent.length !== 1) throw new AcceptRefused();

      await tx.insert(organisationMember).values({
        partnerOrganisationId: invitation.partnerOrganisationId,
        userId,
        role: invitation.role,
        addedById: invitation.invitedById,
        createdAt: new Date(),
      });
      return { organisationName: invitation.organisationName };
    });
  } catch (error) {
    if (error instanceof AcceptRefused) throw new OrganisationTeamNotFoundError();
    // Two accepts by one person racing: the unique userId keeps the first.
    if (isUniqueViolation(error)) throw new AlreadyOnTeamError();
    throw error;
  }
}

// ==================== The member's dashboard ====================

export type OrganisationCampaignRow = {
  id: string;
  slug: string;
  title: string;
  kind: string;
  lifecycleStatus: string;
  deadline: Date | null;
  createdAt: Date;
};

export type OrganisationDashboard = OrganisationAccess & { campaigns: OrganisationCampaignRow[] };

/**
 * The organisation's Campaigns dashboard, read-only, for its owner and its
 * members. The organisation is the caller's own. The Campaigns are the ones its
 * primary Fundraiser account created, and the rows carry no amounts, balances,
 * Payouts or Bank Accounts: a member has no money access, so the dashboard
 * does not show money either.
 */
export async function listOrganisationCampaigns(db: Database, userId: string | null | undefined): Promise<OrganisationDashboard> {
  const access = await organisationAccessOf(db, userId);
  if (!access) throw new OrganisationTeamNotFoundError();
  const [organisation] = await db
    .select({ fundraiserId: partnerOrganisation.fundraiserId })
    .from(partnerOrganisation)
    .where(eq(partnerOrganisation.id, access.organisationId))
    .limit(1);
  if (!organisation) throw new Error(`Partner Organisation ${access.organisationId} disappeared while being read`);
  const campaigns = await db
    .select({
      id: campaign.id,
      slug: campaign.slug,
      title: campaign.title,
      kind: campaign.kind,
      lifecycleStatus: campaign.lifecycleStatus,
      deadline: campaign.deadline,
      createdAt: campaign.createdAt,
    })
    .from(campaign)
    .where(eq(campaign.creatorId, organisation.fundraiserId))
    .orderBy(desc(campaign.createdAt))
    .limit(200);
  return { ...access, campaigns };
}
