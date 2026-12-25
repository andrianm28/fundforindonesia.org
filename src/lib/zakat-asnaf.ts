/**
 * The eight asnaf a zakat distribution names. Apart from
 * src/lib/zakat-distributions.ts because the Admin's form is a client component:
 * importing that module would put the database schema in the browser bundle
 * (src/__tests__/properties/client-bundle-no-database.test.ts).
 */
export const ZAKAT_ASNAF = [
  "FAKIR",
  "MISKIN",
  "AMIL",
  "MUALAF",
  "RIQAB",
  "GHARIM",
  "FISABILILLAH",
  "IBNU_SABIL",
] as const;
export type ZakatAsnafValue = (typeof ZAKAT_ASNAF)[number];

export const ZAKAT_ASNAF_LABEL: Record<ZakatAsnafValue, string> = {
  FAKIR: "Fakir",
  MISKIN: "Miskin",
  AMIL: "Amil",
  MUALAF: "Mualaf",
  RIQAB: "Riqab",
  GHARIM: "Gharim",
  FISABILILLAH: "Fi sabilillah",
  IBNU_SABIL: "Ibnu sabil",
};
