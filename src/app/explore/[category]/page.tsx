import { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '@/db';
import { campaignCards } from '@/db/campaign-cards';
import { campaign, category as categoryTable } from '@/db/schema';
import { withCountedCollectedAmount } from '@/lib/money/counted-payment';
import { listableCampaignWhere } from '@/lib/subject-guard';
import { CampaignGrid } from '@/components/campaign/CampaignGrid';
import type { CampaignCardData } from '@/types/campaign';

export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ category: string }>;
}

async function categoryBySlug(slug: string) {
  const [row] = await db.select().from(categoryTable).where(eq(categoryTable.slug, slug)).limit(1);
  return row;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { category } = await params;

  const categoryRecord = await categoryBySlug(category);

  if (!categoryRecord) {
    return { title: 'Kategori Tidak Ditemukan - Fund for Indonesia' };
  }

  return {
    title: `${categoryRecord.name} - Fund for Indonesia`,
    description: `Temukan campaign ${categoryRecord.name} di Fund for Indonesia. Donasi untuk membantu sesama.`,
  };
}

export default async function CategoryPage({ params }: Props) {
  const { category } = await params;

  // Verify category exists
  const categoryRecord = await categoryBySlug(category);

  if (!categoryRecord) {
    notFound();
  }

  // Fetch campaigns for this category
  const listable = await listableCampaignWhere(db, new Date());
  const campaigns = await campaignCards(db, and(listable, eq(campaign.category, category))!)
    .orderBy(desc(campaign.createdAt))
    .limit(24);

  // Progress as the public may see it (counted-payment.ts): sandbox (beta)
  // Payments are taken back out of the stored counter.
  const publicCampaigns = await withCountedCollectedAmount(db, campaigns);

  // Map to CampaignCardData format
  const mappedCampaigns: CampaignCardData[] = publicCampaigns.map((c) => ({
    id: c.id,
    slug: c.slug,
    title: c.title,
    coverImage: c.coverImage,
    collectedAmount: c.collectedAmount,
    targetAmount: c.targetAmount,
    category: c.category,
    deadline: c.deadline,
    isUrgent: c.isUrgent,
    isDemo: c.isDemo,
    creator: {
      name: c.creator.name,
    },
  }));

  return (
    <div className="px-4 py-6">
      <h1 className="text-xl font-bold text-text mb-1">{categoryRecord.name}</h1>
      <p className="text-sm text-text-secondary mb-4">
        {campaigns.length} campaign
      </p>
      <CampaignGrid
        campaigns={mappedCampaigns}
        variant="standard"
        emptyMessage="Belum ada campaign di kategori ini"
      />
    </div>
  );
}
