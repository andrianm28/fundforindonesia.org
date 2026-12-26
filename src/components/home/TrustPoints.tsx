import Link from 'next/link';

/**
 * The homepage's trust elements (PRD section 1): each says what the platform
 * actually does, not a claim about a Campaign's truth.
 */
const POINTS = [
  { title: 'Program terverifikasi', detail: 'Setiap Campaign ditinjau Verifier sebelum terbit.' },
  { title: 'Pelaporan transparan', detail: 'Pencairan dana dan laporan pemakaiannya tampil di halaman Campaign.' },
  { title: 'Dampak terukur', detail: 'Laporan pemakaian dana memuat rincian biaya dan penerima manfaat.' },
];

export function TrustPoints() {
  return (
    <section aria-label="Alasan percaya" className="px-4 py-4">
      <ul className="grid gap-3 sm:grid-cols-3">
        {POINTS.map((point) => (
          <li key={point.title} className="rounded-lg border border-border bg-white p-4">
            <p className="text-sm font-semibold text-text">{point.title}</p>
            <p className="mt-1 text-xs text-text-secondary leading-relaxed">{point.detail}</p>
          </li>
        ))}
      </ul>
      <Link href="/impact" className="mt-3 inline-block text-sm font-medium text-primary hover:underline">
        Lihat Impact &amp; Transparansi
      </Link>
    </section>
  );
}
