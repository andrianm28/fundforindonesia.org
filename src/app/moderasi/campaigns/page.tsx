import Link from "next/link";
import { asc, eq } from "drizzle-orm";
import { db } from "@/db";
import { campaign as campaignTable, user, verificationRequest } from "@/db/schema";
import { Assignment, VerificationOutcome } from "@/generated/prisma/client";
import { requireAssignmentPage } from "@/lib/require-assignment-page";

export default async function ModerasiCampaignsPage() {
  await requireAssignmentPage(Assignment.VERIFIER);
  // The queue is the open Verification Requests (CONTEXT.md, Verification
  // Request), oldest submission first.
  const requests = await db
    .select({
      id: verificationRequest.id,
      submittedAt: verificationRequest.submittedAt,
      isFirst: verificationRequest.isFirst,
      campaign: {
        id: campaignTable.id,
        title: campaignTable.title,
        targetAmount: campaignTable.targetAmount,
      },
      creatorName: user.name,
    })
    .from(verificationRequest)
    .innerJoin(campaignTable, eq(campaignTable.id, verificationRequest.campaignId))
    .innerJoin(user, eq(user.id, campaignTable.creatorId))
    .where(eq(verificationRequest.outcome, VerificationOutcome.PENDING))
    .orderBy(asc(verificationRequest.submittedAt));

  return (
    <div>
      <h1 className="text-xl font-semibold text-text">
        Kampanye Menunggu Review
      </h1>
      <p className="text-sm text-text-secondary mt-1">
        Tinjau dan moderasi kampanye yang diajukan
      </p>

      <div className="mt-6">
        {requests.length === 0 ? (
          <div className="bg-white rounded-xl border border-border p-8 text-center">
            <svg
              className="w-12 h-12 mx-auto text-[#BDBDBD]"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"
              />
            </svg>
            <p className="text-text-secondary mt-3">
              Tidak ada kampanye yang menunggu review
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {requests.map(({ id, campaign, creatorName, submittedAt, isFirst }) => (
              <Link
                key={id}
                href={`/moderasi/campaigns/${campaign.id}`}
                className="block bg-white rounded-xl border border-border p-4 hover:border-[#0073E6] hover:shadow-xs transition-all"
              >
                <div className="flex items-start justify-between gap-4">
                  <div className="flex-1 min-w-0">
                    <h3 className="text-sm font-semibold text-text truncate">
                      {campaign.title}
                    </h3>
                    <p className="text-xs text-text-secondary mt-1">
                      Dibuat oleh:{" "}
                      <span className="font-medium text-[#424242]">
                        {creatorName}
                      </span>
                    </p>
                    <div className="flex items-center gap-4 mt-2">
                      <span className="text-xs text-text-secondary">
                        Target: Rp{" "}
                        {campaign.targetAmount.toLocaleString("id-ID")}
                      </span>
                      <span className="text-xs text-text-secondary">
                        Diajukan{" "}
                        {new Date(submittedAt).toLocaleDateString(
                          "id-ID",
                          {
                            day: "numeric",
                            month: "short",
                            year: "numeric",
                          }
                        )}
                      </span>
                    </div>
                  </div>
                  <div className="flex flex-col items-end gap-1">
                    <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-[#FFF3E0] text-[#E65100]">
                      Menunggu
                    </span>
                    {!isFirst && (
                      <span className="text-[10px] text-text-secondary">Pengajuan ulang</span>
                    )}
                  </div>
                </div>
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
