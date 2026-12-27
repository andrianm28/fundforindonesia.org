import { notFound } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import { and, desc, eq, inArray } from "drizzle-orm";
import { readUserEmail } from "@/lib/contact-fields";
import { db } from "@/db";
import { identityVerification, verificationChecklistItem, verificationRequest } from "@/db/schema";
import { effectiveStatus, FLAGGABLE, type ChecklistEntry } from "@/lib/campaign-lifecycle";
import { CampaignStatusBadge } from "@/components/campaign/CampaignStatusBadge";
import { CampaignStatusHistory } from "@/components/campaign/CampaignStatusHistory";
import { loadCampaignStatusHistory } from "@/lib/campaign-status-history";
import { CampaignFlagForm } from "./CampaignFlagForm";
import { CampaignModerationActions } from "./CampaignModerationActions";
import { holdsValidKindAuthorisation, holdsValidPermit, requiresKindAuthorisation } from "@/lib/collecting-entity";
import { campaignLocationLabel } from "@/lib/campaign-location";
import { isValidCoverImage } from "@/lib/cover-image";
import { KIND_LABEL } from "@/lib/campaign-kind";
import { STATUS_LABEL } from "@/lib/campaign-status-label";
import { formatRupiah } from "@/lib/utils/currency";
import { listCampaignDocuments, partnerOrganisationDocuments, type DocumentSummary } from "@/lib/documents";
import { DocumentList } from "@/components/documents/DocumentList";
import {
  findDuplicateCampaignHints,
  resolveDuplicateSimilarityThreshold,
  type DuplicateHintReason,
} from "@/lib/duplicate-hints";
import { Assignment } from "@/generated/prisma/client";
import { requireAssignmentPage } from "@/lib/require-assignment-page";

// Rendered per request: the open Verification Request and the Campaign's
// status change under the Verifier.
export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ id: string }>;
}

/**
 * The Gross and the limit a Verifikasi Tambahan was raised at, read off the
 * request's own record rather than recomputed: the Verifier judges the Campaign
 * as it stood when the review opened, and a Donation since then would move the
 * number under them. Null on a request raised before this column existed, or
 * by anything but the amount rule.
 */
function amountReviewGross(
  request: { raisedByAmount?: unknown } | null
): { cumulativeGross: number; threshold: number } | null {
  const raw = request?.raisedByAmount as { cumulativeGross?: unknown; threshold?: unknown } | null | undefined;
  if (typeof raw?.cumulativeGross !== 'number' || typeof raw?.threshold !== 'number') return null;
  return { cumulativeGross: raw.cumulativeGross, threshold: raw.threshold };
}

/** What each match is called to the Verifier, in their own words. */const HINT_REASON: Record<DuplicateHintReason, string> = {
  SAME_FUNDRAISER: "Fundraiser sama",
  SIMILAR_TITLE: "Judul mirip",
  SAME_BENEFICIARY: "Nama penerima manfaat sama",
};

/**
 * A match as the Verifier reads it. The title match carries its score, since
 * "mirip" on its own would not say how near it is; the other two are exact
 * and need no number.
 */
function hintReasonLabel(reason: DuplicateHintReason, titleSimilarity: number): string {
  return reason === "SIMILAR_TITLE"
    ? `${HINT_REASON[reason]} ${Math.round(titleSimilarity * 100)}%`
    : HINT_REASON[reason];
}

