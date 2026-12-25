import { PrayerModerationScreen } from '@/components/moderasi/PrayerModerationScreen';
import { Assignment } from '@/generated/prisma/client';
import { requireAssignmentPage } from '@/lib/require-assignment-page';

export const dynamic = 'force-dynamic';

/** Prayer moderation for Admins (PKS 3.7c); the Verifier's copy is /moderasi/doa. */
export default async function AdminPrayersPage({ searchParams }: { searchParams: Promise<{ filter?: string }> }) {
  await requireAssignmentPage(Assignment.ADMIN);
  return <PrayerModerationScreen basePath="/admin/doa" searchParams={searchParams} />;
}
