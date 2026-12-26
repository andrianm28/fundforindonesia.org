import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { akadWakaf, campaign, donation, partnerOrganisation, user } from '@/db/schema';
import { AkadWakafView } from '@/components/akad-wakaf/AkadWakafView';

export const metadata: Metadata = {
  title: 'Tanda Terima Wakaf - Fund for Indonesia',
};

// Rendered per request: the pledge shows a Wakif's identity, which anonymisation
// (ticket 36) can remove at any moment, so it must never be served from a cache.
export const dynamic = 'force-dynamic';

interface AkadWakafPageProps {
  params: Promise<{ token: string }>;
}

/**
 * The Akad Wakaf's print page (CONTEXT.md, Akad Wakaf; ticket 22), reachable
 * from the Receipt email and the dashboard alike. Gated by the token alone,
 * same as the Receipt page: a Wakif with no account has no session to check
 * instead.
 */
export default async function AkadWakafPage({ params }: AkadWakafPageProps) {
  const { token } = await params;

  const [pledge] = await db
    .select({
      createdAt: akadWakaf.createdAt,
      amount: donation.amount,
      anonymisedAt: donation.anonymisedAt,
      guestName: donation.guestName,
      donorName: user.name,
      campaignTitle: campaign.title,
      nazhirName: partnerOrganisation.name,
    })
    .from(akadWakaf)
    .innerJoin(donation, eq(donation.id, akadWakaf.donationId))
    .innerJoin(campaign, eq(campaign.id, donation.campaignId))
    .leftJoin(partnerOrganisation, eq(partnerOrganisation.id, campaign.collectingEntityId))
    .leftJoin(user, eq(user.id, donation.donorId))
    .where(eq(akadWakaf.token, token))
    .limit(1);

  if (!pledge) {
    notFound();
  }

  return (
    <AkadWakafView
      // Once anonymised (ticket 36) there is no name left; the pledge says so
      // instead of printing an empty Wakif.
      wakifName={pledge.anonymisedAt ? 'Wakif anonim' : (pledge.donorName ?? pledge.guestName ?? null)}
      amount={pledge.amount}
      purpose={pledge.campaignTitle}
      nazhirName={pledge.nazhirName ?? ''}
      createdAt={pledge.createdAt.toISOString()}
    />
  );
}
