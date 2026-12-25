# 01: Lepas lagi default merchantEntity di LedgerEntry dan WebhookEvent

**Blocked by:** deploy produksi pertama yang memuat migrasi `20261225100000_merchant_entity_rollback_default`, ditambah satu rilis sesudahnya

**Status:** needs-info

**What to build:** Default `YAYASAN` dipasang kembali supaya rilis sebelum ADR 0027 tetap bisa mencatat uang setelah rollback. Setelah target rollback terdekat sudah mengenal kolom itu, default tidak lagi berguna dan hanya menutupi baris yang lupa menyebut merchant. Buat migrasi yang melepasnya, dan samakan `prisma/schema.prisma` serta `src/db/schema.ts`.

- [ ] Owner memastikan `state/previous` di host bukan lagi rilis tanpa kolom `merchantEntity`
- [ ] Migrasi `DROP DEFAULT` untuk kedua tabel, skema Prisma dan Drizzle disamakan
- [ ] `src/__tests__/previous-release-on-new-schema.test.ts` dihapus atau diganti rilis pembanding yang baru
- [ ] Catatan amandemen di ADR 0027 diperbarui

## Comments

- 2026-12-25: dibuat bersama migrasi default sementara.
