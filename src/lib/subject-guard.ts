import { and, eq, gte, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import type { Database } from "@/db";
import { isDrizzle, type DrizzleReader, type DrizzleTransaction } from "@/db/reader";
import { campaign as campaignTable, volunteerTrip as volunteerTripTable } from "@/db/schema";
import {
  Assignment,
  CampaignStatus,
  StatusChangeCapacity,
  VolunteerTripStatus,
  type Kind,
  type Prisma,
} from "@/generated/prisma/client";
import {
  CampaignLifecycleError,
  CollectingEntityNotEditableError,
  DeadlineRequiredError,
  MaxDurationExceededError,
  STATUS_LABEL,
} from "./campaign-lifecycle-errors";
import { exceedsMaxDuration, missingRequiredDeadline } from "./campaign-kind";
import { judgeCapacity } from "./capacity";
import { zakatSwitchedOn } from "./operations";
import { PAYOUT_REQUESTABLE_STATUSES } from "./payout-requestable-statuses";
import type { LedgerSubject } from "./money/ledger";

/**
 * The subject guard: the one place that locks a Campaign or Volunteer Trip
 * row and reads it, for the lifecycle commands, for every money
 * operation that spends or freezes a subject's money (Payouts, Refunds, the
 * Escrow release), and for the Campaign content edit. It is the only code in `src` that issues
 * `SELECT ... FOR UPDATE` on those two tables;
 * src/__tests__/properties/subject-lock-single-owner.test.ts pins that.
 *
 * LOCK ORDER. Where a transaction locks both a subject and a Payment, it
 * locks the subject first, through `lockAndLoad`, then the Payment. The
 * settlement webhook is the one path that touches Payment before Campaign,
 * and it only ever writes a Payment while it is still PENDING, which no
 * caller of this guard locks; see releaseMaturedEscrow (./money/escrow.ts).
 * Volunteer Trip operations place a Batch and its Registrations between the
 * Trip and the Payment; that full order lives in ./volunteer/trip.ts.
 *
 * It also owns which Campaigns public listings show
 * (`listableCampaignWhere`, `sitemapCampaignWhere`), next to
 * `effectiveStatus`, so the lists and the Campaign page cannot disagree, and
 * so no listing can show a Demo Campaign (CONTEXT.md, Demo Campaign) that
 * another listing hides.
 *
 * Checks that need nothing from the subject (an assignment, a reason, the
 * Payout or Refund row's own status) may run before `lockAndLoad`. Nothing
 * reads the subject row before it: a read taken before the lock can be
 * stale by the time the transaction writes.
 */

/** What a caller learns about the subject, read under its row lock. */
export type SubjectState =
  | {
      kind: "campaign";
      id: string;
      /** The Campaign's Fundraiser (`creatorId`). */
      ownerId: string;
      isDemo: boolean;
      effectiveStatus: CampaignStatus;
      /** The Campaign's Kind (CONTEXT.md, Kind), named apart from the `kind` discriminant. */
      campaignKind: Kind;
      deadline: Date | null;
      /** The Partner Organisation it collects under (ADR 0010), or null. */
      collectingEntityId: string | null;
      /** A Verifier rejected it for good (PKS pasal 3.4): it can no longer be edited or submitted. */
      rejectionFinal?: boolean;
    }
  | {
      kind: "trip";
      id: string;
      /** The Trip's Fundraiser. */
      ownerId: string;
      /** A Volunteer Trip has no demo concept. */
      isDemo: false;
      /** A Trip has no lazy expiry: its own stored status. */
      effectiveStatus: VolunteerTripStatus;
    };

/**
 * Just a subject's kind and effective status: what a status rule needs,
 * without the rest of what `lockAndLoad` reads. Kept per kind so the
 * discriminant still narrows the status.
 */
export type SubjectStatus =
  | Pick<Extract<SubjectState, { kind: "campaign" }>, "kind" | "effectiveStatus">
  | Pick<Extract<SubjectState, { kind: "trip" }>, "kind" | "effectiveStatus">;

/**
 * The status a command is judged against. An ACTIVE Campaign whose deadline
 * has passed is EXPIRED whether or not anyone has recorded that yet; every
 * other status, and a Campaign without a deadline, is taken as stored.
 */
export function effectiveStatus(
  campaign: { lifecycleStatus: CampaignStatus; deadline: Date | null },
  now: Date
): CampaignStatus {
  if (
    campaign.lifecycleStatus === CampaignStatus.ACTIVE &&
    campaign.deadline !== null &&
    campaign.deadline < now
  ) {
    return CampaignStatus.EXPIRED;
  }
  return campaign.lifecycleStatus;
}

/**
 * `effectiveStatus` === ACTIVE, as a `where`: stored ACTIVE with no deadline
 * or one not yet passed. The one place a query says what Active means
 * (CONTEXT.md, Campaign Status): the public lists and the Demo Campaign
 * decision both read it, so neither can count a Campaign the other would not.
 */
function effectivelyActiveWhere(now: Date): SQL {
  return and(
    eq(campaignTable.lifecycleStatus, CampaignStatus.ACTIVE),
    or(isNull(campaignTable.deadline), gte(campaignTable.deadline, now)),
  )!;
}

/**
 * The clause that keeps a Demo Campaign (CONTEXT.md, Demo Campaign) out of a
 * list a visitor reads. Its data is fiction -- the `collectedAmount` on its
 * row came from a seed file, not from a settled Payment -- so listing it
 * would put invented numbers in front of someone deciding whether to give.
 *
 * It reads the column, never a list of Campaigns: which rows are fiction is
 * a fact about the data, and the Campaigns an earlier migration happened to
 * mark are not something a query should carry (prd-compliance 26). A
 * Campaign's title, slug or id says nothing, so a newly seeded fiction is
 * hidden by being flagged, not by being recognised.
 *
 * A public feed that reaches a Campaign through another record excludes them
 * the same way, through `feedCampaignWhere`.
 */
export const notADemoCampaign = (): SQL => eq(campaignTable.isDemo, false);

/** What `SHOW_DEMO_CAMPAIGNS` asks for; see `showDemoCampaigns`. */
type DemoCampaignSwitch = 'on' | 'auto' | 'off';

function demoCampaignSwitch(): DemoCampaignSwitch {
  switch (process.env.SHOW_DEMO_CAMPAIGNS) {
    case 'true':
      return 'on';
    case 'auto':
      return 'auto';
    default:
      return 'off';
  }
}

/**
 * Whether the public catalogue shows Demo Campaigns right now (CONTEXT.md,
 * Demo Campaign), by the switch `SHOW_DEMO_CAMPAIGNS`. Two values mean
 * something, each matched exactly -- the rule `donationsEnabled` uses: a
 * near-miss value must not turn it on:
 *
 * - `"true"`: always show them, beside the real ones. The manual override,
 *   for trying the catalogue on staging.
 * - `"auto"`: show them only while no real Campaign is Active, so the site is
 *   not empty before the first one, and stop showing them from the first real
 *   Campaign that is effectively Active, with no change to the environment
 *   (rilis-1 91, owner decision C19). Nothing is stored: when the last real
 *   Active Campaign leaves Active (Completed, Expired, Suspended) they show
 *   again, because the answer is read from the data on every call.
 *
 * Anything else -- unset, empty, `"false"` -- never shows them. An unset
 * switch stays off, as the owner decided on 2026-10-03, and the compose files
 * turn an empty one into `"false"`, so `"auto"` has to be written out.
 *
 * "A real Campaign is Active" is `effectiveStatus` === ACTIVE of a Campaign
 * whose `isDemo` is false: the same columns every list reads, never a name,
 * slug or list of Campaigns. In `auto` it costs one query that selects
 * only the id (a LIMIT 1 on the `lifecycleStatus, deadline` index), never a
 * read per Campaign; the other values read nothing. A page that builds several
 * lists decides once and hands the answer to each as `includeDemo`.
 *
 * Read from the server environment on each call, never `NEXT_PUBLIC_`: it is
 * not inlined at build, so a restart changes it, and a client component that
 * needs to know is handed the Campaigns it may show, each with its `isDemo`
 * badge. It governs only what a visitor sees listed. Money, Impact, abuse,
 * dormant balances, reminders, the sitemap, Donation and Payout refusal read
 * `notADemoCampaign` or `isDemo` directly and never this.
 */
export async function showDemoCampaigns(db: DrizzleReader, now: Date): Promise<boolean> {
  switch (demoCampaignSwitch()) {
    case 'on':
      return true;
    case 'off':
      return false;
    case 'auto': {
      const realActive = await db
        .select({ id: campaignTable.id })
        .from(campaignTable)
        .where(and(notADemoCampaign(), effectivelyActiveWhere(now)))
        .limit(1);
      return realActive.length === 0;
    }
  }
}

/**
 * The one place that decides whether a public catalogue reader (home,
 * explore, search, the Prayer Wall) leaves Demo Campaigns out: a condition on
 * the Campaign table, or undefined when nothing is left out, which `and()`
 * skips. With the switch on `auto` the answer comes from the data.
 *
 * `includeDemo` is a decision the caller already holds: a privileged screen
 * that must see them, or a page that asked `showDemoCampaigns` once for all
 * its lists. Left out, the decision is `showDemoCampaigns`.
 */
export async function catalogueDemoWhere(
  db: DrizzleReader,
  now: Date,
  options: { includeDemo?: boolean } = {}
): Promise<SQL | undefined> {
  return (options.includeDemo ?? (await showDemoCampaigns(db, now))) ? undefined : notADemoCampaign();
}

/**
 * The Campaigns a public list shows (CONTEXT.md, Campaign Status; Demo
 * Campaign): exactly those `effectiveStatus` calls ACTIVE, i.e. stored ACTIVE
 * with no deadline or one not yet passed, that `catalogueDemoWhere` admits.
 *
 * One condition a caller puts in an `and()` with its own filters. Readers
 * only filter; lazy expiry is for commands.
 *
 * `includeDemo` is for a privileged screen that must still see them -- an
 * Admin working on a Campaign the public cannot see. Left out, it follows
 * `showDemoCampaigns`, off unless the switch says otherwise, so a listing
 * cannot end up showing fiction by forgetting an argument.
 */
export async function listableCampaignWhere(
  db: DrizzleReader,
  now: Date,
  options: { includeDemo?: boolean } = {}
): Promise<SQL> {
  // A zakat Campaign is listed only while the zakat module is on (ADR 0028).
  const zakatHidden = (await zakatSwitchedOn(db)) ? undefined : ne(campaignTable.kind, 'ZAKAT');
  return and(await catalogueDemoWhere(db, now, options), effectivelyActiveWhere(now), zakatHidden)!;
}

/** The effective statuses the public may be sent to: the sitemap and the Prayer feeds. */
const LINKABLE_STATUSES: readonly CampaignStatus[] = [
  CampaignStatus.ACTIVE,
  CampaignStatus.EXPIRED,
  CampaignStatus.COMPLETED,
];

/**
 * The Campaigns the sitemap lists: effectively Active, Expired or Completed,
 * so an ended Campaign's transparency page stays findable. Suspended,
 * Cancelled, Submitted, Rejected and Draft are never listed.
 *
 * A stored ACTIVE Campaign is effectively ACTIVE or EXPIRED whatever its
 * deadline, and both are listed, so the rule needs no `now`. A Demo Campaign
 * is never listed: the sitemap exists to have a search engine send visitors
 * to it, and there is nothing true to send them to (CONTEXT.md, Demo
 * Campaign; prd-compliance 26).
 */
export function sitemapCampaignWhere(): SQL {
  return and(notADemoCampaign(), inArray(campaignTable.lifecycleStatus, [...LINKABLE_STATUSES]))!;
}

/**
 * The Campaigns a platform-wide feed may name when it reaches them through
 * another record: a Prayer names the Campaign it was left on and links to it.
 * An ended Campaign stays, as in the sitemap; a Suspended or Cancelled one is
 * named nowhere, a zakat one only while the module is on (its page is a 404
 * otherwise), and a Demo Campaign follows the catalogue.
 */
export async function feedCampaignWhere(
  db: DrizzleReader,
  now: Date,
  options: { includeDemo?: boolean } = {}
): Promise<SQL> {
  return and(
    await catalogueDemoWhere(db, now, options),
    inArray(campaignTable.lifecycleStatus, [...LINKABLE_STATUSES]),
    (await zakatSwitchedOn(db)) ? undefined : ne(campaignTable.kind, 'ZAKAT'),
  )!;
}

/** The guard's answer about a Campaign, from the columns both lock functions below read. */
function campaignState(
  id: string,
  campaign: {
    creatorId: string;
    isDemo: boolean;
    lifecycleStatus: CampaignStatus;
    deadline: Date | null;
    kind: Kind;
    collectingEntityId: string | null;
    rejectionFinal: boolean;
  },
  now: Date
): Extract<SubjectState, { kind: "campaign" }> {
  return {
    kind: "campaign",
    id,
    ownerId: campaign.creatorId,
    isDemo: campaign.isDemo,
    effectiveStatus: effectiveStatus(campaign, now),
    campaignKind: campaign.kind,
    deadline: campaign.deadline,
    collectingEntityId: campaign.collectingEntityId,
    rejectionFinal: campaign.rejectionFinal,
  };
}

/** The guard's answer about a Trip, from the columns both lock functions below read. */
function tripState(
  id: string,
  trip: { fundraiserId: string; status: VolunteerTripStatus }
): Extract<SubjectState, { kind: "trip" }> {
  return { kind: "trip", id, ownerId: trip.fundraiserId, isDemo: false, effectiveStatus: trip.status };
}

/**
 * Takes the row lock on the subject, then reads it, in the caller's
 * transaction. The lock is held until that transaction ends, so the state
 * returned, and every other read the caller makes of this subject's money
 * afterwards, stays true until it commits. Returns null when no such row
 * exists; what that means is the caller's to decide.
 */
export async function lockAndLoad(
  tx: Prisma.TransactionClient | DrizzleTransaction,
  subject: LedgerSubject,
  now: Date
): Promise<SubjectState | null> {
  if (isDrizzle(tx)) {
    const writer = tx as DrizzleTransaction;
    return subject.type === "campaign"
      ? lockAndLoadCampaignDrizzle(writer, subject.campaignId, now)
      : lockAndLoadTripDrizzle(writer, subject.tripId);
  }
  if (subject.type === "campaign") {
    const id = subject.campaignId;
    await tx.$queryRaw`SELECT id FROM "Campaign" WHERE id = ${id} FOR UPDATE`;
    const campaign = await tx.campaign.findUnique({
      where: { id },
      select: {
        creatorId: true,
        isDemo: true,
        lifecycleStatus: true,
        deadline: true,
        kind: true,
        collectingEntityId: true,
        rejectionFinal: true,
      },
    });
    return campaign && campaignState(id, campaign, now);
  }
  const id = subject.tripId;
  await tx.$queryRaw`SELECT id FROM "VolunteerTrip" WHERE id = ${id} FOR UPDATE`;
  const trip = await tx.volunteerTrip.findUnique({
    where: { id },
    select: { fundraiserId: true, status: true },
  });
  return trip ? tripState(id, trip) : null;
}

/**
 * The Drizzle twin of `lockAndLoad` for a Campaign, for the lifecycle
 * commands and the content edit: the same row lock first, then the same read.
 */
export async function lockAndLoadCampaignDrizzle(
  tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
  id: string,
  now: Date
): Promise<Extract<SubjectState, { kind: "campaign" }> | null> {
  await tx.execute(sql`SELECT id FROM "Campaign" WHERE id = ${id} FOR UPDATE`);
  const [campaign] = await tx
    .select({
      creatorId: campaignTable.creatorId,
      isDemo: campaignTable.isDemo,
      lifecycleStatus: campaignTable.lifecycleStatus,
      deadline: campaignTable.deadline,
      kind: campaignTable.kind,
      collectingEntityId: campaignTable.collectingEntityId,
      rejectionFinal: campaignTable.rejectionFinal,
    })
    .from(campaignTable)
    .where(eq(campaignTable.id, id));
  return campaign ? campaignState(id, campaign, now) : null;
}

/** The Drizzle twin of `lockAndLoad` for a Volunteer Trip: the same row lock first, then the same read. */
export async function lockAndLoadTripDrizzle(
  tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
  id: string
): Promise<Extract<SubjectState, { kind: "trip" }> | null> {
  await tx.execute(sql`SELECT id FROM "VolunteerTrip" WHERE id = ${id} FOR UPDATE`);
  const [trip] = await tx
    .select({ fundraiserId: volunteerTripTable.fundraiserId, status: volunteerTripTable.status })
    .from(volunteerTripTable)
    .where(eq(volunteerTripTable.id, id));
  return trip ? tripState(id, trip) : null;
}

/**
 * The Campaign effective statuses a Payout may be requested or approved in.
 *
 * The list itself lives in ./payout-requestable-statuses.ts, which imports no
 * Prisma values so a browser bundle can ask the same question this guard
 * answers. Written against it here rather than kept as a second copy, so a
 * status a screen offers and a status the money layer accepts cannot drift
 * apart.
 */
const PAYOUT_ALLOWED_FROM: readonly CampaignStatus[] = PAYOUT_REQUESTABLE_STATUSES;

/**
 * A Payout refused because of the subject's status (CONTEXT.md, Payout): a
 * Campaign's, or a Volunteer Trip's while it is Suspended (ticket 38).
 */
export class PayoutNotAllowedForStatusError extends CampaignLifecycleError {
  readonly code = "PAYOUT_NOT_ALLOWED_FOR_STATUS";
  constructor(readonly currentStatus: CampaignStatus | VolunteerTripStatus) {
    super(
      "Payout tidak dapat diajukan atau disetujui karena status Campaign atau Volunteer Trip tidak mengizinkannya."
    );
    this.name = "PayoutNotAllowedForStatusError";
  }
}

/**
 * Passes only for a Campaign that is effectively Active, Expired or
 * Completed (keep-it-all, ADR 0004); Suspended and Cancelled refuse. A
 * Volunteer Trip refuses only while it is Suspended (ticket 38) and
 * otherwise keeps its rule of today, which has no status check.
 */
export function requirePayoutAllowed(state: SubjectState): void {
  if (state.kind === "trip") {
    if (state.effectiveStatus === VolunteerTripStatus.SUSPENDED) {
      throw new PayoutNotAllowedForStatusError(state.effectiveStatus);
    }
    return;
  }
  if (!PAYOUT_ALLOWED_FROM.includes(state.effectiveStatus)) {
    throw new PayoutNotAllowedForStatusError(state.effectiveStatus);
  }
}

/**
 * The Campaign effective statuses whose content (title, description, story,
 * cover image; verification-request ticket 05) its Fundraiser or an Admin
 * may edit directly. Submitted is frozen so the Verifier checks a fixed
 * version (CONTEXT.md, Verification Request); the final statuses are closed.
 */
const CONTENT_EDITABLE_STATUSES: readonly CampaignStatus[] = [
  CampaignStatus.DRAFT,
  CampaignStatus.REJECTED,
  CampaignStatus.ACTIVE,
];

/** A content edit refused because of the Campaign's effective status. */
export class CampaignNotEditableError extends CampaignLifecycleError {
  readonly code = "CAMPAIGN_NOT_EDITABLE";
  constructor(readonly currentStatus: CampaignStatus) {
    super(`Konten Campaign tidak dapat diubah saat berstatus ${STATUS_LABEL[currentStatus]}.`);
    this.name = "CampaignNotEditableError";
  }
}

/** A content edit refused because a Verifier rejected the Campaign for good (PKS pasal 3.4). */
export class RejectedFinalNotEditableError extends CampaignLifecycleError {
  readonly code = "REJECTED_FINAL";
  constructor() {
    super("Campaign ini ditolak secara final oleh Verifier dan tidak dapat diubah lagi.");
    this.name = "RejectedFinalNotEditableError";
  }
}

/**
 * Passes only for a Campaign that is effectively Draft, Rejected or Active,
 * so an Active Campaign past its deadline refuses as Expired. Judge it on
 * `lockAndLoad`'s result, so a submit that committed first is seen. A
 * Volunteer Trip has its own edit rule (TRIP_EDITABLE_STATUSES) and is not
 * judged here.
 */
export function requireContentEditable(state: SubjectState): void {
  if (state.kind !== "campaign") return;
  if (state.rejectionFinal === true) throw new RejectedFinalNotEditableError();
  if (!CONTENT_EDITABLE_STATUSES.includes(state.effectiveStatus)) {
    throw new CampaignNotEditableError(state.effectiveStatus);
  }
}

/**
 * A title or description edit refused because the Campaign is effectively
 * Active (verification-request ticket 09). Stricter than PRD FFI-05, on
 * purpose (CONTEXT.md, Verification Request; PRD §13): a Donor should never
 * give to one purpose and later find its title or description changed.
 * The beneficiary name too: it is what the Verifier approved and what the
 * duplicate hints match on, so changing it after approval would slip past both.
 * Story and cover image stay editable, and this never fires outside Active
 * (`requireContentEditable` already refuses every other closed status).
 */
export class ActiveContentFrozenError extends CampaignLifecycleError {
  readonly code = "ACTIVE_CONTENT_FROZEN";
  constructor() {
    super("Judul, deskripsi, dan nama penerima manfaat Campaign tidak dapat diubah lagi saat berstatus Aktif.");
    this.name = "ActiveContentFrozenError";
  }
}

/**
 * Passes for every content edit except a title, description or beneficiary
 * name edit on an
 * effectively Active Campaign. Judge it right after `requireContentEditable`,
 * on the same `lockAndLoad` result, so a submit or a status change committed
 * first is seen here too. `edit` is the parsed request body (or the fields
 * about to be written): only whether title or description is present
 * matters, not their values, so naming the value already stored still
 * refuses -- unlike Kind, deadline and Collecting Entity, whose edits pass
 * when they leave the field unchanged.
 */
export function requireActiveContentFieldsEditable(
  state: SubjectState,
  edit: { title?: unknown; description?: unknown; beneficiaryName?: unknown; [key: string]: unknown }
): void {
  if (state.kind !== "campaign") return;
  if (state.effectiveStatus !== CampaignStatus.ACTIVE) return;
  if (edit.title !== undefined || edit.description !== undefined || edit.beneficiaryName !== undefined) {
    throw new ActiveContentFrozenError();
  }
}

/** A change of Kind refused because the Campaign has left Draft. */
export class KindImmutableError extends CampaignLifecycleError {
  readonly code = "KIND_IMMUTABLE";
  constructor(readonly currentStatus: CampaignStatus) {
    super("Kind Campaign tidak dapat diubah setelah Campaign meninggalkan Draft.");
    this.name = "KindImmutableError";
  }
}

/** A deadline change refused because the Campaign is past Draft and Rejected. */
export class DeadlineNotEditableError extends CampaignLifecycleError {
  readonly code = "DEADLINE_NOT_EDITABLE";
  constructor(readonly currentStatus: CampaignStatus) {
    super("Tenggat Campaign hanya dapat diubah saat berstatus Draft atau Rejected.");
    this.name = "DeadlineNotEditableError";
  }
}

/** The effective statuses a direct edit may change the deadline in. */
const DEADLINE_EDITABLE_STATUSES: readonly CampaignStatus[] = [
  CampaignStatus.DRAFT,
  CampaignStatus.REJECTED,
];

/**
 * Judges an edit of a Campaign's Kind or deadline (prd-compliance 09), the
 * two fields its deadline rule reads. Naming the value a field already has
 * is no change and always passes.
 * - Kind changes only while effectively Draft: once submitted the Verifier
 *   and then Donors rely on it, and a Rejected Campaign was judged as it.
 * - The deadline changes only while Draft or Rejected, before a Verifier
 *   approves it; an Active one's moves through a new Verification Request
 *   (CONTEXT.md, Verification Request).
 * - What the edit leaves must still give the Kind the deadline it needs.
 * Judge it on `lockAndLoad`'s result, like `requireContentEditable`.
 */
export function requireKindAndDeadlineEditable(
  state: SubjectState,
  edit: { kind?: Kind; deadline?: Date | null },
  now: Date = new Date()
): void {
  if (state.kind !== "campaign") return;
  const kindChanges = edit.kind !== undefined && edit.kind !== state.campaignKind;
  const deadlineChanges =
    edit.deadline !== undefined && edit.deadline?.getTime() !== state.deadline?.getTime();
  if (kindChanges && state.effectiveStatus !== CampaignStatus.DRAFT) {
    throw new KindImmutableError(state.effectiveStatus);
  }
  if (deadlineChanges && !DEADLINE_EDITABLE_STATUSES.includes(state.effectiveStatus)) {
    throw new DeadlineNotEditableError(state.effectiveStatus);
  }
  if (!kindChanges && !deadlineChanges) return;
  const after = {
    kind: edit.kind ?? state.campaignKind,
    deadline: edit.deadline !== undefined ? edit.deadline : state.deadline,
  };
  if (missingRequiredDeadline(after)) throw new DeadlineRequiredError(after.kind);
  if (exceedsMaxDuration(after, now)) throw new MaxDurationExceededError();
}

/**
 * Judges an edit of a Campaign's Collecting Entity (prd-compliance 10): it
 * changes only while effectively Draft or Rejected, like the deadline,
 * before a Verifier confirms it by approving; once Active it is the
 * counterparty of the Donations taken, and only an Admin or Verifier may
 * name one for an Active Campaign that has none (assignCollectingEntity).
 * Naming the one it already has is no change and always passes. Whether the
 * organisation named is one this Fundraiser may collect under is judged
 * apart (./collecting-entity-guard.ts). Judge it on `lockAndLoad`'s result.
 */
/** The effective statuses a direct edit may change the Collecting Entity in: before a Verifier confirms it. */
const COLLECTING_ENTITY_EDITABLE_STATUSES: readonly CampaignStatus[] = [
  CampaignStatus.DRAFT,
  CampaignStatus.REJECTED,
];

export function requireCollectingEntityEditable(
  state: SubjectState,
  edit: { collectingEntityId?: string | null }
): void {
  if (state.kind !== "campaign") return;
  if (edit.collectingEntityId === undefined || edit.collectingEntityId === state.collectingEntityId) return;
  if (!COLLECTING_ENTITY_EDITABLE_STATUSES.includes(state.effectiveStatus)) {
    throw new CollectingEntityNotEditableError(state.effectiveStatus);
  }
}

/**
 * Whether the Escrow release must leave this subject's matured money in
 * Escrow Hold: true only for a Campaign that is effectively Suspended
 * (CONTEXT.md, Escrow Hold; Suspension). The release resumes on its own once
 * the Suspension is lifted. A Volunteer Trip keeps its rule of today (ADR
 * 0014), which never holds matured money back.
 *
 * It needs only the subject's kind and effective status, so a read-only
 * report can ask the same question without taking the row lock; the Escrow
 * release asks it of `lockAndLoad`'s result.
 */
export function isEscrowReleaseFrozen(subject: SubjectStatus): boolean {
  return subject.kind === "campaign" && subject.effectiveStatus === CampaignStatus.SUSPENDED;
}

/**
 * An Admin never acts as Admin on a Campaign or Volunteer Trip they own:
 * there they are only its Fundraiser (CONTEXT.md, Capacity; ADR 0005).
 * Refuses with OwnSubjectConflictError (./capacity.ts).
 *
 * For the money operations, which take only the acting person's id: their
 * routes have already required the ADMIN assignment (withAssignmentCheck),
 * so the actor is judged as holding it and only ownership is left to decide.
 */
export function requireNotOwnerAsAdmin(state: SubjectState, actorId: string): void {
  judgeCapacity(
    state,
    { userId: actorId, assignments: [Assignment.ADMIN] },
    StatusChangeCapacity.ADMIN
  );
}
