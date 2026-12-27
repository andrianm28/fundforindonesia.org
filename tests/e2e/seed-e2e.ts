/**
 * Fixtures for the Playwright e2e specs (tests/e2e/*.spec.ts).
 *
 * Run once per CI e2e job after `node scripts/migrate.mjs`, against the job's
 * throwaway Postgres (the job sets the last two; export them yourself
 * against a local throwaway database, with any password of 16+ characters):
 *
 *   DATABASE_URL=postgresql://ci:ci@localhost:5432/ci \
 *   E2E_THROWAWAY_DATABASE=1 E2E_OPERATOR_PASSWORD=<16+ characters> \
 *   npx tsx tests/e2e/seed-e2e.ts
 *
 * Idempotent (upserts by fixed ids/slugs), so a rerun never duplicates.
 * Fixed ids keep the specs readable; this database is dropped with the job.
 *
 * What the specs need, and why it lives here rather than prisma/seed.ts:
 * the dev seed grows demo content for humans, while these rows are the
 * minimal contract each spec asserts against (slugs, a settled QRIS
 * donation's receipt token, a valid Fundraising Permit so the Active
 * campaign really accepts donations, a Verifier and an Admin who can sign
 * in). Nothing here is demo content, so nothing is flagged isDemo.
 */
import { eq } from 'drizzle-orm';
import { db } from '../../src/db';
import { insertWithContact, updateWithContact } from '../../src/db/contact-writes';
import { getPool, isBuildTime } from '../../src/db/pool';
import {
  campaign,
  category,
  company,
  companyMembership,
  donation,
  fundraisingPermit,
  partnerOrganisation,
  partnershipInquiry,
  program,
  receipt,
  user,
  userAssignment,
  verificationRequest,
} from '../../src/db/schema';
import { Kind, CampaignStatus, Assignment } from '../../src/db/enums';
import { hashPassword } from '../../src/lib/password-hash';
import { PASSWORD_HASH_COST } from '../../src/lib/password-hash-cost';
import { recordConsentDrizzle } from '../../src/lib/consent';
import {
  CSR_ALPHA_DOMAIN,
  CSR_ALPHA_EMAIL,
  CSR_ALPHA_NEEDS,
  CSR_BETA_EMAIL,
  CSR_BETA_NEEDS,
  CSR_ALPHA_UNVERIFIED_EMAIL,
  CSR_PROGRAM_SLUG,
  ACTIVE_CAMPAIGN_ID,
  ACTIVE_SLUG,
  CATEGORY_SLUG,
  ADMIN_EMAIL,
  DOCUMENT_CAMPAIGN_ID,
  DOCUMENT_FUNDRAISER_EMAIL,
  DOCUMENT_SLUG,
  KABAR_FUNDRAISER_EMAIL,
  KABAR_SLUG,
  DRAFT_SLUG,
  EDIT_FUNDRAISER_EMAIL,
  EDIT_SLUG,
  RECEIPT_TOKEN,
  STRANGER_EMAIL,
  RECEIPT_AMOUNT,
  VERIFIER_EMAIL,
  operatorPassword,
} from './fixtures';

// This seed creates an Admin and a Verifier who can sign in, so it runs only
// against a database someone has declared throwaway: E2E_THROWAWAY_DATABASE=1
// (set by the CI e2e job; export it yourself for a local throwaway database).
// A loopback host alone is not proof, because a production database can be
// reached over loopback on its own host; the host check is a second fence.
if (process.env.E2E_THROWAWAY_DATABASE !== '1') {
  throw new Error('seed-e2e refuses to run without E2E_THROWAWAY_DATABASE=1 (throwaway databases only).');
}
const databaseHost = new URL(process.env.DATABASE_URL ?? 'postgresql://unset').hostname;
if (!['localhost', '127.0.0.1', '[::1]'].includes(databaseHost)) {
  throw new Error(`seed-e2e refuses DATABASE_URL host ${JSON.stringify(databaseHost)}: local databases only.`);
}

/** The id of an account already seeded under `id`, if any. */
async function seeded(id: string): Promise<boolean> {
  return (await db.select({ id: user.id }).from(user).where(eq(user.id, id))).length > 0;
}

type NewUser = Parameters<typeof insertWithContact<'user'>>[2] & { id: string };

