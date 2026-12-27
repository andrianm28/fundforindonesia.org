import type { Metadata } from 'next';
import Link from 'next/link';
import { db } from '@/db';
import { conversationLink } from '@/lib/contact-links';
import { listPartners } from '@/lib/partners';
import { publicUrl } from '@/lib/public-url';
import { resolveSiteSettingsOrDefaults } from '@/lib/site-settings';

/**
 * Mitra (PRD section 3, support menu): the Partner Organisations that hold a
 * valid Fundraising Permit, each linked to its public profile. "Mitra" is the
 * visitor's word; the domain term stays Partner Organisation (CONTEXT.md).
 *
 * Companies are not named: the platform records no consent to publish them.
 *
 * Rendered per request, like the Impact page: the Docker build has no database.
 */
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Mitra - Fund for Indonesia',
  description: 'Lembaga yang menjalankan program dan menghimpun dana di Fund for Indonesia dengan izin yang berlaku.',
  alternates: { canonical: publicUrl('/mitra') },
};

export default async function MitraPage() {
  const [partners, { contact }] = await Promise.all([listPartners(db, new Date()), resolveSiteSettingsOrDefaults(db)]);

  return (
    <article>
      <h1 className="text-2xl font-bold text-text mb-2">Mitra</h1>
      <p className="text-text-secondary leading-relaxed mb-8">
        Lembaga yang menjalankan program dan menghimpun dana di Fund for Indonesia. Dokumen legalnya kami periksa
        sebelum terdaftar, dan izin penghimpunannya bisa Anda lihat di profil masing-masing.
      </p>

      {partners.length === 0 ? (
        <p className="text-text-secondary">Belum ada mitra dengan izin penghimpunan yang berlaku untuk ditampilkan.</p>
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2">
          {partners.map((partner) => (
            <li key={partner.id}>
              <Link
                href={`/lembaga/${partner.id}`}
                className="block h-full rounded-lg border border-border bg-white p-5 hover:border-primary"
              >
                <span className="block text-lg font-semibold text-text break-words">{partner.name}</span>
                <span className="mt-1 block text-sm text-primary">Lihat izin dan Campaign</span>
              </Link>
            </li>
          ))}
        </ul>
      )}

      <section aria-labelledby="jadi-mitra" className="mt-12 rounded-lg bg-bg-secondary p-6">
        <h2 id="jadi-mitra" className="text-lg font-semibold text-text mb-2">
          Ingin menjadi mitra?
        </h2>
        <p className="text-text-secondary leading-relaxed mb-4">
          Yayasan dan lembaga sosial bisa menghubungi tim kami untuk mendaftar. Untuk perusahaan, lihat halaman{' '}
          <Link href="/kolaborasi-csr" className="font-semibold text-primary hover:underline">
            Kolaborasi CSR
          </Link>
          .
        </p>
        <a
          href={conversationLink(
            contact,
            'Kemitraan lembaga',
            'Halo tim Fund for Indonesia, lembaga kami ingin menjadi mitra.',
          )}
          className="inline-block rounded-md bg-primary px-5 py-2.5 text-sm font-semibold text-white"
        >
          Ajukan kemitraan
        </a>
      </section>
    </article>
  );
}
