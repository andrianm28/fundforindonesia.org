// @vitest-environment node
import { eq, sql } from 'drizzle-orm';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import {
  abuseThreshold,
  bankAccount,
  campaign,
  campaignFlag,
  campaignStatusChange,
  campaignUpdate,
  cancellationRequest,
  document,
  fundraisingPermit,
  identityVerification,
  notification,
  partnerOrganisation,
  payout,
  usageReport,
  user,
  verificationChecklistItem,
  verificationRequest,
} from '@/db/schema';
import {
  assignCollectingEntity,
  CancellationAlreadyPendingError,
  ChecklistDocumentMissingError,
  completeCampaign,
  decideCancellation,
  decideVerificationRequest,
  dismissFlag,
  expireIfPastDeadline,
  flagCampaign,
  liftSuspension,
  raiseAmountReviewVerificationRequest,
  requestCampaignChange,
  requestCancellation,
  setUrgent,
  submitCampaign,
  suspendCampaign,
  TooManyActiveCampaignsError,
  VerificationRequestNotPendingError,
  withdrawVerificationRequest,
  type LifecycleActor,
} from './campaign-lifecycle';
import {
  activeCampaignCountsByFundraiser,
  activeCampaignCountsByFundraiserDrizzle,
  fundraisersExemptFromActiveLimit,
  fundraisersExemptFromActiveLimitDrizzle,
  resolveAbuseThresholds,
  resolveAbuseThresholdsDrizzle,
} from './abuse-thresholds';
import { organisationOf, organisationOfDrizzle } from './collecting-entity-guard';
import { lockAndLoad, lockAndLoadCampaignDrizzle } from './subject-guard';
import { loadCampaignStatusHistory } from './campaign-status-history';
import { sealUserEmail } from './contact-fields';
import { MockMailer } from './mail';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';

/**
 * The lifecycle commands on a real Postgres: that every statement they build is
 * accepted by the schema, that the Campaign row lock serialises two commands,
 * and that the Drizzle twins of the reads money code still makes through Prisma
 * judge the same rows the same way. What each command decides is pinned by the
 * campaign-lifecycle.*.test.ts files.
 */
const NOW = new Date('2026-09-25T10:00:00Z');
const LATER = new Date('2027-03-01T00:00:00Z');

const owner: LifecycleActor = { userId: 'creator-1', assignments: [] };
const admin: LifecycleActor = { userId: 'admin-1', assignments: ['ADMIN'] };
const admin2: LifecycleActor = { userId: 'admin-2', assignments: ['ADMIN'] };
const verifier: LifecycleActor = { userId: 'verifier-1', assignments: ['VERIFIER'] };

