import { PartnerOrganisationRegister } from "./PartnerOrganisationRegister";
import { Assignment } from "@/generated/prisma/client";
import { requireAssignmentPage } from "@/lib/require-assignment-page";

/** The Verifier's Partner Organisation and Fundraising Permit register (prd-compliance 10). */
export default async function ModerasiPartnerOrganisationsPage() {
  await requireAssignmentPage(Assignment.VERIFIER);
  return <PartnerOrganisationRegister />;
}
