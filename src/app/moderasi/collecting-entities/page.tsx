import { AssignCollectingEntityScreen } from "@/components/collecting-entity/AssignCollectingEntityScreen";
import { Assignment } from "@/generated/prisma/client";
import { requireAssignmentPage } from "@/lib/require-assignment-page";

// Rendered per request: the list changes as Collecting Entities are assigned.
export const dynamic = "force-dynamic";

/** Active Campaigns without a Collecting Entity, and where one is assigned (prd-compliance 10). */
export default async function CollectingEntitiesPage() {
  await requireAssignmentPage(Assignment.VERIFIER);
  return <AssignCollectingEntityScreen />;
}
