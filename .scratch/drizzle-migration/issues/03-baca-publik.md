# 03: Baca publik

**Blocked by:** 01

**Status:** ready-for-agent (bagian A di PR #367, bagian B di PR penerusnya)

Dipecah dua supaya tiap PR bisa ditinjau utuh:

**A. Daftar dan pengaturan**

- [x] Aturan daftar publik (`listableCampaignWhere`, `catalogueDemoWhere`, `sitemapCampaignWhere`) menjadi kondisi Drizzle; tidak ada versi Prisma yang tersisa.
- [x] Beranda, `/explore/[category]`, sitemap, `GET /api/campaigns`, `GET /api/prayers`, `GET /api/categories`, `/lembaga/[id]`, Pengaturan Laman Publik, dan layar penetapan Collecting Entity (memakai aturan yang sama) pindah ke `db`.
- [x] Bentuk data ke komponen dan JSON tidak berubah (null vs undefined, `Date`; kolom daftar yang NULL tetap dibaca `[]`).
- [x] Tes penjaga (`public-listings-effective-status`, `prayer-public-readers`) mengenali pola Drizzle.
- [ ] Koordinasi dengan PR #347 (sitemap per request) bila belum merge: konflik di `src/app/sitemap.ts` hanya baris impor.

**B. Detail**

- [x] Halaman dan `GET` detail Campaign, layout donasi, halaman zakat, halaman dan `GET` program.
- [x] Gambar OG berupa berkas statis (`src/app/opengraph-image.png`), jadi tidak ada yang dipindahkan.
- [ ] `src/lib/home/home-page-data.ts` (cache beranda 30 detik) hanya bila sudah di main; sampai 2026-12-25 belum ada.
- [ ] Waspadai konflik di `src/proxy.ts`.

Pembacaan uang di halaman yang sama (Platform Fee, Escrow Hold, Program Balance) tetap lewat Prisma sampai tiket 06 dan 07.

`resolveOperations`, `withCountedCollectedAmount`, dan `publicPrayerWhere` sementara menerima atau menyediakan dua bentuk (`src/db/reader.ts`), karena kode uang dan Admin masih memanggilnya lewat Prisma. Cabang Prisma dihapus di tiket 05 sampai 07.
