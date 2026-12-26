import { and, eq, isNotNull } from 'drizzle-orm';
import { db, type Database } from '@/db';
import { campaign, donation, notification, payout as payoutTable, volunteerTrip } from '@/db/schema';
import { formatRupiah } from '@/lib/utils/currency';

/**
 * Create notification for donation confirmation.
 * Notifies both the donor and campaign creator.
 *
 * Validates: Requirements 12.4, 17.3
 */
export async function notifyDonationConfirmed(params: {
  donorId: string | null;
  creatorId: string;
  campaignId: string;
  campaignTitle: string;
  amount: number;
}) {
  const { donorId, creatorId, campaignId, campaignTitle, amount } = params;
  const notifications = [];

  // Notify donor
  if (donorId) {
    notifications.push({
      type: 'donation_confirmed',
      title: 'Donasi Berhasil',
      message: `Donasi Anda sebesar ${formatRupiah(amount)} telah berhasil dikonfirmasi`,
      userId: donorId,
      link: `/campaign/${campaignId}`,
    });
  }

  // Notify campaign creator
  notifications.push({
    type: 'donation_confirmed',
    title: 'Donasi Baru',
    message: `Donasi baru sebesar ${formatRupiah(amount)} untuk campaign "${campaignTitle}"`,
    userId: creatorId,
    link: `/campaign/${campaignId}`,
  });

  if (notifications.length > 0) {
    // One createdAt for the pair, as one insert.
    const createdAt = new Date();
    await db.insert(notification).values(notifications.map((row) => ({ ...row, createdAt })));
  }
}

/**
 * Create a notification for a confirmed Trip Fee registration. Sibling of
 * notifyDonationConfirmed -- only the Volunteer is notified (unlike a
 * Donation, there is no second party to notify on every single
 * registration; the Fundraiser is not notified per-registration in this
 * ticket's scope).
 */
export async function notifyRegistrationConfirmed(params: {
  volunteerId: string;
  tripSlug: string;
  tripTitle: string;
  amount: number;
}) {
  const { volunteerId, tripSlug, tripTitle, amount } = params;

  await db.insert(notification).values({
    type: 'registration_confirmed',
    title: 'Registrasi Berhasil',
    message: `Registrasi Anda untuk "${tripTitle}" sebesar ${formatRupiah(amount)} telah berhasil dikonfirmasi`,
    userId: volunteerId,
    link: `/volunteer-trip/${tripSlug}`,
    createdAt: new Date(),
  });
}

/**
 * Create notification for campaign update posted.
 * Notifies all donors who donated to this campaign.
 *
 * Validates: Requirements 12.4, 17.2, 17.4
 */
export async function notifyCampaignUpdate(params: {
  campaignId: string;
  campaignTitle: string;
  updateTitle: string;
}) {
  const { campaignId, campaignTitle, updateTitle } = params;

  // Get all unique donors for this campaign
  const donors = await db
    .selectDistinct({ donorId: donation.donorId })
    .from(donation)
    .where(and(eq(donation.campaignId, campaignId), eq(donation.paymentStatus, 'confirmed'), isNotNull(donation.donorId)));

  const createdAt = new Date();
  const notifications = donors
    .filter((d) => d.donorId)
    .map((d) => ({
      type: 'campaign_update',
      title: 'Kabar Terbaru',
      message: `${campaignTitle}: ${updateTitle}`,
      userId: d.donorId!,
      link: `/campaign/${campaignId}`,
      createdAt,
    }));

  if (notifications.length === 0) return;
  // In slices, as Prisma's createMany did by itself: one statement takes 65,535 parameters.
  await db.transaction(async (tx) => {
    for (let i = 0; i < notifications.length; i += 1_000) {
      await tx.insert(notification).values(notifications.slice(i, i + 1_000));
    }
  });
}

/**
 * Create notification for a completed payout (formerly "disbursement").
 * Notifies all donors who donated to this campaign.
 *
 * The notification's `type` stays the string "disbursement" -- that value is
 * stored in the database and read back by the inbox UI, so it is external
 * behaviour, not an internal detail this rename touches.
 *
 * Validates: Requirements 17.2, 17.3
 */
