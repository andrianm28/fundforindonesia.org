import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// runScheduledJobs is pure orchestration over three already-tested phases
// (releaseMaturedEscrow: src/lib/money/escrow.test.ts; the two reminder
// sweeps: src/lib/reminders.test.ts). These tests only need to know it calls
// all three with the injected `now`, aggregates their results, and isolates
// one phase's failure from the others.
vi.mock('@/lib/money/escrow', () => ({
  releaseMaturedEscrow: vi.fn(),
}));
vi.mock('@/lib/volunteer/refund-sweep', () => ({
  sweepStuckLateSettlementRefunds: vi.fn(),
}));
vi.mock('@/db', () => ({ db: { fake: 'db' } }));
vi.mock('@/lib/failed-notifications', () => ({
  runNotificationQueuePhase: vi.fn(),
}));
vi.mock('@/lib/tim-csr', () => ({
  anonymiseExpiredCompanies: vi.fn(),
}));
// The recurring donation phase is tested against a real Postgres
// (src/__tests__/integration/donasi-rutin-real-db.test.ts).
vi.mock('@/lib/recurring-donations/billing', () => ({
  runRecurringDonationBilling: vi.fn(),
}));
vi.mock('@/lib/reminders', () => ({
  sendCampaignDeadlineReminders: vi.fn(),
  sendKindAuthorisationExpiryWarnings: vi.fn(),
}));

import { db } from '@/db';
import { anonymiseExpiredCompanies } from '@/lib/tim-csr';
import { runNotificationQueuePhase } from '@/lib/failed-notifications';
import { runRecurringDonationBilling } from '@/lib/recurring-donations/billing';
import { releaseMaturedEscrow } from '@/lib/money/escrow';
import { sendCampaignDeadlineReminders, sendKindAuthorisationExpiryWarnings } from '@/lib/reminders';
import { sweepStuckLateSettlementRefunds } from '@/lib/volunteer/refund-sweep';
import { runScheduledJobs, runScheduledJobsReport } from './scheduled-jobs';

const mockReleaseMaturedEscrow = releaseMaturedEscrow as unknown as Mock;
const mockSendCampaignDeadlineReminders = sendCampaignDeadlineReminders as unknown as Mock;
const mockSendKindAuthorisationExpiryWarnings = sendKindAuthorisationExpiryWarnings as unknown as Mock;

const mockAnonymiseCompanies = anonymiseExpiredCompanies as unknown as Mock;
const mockNotificationQueue = runNotificationQueuePhase as unknown as Mock;
const mockRecurringBilling = runRecurringDonationBilling as unknown as Mock;
const RECURRING_RESULT = { consideredCount: 4, issuedCount: 2, skippedCount: 1, failedCount: 1 };
const QUEUE_RESULT = { attemptedCount: 2, sentCount: 1, failedCount: 1, alertsSent: ['notification_queue'], purgedCount: 0 };
const mockSweepRefunds = sweepStuckLateSettlementRefunds as unknown as Mock;
const SWEEP_RESULT = { consideredCount: 3, attemptedCount: 3, refundedCount: 2, skippedCount: 0, failedCount: 1 };
const NOW = new Date('2026-09-27T00:00:00.000Z');

