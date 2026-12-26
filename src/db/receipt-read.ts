import { eq } from "drizzle-orm";
import type { DrizzleReader } from "./reader";
import { receipt } from "./schema";

/**
 * The Receipt a token opens, with what its print page, PDF and resend show of
 * the one Donation it belongs to; null for a token that opens none. The token
 * is the only gate, so it is the only condition.
 */
export async function receiptByToken(db: DrizzleReader, token: string) {
  const row = await db.query.receipt.findFirst({
    where: eq(receipt.token, token),
    columns: { id: true, token: true, sentAt: true, lastSentAt: true, resendCount: true, createdAt: true },
    with: {
      donation: {
        columns: {
          id: true,
          amount: true,
          donorId: true,
          guestName: true,
          guestEmailCiphertext: true,
          guestEmailKeyId: true,
          anonymisedAt: true,
        },
        with: {
          campaign: {
            columns: { title: true, kind: true },
            with: { partnerOrganisation: { columns: { name: true } } },
          },
          user: { columns: { id: true, name: true, emailCiphertext: true, emailKeyId: true } },
          // Only the beta stamp is read: a Receipt for a beta Payment says so
          // whatever the marker is now (receiptNeedsBetaNotice).
          payments: { columns: { sandbox: true } },
        },
      },
    },
  });
  if (!row) return null;
  const { donation, ...columns } = row;
  const { user, campaign, ...rest } = donation;
  const { partnerOrganisation, ...campaignColumns } = campaign;
  return {
    ...columns,
    donation: { ...rest, donor: user, campaign: { ...campaignColumns, collectingEntity: partnerOrganisation } },
  };
}
