// @vitest-environment node
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  abuseThreshold,
  campaign,
  campaignAuditMarker,
  donationReviewMarker,
  partnerOrganisation,
  verificationChecklistItem,
  verificationRequest,
} from '@/db/schema';
import { DonationNotSettledForReviewError, evaluateSettledDonationScrutiny } from './scrutiny';
import { addCampaign, addCategory, addDonation, addUser } from '../../tests/support/moderation-world';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';

/**
 * What the platform does with the abuse thresholds the moment money
 * arrives (prd-compliance 38, PRD §"Anti penyalahgunaan"): one settled
 * Donation can leave three traces -- the Donation's own marker, the
 * Campaign's audit marker, and the extra Verifier review a large Cumulative
 * Gross earns -- and none of them blocks anything.
 *
 * The review really is a Verification Request, raised by the lifecycle
 * module underneath this one, so the tests run both on a real Postgres and
 * assert on the row that reaches the Verifier's queue.
 */

const NOW = new Date('2026-09-28T05:00:00Z');

type Seed = {
  amount: number;
  collectedAmount: number;
  isDemo?: boolean;
  /** The Payments that settled it (ticket 94): sandbox ones are test money. */
  payments?: Array<{ sandbox: boolean }>;
  /** What beta Payments put into collectedAmount, taken back out before judging. */
  sandboxGross?: number;
};

