import type { Metadata } from 'next';
import Link from 'next/link';
import { db } from '@/db';
import { publicUrl } from '@/lib/public-url';
import { listStories } from '@/lib/stories';
import { formatWibDate } from '@/lib/volunteer/batch-dates';

/**
 * Stories (PRD section 3, support menu): the Campaign Updates Fundraisers
 * wrote, from every public Campaign. Title and content are their own plain
 * text, so they render as text, never as markup.
 *
 * Rendered per request, like the Impact page: the Docker build has no database.
 */
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Stories - Fund for Indonesia',
  description: 'Kabar perkembangan dari Campaign di Fund for Indonesia, ditulis langsung oleh penggalang dananya.',
  alternates: { canonical: publicUrl('/stories') },
};

interface StoriesPageProps {
  searchParams: Promise<{ page?: string | string[] }>;
}

/** Anything but a plain positive number is the first page. */
function pageNumber(value: string | string[] | undefined): number {
  return typeof value === 'string' && /^[1-9]\d{0,5}$/.test(value) ? Number(value) : 1;
}

const pageHref = (page: number) => (page === 1 ? '/stories' : `/stories?page=${page}`);

export default async function StoriesPage({ searchParams }: StoriesPageProps) {
  const page = pageNumber((await searchParams).page);
  const { stories, totalPages } = await listStories(db, { page, now: new Date() });

  return (
    <article>
      <h1 className="text-2xl font-bold text-text mb-2">Stories</h1>
      <p className="text-text-secondary leading-relaxed mb-8">
        Kabar perkembangan dari setiap Campaign, ditulis langsung oleh penggalang dananya.
      </p>

      {stories.length === 0 ? (
        <p className="text-text-secondary">
          Belum ada kabar untuk ditampilkan di sini.{' '}
          <Link href="/explore/all" className="font-semibold text-primary hover:underline">
            Lihat Campaign
          </Link>
        </p>
      ) : (
        <ul className="space-y-8">
          {stories.map((story) => (
            <li key={story.id} className="rounded-lg border border-border bg-white overflow-hidden">
              {story.images.length > 0 && (
                // Fundraiser-supplied URL, so a plain <img>, as in the Campaign's own update tab.
                <img src={story.images[0]} alt={`Foto kabar: ${story.title}`} loading="lazy" className="w-full max-h-96 object-cover" />
              )}
              <div className="p-5">
                <h2 className="text-lg font-semibold text-text break-words">{story.title}</h2>
                <p className="mt-1 text-sm text-text-secondary break-words">
                  <time dateTime={story.createdAt.toISOString()}>{formatWibDate(story.createdAt)}</time>
                  {' · '}
                  <Link href={`/campaign/${story.campaign.slug}`} className="text-primary hover:underline">
                    {story.campaign.title}
                  </Link>
                </p>
                <p className="mt-3 text-text leading-relaxed whitespace-pre-line break-words">{story.content}</p>
              </div>
            </li>
          ))}
        </ul>
      )}

      {totalPages > 1 && (
        <nav aria-label="Halaman stories" className="mt-8 flex justify-between text-sm font-semibold">
          {page > 1 ? (
            <Link href={pageHref(Math.min(page - 1, totalPages))} className="text-primary hover:underline">
              Lebih baru
            </Link>
          ) : (
            <span />
          )}
          {page < totalPages && (
            <Link href={pageHref(page + 1)} className="text-primary hover:underline">
              Lebih lama
            </Link>
          )}
        </nav>
      )}
    </article>
  );
}
