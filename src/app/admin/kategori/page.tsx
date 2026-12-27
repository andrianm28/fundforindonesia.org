import { asc, count } from 'drizzle-orm';
import { db } from '@/db';
import { campaign, category } from '@/db/schema';
import { AdminCategoryManager } from '@/components/admin/AdminCategoryManager';
import { Assignment } from '@/generated/prisma/client';
import { requireAssignmentPage } from '@/lib/require-assignment-page';

export const dynamic = 'force-dynamic';

/**
 * Kategori: the Category list a Campaign is filed under (PRD: "Category
 * Campaign dikelola Admin dari panel"). An Admin lists, adds and renames
 * Categories here, through /api/admin/categories. The create form and the
 * public Category pages read this same table. A Category that a Campaign
 * still uses cannot be deleted.
 */
export default async function AdminKategoriPage() {
  await requireAssignmentPage(Assignment.ADMIN);
  const [rows, counts] = await Promise.all([
    db.select().from(category).orderBy(asc(category.order), asc(category.name)),
    db.select({ category: campaign.category, total: count() }).from(campaign).groupBy(campaign.category),
  ]);
  const used = new Map(counts.map((c) => [c.category, Number(c.total)]));
  const categories = rows.map((c) => ({
    id: c.id,
    name: c.name,
    slug: c.slug,
    icon: c.icon,
    order: c.order,
    campaignCount: used.get(c.slug) ?? 0,
  }));

  return (
    <div>
      <div className="mb-8">
        <h1 className="text-2xl font-bold text-gray-900">Kategori</h1>
        <p className="mt-1 text-gray-600">
          Daftar kategori yang bisa dipilih Fundraiser saat membuat Campaign. Slug tidak bisa diubah setelah dibuat.
        </p>
      </div>
      <AdminCategoryManager categories={categories} />
    </div>
  );
}
