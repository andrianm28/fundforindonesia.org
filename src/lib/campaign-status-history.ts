import { asc, eq } from 'drizzle-orm';
import type { Database } from '@/db';
import { campaignStatusChange, user } from '@/db/schema';
import type { CampaignStatusChangeAction, StatusChangeCapacity } from '@/generated/prisma/client';

/**
 * The Campaign's status history as the moderation and admin screens show it
 * (PKS pasal 3.4): one line per CampaignStatusChange, oldest first, in the
 * words of the status labels. Staff-only: it carries who acted, in what
 * capacity and why, which no public page may show.
 */

/** What each recorded change is called on screen. A final rejection reads "Ditolak", a revisable one "Perlu revisi". */
const ACTION_LABEL: Record<Exclude<CampaignStatusChangeAction, 'SUBMISSION_REJECTED'>, string> = {
  SUBMITTED: 'Diajukan',
  SUBMISSION_APPROVED: 'Disetujui',
  SUBMISSION_WITHDRAWN: 'Pengajuan ditarik',
  COMPLETED: 'Selesai',
  SUSPENDED: 'Ditangguhkan',
  SUSPENSION_LIFTED: 'Penangguhan dicabut',
  CANCELLED: 'Ditarik',
  EXPIRED: 'Berakhir',
  URGENT_SET: 'Ditandai mendesak',
  URGENT_CLEARED: 'Tanda mendesak dicabut',
  COLLECTING_ENTITY_ASSIGNED: 'Collecting Entity ditetapkan',
};

export function statusChangeLabel(change: { action: CampaignStatusChangeAction; final: boolean }): string {
  if (change.action === 'SUBMISSION_REJECTED') return change.final ? 'Ditolak' : 'Perlu revisi';
  return ACTION_LABEL[change.action];
}

const CAPACITY_LABEL: Record<StatusChangeCapacity, string> = {
  FUNDRAISER: 'Penggalang',
  VERIFIER: 'Verifier',
  ADMIN: 'Admin',
  SYSTEM: 'Sistem',
};

export type StatusHistoryEntry = {
  id: string;
  label: string;
  /** "Penggalang", "Verifier", "Admin" or "Sistem". */
  capacity: string;
  /** Null for the System. */
  actorName: string | null;
  reason: string | null;
  at: Date;
};

/** The Campaign's changes, oldest first, ready to show to a Verifier or Admin. */
export async function loadCampaignStatusHistory(
  db: Pick<Database, 'select'>,
  campaignId: string
): Promise<StatusHistoryEntry[]> {
  const changes = await db
    .select({
      id: campaignStatusChange.id,
      action: campaignStatusChange.action,
      final: campaignStatusChange.final,
      capacity: campaignStatusChange.capacity,
      reason: campaignStatusChange.reason,
      createdAt: campaignStatusChange.createdAt,
      actorName: user.name,
    })
    .from(campaignStatusChange)
    .leftJoin(user, eq(user.id, campaignStatusChange.actorId))
    .where(eq(campaignStatusChange.campaignId, campaignId))
    .orderBy(asc(campaignStatusChange.createdAt), asc(campaignStatusChange.id));
  return changes.map((change) => ({
    id: change.id,
    label: statusChangeLabel(change),
    capacity: CAPACITY_LABEL[change.capacity],
    actorName: change.actorName ?? null,
    reason: change.reason,
    at: change.createdAt,
  }));
}