export async function notifyPayout(params: {
  campaignId: string;
  campaignTitle: string;
  amount: number;
}) {
  const { campaignId, campaignTitle, amount } = params;

  const donors = await db
    .selectDistinct({ donorId: donation.donorId })
    .from(donation)
    .where(and(eq(donation.campaignId, campaignId), eq(donation.paymentStatus, 'confirmed'), isNotNull(donation.donorId)));

  const createdAt = new Date();
  const notifications = donors
    .filter((d) => d.donorId)
    .map((d) => ({
      type: 'disbursement',
      title: 'Pencairan Dana',
      message: `Pencairan dana sebesar ${formatRupiah(amount)} dari campaign "${campaignTitle}"`,
      userId: d.donorId!,
      link: `/campaign/${campaignId}`,
      createdAt,
    }));

  if (notifications.length === 0) return;
  // In slices, as Prisma's createMany did by itself: one statement takes 65,535 parameters.
  await db.transaction(async (tx) => {
    for (let i = 0; i < notifications.length; i += 1_000) {
      await tx.insert(notification).values(notifications.slice(i, i + 1_000));
    }
  });
}

/**
 * Tell a registered Donor that their payment attempt lapsed (PKS pasal
 * 3.10(1)). A Guest Donor has no inbox, so donorId null creates nothing.
 * Callers invoke it only from the branch that actually moved the Payment out
 * of PENDING, so a duplicate callback never produces a second notification.
 */
export async function notifyPaymentLapsed(params: {
  donorId: string | null;
  campaignId: string;
  campaignTitle: string;
  amount: number;
  outcome: 'expired' | 'failed';
}) {
  const { donorId, campaignId, campaignTitle, amount, outcome } = params;
  if (!donorId) return;

  const expired = outcome === 'expired';
  await db.insert(notification).values({
    type: expired ? 'payment_expired' : 'payment_failed',
    title: expired ? 'Pembayaran Kedaluwarsa' : 'Pembayaran Gagal',
    message: expired
      ? `Pembayaran donasi ${formatRupiah(amount)} untuk "${campaignTitle}" kedaluwarsa. Jika saldo Anda sudah terpotong, pembayaran akan tetap tercatat otomatis; Anda juga bisa mencoba berdonasi lagi.`
      : `Pembayaran donasi ${formatRupiah(amount)} untuk "${campaignTitle}" gagal. Jika saldo Anda sudah terpotong, pembayaran akan tetap tercatat otomatis; Anda juga bisa mencoba berdonasi lagi.`,
    userId: donorId,
    link: `/campaign/${campaignId}`,
    createdAt: new Date(),
  });
}

/**
 * Tell a registered Donor that their Refund has been transferred (PKS pasal
 * 3.10(1)). Takes the client explicitly because completeRefund receives its
 * own Database; a Guest or anonymised Donor (donorId null) creates nothing.
 */
export async function notifyRefundCompleted(
  client: Pick<Database, 'insert'>,
  params: { donorId: string | null; campaignId: string; amount: number },
) {
  const { donorId, campaignId, amount } = params;
  if (!donorId) return;

  await client.insert(notification).values({
    type: 'refund_completed',
    title: 'Refund Selesai',
    message: `Dana sebesar ${formatRupiah(amount)} telah dikembalikan ke rekening Anda.`,
    userId: donorId,
    link: `/campaign/${campaignId}`,
    createdAt: new Date(),
  });
}

/**
 * Tell a Fundraiser that an Admin sent their Payout request back for revision
 * (PKS Pasal 4.5; pks-pemenuhan/12). The link goes to the screen that owns the
 * Payout: a Campaign's payout page, or the Trip page for a Trip Fee Payout.
 * Called only after the revision committed, and by a caller that tolerates its
 * failure: the Payout is in revision whether or not this row is written.
 */
export async function notifyPayoutRevision(
  client: Pick<Database, 'select' | 'insert'>,
  params: { payoutId: string; userId: string; reason: string },
) {
  const [payout] = await client
    .select({ volunteerTripId: payoutTable.volunteerTripId, campaign: { slug: campaign.slug } })
    .from(payoutTable)
    .leftJoin(campaign, eq(campaign.id, payoutTable.campaignId))
    .where(eq(payoutTable.id, params.payoutId));
  let link = '/akun';
  if (payout?.campaign) {
    link = `/akun/kampanye-saya/${payout.campaign.slug}/pencairan`;
  } else if (payout?.volunteerTripId) {
    const [trip] = await client
      .select({ slug: volunteerTrip.slug })
      .from(volunteerTrip)
      .where(eq(volunteerTrip.id, payout.volunteerTripId));
    if (trip) link = `/akun/volunteer-trip/${trip.slug}`;
  }

  await client.insert(notification).values({
    type: 'payout_revision',
    title: 'Pencairan Dana Perlu Direvisi',
    message: `Admin meminta revisi atas pengajuan pencairan dana Anda. Alasan: ${params.reason}`,
    userId: params.userId,
    link,
    createdAt: new Date(),
  });
}