/** Create the account unless it is there; a rerun writes `update` to it, when given. */
async function upsertUser(create: NewUser, update?: { passwordHash: string; emailVerifiedAt?: null }, assignment?: Assignment) {
  if (await seeded(create.id)) {
    if (update) await updateWithContact(db, 'user', eq(user.id, create.id), update);
    return;
  }
  // The account and its assignment together, or neither.
  await db.transaction(async (tx) => {
    await insertWithContact(tx, 'user', { ...create, createdAt: new Date() });
    if (assignment) await tx.insert(userAssignment).values({ userId: create.id, assignment, assignedAt: new Date() });
  });
}

async function main() {
  // `db` is a stand-in that writes nothing when the URL says "dummy".
  if (isBuildTime) throw new Error('seed-e2e refuses to run without a real DATABASE_URL.');

  // Keyed on the fixed id, not the address: the address is a ciphertext now
  // (ADR 0012) and the id is what the specs assert against anyway.
  await upsertUser({ id: 'e2e-fundraiser', name: 'E2E Fundraiser', email: 'e2e-fundraiser@example.org' });
  await upsertUser({ id: 'e2e-org-owner', name: 'E2E Org Owner', email: 'e2e-org-owner@example.org' });
  await upsertUser({ id: 'e2e-registrar', name: 'E2E Registrar', email: 'e2e-registrar@example.org' });

  // The Verifier who raises a Flag and the Admin who dismisses it
  // (flag-dismiss.spec.ts). Neither owns a Campaign, so neither is barred
  // from acting on the Active one below. They sign in by mailed code.
  // A rerun only refreshes the password hash (the password is drawn per run),
  // never re-grants an assignment.
  const operatorPasswordHash = await hashPassword(operatorPassword(), PASSWORD_HASH_COST);
  await upsertUser(
    { id: 'e2e-verifier', name: 'E2E Verifier', passwordHash: operatorPasswordHash, email: VERIFIER_EMAIL },
    { passwordHash: operatorPasswordHash },
    Assignment.VERIFIER,
  );
  await upsertUser(
    { id: 'e2e-admin', name: 'E2E Admin', passwordHash: operatorPasswordHash, email: ADMIN_EMAIL },
    { passwordHash: operatorPasswordHash },
    Assignment.ADMIN,
  );

  await db
    .insert(partnerOrganisation)
    .values({
      id: 'e2e-org',
      name: 'E2E Penghimpun',
      fundraiserId: 'e2e-org-owner',
      registeredById: 'e2e-registrar',
      acceptsIndividualCampaigns: true,
      registeredAt: new Date(),
    })
    .onConflictDoNothing({ target: partnerOrganisation.id });

  // A permit valid now for the DONATION kind: without it the Active
  // campaign below refuses donations (collectingEntityBlock) and the
  // donate page shows a refusal instead of the form.
  await db
    .insert(fundraisingPermit)
    .values({
      id: 'e2e-permit',
      partnerOrganisationId: 'e2e-org',
      number: 'E2E/001',
      issuer: 'E2E Kemensos',
      kinds: [Kind.DONATION],
      validFrom: new Date('2020-01-01T00:00:00.000Z'),
      validTo: new Date('2030-01-01T00:00:00.000Z'),
      recordedById: 'e2e-registrar',
      recordedAt: new Date(),
    })
    .onConflictDoNothing({ target: fundraisingPermit.id });

  // The Category /explore/<slug> answers 200 for (explore-category.spec.ts).
  await db
    .insert(category)
    .values({ id: 'e2e-kategori', name: 'E2E Bencana', slug: CATEGORY_SLUG, icon: 'heart', order: 99 })
    .onConflictDoNothing({ target: category.slug });

  await db
    .insert(campaign)
    .values({
      id: ACTIVE_CAMPAIGN_ID,
      slug: ACTIVE_SLUG,
      title: 'E2E Air Bersih Desa',
      description: 'Campaign fixture untuk e2e donasi QRIS.',
      story: 'Cerita fixture untuk e2e donasi QRIS.',
      coverImage: 'https://example.org/e2e.jpg',
      targetAmount: 10_000_000,
      category: 'bencana',
      kind: Kind.DONATION,
      lifecycleStatus: CampaignStatus.ACTIVE,
      deadline: new Date('2030-06-01T00:00:00.000Z'),
      creatorId: 'e2e-fundraiser',
      collectingEntityId: 'e2e-org',
      createdAt: new Date(),
    })
    .onConflictDoNothing({ target: campaign.slug });

  // Unapproved: the cached page 404s for everyone; only the Fundraiser,
  // Verifiers and Admins get it back from the session-aware API.
  await db
    .insert(campaign)
    .values({
      id: 'e2e-campaign-draft',
      slug: DRAFT_SLUG,
      title: 'E2E Sumur Draf',
      description: 'Campaign draf untuk e2e not-found istimewa.',
      story: 'Cerita draf untuk e2e.',
      coverImage: 'https://example.org/e2e-draft.jpg',
      targetAmount: 5_000_000,
      category: 'lingkungan',
      kind: Kind.DONATION,
      lifecycleStatus: CampaignStatus.DRAFT,
      creatorId: 'e2e-fundraiser',
      createdAt: new Date(),
    })
    .onConflictDoNothing({ target: campaign.slug });

  // Ticket 64: a submitted Campaign whose open request needs the KTP paper
  // (the migration marks "identitas-fundraiser" as a document item), its
  // Fundraiser, and a stranger, both able to sign in like the operators.
  for (const [id, name, email] of [
    ['e2e-doc-fundraiser', 'E2E Doc Fundraiser', DOCUMENT_FUNDRAISER_EMAIL],
    ['e2e-stranger', 'E2E Stranger', STRANGER_EMAIL],
    ['e2e-edit-fundraiser', 'E2E Edit Fundraiser', EDIT_FUNDRAISER_EMAIL],
    ['e2e-kabar-fundraiser', 'E2E Kabar Fundraiser', KABAR_FUNDRAISER_EMAIL],
  ] as const) {
    await upsertUser({ id, name, passwordHash: operatorPasswordHash, email }, { passwordHash: operatorPasswordHash });
  }
  await db
    .insert(campaign)
    .values({
      id: DOCUMENT_CAMPAIGN_ID,
      slug: DOCUMENT_SLUG,
      title: 'E2E Dokumen Diajukan',
      description: 'Campaign fixture untuk e2e dokumen privat.',
      story: 'Cerita fixture untuk e2e dokumen privat.',
      coverImage: 'https://example.org/e2e-dokumen.jpg',
      targetAmount: 3_000_000,
      category: 'lingkungan',
      kind: Kind.DONATION,
      lifecycleStatus: CampaignStatus.SUBMITTED,
      deadline: new Date('2030-06-01T00:00:00.000Z'),
      creatorId: 'e2e-doc-fundraiser',
      collectingEntityId: 'e2e-org',
      createdAt: new Date(),
    })
    .onConflictDoNothing({ target: campaign.slug });
  // Tickets 72, 65: a Draft its Fundraiser edits from the manage screen.
  await db
    .insert(campaign)
    .values({
      id: 'e2e-campaign-draft-edit',
      slug: EDIT_SLUG,
      title: 'E2E Draft Untuk Diedit',
      description: 'Campaign fixture untuk e2e layar edit Fundraiser.',
      story: 'Cerita fixture untuk e2e layar edit Fundraiser, cukup panjang untuk lolos batas lima puluh karakter.',
      coverImage: 'https://example.org/e2e-edit.jpg',
      targetAmount: 2_000_000,
      category: 'lingkungan',
      kind: Kind.DONATION,
      lifecycleStatus: CampaignStatus.DRAFT,
      // Within the 12-month limit (ticket 81): saving the Draft re-checks it.
      deadline: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
      creatorId: 'e2e-edit-fundraiser',
      collectingEntityId: 'e2e-org',
      createdAt: new Date(),
    })
    .onConflictDoNothing({ target: campaign.slug });
  await db
    .insert(campaign)
    .values({
      id: 'e2e-campaign-kabar',
      slug: KABAR_SLUG,
      title: 'E2E Kabar Aktif',
      description: 'Campaign fixture untuk e2e Kabar Terbaru.',
      story: 'Cerita fixture untuk e2e Kabar Terbaru.',
      coverImage: 'https://example.org/e2e-kabar.jpg',
      targetAmount: 4_000_000,
      category: 'lingkungan',
      kind: Kind.DONATION,
      lifecycleStatus: CampaignStatus.ACTIVE,
      deadline: new Date('2030-06-01T00:00:00.000Z'),
      creatorId: 'e2e-kabar-fundraiser',
      collectingEntityId: 'e2e-org',
      createdAt: new Date(),
    })
    .onConflictDoNothing({ target: campaign.slug });
  await db
    .insert(verificationRequest)
    .values({
      id: 'e2e-vr-dokumen',
      campaignId: DOCUMENT_CAMPAIGN_ID,
      submittedById: 'e2e-doc-fundraiser',
      isFirst: true,
      collectingEntityId: 'e2e-org',
      checklist: [
        {
          id: 'identitas-fundraiser',
          label: 'KTP Fundraiser perorangan atau akta pendirian organisasi',
          required: true,
          position: 1,
          ticked: false,
          requiresDocument: true,
        },
      ],
      submittedAt: new Date(),
    })
    .onConflictDoNothing({ target: verificationRequest.id });

  // A settled QRIS donation: the receipt is created at settle time, so the
  // fixture writes both rows the way settlement would leave them.
  const settled = await db.select({ id: donation.id }).from(donation).where(eq(donation.id, 'e2e-donation-settled'));
  if (settled.length === 0) {
    await insertWithContact(db, 'donation', {
      id: 'e2e-donation-settled',
      amount: RECEIPT_AMOUNT,
      paymentMethod: 'qris',
      paymentStatus: 'confirmed',
      campaignId: ACTIVE_CAMPAIGN_ID,
      guestEmail: 'e2e-donor@example.org',
      createdAt: new Date(),
    });
  }
  await db
    .insert(receipt)
    .values({
      id: 'e2e-receipt',
      donationId: 'e2e-donation-settled',
      token: RECEIPT_TOKEN,
      createdAt: new Date(),
    })
    .onConflictDoNothing({ target: receipt.donationId });

  // Tim CSR (E9/01 tahap 2): a Program, and two companies whose verified
  // members each have one Inquiry.
  await db
    .insert(program)
    .values({
      slug: CSR_PROGRAM_SLUG,
      title: 'E2E Program CSR',
      sector: 'HEALTH',
      problem: 'Masalah E2E',
      beneficiaries: '100 orang',
      location: 'Kupang',
      activities: 'Kegiatan E2E',
      budget: 10_000_000,
      timeline: '2027',
      kpis: [],
      createdAt: new Date(),
    })
    .onConflictDoNothing({ target: program.slug });
  const [csrProgram] = await db.select({ id: program.id }).from(program).where(eq(program.slug, CSR_PROGRAM_SLUG));
  // On Alpha's domain, never verified, no membership (tim-csr.spec.ts).
  await upsertUser(
    {
      id: 'e2e-csr-unverified',
      name: 'Orang Baru',
      passwordHash: operatorPasswordHash,
      emailVerifiedAt: null,
      email: CSR_ALPHA_UNVERIFIED_EMAIL,
    },
    { passwordHash: operatorPasswordHash, emailVerifiedAt: null },
  );
  for (const [key, domain, email, needs, name] of [
    ['alpha', CSR_ALPHA_DOMAIN, CSR_ALPHA_EMAIL, CSR_ALPHA_NEEDS, 'E2E Alpha'],
    ['beta', 'e2e-beta.example', CSR_BETA_EMAIL, CSR_BETA_NEEDS, 'E2E Beta'],
  ] as const) {
    await db
      .insert(company)
      .values({ id: `e2e-company-${key}`, name, emailDomain: domain, createdAt: new Date() })
      .onConflictDoNothing({ target: company.emailDomain });
    await upsertUser(
      {
        id: `e2e-csr-${key}`,
        name: `${name} Member`,
        passwordHash: operatorPasswordHash,
        emailVerifiedAt: new Date('2026-10-01T00:00:00Z'),
        email,
      },
      { passwordHash: operatorPasswordHash },
    );
    await db
      .insert(companyMembership)
      .values({ id: `e2e-membership-${key}`, companyId: `e2e-company-${key}`, userId: `e2e-csr-${key}`, createdAt: new Date() })
      .onConflictDoNothing({ target: companyMembership.userId });
    const inquiryId = `e2e-inquiry-${key}`;
    const inquiry = await db.select({ id: partnershipInquiry.id }).from(partnershipInquiry).where(eq(partnershipInquiry.id, inquiryId));
    if (inquiry.length === 0) {
      await insertWithContact(db, 'partnershipInquiry', {
        id: inquiryId,
        programId: csrProgram!.id,
        companyName: name,
        companyId: `e2e-company-${key}`,
        contactName: `${name} Member`,
        needs,
        contactEmail: email,
        createdAt: new Date(),
      });
    }
  }
}

/**
 * Every seeded account has accepted the current Terms and Privacy (ticket 07),
 * so the consent gate does not divert e2e journeys to /akun/persetujuan.
 */
async function consentAll() {
  const users = await db.select({ id: user.id }).from(user);
  for (const { id } of users) await recordConsentDrizzle(db, id);
}

main()
  .then(() => consentAll())
  .then(() => getPool().end())
  .catch(async (error: unknown) => {
    console.error(error);
    if (!isBuildTime) await getPool().end();
    process.exit(1);
  });
