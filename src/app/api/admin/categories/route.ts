import { NextRequest, NextResponse } from 'next/server';
import { Assignment } from '@/generated/prisma/client';
import { withHiddenAssignmentCheck } from '@/lib/withAssignmentCheck';
import { asc, count, eq, or } from 'drizzle-orm';
import { db } from '@/db';
import { isUniqueViolation } from '@/db/errors';
import { campaign, category as categoryTable } from '@/db/schema';
import { parseNewCategory } from '@/lib/categories';

/**
 * The Admin's Category list (PRD: "Category Campaign dikelola Admin dari
 * panel"). ADMIN only, and anyone else gets the 404 of a route that does not
 * exist (ticket 90).
 *
 *   GET   -> { categories: [{ id, name, slug, icon, order, campaignCount }] }
 *   POST  { name, slug, icon, order? } -> 201 { category }; 409 on a taken
 *         slug or name. The slug is a-z, 0-9 and hyphens, and fixed once made.
 *
 * `campaignCount` is how many Campaigns name the slug: it says which
 * Categories cannot be deleted (see [id]/route.ts).
 */
export const GET = withHiddenAssignmentCheck(Assignment.ADMIN, async () => {
  const [rows, counts] = await Promise.all([
    db.select().from(categoryTable).orderBy(asc(categoryTable.order), asc(categoryTable.name)),
    db.select({ category: campaign.category, total: count() }).from(campaign).groupBy(campaign.category),
  ]);
  const used = new Map(counts.map((c) => [c.category, Number(c.total)]));
  return NextResponse.json({
    categories: rows.map((c) => ({ ...c, campaignCount: used.get(c.slug) ?? 0 })),
  });
});

export const POST = withHiddenAssignmentCheck(Assignment.ADMIN, async (req: NextRequest) => {
  const parsed = parseNewCategory(await req.json().catch(() => undefined));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  const [taken] = await db
    .select({ slug: categoryTable.slug })
    .from(categoryTable)
    .where(or(eq(categoryTable.slug, parsed.value.slug), eq(categoryTable.name, parsed.value.name)))
    .limit(1);
  if (taken) {
    return NextResponse.json(
      { error: taken.slug === parsed.value.slug ? 'Slug sudah dipakai kategori lain.' : 'Nama kategori sudah dipakai.' },
      { status: 409 }
    );
  }

  try {
    const [category] = await db.insert(categoryTable).values(parsed.value).returning();
    return NextResponse.json({ category }, { status: 201 });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return NextResponse.json({ error: 'Slug atau nama kategori sudah dipakai.' }, { status: 409 });
    }
    throw error;
  }
});
