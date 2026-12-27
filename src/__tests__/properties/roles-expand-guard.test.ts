import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Ticket 06 only recorded assignments; ticket 07 makes several of them
 * decide access. This test pins the boundary three ways: the four files
 * that still legitimately gate on account type (CAMPAIGN_CREATOR/DONOR,
 * which have no Assignment equivalent) still enforce the Role hierarchy;
 * the Admin/Verifier files no longer decide access by hierarchy at
 * all; and exactly those files, and no others, decide access by
 * assignment. Ticket 08 removes the hierarchy entirely -- these literals
 * will shrink to nothing then, not grow.
 *
 * NOTE (ticket 06, Task 3 reconciliation): the brief's pre-plan list of
 * seven paths did not match the tree as found. Three paths
 * (`src/app/admin/...`) never existed -- the routes live under
 * `src/app/api/admin/...`. Three page files
 * (`src/app/campaign/[slug]/page.tsx`,
 * `src/app/campaign/[slug]/donate/page.tsx`,
 * `src/app/moderasi/campaigns/[id]/page.tsx`) contain no hierarchy check
 * at all (public pages).
 *
 * NOTE (Volunteer Trip plan, Task 3): adds the Verifier moderation queue
 * for Volunteer Trips (`GET`/`PATCH /api/moderasi/volunteer-trips[/[id]]`),
 * mirroring the existing Campaign moderation routes above -- growing this
 * list from seven to nine, same as Campaign's own moderation routes did.
 *
 * NOTE (Trip Fee Payout plan, Task 3): adds
 * `POST /api/volunteer-trips/[slug]/payouts/[id]/approve`, mirroring the
 * existing Campaign payout approve route above -- growing this list from
 * nine to ten.
 *
 * NOTE (Refund API plan, Task 3): adds
 * `POST /api/campaigns/[slug]/refunds` and
 * `PATCH /api/campaigns/[slug]/refunds/[id]/approve`, both Admin-only on
 * both ends -- growing this list from ten to twelve.
 *
 * NOTE (lifecycle HTTP adapter, ticket 02): the urgent, Cancellation
 * decision and Submission decision routes no longer gate on an assignment
 * themselves. Like every lifecycle route they go through `lifecycleRoute`,
 * and the lifecycle module checks the assignment with the command's own
 * Indonesian refusal -- shrinking this list by three. LIFECYCLE_ROUTES pins
 * that no lifecycle route falls back to a route-level gate.
 *
 * NOTE (capacity-judgement ticket 03): Admin power comes only from the
 * ADMIN assignment. The Campaign, Trip and Batch edit routes ask
 * `refuseUnlessFundraiserOrAdmin` (src/lib/refusal-response.ts), which
 * holds their one remaining CAMPAIGN_CREATOR check for the Fundraiser
 * path, so that file replaces the Campaign PATCH route below. The admin
 * pages join the assignment readers, and NO_ADMIN_BY_ROLE pins that no
 * file grants Admin from the Role any more.
 *
 * NOTE (campaign-rule-bugs ticket 04): the middleware gates /moderasi on
 * the VERIFIER assignment too, so no Role rank decides who reaches the
 * moderation pages ahead of moderasi/layout.tsx.
 *
 * NOTE (retire-role-hierarchy ticket 01): anyone registered may submit a
 * Campaign or Volunteer Trip (PRD FFI-04), and a Payout needs ownership,
 * not a Role. Every CAMPAIGN_CREATOR gate is gone -- the create, Trip
 * create and Payout routes, refusal-response.ts, the middleware and the
 * create, account and Kampanye Saya pages -- and CAMPAIGN_CREATOR_GATE
 * pins it.
 *
 * NOTE (retire-role-hierarchy ticket 02): the hierarchy itself is gone:
 * roles.ts, withRoleCheck and the Role route and editor are deleted, and
 * the upload route asks only for a signed-in user. usesHierarchy below now
 * matches nothing in src; src/__tests__/user-role-readers.test.ts pins
 * that no code names the User role column either.
 *
 * NOTE (csr-01): POST /api/programs and PATCH /api/programs/[slug] let an
 * Admin create and edit CSR Programs, each through withAssignmentCheck on
 * the ADMIN assignment -- growing this list by two.
 *
 * NOTE (csr-06): the partnership team's Inquiry queue and the one door that
 * moves a follow-up forward -- `GET /api/admin/partnership-inquiries` and
 * `PATCH /api/admin/partnership-inquiries/[id]` -- are Admin routes through
 * `withAssignmentCheck` on the ADMIN assignment, like every other route here:
 * a queue of companies and the people at them is nobody else's to read, and
 * growing this list by two.
 *
 * NOTE (pks-pemenuhan/17): the CSR pipeline adds no route file to this list. It
 * widens the two entries above: `GET /api/admin/partnership-inquiries` now also
 * answers the Admin users who may be named PIC, `PATCH .../[id]` takes
 * `{ status, picId, note }` (any of the eight stages; a PIC must hold ADMIN), and
 * `GET .../[id]` is the Admin-only detail that reads the sealed contact, address
 * and NPWP back. All three sit behind the same ADMIN gate, and a signed-in person
 * without it gets the literal 404 (never 403). `POST /api/partnership-inquiries`
 * (public) and `POST /api/csr/inquiries` (verified Tim CSR member) stay outside
 * this list on purpose: they hold no assignment, take a proposal PDF as
 * multipart, and the public one keeps its rate limits and honeypot.
 *
 * NOTE (prd-compliance 34): the two Manual Contribution routes ask for the
 * ADMIN assignment too. Recording money that arrived outside the gateway and
 * deciding it are both in the Admin's remit in CONTEXT.md and neither in the
 * Verifier's, so they are gated on ADMIN alone -- not on a rank, and not on
 * "an operator is good enough for this one".
 *
 * NOTE (prd-compliance 14): POST /api/admin/duplicate-similarity lets an
 * Admin set the title similarity a Verifier's duplicate hints are built on
 * (PRD FFI-05), through withAssignmentCheck on the ADMIN assignment like
 * every other Admin setting here -- growing this list by one.
 *
 * NOTE (prd-compliance 38): POST /api/admin/abuse-thresholds sets the money and
 * volume limits the platform watches itself against, and GET
 * /api/admin/scrutiny is the Admin's read on what those limits caught (PRD
 * §"Anti penyalahgunaan"). Both through withAssignmentCheck on the ADMIN
 * assignment, like every other Admin setting here -- growing this list by two.
 * The Active Campaign limit itself is enforced in the lifecycle module
 * (campaign-lifecycle.ts), which is a Capacity judgement, not a route gate.
 *
 * NOTE (prd-compliance 39): POST /api/admin/payment-providers lets an Admin
 * choose which Payment Provider takes new charges and through which methods,
 * through withAssignmentCheck on the ADMIN assignment like every other Admin
 * setting here -- growing this list by one. It carries no credential; those are
 * environment variables only.
 *
 * NOTE (Pengaturan Laman Publik): POST /api/admin/site-settings lets an Admin edit
 * the public pages' content (contact, social, footer, hero, pages), through
 * withAssignmentCheck on the ADMIN assignment -- growing this list by one. It
 * carries no payment or secret setting.
 *
 * NOTE (csr-04): the Program edit was keyed by id when csr-01 landed, and the
 * public portfolio read needed the same segment for the slug a public link can
 * carry. Next.js allows one dynamic segment per level, so the segment is the
 * slug, as it already is for a Campaign, and PATCH resolves it before calling
 * the module. The assignment guard is unaffected: GET is public by design (a
 * Program is a catalog entry with nothing to gate), and only PATCH is wrapped.
 *
 * NOTE (ticket 30): `POST /api/admin/payouts/[id]/balance-check` lets an Admin
 * other than the Payout's requester record "sudah dicek, kurang" -- the
 * provider balance they read, when it is short of the Payout's amount
 * (ticket 02's answer, second half; PRD FFI-07) -- through
 * withAssignmentCheck on the ADMIN assignment, like every other Admin money
 * action here. Growing this list by one.
 *
 * NOTE (ticket 89): adds `POST /api/admin/payouts/[id]/reveal-account`, the
 * Admin completing a Payout opening its account number -- wrapped in
 * withAssignmentCheck on ADMIN. Growing this list by one.
 *
 * NOTE (ticket 31): adds
 * `POST /api/campaigns/[slug]/refunds/[id]/complete` and
 * `POST /api/volunteer-trips/[slug]/refunds/[id]/complete`, the third Admin
 * of the Refund two-person rule recording the transfer proof -- both
 * Admin-only on both ends, growing this list from thirteen to fifteen.
 *
 * NOTE (prd-compliance 35): `POST /api/admin/provider-withdrawals` records the
 * platform's own money moving from a payment provider to a Collection Account,
 * which is in the Admin's remit on the same grounds as a Payout approval and a
 * Manual Contribution -- growing this list by one. It is NOT on the two-person
 * rule, unlike those two, and the reason is recorded on the route: the money
 * goes to a bank account of a named entity rather than to a person, so there is
 * no individual for a second pair of hands to protect it from. Whether that is
 * the right call is the owner's, and it is raised in the ticket's Comments.
 *
 * NOTE (ticket 11): `POST /api/moderasi/bank-account-revocations/[id]` lets a
 * Verifier revoke or reinstate a Bank Account's verification, through
 * withAssignmentCheck on the VERIFIER assignment like the decide route above
 * -- growing this list by one.
 *
 * NOTE (prd-compliance 33): `POST /api/admin/campaign-transfers` and
 * `POST /api/admin/campaign-transfers/[id]/decision` request and decide a
 * Campaign Transfer (a Suspended zakat or wakaf Campaign's money moving to a
 * Campaign of the same Kind), both on the ADMIN assignment alone, on the same
 * two-person rule as Manual Contribution -- growing this list by two.
 *
 * NOTE (audit REQ-01): `GET`/`POST /api/admin/categories` and
 * `PATCH`/`DELETE /api/admin/categories/[id]` are the Admin's Category list,
 * all through withHiddenAssignmentCheck on the ADMIN assignment -- growing this
 * list by two.
 *
 * NOTE (PKS pemenuhan 15): `GET`/`PUT /api/admin/kurasi` are the Admin's
 * curation of the home page (Pilihan, Unggulan kategori, Sorotan doa), both
 * through withHiddenAssignmentCheck on the ADMIN assignment alone -- growing
 * this list by one (the route file). The screen /admin/kurasi sits behind
 * the ADMIN-only admin layout and names no assignment itself.
 *
 * NOTE (ticket 67): `src/app/admin/scrutiny/page.tsx`, the Admin screen over the
 * markers GET /api/admin/scrutiny lists, asks for the ADMIN assignment itself
 * and answers 404 to anyone else, the way `src/app/admin/page.tsx` asks for it
 * and the Moderasi pages ask for VERIFIER -- growing this list by one.
 *
 * NOTE (ticket 78): `GET`/`POST /api/admin/programs` and
 * `GET`/`PATCH /api/admin/programs/[id]` are the Admin's Program screen, all
 * through withHiddenAssignmentCheck on the ADMIN assignment -- growing this
 * list by two.
 *
 * NOTE (ticket 79): `GET /api/admin/finance/recap` serves the finance recap
 * CSV through withHiddenAssignmentCheck on the ADMIN assignment -- read-only,
 * growing this list by one.
 *
 * NOTE (PKS pemenuhan 05): `POST /api/admin/failed-notifications/[id]/resend`
 * (an Admin sends a queued email again) and
 * `POST /api/admin/webhook-events/[id]/resolve` (an Admin closes a reviewed
 * webhook event with a note), both through withHiddenAssignmentCheck on the
 * ADMIN assignment, so anyone else gets the literal 404 -- growing this list by
 * two. The page /admin/notifikasi-gagal asks for the ADMIN assignment itself and
 * answers 404 to anyone else (as scrutiny does), so it joins the list too.
 * `src/lib/failed-notifications.ts` joins as a non-route: it reads the
 * ADMIN assignment only to learn WHO to email when notifications pile up
 * (the userAssignment table), and decides no one's access.
 *
 * NOTE (PKS pemenuhan 10): `GET /api/moderasi/prayers` and
 * `PATCH /api/moderasi/prayers/[id]` (Prayer moderation, Pasal 3.7c) are for a
 * Verifier OR an Admin, each on its own assignment, never a rank. They go
 * through `prayerModerationRoute` (src/lib/prayer-moderation-route.ts), which
 * is `withHiddenAnyAssignmentCheck`: 401 signed out, the literal 404 for anyone
 * holding neither. That one file names both assignments, so it joins the list
 * below as a non-route; the two routes and the two pages
 * (/moderasi/doa, /admin/doa, behind their own layouts and the shared
 * PrayerModerationScreen) only ask it, and name no assignment themselves.
 *
 * NOTE (PKS pemenuhan 19): `GET /api/admin/zakat/transaksi` (zakat transactions
 * CSV) and `GET`/`POST /api/admin/zakat/distributions` (distribution records)
 * go through `zakatAdminRoute` (src/lib/zakat-route.ts): a literal 404 for
 * everyone while the module is off, then `withHiddenAssignmentCheck` on ADMIN.
 * That one file names the assignment, so it joins the list as a non-route; the
 * routes and the page /admin/zakat (behind the Admin layout) name none.
 *
 * NOTE (review 25 December 2026): every server page under /admin and /moderasi asks
 * for its own assignment through requireAssignmentPage
 * (src/lib/require-assignment-page.ts), because Next.js runs a page even when
 * its layout refuses. The pages the notes above call "behind the layout" are in
 * this list for that reason; operator-pages-check-assignment.test.ts is what
 * runs each of them without the assignment. The three client pages (users,
 * verification-checklist, partnership-inquiries) hold no data of their own: they
 * read guarded APIs, so they are not in this list.
 */

const ASSIGNMENT_GUARDED_ROUTES = [
  // The operator pages, each asking for its own assignment (see the last NOTE).
  "src/app/admin/abuse-thresholds/page.tsx",
  "src/app/admin/campaign-transfers/page.tsx",
  "src/app/admin/campaigns/lifecycle/[slug]/page.tsx",
  "src/app/admin/campaigns/lifecycle/page.tsx",
  "src/app/admin/campaigns/page.tsx",
  "src/app/admin/collecting-entities/page.tsx",
  "src/app/admin/doa/page.tsx",
  "src/app/admin/dormant-balances/page.tsx",
  "src/app/admin/escrow-hold/page.tsx",
  "src/app/admin/finance/page.tsx",
  "src/app/admin/kategori/page.tsx",
  "src/app/admin/kurasi/page.tsx",
  "src/app/admin/manual-contributions/[id]/page.tsx",
  "src/app/admin/manual-contributions/new/page.tsx",
  "src/app/admin/manual-contributions/page.tsx",
  "src/app/admin/operasional/page.tsx",
  "src/app/admin/payment-providers/page.tsx",
  "src/app/admin/payouts/[id]/page.tsx",
  "src/app/admin/payouts/page.tsx",
  "src/app/admin/platform-fee/page.tsx",
  "src/app/admin/programs/[id]/page.tsx",
  "src/app/admin/programs/baru/page.tsx",
  "src/app/admin/programs/page.tsx",
  "src/app/admin/reconciliation/page.tsx",
  "src/app/admin/refunds/[id]/page.tsx",
  "src/app/admin/refunds/new/page.tsx",
  "src/app/admin/refunds/page.tsx",
  "src/app/admin/site-settings/page.tsx",
  "src/app/admin/volunteer-trips/page.tsx",
  "src/app/admin/zakat/page.tsx",
  "src/app/moderasi/campaigns/[id]/page.tsx",
  "src/app/moderasi/campaigns/page.tsx",
  "src/app/moderasi/collecting-entities/page.tsx",
  "src/app/moderasi/doa/page.tsx",
  "src/app/moderasi/partner-organisations/page.tsx",
  "src/app/moderasi/reports/page.tsx",
  "src/app/admin/layout.tsx",
  "src/app/admin/page.tsx",
  "src/app/admin/scrutiny/page.tsx",
  "src/app/admin/notifikasi-gagal/page.tsx",
  "src/app/api/admin/abuse-thresholds/route.ts",
  "src/app/api/admin/assignment-grant-requests/[requestId]/decision/route.ts",
  "src/app/api/admin/assignment-grant-requests/route.ts",
  "src/app/api/admin/campaign-transfers/[id]/decision/route.ts",
  "src/app/api/admin/campaign-transfers/route.ts",
  "src/app/api/admin/categories/[id]/route.ts",
  "src/app/api/admin/categories/route.ts",
  "src/app/api/admin/campaigns/[slug]/refund-proposals/route.ts",
  "src/app/api/admin/refunds/late-settlements/route.ts",
  "src/app/api/admin/duplicate-similarity/route.ts",
  "src/app/api/admin/escrow-hold/route.ts",
  "src/app/api/admin/kurasi/route.ts",
  "src/app/api/admin/manual-contributions/[id]/decision/route.ts",
  "src/app/api/admin/manual-contributions/route.ts",
  "src/app/api/admin/partnership-inquiries/[id]/route.ts",
  "src/app/api/admin/partnership-inquiries/route.ts",
  "src/app/api/admin/payment-providers/route.ts",
  "src/app/api/admin/payouts/[id]/balance-check/route.ts",
  "src/app/api/admin/payouts/[id]/fail/route.ts",
  "src/app/api/admin/payouts/[id]/reject/route.ts",
  "src/app/api/admin/payouts/[id]/request-revision/route.ts",
  "src/app/api/admin/payouts/[id]/reveal-account/route.ts",
  "src/app/api/admin/platform-fee/route.ts",
  "src/app/api/admin/provider-withdrawals/route.ts",
  "src/app/api/admin/reconcile/route.ts",
  "src/app/api/admin/scrutiny/route.ts",
  "src/app/api/admin/operations/route.ts",
  "src/app/api/admin/site-settings/route.ts",
  "src/app/api/admin/users/[id]/assignments/route.ts",
  "src/app/api/admin/users/route.ts",
  "src/app/api/admin/programs/[id]/route.ts",
  "src/app/api/admin/programs/route.ts",
  "src/app/api/admin/finance/recap/route.ts",
  "src/app/api/admin/failed-notifications/[id]/resend/route.ts",
  "src/app/api/admin/webhook-events/[id]/resolve/route.ts",
  // ticket 90: the Admin APIs' 404 for anyone without ADMIN, in front of the
  // Trip suspension module, which still decides who may suspend or lift.
  "src/app/api/admin/volunteer-trips/[id]/suspension/route.ts",
  "src/app/api/campaigns/[slug]/payouts/[id]/approve/route.ts",
  "src/app/api/campaigns/[slug]/payouts/[id]/complete/route.ts",
  "src/app/api/campaigns/[slug]/payouts/[id]/usage-report/route.ts",
  "src/app/api/campaigns/[slug]/refunds/[id]/approve/route.ts",
  "src/app/api/campaigns/[slug]/refunds/[id]/complete/route.ts",
  "src/app/api/campaigns/[slug]/refunds/[id]/fail/route.ts",
  "src/app/api/campaigns/[slug]/refunds/[id]/reject/route.ts",
  "src/app/api/campaigns/[slug]/refunds/route.ts",
  "src/app/api/moderasi/bank-account-revocations/[id]/route.ts",
  "src/app/api/moderasi/bank-accounts/[requestId]/route.ts",
  "src/app/api/moderasi/bank-accounts/route.ts",
  // ticket 90: the Moderasi APIs' 404 for anyone without VERIFIER, in front of
  // the lifecycle adapter; who may decide stays the command's.
  "src/app/api/moderasi/campaigns/[id]/route.ts",
  "src/app/api/moderasi/volunteer-trips/[id]/route.ts",
  "src/app/api/moderasi/volunteer-trips/route.ts",
  "src/app/api/programs/[slug]/route.ts",
  "src/app/api/programs/route.ts",
  "src/app/api/volunteer-trips/[slug]/payouts/[id]/approve/route.ts",
  "src/app/api/volunteer-trips/[slug]/payouts/[id]/complete/route.ts",
  "src/app/api/volunteer-trips/[slug]/refunds/[id]/approve/route.ts",
  "src/app/api/volunteer-trips/[slug]/refunds/[id]/complete/route.ts",
  "src/app/api/volunteer-trips/[slug]/refunds/[id]/fail/route.ts",
  "src/app/api/volunteer-trips/[slug]/refunds/[id]/reject/route.ts",
  "src/app/moderasi/kind-authorisations/page.tsx",
  "src/app/moderasi/layout.tsx",
  "src/app/moderasi/page.tsx",
  "src/app/moderasi/rekening/page.tsx",
  "src/app/moderasi/volunteer-trips/[id]/page.tsx",
  "src/app/moderasi/volunteer-trips/page.tsx",
  // Not a route: the failed notification queue (PKS pemenuhan 05) reads who holds
  // ADMIN to know whom to email about a pile-up; it grants and refuses nothing.
  // Its Admin routes have already required ADMIN.
  "src/lib/failed-notifications.ts",
  // Not a route: the Inquiry follow-up (drizzle-migration 05) reads who holds
  // ADMIN to offer PICs and to refuse one who does not; its routes have
  // already required ADMIN.
  "src/lib/partnership-inquiry-followup.ts",
  // Not a route: the Prayer moderators (PKS pemenuhan 10): a Verifier OR an
  // Admin, which no single-assignment wrapper can express. It wraps the two
  // /api/moderasi/prayers routes in withHiddenAnyAssignmentCheck (404 for
  // anyone with neither) and answers the same question for the screen.
  "src/lib/prayer-moderation-route.ts",
  // Not a route: the Capacity judgement, which the lifecycle module, the
  // money operations and Trip moderation ask, because "owner or Admin" and
  // "never Admin on your own Campaign or Trip" are not single-assignment
  // checks a route wrapper can express.
  "src/lib/capacity.ts",
  // Not a route: the Assignment rules themselves (ticket 07) -- who may grant,
  // confirm or revoke ADMIN and VERIFIER, which is a question about assignments
  // by definition. Its routes have already required ADMIN.
  "src/lib/assignments.ts",
  // Not a route: requireNotOwnerAsAdmin asks the judgement for the money
  // operations, whose routes have already required ADMIN.
  "src/lib/subject-guard.ts",
  // Not a route: checklistRoute wraps every Admin checklist-editor route
  // (src/app/api/admin/verification-checklist/**) in the ADMIN assignment
  // check (verification-request 04).
  "src/lib/verification-checklist-route.ts",
  // Not a route: partnerOrganisationRoute wraps every route of the
  // Verifier's Partner Organisation register
  // (src/app/api/moderasi/partner-organisations/**) in the VERIFIER
  // assignment check (prd-compliance 10).
  "src/lib/partner-organisation-route.ts",
  // Not a route: who may view an unapproved Campaign (its Fundraiser, or
  // anyone holding VERIFIER or ADMIN), which GET /api/campaigns/[slug] asks
  // for every viewer, so no route wrapper can require one assignment.
  "src/lib/campaign-visibility.ts",
  // Not a route: who may open a private document (ticket 64) -- its
  // uploader, the Campaign's Fundraiser, a Verifier handling it, an Admin --
  // which no single-assignment route wrapper can express.
  "src/lib/documents.ts",
  // Not a route: zakatAdminRoute (PKS pemenuhan 19) wraps the two Admin zakat
  // APIs (src/app/api/admin/zakat/**) in withHiddenAssignmentCheck on ADMIN,
  // behind a 404 for everyone while the zakat module is off.
  "src/lib/zakat-route.ts",
];

/** Every route that changes a Campaign's lifecycle through the lifecycle module. */
const LIFECYCLE_ROUTES = [
  "src/app/api/campaigns/[slug]/cancellation-requests/[id]/decide.ts",
  "src/app/api/campaigns/[slug]/cancellation-requests/route.ts",
  "src/app/api/campaigns/[slug]/complete/route.ts",
  "src/app/api/campaigns/[slug]/flags/[id]/dismiss/route.ts",
  "src/app/api/campaigns/[slug]/flags/route.ts",
  "src/app/api/campaigns/[slug]/suspension/route.ts",
  "src/app/api/campaigns/[slug]/urgent/route.ts",
  "src/app/api/moderasi/campaigns/[id]/route.ts",
];

/**
 * Granting Admin power from the legacy Role: comparing a session's or
 * token's role to ADMIN, or asking the hierarchy for ADMIN. The role
 * route's own `role !== "ADMIN"` compares the Role being SET, not the
 * caller's, so it is not a grant and does not match.
 */
const ADMIN_BY_ROLE =
  /(\.role|\buserRole)\s*[!=]==?\s*["']ADMIN["']|\b(isAtLeast|hasRole|requireRole)\([^)]*["']ADMIN["']|\bwithRoleCheck\(\s*["']ADMIN["']|minimumRole:\s*["']ADMIN["']/;

/**
 * Gating on the legacy CAMPAIGN_CREATOR Role: the route wrapper, a rank
 * comparison, a middleware rank route, the old owner-route gate, or
 * branching on whether a session is a DONOR or a CAMPAIGN_CREATOR.
 */
const CAMPAIGN_CREATOR_GATE =
  /\bwithRoleCheck\(\s*["']CAMPAIGN_CREATOR["']|\b(isAtLeast|hasRole|requireRole)\([^)]*["']CAMPAIGN_CREATOR["']|minimumRole:\s*["']CAMPAIGN_CREATOR["']|\blegacyCampaignCreatorGate\b|(\.role|\buserRole)\s*[!=]==?\s*["'](DONOR|CAMPAIGN_CREATOR)["']/;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walk(full));
    } else if (full.endsWith(".ts") || full.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

function usesHierarchy(source: string): boolean {
  return (
    source.includes("withRoleCheck") ||
    source.includes("isAtLeast") ||
    source.includes("hasRole") ||
    source.includes("requireRole")
  );
}

/** A Drizzle read or write of the assignment rows (drizzle-migration 04). */
const DRIZZLE_ASSIGNMENT_ROWS =
  /\.(from|insert|update|delete|innerJoin|leftJoin)\(\s*(schema\.)?userAssignment\b|\bquery\.userAssignment\b/;

function usesAssignment(source: string): boolean {
  return (
    source.includes("prisma.userAssignment") ||
    DRIZZLE_ASSIGNMENT_ROWS.test(source) ||
    source.includes("Assignment.VERIFIER") ||
    source.includes("Assignment.ADMIN")
  );
}

describe("roles expand scope", () => {
  it("the Admin/Verifier files no longer decide access by hierarchy", () => {
    const offenders = ASSIGNMENT_GUARDED_ROUTES.filter(
      (file) => usesHierarchy(readFileSync(file, "utf8"))
    );

    expect(offenders).toEqual([]);
  });

  it("exactly the Admin/Verifier files decide access by assignment", () => {
    const readers = walk("src")
      .filter((file) => !file.endsWith(".test.ts") && !file.endsWith(".test.tsx"))
      .filter((file) => !file.startsWith("src/generated/"))
      .filter((file) => usesAssignment(readFileSync(file, "utf8")));

    expect(readers.sort()).toEqual([...ASSIGNMENT_GUARDED_ROUTES].sort());
  });

  it("catches a Drizzle read of the assignment rows (the guard's own check)", () => {
    for (const source of [
      "db.select().from(userAssignment)",
      "tx\n  .insert( userAssignment )",
      "tx.delete(schema.userAssignment)",
      "query.innerJoin(userAssignment, eq(a, b))",
      "db.query.userAssignment.findMany()",
    ]) {
      expect(usesAssignment(source), source).toBe(true);
    }
    expect(usesAssignment("db.select().from(assignmentAuditEntry)")).toBe(false);
  });

  it("catches a legacy Admin grant (the guard's own check)", () => {
    expect('session.user.role !== "ADMIN"').toMatch(ADMIN_BY_ROLE);
    expect("const isAdmin = userRole === 'ADMIN';").toMatch(ADMIN_BY_ROLE);
    expect("isAtLeast(userRole, 'ADMIN')").toMatch(ADMIN_BY_ROLE);
    expect('withRoleCheck("ADMIN", handler)').toMatch(ADMIN_BY_ROLE);
    expect('{ pattern: "/admin", minimumRole: "ADMIN" }').toMatch(ADMIN_BY_ROLE);
    expect('if (session!.user.id === id && role !== "ADMIN") {').not.toMatch(ADMIN_BY_ROLE);
    expect("isAtLeast(userRole, 'CAMPAIGN_CREATOR')").not.toMatch(ADMIN_BY_ROLE);
  });

  it("no file grants Admin power from the legacy Role (ADR 0005)", () => {
    const offenders = walk("src")
      .filter((file) => !file.endsWith(".test.ts") && !file.endsWith(".test.tsx"))
      .filter((file) => !file.startsWith("src/generated/"))
      .filter((file) => ADMIN_BY_ROLE.test(readFileSync(file, "utf8")));

    expect(offenders).toEqual([]);
  });

  it("catches a CAMPAIGN_CREATOR gate (the guard's own check)", () => {
    expect("export const POST = withRoleCheck('CAMPAIGN_CREATOR', async () => {").toMatch(CAMPAIGN_CREATOR_GATE);
    expect("if (!isAtLeast(user?.role, 'CAMPAIGN_CREATOR')) {").toMatch(CAMPAIGN_CREATOR_GATE);
    expect('{ pattern: "/campaign/create", minimumRole: "CAMPAIGN_CREATOR" }').toMatch(CAMPAIGN_CREATOR_GATE);
    expect("return legacyCampaignCreatorGate(user) ?? refusal;").toMatch(CAMPAIGN_CREATOR_GATE);
    expect("{user?.role === 'DONOR' ? (").toMatch(CAMPAIGN_CREATOR_GATE);
    expect('<option value="CAMPAIGN_CREATOR">Kreator Kampanye</option>').not.toMatch(CAMPAIGN_CREATOR_GATE);
  });

  it("no file gates on the CAMPAIGN_CREATOR Role or account type: anyone registered may submit (FFI-04)", () => {
    const offenders = walk("src")
      .filter((file) => !file.endsWith(".test.ts") && !file.endsWith(".test.tsx"))
      .filter((file) => !file.startsWith("src/generated/"))
      .filter((file) => CAMPAIGN_CREATOR_GATE.test(readFileSync(file, "utf8")));

    expect(offenders).toEqual([]);
  });

  it("the middleware decides no route by Role rank", () => {
    const source = readFileSync("src/proxy.ts", "utf8");
    expect(source).not.toContain("minimumRole");
    expect(source).not.toContain("ROLE_LEVELS");
  });

  it("the middleware gates /admin on the ADMIN assignment the session token carries", () => {
    const source = readFileSync("src/proxy.ts", "utf8");
    expect(source).toMatch(/pattern:\s*"\/admin",\s*assignment:\s*"ADMIN"/);
    expect(source).toContain("token?.assignments");
  });

  it("the middleware gates /moderasi on the VERIFIER assignment, never on a Role rank", () => {
    const source = readFileSync("src/proxy.ts", "utf8");
    expect(source).toMatch(/pattern:\s*"\/moderasi",\s*assignment:\s*"VERIFIER"/);
    expect(source).not.toMatch(/pattern:\s*"\/moderasi",\s*minimumRole:/);
  });

  it("every lifecycle route goes through the lifecycle adapter, never a route-level gate", () => {
    // The Moderasi APIs' hidden 404 (withHiddenAssignmentCheck, ticket 90) is
    // allowed in front of the adapter: it hides the panel from anyone without
    // the assignment, and deciding stays the command's.
    const offenders = LIFECYCLE_ROUTES.filter((file) => {
      const source = readFileSync(file, "utf8");
      return !source.includes("lifecycleRoute(") || /\bwithAssignmentCheck\(/.test(source) || usesHierarchy(source);
    });

    expect(offenders).toEqual([]);
  });

  it("every Admin and Moderasi API route answers a missing assignment with 404 (ticket 90)", () => {
    // Directly, or through the register's and checklist editor's wrappers,
    // which are themselves withHiddenAssignmentCheck.
    const HIDDEN = /\bwithHiddenAssignmentCheck\(|\bpartnerOrganisationRoute\(|\bchecklistRoute\(|\bprayerModerationRoute\(|\bzakatAdminRoute\(/;
    const routes = [...walk("src/app/api/admin"), ...walk("src/app/api/moderasi")].filter((file) =>
      file.endsWith("/route.ts")
    );
    expect(routes.length).toBeGreaterThan(30);
    // escrow-hold (ticket 90 itself) and site-settings (#249) answer 404 to
    // the signed-out as well, by their own check, so not even the 401 reveals
    // the setting.
    const OWN_404 = [
      "src/app/api/admin/escrow-hold/route.ts",
      "src/app/api/admin/operations/route.ts",
      "src/app/api/admin/site-settings/route.ts",
    ];
    const offenders = routes
      .filter((file) => !OWN_404.includes(file))
      .filter((file) => !HIDDEN.test(readFileSync(file, "utf8")));
    for (const file of OWN_404) {
      expect(readFileSync(file, "utf8")).toMatch(/status: 404/);
    }
    expect(offenders).toEqual([]);

    for (const wrapper of ["src/lib/partner-organisation-route.ts", "src/lib/verification-checklist-route.ts"]) {
      expect(readFileSync(wrapper, "utf8")).toMatch(/\bwithHiddenAssignmentCheck\(/);
    }
    // Prayer moderation accepts either of two assignments, so its wrapper is
    // the "any of" variant, with both named.
    const prayers = readFileSync("src/lib/prayer-moderation-route.ts", "utf8");
    expect(prayers).toMatch(/\bwithHiddenAnyAssignmentCheck\(/);
    expect(prayers).toContain("Assignment.VERIFIER");
    expect(prayers).toContain("Assignment.ADMIN");
    // The zakat wrapper is the same hidden ADMIN check, behind the module's switch.
    const zakat = readFileSync("src/lib/zakat-route.ts", "utf8");
    expect(zakat).toMatch(/\bwithHiddenAssignmentCheck\(Assignment\.ADMIN/);
  });

  it("the assignment model references ADR 0005", () => {
    const doc = /\/\*\*((?:(?!\*\/)[\s\S])*)\*\/\nexport const userAssignment = /.exec(readFileSync("src/db/schema.ts", "utf8"));
    expect(doc?.[1]).toContain("ADR 0005");
  });
});
