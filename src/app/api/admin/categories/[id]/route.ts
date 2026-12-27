import { NextRequest, NextResponse } from 'next/server';
import { Assignment } from '@/generated/prisma/client';
import { withHiddenAssignmentCheck } from '@/lib/withAssignmentCheck';
import { count, eq } from 'drizzle-orm';
import { db } from '@/db';
import { isUniqueViolation } from '@/db/errors';
import { campaign, category as categoryTable } from '@/db/schema';
import { parseCategoryChange } from '@/lib/categories';

type Context = { params: Promise<{ id: string }> };

/**
 * One Category. ADMIN only; anyone else gets 404 (ticket 90).
 *
 *   PATCH { name?, icon?, order? } -> 200 { category }. The slug cannot be
 *         changed (Campaigns, fee and Escrow Hold overrides refer to it), so a
 *         rename changes only the label. 409 if the name is taken.
 *   DELETE -> 204. 409 while any Campaign names this Category's slug.
 */
export const PATCH = withHiddenAssignmentCheck(Assignment.ADMIN, async (req: NextRequest, context?: Context) => {
  const { id } = await context!.params;
  const parsed = parseCategoryChange(await req.json().catch(() => undefined));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  const [category] = await db.select().from(categoryTable).where(eq(categoryTable.id, id));
  if (!category) return NextResponse.json({ error: 'Kategori tidak ditemukan.' }, { status: 404 });

  if (parsed.value.name !== undefined && parsed.value.name !== category.name) {
    const [clash] = await db
      .select({ id: categoryTable.id })
      .from(categoryTable)
      .where(eq(categoryTable.name, parsed.value.name));
    if (clash) return NextResponse.json({ error: 'Nama kategori sudah dipakai.' }, { status: 409 });
  }

  try {
    const [updated] = await db.update(categoryTable).set(parsed.value).where(eq(categoryTable.id, id)).returning();
    if (!updated) throw new Error('No Category to update.');
    return NextResponse.json({ category: updated });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return NextResponse.json({ error: 'Nama kategori sudah dipakai.' }, { status: 409 });
    }
    throw error;
  }
});

export const DELETE = withHiddenAssignmentCheck(Assignment.ADMIN, async (_req: NextRequest, context?: Context) => {
  const { id } = await context!.params;
  const [category] = await db.select().from(categoryTable).where(eq(categoryTable.id, id));
  if (!category) return NextResponse.json({ error: 'Kategori tidak ditemukan.' }, { status: 404 });

  const [usage] = await db.select({ total: count() }).from(campaign).where(eq(campaign.category, category.slug));
  const inUse = Number(usage!.total);
  if (inUse > 0) {
    return NextResponse.json(
      { error: `Kategori masih dipakai ${inUse} Campaign, jadi tidak bisa dihapus.` },
      { status: 409 }
    );
  }

  const deleted = await db.delete(categoryTable).where(eq(categoryTable.id, id)).returning({ id: categoryTable.id });
  if (deleted.length === 0) throw new Error('No Category to delete.');
  return new NextResponse(null, { status: 204 });
});
