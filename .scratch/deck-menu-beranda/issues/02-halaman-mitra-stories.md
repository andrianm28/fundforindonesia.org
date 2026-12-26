# 02: Halaman Mitra dan Stories

**Latar:** Menu pendukung PRD pasal 3 memuat Stories dan Mitra; keduanya belum ada (catatan tiket 01). Keputusan owner 2026-12-26: bangun keduanya sekarang.

**Blocked by:** 01

**Status:** done

- [x] `/stories` menampilkan Campaign Update dari semua Campaign publik, terbaru dulu, 12 per halaman, dengan tautan ke Campaign-nya
- [x] Stories tidak pernah menampilkan kabar Demo Campaign, juga saat katalog menampilkannya, atau kabar Campaign yang tidak publik (ditangguhkan, dibatalkan, belum lolos)
- [x] `/mitra` menampilkan Partner Organisation yang punya Fundraising Permit berlaku, dengan tautan ke profil `/lembaga/<id>`
- [x] Mitra hanya membaca id dan nama lembaga; tidak ada kontak, dokumen, atau nomor telepon
- [x] Keduanya punya keadaan kosong yang jujur, dan Mitra menawarkan kontak ke tim
- [x] Tautan di footer dan entri di sitemap
- [x] Tanpa perubahan skema dan tanpa menyentuh jalur uang

## Comments

2026-12-26 (builder): Perusahaan CSR tidak ditampilkan di Mitra. Platform belum mencatat persetujuan perusahaan untuk dicantumkan namanya.
