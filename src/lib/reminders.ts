import { and, eq, gt, isNull, lte } from 'drizzle-orm';
import { db } from '@/db';
import { campaign as campaignTable, kindAuthorisation, notification } from '@/db/schema';
import { readUserEmail } from '@/lib/contact-fields';
import { sendReportingFailure, type Mailer } from '@/lib/mail';
import { campaignDeadlineReminderEmail, kindAuthorisationExpiryWarningEmail } from '@/lib/mail/reminders';
import { publicUrl } from '@/lib/public-url';
import { KIND_LABEL } from '@/lib/campaign-kind';
import { formatIndonesianDate } from '@/lib/utils/date';
import { KIND_AUTHORISATION_EXPIRY_WARNING_DAYS } from '@/lib/kind-authorisation-window';
import { notADemoCampaign } from '@/lib/subject-guard';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * How many days before a Campaign's deadline its Fundraiser is reminded, so
 * it does not lapse to Expired unattended (CONTEXT.md, Campaign Status).
 *
 * Seven days, per PRD FFI-03 ("pengingat email saat tenggat tinggal tujuh
 * hari"). One reminder per Campaign, never repeated -- see
 * Campaign.deadlineReminderSentAt, which is independent of this number, so a
 * Campaign already reminded under an earlier lead time is not reminded again.
 */
export const CAMPAIGN_DEADLINE_REMINDER_DAYS = 7;

// Defined in ./kind-authorisation-window.ts (shared with the Verifier's list); re-exported here.
export { KIND_AUTHORISATION_EXPIRY_WARNING_DAYS };

/**
 * How many reminders one call processes. Bounds the sweep the same way
 * ESCROW_RELEASE_SWEEP_LIMIT bounds releaseMaturedEscrow (./money/escrow.ts):
 * anything past this limit is left unsent and picked up by a later call,
 * rather than turning one run into an unbounded scan.
 */
export const REMINDER_SWEEP_LIMIT = 500;

export interface ReminderSweepResult {
  /**
   * Reminders this call attempted: the claim and in-app Notification committed,
   * and the email was handed to the mailer when the recipient has a readable
   * address. Not a delivery count; the mailer's accept/refuse result is not
   * tracked here (ticket 14).
   */
  attemptedCount: number;
  /** Reminders this call looked at, including ones it skipped or lost a race on. */
  consideredCount: number;
}

/**
 * Finds every Active Campaign whose deadline is within
 * CAMPAIGN_DEADLINE_REMINDER_DAYS and has not yet been reminded, and sends
 * its Fundraiser one in-app Notification and one email.
 *
 * Idempotent and safe under two overlapping scheduler runs: each Campaign is
 * claimed via a predicated UPDATE (WHERE deadlineReminderSentAt IS
 * NULL) before anything is sent, so the loser of a race gets no row back
 * and sends nothing -- the same pattern releaseMaturedEscrow uses for
 * Payment.escrowReleasedAt. One Campaign's failure (a bad row, a mailer
 * error) is caught and logged without stopping the rest of the sweep.
 */
export async function sendCampaignDeadlineReminders(
  now: Date = new Date(),
  mailer?: Mailer,
): Promise<ReminderSweepResult> {
  const horizon = new Date(now.getTime() + CAMPAIGN_DEADLINE_REMINDER_DAYS * MS_PER_DAY);

  const campaigns = await db.query.campaign.findMany({
    where: and(
      // A Demo Campaign's Fundraiser is fictional (CONTEXT.md, Demo Campaign);
      // never remind them, whatever SHOW_DEMO_CAMPAIGNS says.
      notADemoCampaign(),
      eq(campaignTable.lifecycleStatus, 'ACTIVE'),
      gt(campaignTable.deadline, now),
      lte(campaignTable.deadline, horizon),
      isNull(campaignTable.deadlineReminderSentAt),
    ),
    columns: { id: true, slug: true, title: true, deadline: true, creatorId: true },
    with: { user: { columns: { name: true, emailCiphertext: true, emailKeyId: true } } },
    // Soonest deadline first, so a truncated sweep leaves the least urgent
    // reminders for the next call, never the other way round.
    orderBy: (row, { asc }) => asc(row.deadline),
    limit: REMINDER_SWEEP_LIMIT,
  });

  if (campaigns.length === REMINDER_SWEEP_LIMIT) {
    console.warn(
      `sendCampaignDeadlineReminders: hit the sweep limit of ${REMINDER_SWEEP_LIMIT} -- more due reminders remain and will be picked up by a later call.`,
    );
  }

  let attemptedCount = 0;
  for (const campaign of campaigns) {
    try {
      const deadline = campaign.deadline!;
      // Claim and record the in-app Notification in one transaction, so a
      // failure partway through (e.g. the Notification write) rolls back the
      // claim too, rather than marking a Campaign "reminded" when it was
      // never actually notified. The email is sent only after this commits.
      const claimed = await db.transaction(async (tx) => {
        const claim = await tx
          .update(campaignTable)
          .set({ deadlineReminderSentAt: now })
          .where(and(eq(campaignTable.id, campaign.id), isNull(campaignTable.deadlineReminderSentAt)))
          .returning({ id: campaignTable.id });
        if (claim.length === 0) return false;
        await tx.insert(notification).values({
          type: 'campaign_deadline_reminder',
          title: 'Tenggat Campaign Akan Berakhir',
          message: `Tenggat Campaign "${campaign.title}" adalah ${formatIndonesianDate(deadline)}.`,
          userId: campaign.creatorId,
          link: `/campaign/${campaign.slug}`,
          createdAt: new Date(),
        });
        return true;
      });
      if (!claimed) continue;

      // Decrypted for the address to send to (ADR 0012 stores a ciphertext). A
      // Fundraiser with no readable address gets no email rather than one to
      // nowhere: the in-app Notification above is already recorded, so they are
      // not left un-notified.
      const email = readUserEmail(campaign.user);
      if (!email) {
        console.error(
          `sendCampaignDeadlineReminders: campaign ${campaign.id} has no readable Fundraiser email; sent the in-app notification only (ADR 0012)`,
        );
      } else {
        await sendReportingFailure(
          campaignDeadlineReminderEmail({
            to: email,
            fundraiserName: campaign.user.name,
            campaignTitle: campaign.title,
            deadline,
            campaignUrl: publicUrl(`/campaign/${campaign.slug}`),
          }),
          { mail: 'campaign_deadline_reminder', campaignId: campaign.id },
          mailer,
        );
      }

      attemptedCount++;
    } catch (err) {
      // One Campaign's failure must not stop the rest of the sweep.
      console.error(`sendCampaignDeadlineReminders: failed for campaign ${campaign.id}`, err);
    }
  }

  return { attemptedCount, consideredCount: campaigns.length };
}

/**
 * Finds every Kind Authorisation that is valid right now but expires within
 * KIND_AUTHORISATION_EXPIRY_WARNING_DAYS and has not yet been warned about,
 * and sends its Partner Organisation's Fundraiser one in-app Notification
 * and one email. Mirrors sendCampaignDeadlineReminders, including the
 * claim-before-send idempotency pattern.
 */
export async function sendKindAuthorisationExpiryWarnings(
  now: Date = new Date(),
  mailer?: Mailer,
): Promise<ReminderSweepResult> {
  const horizon = new Date(now.getTime() + KIND_AUTHORISATION_EXPIRY_WARNING_DAYS * MS_PER_DAY);

  const authorisations = await db.query.kindAuthorisation.findMany({
    where: and(
      lte(kindAuthorisation.validFrom, now),
      gt(kindAuthorisation.validTo, now),
      lte(kindAuthorisation.validTo, horizon),
      isNull(kindAuthorisation.expiryWarningSentAt),
    ),
    columns: { id: true, kind: true, validTo: true },
    with: {
      partnerOrganisation: {
        columns: { name: true, fundraiserId: true },
        with: { user_fundraiserId: { columns: { name: true, emailCiphertext: true, emailKeyId: true } } },
      },
    },
    orderBy: (row, { asc }) => asc(row.validTo),
    limit: REMINDER_SWEEP_LIMIT,
  });

  if (authorisations.length === REMINDER_SWEEP_LIMIT) {
    console.warn(
      `sendKindAuthorisationExpiryWarnings: hit the sweep limit of ${REMINDER_SWEEP_LIMIT} -- more due warnings remain and will be picked up by a later call.`,
    );
  }

  let attemptedCount = 0;
  for (const authorisation of authorisations) {
    try {
      const kindLabel = KIND_LABEL[authorisation.kind];
      const { partnerOrganisation } = authorisation;

      // Same claim-then-notify transaction as sendCampaignDeadlineReminders,
      // for the same reason: a failed Notification write must not leave this
      // authorisation stamped as warned when it never was.
      const claimed = await db.transaction(async (tx) => {
        const claim = await tx
          .update(kindAuthorisation)
          .set({ expiryWarningSentAt: now })
          .where(and(eq(kindAuthorisation.id, authorisation.id), isNull(kindAuthorisation.expiryWarningSentAt)))
          .returning({ id: kindAuthorisation.id });
        if (claim.length === 0) return false;
        await tx.insert(notification).values({
          type: 'kind_authorisation_expiry_warning',
          title: 'Kind Authorisation Akan Berakhir',
          message: `Kind Authorisation ${partnerOrganisation.name} untuk ${kindLabel} berlaku sampai ${formatIndonesianDate(authorisation.validTo)}.`,
          userId: partnerOrganisation.fundraiserId,
          // No self-service renewal page exists yet -- only a Verifier
          // records a Kind Authorisation -- so this carries no link,
          // unlike the deadline reminder above.
          link: null,
          createdAt: new Date(),
        });
        return true;
      });
      if (!claimed) continue;

      // As above: the in-app Notification is already recorded, so an
      // unreadable address costs the email and nothing else.
      const email = readUserEmail(partnerOrganisation.user_fundraiserId);
      if (!email) {
        console.error(
          `sendKindAuthorisationExpiryWarnings: ${partnerOrganisation.name} has no readable Fundraiser email; sent the in-app notification only (ADR 0012)`,
        );
      } else {
        await sendReportingFailure(
          kindAuthorisationExpiryWarningEmail({
            to: email,
            fundraiserName: partnerOrganisation.user_fundraiserId.name,
            organisationName: partnerOrganisation.name,
            kindLabel,
            validTo: authorisation.validTo,
          }),
          { mail: 'kind_authorisation_expiry_warning', kindAuthorisationId: authorisation.id },
          mailer,
        );
      }

      attemptedCount++;
    } catch (err) {
      // One authorisation's failure must not stop the rest of the sweep.
      console.error(`sendKindAuthorisationExpiryWarnings: failed for kind authorisation ${authorisation.id}`, err);
    }
  }

  return { attemptedCount, consideredCount: authorisations.length };
}
