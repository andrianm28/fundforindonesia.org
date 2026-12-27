import { MetadataRoute } from 'next';
import { desc } from 'drizzle-orm';
import { db } from '@/db';
import { campaign, category, partnerOrganisation } from '@/db/schema';
import { sitemapCampaignWhere } from '@/lib/subject-guard';
import { publicUrl } from '@/lib/public-url';
import { resolveOperationsOrDefaults } from '@/lib/operations';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  // Static pages
  const staticPages: MetadataRoute.Sitemap = [
    {
      url: publicUrl(),
      lastModified: new Date(),
      changeFrequency: 'daily',
      priority: 1.0,
    },
    {
      url: publicUrl('/explore/all'),
      lastModified: new Date(),
      changeFrequency: 'daily',
      priority: 0.8,
    },
    {
      url: publicUrl('/program'),
      lastModified: new Date(),
      changeFrequency: 'monthly',
      priority: 0.6,
    },
    {
      url: publicUrl('/kolaborasi-csr'),
      lastModified: new Date(),
      changeFrequency: 'monthly',
      priority: 0.6,
    },
    {
      url: publicUrl('/wakaf'),
      lastModified: new Date(),
      changeFrequency: 'monthly',
      priority: 0.6,
    },
    {
      url: publicUrl('/hibah'),
      lastModified: new Date(),
      changeFrequency: 'monthly',
      priority: 0.6,
    },
    {
      url: publicUrl('/stories'),
      lastModified: new Date(),
      changeFrequency: 'weekly',
      priority: 0.5,
    },
    {
      url: publicUrl('/mitra'),
      lastModified: new Date(),
      changeFrequency: 'monthly',
      priority: 0.5,
    },
    {
      url: publicUrl('/login'),
      changeFrequency: 'monthly',
      priority: 0.3,
    },
    {
      url: publicUrl('/register'),
      changeFrequency: 'monthly',
      priority: 0.3,
    },
  ];

  // The zakat module (ADR 0028): its page is listed, and its Campaigns are
  // kept, only while an Admin has switched it on. Off is the default.
  const zakatOn = (await resolveOperationsOrDefaults(db)).zakat.enabled;
  if (zakatOn) {
    staticPages.push({
      url: publicUrl('/zakat'),
      lastModified: new Date(),
      changeFrequency: 'monthly',
      priority: 0.6,
    });
  }

  // Category pages
  const categories = await db.select({ slug: category.slug }).from(category);

  const categoryPages: MetadataRoute.Sitemap = categories.map((cat) => ({
    url: publicUrl(`/explore/${cat.slug}`),
    lastModified: new Date(),
    changeFrequency: 'daily' as const,
    priority: 0.7,
  }));

  // Campaign pages: Active ones, and ended (Expired, Completed) ones whose
  // transparency pages stay findable (CONTEXT.md, Campaign Status).
  const campaigns = await db
    .select({ slug: campaign.slug, updatedAt: campaign.updatedAt, kind: campaign.kind })
    .from(campaign)
    .where(sitemapCampaignWhere())
    .orderBy(desc(campaign.updatedAt));

  const campaignPages: MetadataRoute.Sitemap = campaigns
    .filter((row) => zakatOn || row.kind !== 'ZAKAT')
    .map((row) => ({
      url: publicUrl(`/campaign/${row.slug}`),
      lastModified: row.updatedAt,
      changeFrequency: 'daily' as const,
      priority: 0.9,
    }));

  // Partner Organisation profiles (PKS Pasal 12(5)): never deleted, public
  // fields only, so every one is listed.
  const organisations = await db.select({ id: partnerOrganisation.id }).from(partnerOrganisation);

  const organisationPages: MetadataRoute.Sitemap = organisations.map((organisation) => ({
    url: publicUrl(`/lembaga/${organisation.id}`),
    changeFrequency: 'weekly' as const,
    priority: 0.5,
  }));

  return [...staticPages, ...categoryPages, ...campaignPages, ...organisationPages];
}
