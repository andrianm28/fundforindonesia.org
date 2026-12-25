import { asc, desc } from "drizzle-orm";
import { NextResponse } from "next/server";
import { readUserEmail, SELECT_USER_EMAIL } from "@/lib/contact-fields";
import { db } from "@/db";
import { document, fundraisingPermit, kindAuthorisation, partnerOrganisation } from "@/db/schema";
import { partnerOrganisationRoute } from "@/lib/partner-organisation-route";
import { registerPartnerOrganisation, toRegisterView } from "@/lib/partner-organisations";

/**
 * Every Partner Organisation with its linked account, permits, Kind
 * Authorisations and legal documents, by name: what the Verifier's register
 * shows.
 */
export const GET = partnerOrganisationRoute(
  async () => {
    const organisations = await db.query.partnerOrganisation.findMany({
      orderBy: asc(partnerOrganisation.name),
      with: {
        user_fundraiserId: { columns: { name: true, ...SELECT_USER_EMAIL } },
        fundraisingPermits: { orderBy: desc(fundraisingPermit.validTo) },
        kindAuthorisations: { orderBy: desc(kindAuthorisation.validTo) },
        // Never the storage path: a document is opened through its ACL route.
        documents: {
          orderBy: asc(document.uploadedAt),
          columns: { id: true, label: true, contentType: true, sizeBytes: true, uploadedAt: true },
        },
      },
    });
    // Decrypted on the way out, so the register shows the Verifier the address
    // they registered the organisation with (ADR 0012; the ciphertext is what is
    // stored, not what is shown).
    return NextResponse.json({
      organisations: organisations.map(({ user_fundraiserId: fundraiser, fundraisingPermits, ...organisation }) => ({
        ...toRegisterView(organisation),
        // A nullable column: a permit that names no Kind covers none.
        permits: fundraisingPermits.map((permit) => ({ ...permit, kinds: permit.kinds ?? [] })),
        fundraiser: { name: fundraiser.name, email: readUserEmail(fundraiser) },
      })),
    });
  },
  { readsBody: false }
);

/**
 * A Verifier registers a Partner Organisation after checking its legal
 * documents: `{ name, fundraiserEmail, acceptsIndividualCampaigns, address,
 * responsiblePersonName, responsiblePersonTitle, responsiblePersonPhone }`.
 */
export const POST = partnerOrganisationRoute(async ({ actorId, body }) => {
  const organisation = await registerPartnerOrganisation(db, {
    actorId,
    name: body.name,
    fundraiserEmail: body.fundraiserEmail,
    acceptsIndividualCampaigns: body.acceptsIndividualCampaigns,
    address: body.address,
    responsiblePersonName: body.responsiblePersonName,
    responsiblePersonTitle: body.responsiblePersonTitle,
    responsiblePersonPhone: body.responsiblePersonPhone,
  });
  return NextResponse.json({ organisation: toRegisterView(organisation) }, { status: 201 });
});