describe.skipIf(!TEST_DATABASE_URL)('Campaign lifecycle -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[lifecycle] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;
  let prisma: PrismaClient;
  const mailer = new MockMailer();

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('lifecycle');
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: world.pool.options.connectionString }) });
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await world?.drop();
  }, 60_000);

  beforeEach(async () => {
    await world.db.execute(sql`TRUNCATE "User", "VerificationChecklistItem", "AbuseThreshold" CASCADE`);
    for (const id of ['creator-1', 'creator-2', 'admin-1', 'admin-2', 'verifier-1', 'org-user']) {
      await world.db.insert(user).values({ id, name: id, ...sealUserEmail(`${id}@example.test`) });
    }
    await world.db.insert(partnerOrganisation).values({
      id: 'partner-1', name: 'Yayasan Satu', fundraiserId: 'org-user', registeredById: 'verifier-1',
      acceptsIndividualCampaigns: true,
    });
    await world.db.insert(fundraisingPermit).values({
      partnerOrganisationId: 'partner-1', number: '1', issuer: 'Dinsos', kinds: ['DONATION'],
      validFrom: new Date('2020-01-01T00:00:00Z'), validTo: new Date('2099-01-01T00:00:00Z'), recordedById: 'verifier-1',
    });
    await world.db.insert(verificationChecklistItem).values([
      { id: 'item-ktp', label: 'KTP', position: 2, applicant: 'INDIVIDUAL', requiresDocument: true },
      { id: 'item-rab', label: 'RAB', position: 1 },
      { id: 'item-org', label: 'Akta', position: 3, applicant: 'ORGANISATION' },
      { id: 'item-zakat', label: 'Amil', position: 4, kind: 'ZAKAT' },
      { id: 'item-change', label: 'Alasan perubahan', position: 5, requestKinds: ['CHANGE'] },
      { id: 'item-off', label: 'Lama', position: 6, active: false },
    ]);
    await seedCampaign('campaign-1');
  });

  async function seedCampaign(id: string, values: Partial<typeof campaign.$inferInsert> = {}) {
    await world.db.insert(campaign).values({
      id, slug: id, title: id, description: 'd', story: 's', coverImage: '/c.jpg', targetAmount: 1_000_000,
      category: 'bencana', creatorId: 'creator-1', collectingEntityId: 'partner-1',
      deadline: new Date('2026-12-31T00:00:00Z'), createdAt: NOW, ...values,
    });
  }

  const campaignRow = async (id = 'campaign-1') => (await world.db.select().from(campaign).where(eq(campaign.id, id)))[0]!;

  const submit = () => submitCampaign(world.db, { campaignId: 'campaign-1', truthStatement: true, actor: owner, now: NOW });

  const attachKtp = () =>
    world.db.insert(document).values({
      campaignId: 'campaign-1', checklistItemId: 'item-ktp', uploadedById: 'creator-1', label: 'KTP',
      contentType: 'application/pdf', sizeBytes: 1, storagePath: 'ktp',
    });

  const approve = (requestId: string, ticked: string[] = ['item-rab', 'item-ktp']) =>
    decideVerificationRequest(world.db, {
      campaignId: 'campaign-1', requestId, actor: verifier, decision: 'approve', ticked, now: NOW, mailer,
    });

  it('submits, withdraws, resubmits and approves, leaving the rows each step promises', async () => {
    const first = await submit();
    expect(first.campaign.lifecycleStatus).toBe('SUBMITTED');
    expect((first.verificationRequest.checklist as { id: string }[]).map((e) => e.id)).toEqual(['item-rab', 'item-ktp']);
    expect(first.verificationRequest).toMatchObject({ outcome: 'PENDING', isFirst: true, proposedChanges: null, raisedByAmount: null });

    const withdrawn = await withdrawVerificationRequest(world.db, {
      campaignId: 'campaign-1', requestId: first.verificationRequest.id, actor: owner, now: NOW,
    });
    expect(withdrawn.campaign.lifecycleStatus).toBe('DRAFT');

    const second = await submit();
    await expect(approve(second.verificationRequest.id)).rejects.toBeInstanceOf(ChecklistDocumentMissingError);
    await attachKtp();
    const approved = await approve(second.verificationRequest.id);
    expect(approved.campaign.lifecycleStatus).toBe('ACTIVE');
    expect(approved.identityVerificationRecorded).toBe(true);
    expect(await world.db.select().from(identityVerification)).toHaveLength(1);
    expect(mailer.sent.at(-1)!.to).toBe('creator-1@example.test');

    const history = await loadCampaignStatusHistory(world.db, 'campaign-1');
    expect(history.map((h) => h.label)).toContain('Disetujui');
    expect(history.find((h) => h.label === 'Disetujui')!.actorName).toBe('verifier-1');
  });

  it('stores a change request as JSON, and applies it on approval', async () => {
    await world.db.update(campaign).set({ lifecycleStatus: 'ACTIVE' });
    const { verificationRequest: change } = await requestCampaignChange(world.db, {
      campaignId: 'campaign-1', actor: owner, changes: { targetAmount: 2_000_000 }, now: NOW,
    });
    const { rows } = await world.pool.query('select "proposedChanges", "raisedByAmount" is null as none from "VerificationRequest"');
    expect(rows).toEqual([{ proposedChanges: { targetAmount: 2_000_000 }, none: true }]);
    await attachKtp();
    await approve(change.id, ['item-rab', 'item-ktp', 'item-change']);
    expect((await campaignRow()).targetAmount).toBe(2_000_000);
  });

  it('runs Urgent, Flag, Suspension and lifting, then Completion', async () => {
    await world.db.update(campaign).set({ lifecycleStatus: 'ACTIVE' });
    await setUrgent(world.db, { campaignId: 'campaign-1', actor: admin, urgent: true, reason: 'Mendesak', now: NOW });
    const { flag } = await flagCampaign(world.db, { campaignId: 'campaign-1', actor: verifier, reason: 'Cek', now: NOW });
    await dismissFlag(world.db, { campaignId: 'campaign-1', flagId: flag.id, actor: admin, reason: 'Aman', now: NOW });
    const again = await flagCampaign(world.db, { campaignId: 'campaign-1', actor: verifier, reason: 'Cek lagi', now: NOW });
    const suspended = await suspendCampaign(world.db, { campaignId: 'campaign-1', actor: admin, reason: 'Ditahan', now: NOW, mailer });
    expect(suspended.campaign).toMatchObject({ lifecycleStatus: 'SUSPENDED', isUrgent: false });
    expect((await world.db.select().from(campaignFlag).where(eq(campaignFlag.id, again.flag.id)))[0]!.resolution).toBe('SUSPENDED');
    expect(mailer.sent.at(-1)!.text).toContain('Ditahan');
    await liftSuspension(world.db, { campaignId: 'campaign-1', actor: admin2, reason: 'Selesai', now: NOW, mailer });
    await world.db.insert(campaignUpdate).values({ title: 't', content: 'c', images: [], campaignId: 'campaign-1' });
    const done = await completeCampaign(world.db, { campaignId: 'campaign-1', actor: owner, now: NOW });
    expect(done.campaign.lifecycleStatus).toBe('COMPLETED');
  });

  it('names the Collecting Entity of an Active Campaign that has none', async () => {
    await world.db.update(campaign).set({ lifecycleStatus: 'ACTIVE', collectingEntityId: null });
    await assignCollectingEntity(world.db, {
      campaignId: 'campaign-1', actor: admin, collectingEntityId: 'partner-1', reason: 'Data lama', now: NOW,
    });
    expect((await campaignRow()).collectingEntityId).toBe('partner-1');
  });

  it('records expiry once, with its notice', async () => {
    await world.db.update(campaign).set({ lifecycleStatus: 'ACTIVE', isUrgent: true });
    expect(await expireIfPastDeadline(world.db, 'campaign-1', LATER)).toBe(true);
    expect(await expireIfPastDeadline(world.db, 'campaign-1', LATER)).toBe(false);
    expect(await campaignRow()).toMatchObject({ lifecycleStatus: 'EXPIRED', isUrgent: false });
    expect(await world.db.select().from(notification)).toHaveLength(1);
    expect((await world.db.select().from(campaignStatusChange)).map((c) => c.action).sort()).toEqual(['EXPIRED', 'URGENT_CLEARED']);
  });

  it('lets one of two decisions on the same request through: the row lock makes the other read the first', async () => {
    const { verificationRequest: request } = await submit();
    await attachKtp();
    const results = await Promise.allSettled([approve(request.id), approve(request.id)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(VerificationRequestNotPendingError);
  });

  it('opens one Cancellation request out of five concurrent ones', async () => {
    await world.db.update(campaign).set({ lifecycleStatus: 'ACTIVE' });
    const ask = () => requestCancellation(world.db, { campaignId: 'campaign-1', actor: owner, reason: 'Cukup', now: NOW });
    const results = await Promise.allSettled([ask(), ask(), ask(), ask(), ask()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(CancellationAlreadyPendingError);
    }
    const [{ id }] = await world.db.select().from(cancellationRequest);
    const decided = await decideCancellation(world.db, {
      campaignId: 'campaign-1', requestId: id, actor: admin, decision: 'approve', reason: 'Setuju', now: NOW,
    });
    expect(decided.campaign.lifecycleStatus).toBe('CANCELLED');
    expect(decided.cancellationRequest).toMatchObject({ status: 'APPROVED', decidedById: 'admin-1' });
  });

  it('holds the Active Campaign limit until the first Usage Report, on the threshold an Admin set', async () => {
    await world.db.insert(abuseThreshold).values([
      { kind: 'ACTIVE_CAMPAIGNS_PER_FUNDRAISER', value: 5, setById: 'admin-1', setAt: new Date('2026-01-01T00:00:00Z') },
      { kind: 'ACTIVE_CAMPAIGNS_PER_FUNDRAISER', value: 1, setById: 'admin-1', setAt: new Date('2026-02-01T00:00:00Z') },
    ]);
    await seedCampaign('campaign-2', { lifecycleStatus: 'ACTIVE' });
    await seedCampaign('campaign-old', { lifecycleStatus: 'ACTIVE', deadline: new Date('2026-01-01T00:00:00Z') });
    const { verificationRequest: request } = await submit();
    await attachKtp();
    await expect(approve(request.id)).rejects.toMatchObject({ activeCampaigns: 1, limit: 1 });
    await expect(approve(request.id)).rejects.toBeInstanceOf(TooManyActiveCampaignsError);

    await world.db.insert(bankAccount).values({
      id: 'bank-1', ownerId: 'creator-1', bankCode: 'bca', accountName: 'a', accountNumberCiphertext: 'c', accountNumberKeyId: 'k',
    });
    await world.db.insert(payout).values({
      id: 'payout-1', campaignId: 'campaign-2', bankAccountId: 'bank-1', amount: 1, description: 'd', requestedById: 'creator-1',
    });
    await world.db.insert(usageReport).values({
      payoutId: 'payout-1', narrative: 'n', lineItems: [], beneficiaryCount: 1, submittedById: 'creator-1',
    });

    const ids = ['creator-1', 'creator-2'];
    expect(await fundraisersExemptFromActiveLimitDrizzle(world.db, ids)).toEqual(await fundraisersExemptFromActiveLimit(prisma, ids));
    expect(await fundraisersExemptFromActiveLimitDrizzle(world.db, ids)).toEqual(new Set(['creator-1']));
    expect(await resolveAbuseThresholdsDrizzle(world.db)).toEqual(await resolveAbuseThresholds(prisma));
    for (const params of [{ now: NOW }, { now: NOW, fundraiserId: 'creator-1', excludeCampaignId: 'campaign-2' }]) {
      expect(await activeCampaignCountsByFundraiserDrizzle(world.db, params)).toEqual(
        await activeCampaignCountsByFundraiser(prisma, params),
      );
    }
    expect((await approve(request.id)).campaign.lifecycleStatus).toBe('ACTIVE');
  });

  it('judges the same rows the same way through the Prisma and Drizzle twins', async () => {
    for (const id of ['org-user', 'creator-1']) {
      expect(await organisationOfDrizzle(world.db, id)).toEqual(await organisationOf(prisma, id));
    }
    for (const id of ['campaign-1', 'missing']) {
      const drizzle = await world.db.transaction((tx) => lockAndLoadCampaignDrizzle(tx, id, LATER));
      const fromPrisma = await prisma.$transaction((tx) => lockAndLoad(tx, { type: 'campaign', campaignId: id }, LATER));
      expect(drizzle).toEqual(fromPrisma);
    }
  });

  it('snapshots the same checklist for an amount review, raised in Prisma, as for a submission', async () => {
    await world.db.update(campaign).set({ lifecycleStatus: 'ACTIVE' });
    const raised = await prisma.$transaction((tx) =>
      raiseAmountReviewVerificationRequest(tx, { campaignId: 'campaign-1', cumulativeGross: 2, threshold: 1, now: NOW }),
    );
    await world.db.update(campaign).set({ lifecycleStatus: 'DRAFT' });
    const submitted = await submit();
    expect(submitted.verificationRequest.checklist).toEqual(raised!.checklist);
    expect(await world.db.select().from(verificationRequest)).toHaveLength(2);
    expect(await world.db.select().from(document)).toHaveLength(0);
  });
});