export default async function ModerasiCampaignDetailPage({ params }: PageProps) {
  await requireAssignmentPage(Assignment.VERIFIER);
  const { id } = await params;

  const found = await db.query.campaign.findFirst({
    where: (row, { eq }) => eq(row.id, id),
    with: {
      // Decrypted where it is shown (ADR 0012 stores a ciphertext).
      user: { columns: { name: true, emailCiphertext: true, emailKeyId: true } },
      partnerOrganisation: {
        columns: { id: true, name: true, fundraiserId: true },
        with: {
          fundraisingPermits: { columns: { kinds: true, validFrom: true, validTo: true } },
          kindAuthorisations: { columns: { kind: true, validFrom: true, validTo: true } },
        },
      },
    },
  });
  const campaign = found && {
    ...found,
    creator: found.user,
    collectingEntity: found.partnerOrganisation && {
      ...found.partnerOrganisation,
      permits: found.partnerOrganisation.fundraisingPermits.map((permit) => ({ ...permit, kinds: permit.kinds ?? [] })),
    },
  };

  if (!campaign) {
    notFound();
  }

  const now = new Date();
  const status = effectiveStatus(campaign, now);
  // Who collects its money (ADR 0010): the Verifier confirms it by approving.
  const entity = campaign.collectingEntity ?? null;
  const entityLabel = entity
    ? `${entity.name} (${entity.fundraiserId === campaign.creatorId ? "akun organisasi ini" : "menaungi Fundraiser perorangan"})`
    : "Belum ada";
  const permitValid = entity ? holdsValidPermit(entity, campaign.kind, now) : false;
  const kindAuthorisationNeeded = requiresKindAuthorisation(campaign.kind);
  const kindAuthorisationValid =
    entity && kindAuthorisationNeeded
      ? holdsValidKindAuthorisation({ kindAuthorisations: entity.kindAuthorisations ?? [] }, campaign.kind, now)
      : false;
  // The one open request, if any: what the Verifier decides here. The
  // decision itself is judged on the request, never on this page's view.
  // The duplicate hints come with it: the up-to-five Campaigns this one most
  // resembles, so a duplicate or a repeat fraud is caught before the Campaign
  // is published rather than after (PRD FFI-05, prd-compliance 14).
  const [[openRequest], [identity], hints, similarityThreshold, history] = await Promise.all([
    db
      .select()
      .from(verificationRequest)
      .where(and(eq(verificationRequest.campaignId, campaign.id), eq(verificationRequest.outcome, "PENDING")))
      .orderBy(desc(verificationRequest.submittedAt))
      .limit(1),
    db
      .select({ verifiedAt: identityVerification.verifiedAt })
      .from(identityVerification)
      .where(eq(identityVerification.userId, campaign.creatorId))
      .limit(1),
    findDuplicateCampaignHints(db, { campaignId: campaign.id }),
    resolveDuplicateSimilarityThreshold(db),
    loadCampaignStatusHistory(db, campaign.id),
  ]);
  // The papers behind the checklist (ticket 64): the Campaign's own, by the
  // item they evidence, and the Collecting Entity's legal documents.
  const [documents, entityDocuments] = await Promise.all([
    listCampaignDocuments(db, campaign.id),
    entity ? partnerOrganisationDocuments(db, entity.id) : Promise.resolve([] as DocumentSummary[]),
  ]);
  // A second, independent check at render, as the public page does: only an upload path or an https URL is ever shown.
  const galleryImages = (campaign.galleryImages ?? []).filter(isValidCoverImage);
  const checklist = (openRequest?.checklist as ChecklistEntry[] | undefined) ?? [];
  // A snapshot taken before ticket 64 does not say which items need a paper;
  // the item's current setting does, as the server judges it.
  const unflagged = checklist.filter((entry) => entry.requiresDocument === undefined).map((entry) => entry.id);
  const liveFlags = unflagged.length
    ? await db
        .select({ id: verificationChecklistItem.id, requiresDocument: verificationChecklistItem.requiresDocument })
        .from(verificationChecklistItem)
        .where(inArray(verificationChecklistItem.id, unflagged))
    : [];
  const liveFlag = new Map(liveFlags.map((item) => [item.id, item.requiresDocument]));
  const checklistWithFlags = checklist.map((entry) => ({
    ...entry,
    requiresDocument: entry.requiresDocument ?? liveFlag.get(entry.id) ?? false,
  }));
  const documentsByItem: Record<string, DocumentSummary[]> = {};
  for (const document of documents) {
    if (!document.checklistItemId) continue;
    (documentsByItem[document.checklistItemId] ??= []).push(document);
  }

  return (
    <div>
      <div className="mb-6">
        <Link
          href="/moderasi/campaigns"
          className="inline-flex items-center gap-1 text-sm text-[#0073E6] hover:underline"
        >
          <svg
            className="w-4 h-4"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M15 19l-7-7 7-7"
            />
          </svg>
          Kembali ke Daftar Kampanye
        </Link>
      </div>

      <div className="bg-white rounded-xl border border-border overflow-hidden">
        {/* Cover Image */}
        {campaign.coverImage && (
          <div className="w-full h-48 bg-bg-secondary relative">
            <Image
              src={campaign.coverImage}
              alt={campaign.title}
              fill
              className="object-cover"
            />
          </div>
        )}

        {/* Campaign Info */}
        <div className="p-6">
          <div className="flex items-start justify-between gap-4">
            <h1 className="text-lg font-semibold text-text">
              {campaign.title}
            </h1>
            <CampaignStatusBadge status={status} rejectionFinal={campaign.rejectionFinal} />
          </div>

          <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-4">
            <InfoItem label="Pembuat" value={campaign.creator.name} />
            <InfoItem
              label="Email Pembuat"
              value={readUserEmail(campaign.creator) ?? "Tidak tersedia"}
            />
            <InfoItem
              label="Target Donasi"
              value={`Rp ${campaign.targetAmount.toLocaleString("id-ID")}`}
            />
            <InfoItem label="Kategori" value={campaign.category} />
            <InfoItem label="Kind" value={KIND_LABEL[campaign.kind] ?? campaign.kind} />
            <div>
              <InfoItem label="Collecting Entity" value={entityLabel} />
              {entity && (
                <p className={`text-xs mt-0.5 ${permitValid ? "text-[#2E7D32]" : "text-[#C62828]"}`}>
                  {permitValid
                    ? `Memegang Fundraising Permit yang berlaku untuk Kind ${KIND_LABEL[campaign.kind]}.`
                    : `Belum memegang Fundraising Permit yang berlaku untuk Kind ${KIND_LABEL[campaign.kind]}: Campaign ini tidak dapat diloloskan.`}
                </p>
              )}
              {entity && kindAuthorisationNeeded && (
                <p className={`text-xs mt-0.5 ${kindAuthorisationValid ? "text-[#2E7D32]" : "text-[#C62828]"}`}>
                  {kindAuthorisationValid
                    ? `Memegang Kind Authorisation yang berlaku untuk Kind ${KIND_LABEL[campaign.kind]}.`
                    : `Belum memegang Kind Authorisation yang berlaku untuk Kind ${KIND_LABEL[campaign.kind]}: Campaign ini tidak dapat diloloskan.`}
                </p>
              )}
            </div>
            <InfoItem
              label="Tanggal Dibuat"
              value={new Date(campaign.createdAt).toLocaleDateString("id-ID", {
                day: "numeric",
                month: "long",
                year: "numeric",
              })}
            />
            {campaign.deadline && (
              <InfoItem
                label="Batas Waktu"
                value={new Date(campaign.deadline).toLocaleDateString("id-ID", {
                  timeZone: "Asia/Jakarta",
                  day: "numeric",
                  month: "long",
                  year: "numeric",
                })}
              />
            )}
            <InfoItem label="Lokasi" value={campaignLocationLabel(campaign) ?? "Belum diisi"} />
            <InfoItem label="Penerima Manfaat" value={campaign.beneficiaryName || "Belum diisi"} />
            <InfoItem
              label="Deskripsi Penerima Manfaat"
              value={
                campaign.beneficiaryDescription
                  ? campaign.beneficiaryCount
                    ? `${campaign.beneficiaryDescription} (${campaign.beneficiaryCount.toLocaleString("id-ID")} orang)`
                    : campaign.beneficiaryDescription
                  : campaign.beneficiaryCount
                    ? `${campaign.beneficiaryCount.toLocaleString("id-ID")} orang`
                    : "Belum diisi"
              }
            />
            <InfoItem label="Hubungan dengan Penerima Manfaat" value={campaign.beneficiaryRelationship || "Belum diisi"} />
            {openRequest?.truthStatementAcceptedAt && (
              <InfoItem
                label="Pernyataan Kebenaran Data"
                value={`Dicentang Fundraiser pada ${openRequest.truthStatementAcceptedAt.toLocaleString("id-ID", {
                  dateStyle: "long",
                  timeStyle: "short",
                  timeZone: "Asia/Jakarta",
                })} WIB`}
              />
            )}
          </div>

          {/* Gallery */}
          {galleryImages.length > 0 && (
            <div className="mt-6">
              <h2 className="text-sm font-semibold text-text mb-2">Galeri</h2>
              <ul className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {galleryImages.map((src) => (
                  <li key={src} className="relative h-28 bg-bg-secondary rounded-lg overflow-hidden">
                    <Image src={src} alt={`Galeri ${campaign.title}`} fill className="object-cover" />
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Description */}
          <div className="mt-6">
            <h2 className="text-sm font-semibold text-text mb-2">
              Deskripsi
            </h2>
            <p className="text-sm text-[#424242] whitespace-pre-line">
              {campaign.description}
            </p>
          </div>

          {/* Story */}
          <div className="mt-6">
            <h2 className="text-sm font-semibold text-text mb-2">
              Cerita Kampanye
            </h2>
            {/* Plain text, as the public page shows it: markup the
                Fundraiser typed must never run in a Verifier's session. */}
            <div className="text-sm text-[#424242] max-w-none whitespace-pre-line break-words">
              {campaign.story}
            </div>
          </div>
        </div>
      </div>

      {/* Why this request is open, when it is an amount review: the Gross
          that earned it and the limit it passed (prd-compliance 38). */}
      {openRequest?.kind === "AMOUNT_REVIEW" && (
        <div className="mt-6 bg-[#FFF3E0] border border-warning rounded-xl p-6">
          <h2 className="text-sm font-semibold text-[#E65100] mb-1">Verifikasi Tambahan</h2>
          <p className="text-xs text-[#8D6E63]">
            Campaign ini sudah mengumpulkan lebih dari ambang yang berlaku, jadi Verifier
            memeriksanya lagi. Menolaknya tidak membekukan Campaign dan tidak memblokir donasi baru;
            bila ada yang mencurigakan, pasang Flag agar Admin memutuskan Suspension.
          </p>
          {(() => {
            const gross = amountReviewGross(openRequest);
            return gross ? (
              <p className="text-sm text-[#424242] mt-2">
                Dana terkumpul saat pengajuan ini dibuka: {formatRupiah(gross.cumulativeGross)}, di atas ambang{" "}
                {formatRupiah(gross.threshold)}.
              </p>
            ) : null;
          })()}
        </div>
      )}

      {/* Duplicate hints: the Campaigns this one most resembles, and why. */}
      <div className="mt-6 bg-white rounded-xl border border-border p-6">
        <h2 className="text-sm font-semibold text-text mb-1">Campaign yang Mirip</h2>
        <p className="text-xs text-text-secondary mb-4">
          Paling banyak lima Campaign yang cocok pada salah satu dari tiga hal: Fundraiser
          yang sama, kemiripan judul di atas {Math.round(similarityThreshold * 100)}%, atau nama
          penerima manfaat yang sama persis. Centang &ldquo;Sudah dipastikan bukan duplikat Campaign
          lain&rdquo; pada checklist di bawah hanya setelah Anda sudah melihat Campaign ini.
        </p>
        {hints.length === 0 ? (
          <p className="text-sm text-text-secondary">
            Tidak ada Campaign lain yang mirip dengan Campaign ini.
          </p>
        ) : (
          <ul className="space-y-3">
            {hints.map((hint) => (
              <li key={hint.campaignId} className="border border-border rounded-lg p-3">
                <a
                  href={`/moderasi/campaigns/${hint.campaignId}`}
                  className="text-sm font-medium text-[#0073E6] hover:underline"
                >
                  {hint.title}
                </a>
                <ul className="mt-1 flex flex-wrap gap-2">
                  {hint.reasons.map((reason) => (
                    <li
                      key={reason}
                      className="text-xs rounded-full bg-[#FFF3E0] text-[#E65100] px-2 py-0.5"
                    >
                      {hintReasonLabel(reason, hint.titleSimilarity)}
                    </li>
                  ))}
                  {/* Whether the duplicate is still live is half the question. */}
                  <li className="text-xs rounded-full bg-bg-secondary text-[#616161] px-2 py-0.5">
                    {STATUS_LABEL[hint.lifecycleStatus]}
                  </li>
                </ul>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* The Fundraiser's uploaded papers and the Collecting Entity's own
          (ticket 64). Opened through the ACL route, never a public URL. */}
      <div className="mt-6 bg-white rounded-xl border border-border p-6">
        <h2 className="text-sm font-semibold text-text mb-1">Dokumen</h2>
        <p className="text-xs text-text-secondary mb-4">
          Dokumen privat yang diunggah Fundraiser. Hanya Fundraiser pemilik, Verifier yang menangani
          pengajuan ini, dan Admin yang dapat membukanya.
        </p>
        <DocumentList documents={documents} empty="Fundraiser belum mengunggah dokumen." />
        {entity && (
          <div className="mt-4">
            <h3 className="text-xs font-semibold text-text mb-2">Dokumen Lembaga Mitra {entity.name}</h3>
            <DocumentList documents={entityDocuments} empty="Belum ada dokumen Lembaga Mitra yang dicatat." />
          </div>
        )}
      </div>

      {/* Moderation Actions */}
      <div className="mt-6">
        <CampaignModerationActions
          campaignId={campaign.id}
          request={
            openRequest && {
              id: openRequest.id,
              isFirst: openRequest.isFirst,
              checklist: checklistWithFlags,
            }
          }
          documentsByItem={documentsByItem}
          identityVerifiedAt={identity?.verifiedAt ?? null}
          collectingEntityName={entity?.name ?? null}
        />
      </div>

      <div className="mt-6">
        <CampaignStatusHistory entries={history} />
      </div>

      {/* A Flag is raised where an Admin could suspend (ADR 0015); the
          lifecycle module's own list decides, and refuses again on submit. */}
      {FLAGGABLE.includes(status) && (
        <div className="mt-6">
          <CampaignFlagForm campaignSlug={campaign.slug} />
        </div>
      )}
    </div>
  );
}

function InfoItem({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-xs text-text-secondary">{label}</p>
      <p className="text-sm font-medium text-text mt-0.5">{value}</p>
    </div>
  );
}
