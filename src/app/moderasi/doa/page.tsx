import { PrayerModerationScreen } from '@/components/moderasi/PrayerModerationScreen';
import { Assignment } from '@/generated/prisma/client';
import { requireAssignmentPage } from '@/lib/require-assignment-page';

export const dynamic = 'force-dynamic';

/** Prayer moderation for Verifiers (PKS 3.7c); the Admin's copy is /admin/doa. */
export default async function ModerasiPrayersPage({ searchParams }: { searchParams: Promise<{ filter?: string }> }) {
  await requireAssignmentPage(Assignment.VERIFIER);
  return <PrayerModerationScreen basePath="/moderasi/doa" searchParams={searchParams} />;
}