describe('runScheduledJobs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReleaseMaturedEscrow.mockResolvedValue({ releasedCount: 2, consideredCount: 2 });
    mockSendCampaignDeadlineReminders.mockResolvedValue({ attemptedCount: 1, consideredCount: 1 });
    mockSendKindAuthorisationExpiryWarnings.mockResolvedValue({ attemptedCount: 0, consideredCount: 0 });
    mockSweepRefunds.mockResolvedValue(SWEEP_RESULT);
    mockAnonymiseCompanies.mockResolvedValue({ consideredCount: 2, anonymisedCount: 1 });
    mockNotificationQueue.mockResolvedValue(QUEUE_RESULT);
    mockRecurringBilling.mockResolvedValue(RECURRING_RESULT);
  });

  it('takes the current time as an argument and drives every phase with it directly, never through a timer', async () => {
    await runScheduledJobs(NOW);

    expect(mockReleaseMaturedEscrow).toHaveBeenCalledWith(undefined, NOW);
    expect(mockSendCampaignDeadlineReminders).toHaveBeenCalledWith(NOW, undefined);
    expect(mockSendKindAuthorisationExpiryWarnings).toHaveBeenCalledWith(NOW, undefined);
    // The retention phase is handed the Drizzle db (drizzle-migration 04).
    expect(mockAnonymiseCompanies).toHaveBeenCalledWith(db, NOW);
    expect(mockNotificationQueue).toHaveBeenCalledWith(NOW, undefined);
    expect(mockRecurringBilling).toHaveBeenCalledWith(NOW, undefined);
  });

  it('aggregates every phase\'s result under its own key', async () => {
    const result = await runScheduledJobs(NOW);

    expect(result).toEqual({
      escrowRelease: { releasedCount: 2, consideredCount: 2 },
      campaignDeadlineReminders: { attemptedCount: 1, consideredCount: 1 },
      kindAuthorisationExpiryWarnings: { attemptedCount: 0, consideredCount: 0 },
      lateSettlementRefunds: SWEEP_RESULT,
      companyRetention: { consideredCount: 2, anonymisedCount: 1 },
      notificationQueue: QUEUE_RESULT,
      recurringDonations: RECURRING_RESULT,
    });
  });

  it('reports the recurring donation phase as failed, and still returns every other result, when it throws', async () => {
    mockRecurringBilling.mockRejectedValueOnce(new Error('db blip'));

    const report = await runScheduledJobsReport(NOW);

    expect(report.ok).toBe(false);
    expect(report.failedPhases).toEqual(['recurringDonations']);
    expect(report.result.recurringDonations).toEqual({ consideredCount: 0, issuedCount: 0, skippedCount: 0, failedCount: 0 });
    expect(report.result.escrowRelease).toEqual({ releasedCount: 2, consideredCount: 2 });
  });

  it('still runs the other two phases, and reports a zeroed result, when the escrow release phase throws', async () => {
    mockReleaseMaturedEscrow.mockRejectedValueOnce(new Error('db blip'));

    const result = await runScheduledJobs(NOW);

    expect(result.escrowRelease).toEqual({ releasedCount: 0, consideredCount: 0 });
    expect(result.campaignDeadlineReminders).toEqual({ attemptedCount: 1, consideredCount: 1 });
    expect(result.kindAuthorisationExpiryWarnings).toEqual({ attemptedCount: 0, consideredCount: 0 });
    expect(mockSendCampaignDeadlineReminders).toHaveBeenCalled();
    expect(mockSendKindAuthorisationExpiryWarnings).toHaveBeenCalled();
  });

  it('still runs the Kind Authorisation phase, and reports a zeroed result, when the Campaign deadline phase throws', async () => {
    mockSendCampaignDeadlineReminders.mockRejectedValueOnce(new Error('mailer exploded'));

    const result = await runScheduledJobs(NOW);

    expect(result.campaignDeadlineReminders).toEqual({ attemptedCount: 0, consideredCount: 0 });
    expect(result.kindAuthorisationExpiryWarnings).toEqual({ attemptedCount: 0, consideredCount: 0 });
    expect(mockSendKindAuthorisationExpiryWarnings).toHaveBeenCalled();
  });

  it('runs the stuck late-settlement refund sweep with `now`, and a throw there zeroes only that phase', async () => {
    await runScheduledJobs(NOW);
    expect(mockSweepRefunds).toHaveBeenCalledWith(NOW);

    mockSweepRefunds.mockRejectedValueOnce(new Error('db blip'));
    const result = await runScheduledJobs(NOW);
    expect(result.lateSettlementRefunds).toEqual({ consideredCount: 0, attemptedCount: 0, refundedCount: 0, skippedCount: 0, failedCount: 0 });
    expect(result.escrowRelease).toEqual({ releasedCount: 2, consideredCount: 2 });
  });

  it('defaults `now` to the current time when called with no argument', async () => {
    await runScheduledJobs();

    const [, passedNow] = mockReleaseMaturedEscrow.mock.calls[0];
    expect(passedNow).toBeInstanceOf(Date);
  });

  describe('runScheduledJobsReport (what the trigger route answers from)', () => {
    it('is ok with no failed phases when every phase succeeds, and carries the same result', async () => {
      const report = await runScheduledJobsReport(NOW);

      expect(report.ok).toBe(true);
      expect(report.failedPhases).toEqual([]);
      expect(report.result).toEqual(await runScheduledJobs(NOW));
    });

    it('names the phase that fell back, and is not ok, while the others still run', async () => {
      mockReleaseMaturedEscrow.mockRejectedValueOnce(new Error('db blip'));

      const report = await runScheduledJobsReport(NOW);

      expect(report.ok).toBe(false);
      expect(report.failedPhases).toEqual(['escrowRelease']);
      expect(report.result.campaignDeadlineReminders).toEqual({ attemptedCount: 1, consideredCount: 1 });
    });

    it('lists every failed phase, in run order', async () => {
      mockSweepRefunds.mockRejectedValueOnce(new Error('x'));
      mockSendKindAuthorisationExpiryWarnings.mockRejectedValueOnce(new Error('y'));
      mockReleaseMaturedEscrow.mockRejectedValueOnce(new Error('z'));

      const report = await runScheduledJobsReport(NOW);

      expect(report.failedPhases).toEqual(['escrowRelease', 'kindAuthorisationExpiryWarnings', 'lateSettlementRefunds']);
    });
  });
});
