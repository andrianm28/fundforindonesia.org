import type * as schema from "./schema";

/** Row types of the few tables a module outside src/db names as a whole. */
export type CampaignAuditMarker = typeof schema.campaignAuditMarker.$inferSelect;
export type DonationReviewMarker = typeof schema.donationReviewMarker.$inferSelect;
export type Payout = typeof schema.payout.$inferSelect;
/** The two list columns are nullable in Postgres; a Program reads an absent list as empty. */
export type Program = Omit<typeof schema.program.$inferSelect, "kpis" | "documentation"> & {
  kpis: string[];
  documentation: string[];
};
export type Refund = typeof schema.refund.$inferSelect;
export type Registration = typeof schema.registration.$inferSelect;
export type VolunteerBatch = typeof schema.volunteerBatch.$inferSelect;
export type VolunteerTrip = typeof schema.volunteerTrip.$inferSelect;

/** What a jsonb column can hold. */
export type JsonValue = string | number | boolean | null | { [key: string]: JsonValue | undefined } | JsonValue[];
