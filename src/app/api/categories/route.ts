import { NextResponse } from 'next/server';
import { asc } from 'drizzle-orm';
import { db } from '@/db';
import { category } from '@/db/schema';

export async function GET() {
  const categories = await db
    .select({
      id: category.id,
      name: category.name,
      slug: category.slug,
      icon: category.icon,
      order: category.order,
    })
    .from(category)
    .orderBy(asc(category.order));

  const response = NextResponse.json({ categories });
  response.headers.set('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
  return response;
}