describe.skipIf(!TEST_DATABASE_URL)('evaluateSettledDonationScrutiny', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[scrutiny] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('scrutiny');
    await addUser(world.db, 'owner', 'owner');
    await addCategory(world.db);
    await world.db.insert(partnerOrganisation).values({
      id: 'partner-1',
      name: 'Yayasan Satu',
      fundraiserId: 'owner',
      registeredById: 'owner',
    });
  }, 120_000);
  afterAll(async () => {
    await world?.drop();
  }, 60_000);
  beforeEach(async () => {
    await world.db.execute(sql`TRUNCATE "Campaign", "AbuseThreshold", "VerificationChecklistItem" CASCADE`);
    await world.db.insert(verificationChecklistItem).values({
      id: 'bukan-duplikat',
      label: 'Sudah dipastikan bukan duplikat Campaign lain',
      position: 1,
    });
    // Another Campaign's money, sandbox and huge: none of it is this one's.
    await addCampaign(world.db, 'campaign-other', 'lain', { collectedAmount: 900_000_000 });
    await addDonation(world.db, 'donation-other', 'campaign-other', { amount: 900_000_000 }, [
      { sandbox: true, amount: 900_000_000 },
    ]);
  });

  async function seed({ amount, collectedAmount, isDemo, payments = [{ sandbox: false }], sandboxGross }: Seed) {
    await addCampaign(world.db, 'campaign-1', 'satu', {
      collectedAmount,
      isDemo: isDemo ?? false,
      collectingEntityId: 'partner-1',
    });
    await addDonation(world.db, 'donation-1', 'campaign-1', { amount }, payments);
    if (sandboxGross) {
      await addDonation(world.db, 'donation-beta', 'campaign-1', { amount: sandboxGross }, [
        { sandbox: true, amount: sandboxGross },
      ]);
    }
  }

  const evaluate = (donationId = 'donation-1', now: Date | undefined = NOW) =>
    world.db.transaction((tx) => evaluateSettledDonationScrutiny(tx, { donationId, now }));
  const donationMarkers = () => world.db.select().from(donationReviewMarker);
  const auditMarkers = () => world.db.select().from(campaignAuditMarker);
  const reviews = () => world.db.select().from(verificationRequest);
  const nothing = async () => {
    expect(await donationMarkers()).toEqual([]);
    expect(await auditMarkers()).toEqual([]);
    expect(await reviews()).toEqual([]);
  };

  it('marks one Donation above the single-Donation threshold, without touching anything about the Donation', async () => {
    await seed({ amount: 60_000_000, collectedAmount: 60_000_000 });

    const result = await evaluate();

    const marker = {
      id: expect.any(String),
      donationId: 'donation-1',
      campaignId: 'campaign-1',
      amount: 60_000_000,
      threshold: 50_000_000,
      flaggedAt: NOW,
    };
    expect(result.donationMarker).toEqual(marker);
    expect(await donationMarkers()).toEqual([marker]);

    // A retried Settlement leaves the one marker, and returns it.
    const again = await evaluate('donation-1', new Date('2026-09-29T05:00:00Z'));
    expect(again.donationMarker).toEqual(result.donationMarker);
    expect(await donationMarkers()).toHaveLength(1);
  });

  it('marks nothing on a Donation under the threshold, and nothing on the Campaign either', async () => {
    await seed({ amount: 40_000_000, collectedAmount: 40_000_000 });

    expect(await evaluate()).toEqual({ donationMarker: null, auditMarker: null, amountReview: null });
    await nothing();
  });

  it('opens a PENDING Verifikasi Tambahan the moment the Campaign passes the Cumulative Gross threshold, and leaves the Campaign Active', async () => {
    await seed({ amount: 60_000_000, collectedAmount: 120_000_000 });

    const result = await world.db.transaction(async (tx) => {
      const judged = await evaluateSettledDonationScrutiny(tx, { donationId: 'donation-1', now: NOW });
      // Raised under the Campaign row lock, held until this commits.
      await expect(
        world.pool.query(`SELECT id FROM "Campaign" WHERE id = 'campaign-1' FOR UPDATE NOWAIT`),
      ).rejects.toMatchObject({ code: '55P03' });
      return judged;
    });

    const [raised] = await reviews();
    expect(await reviews()).toHaveLength(1);
    expect(raised).toMatchObject({
      campaignId: 'campaign-1',
      submittedById: null,
      submittedAt: NOW,
      checklist: [
        {
          id: 'bukan-duplikat',
          label: 'Sudah dipastikan bukan duplikat Campaign lain',
          required: true,
          position: 1,
          ticked: false,
          requiresDocument: false,
        },
      ],
      outcome: 'PENDING',
      isFirst: false,
      collectingEntityId: 'partner-1',
      kind: 'AMOUNT_REVIEW',
      raisedByAmount: { cumulativeGross: 120_000_000, threshold: 100_000_000 },
    });
    expect(result.amountReview).toEqual(raised);
    const [row] = await world.db.select().from(campaign).where(sql`${campaign.id} = 'campaign-1'`);
    expect(row!.lifecycleStatus).toBe('ACTIVE');
  });

  it('does not raise a review for a Campaign that was already above the threshold before this Donation', async () => {
    await seed({ amount: 10_000_000, collectedAmount: 300_000_000 });

    const result = await evaluate();

    // Only the Donation that crosses the threshold is what raises the review;
    // a later one is just another Donation.
    expect(await reviews()).toEqual([]);
    expect(result.amountReview).toBeNull();
  });

  it('places one audit marker on a Campaign above the audit threshold, and keeps the first one it placed', async () => {
    await seed({ amount: 600_000_000, collectedAmount: 600_000_000 });

    const result = await evaluate();

    const marker = {
      id: expect.any(String),
      campaignId: 'campaign-1',
      cumulativeGross: 600_000_000,
      threshold: 500_000_000,
      placedAt: NOW,
    };
    expect(result.auditMarker).toEqual(marker);

    // A later, larger settlement asks again and the marker stays the one that
    // says when the Campaign was first noticed.
    await world.db.update(campaign).set({ collectedAmount: 700_000_000 }).where(sql`${campaign.id} = 'campaign-1'`);
    await addDonation(world.db, 'donation-2', 'campaign-1', { amount: 100_000_000 });
    const again = await evaluate('donation-2', new Date('2026-09-29T05:00:00Z'));

    expect(again.auditMarker).toEqual(result.auditMarker);
    expect(await auditMarkers()).toHaveLength(1);
  });

  it('judges a Demo Campaign on nothing at all: its collected figure is fixture data', async () => {
    await seed({ amount: 600_000_000, collectedAmount: 900_000_000, isDemo: true });

    expect(await evaluate()).toEqual({ donationMarker: null, auditMarker: null, amountReview: null });
    await nothing();
  });

  it('uses the limits the Admin has set, not the PRD defaults', async () => {
    await seed({ amount: 60_000_000, collectedAmount: 60_000_000 });
    await world.db.insert(abuseThreshold).values([
      { kind: 'CAMPAIGN_REVIEW_GROSS', value: 50_000_000, setById: 'owner' },
      { kind: 'CAMPAIGN_AUDIT_GROSS', value: 2_000_000_000, setById: 'owner' },
      { kind: 'DONATION_REVIEW_AMOUNT', value: 100_000_000, setById: 'owner' },
    ]);

    await evaluate();

    // The Campaign is now over the review threshold an Admin set, and the
    // Donation is under the one they set.
    expect(await reviews()).toEqual([
      expect.objectContaining({
        kind: 'AMOUNT_REVIEW',
        raisedByAmount: { cumulativeGross: 60_000_000, threshold: 50_000_000 },
      }),
    ]);
    expect(await donationMarkers()).toEqual([]);
    expect(await auditMarkers()).toEqual([]);
  });

  it('refuses a Donation that is not there rather than inventing one', async () => {
    await expect(evaluate('donation-404')).rejects.toBeInstanceOf(DonationNotSettledForReviewError);
  });

  it('does not judge a Donation paid with test money (ticket 94): no marker, no review, however large', async () => {
    await seed({ amount: 900_000_000, collectedAmount: 900_000_000, payments: [{ sandbox: true }] });

    expect(await evaluate()).toEqual({ donationMarker: null, auditMarker: null, amountReview: null });
    await nothing();
  });

  it('judges the Campaign on the Gross that counts: beta Gross inside collectedAmount does not trip the audit limit', async () => {
    // 700_000_000 stored, of which 650_000_000 was beta money: 50_000_000 counts.
    await seed({ amount: 10_000_000, collectedAmount: 700_000_000, sandboxGross: 650_000_000 });

    await evaluate();

    expect(await auditMarkers()).toEqual([]);
  });
});
