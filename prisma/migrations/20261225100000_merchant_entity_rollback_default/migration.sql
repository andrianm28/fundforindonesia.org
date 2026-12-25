-- Keep the previous release able to write money rows on this schema.
--
-- 20261110090000_merchant_entity_ledger added merchantEntity as NOT NULL and
-- dropped the default, so that a posting that forgets its entity fails. The
-- release before it does not know the column: between `migrate deploy` and the
-- app swap, and after an automatic rollback (ops/deploy.sh), every LedgerEntry
-- and WebhookEvent it inserts would be refused, and a paid donation would be
-- booked nowhere while the site reports healthy.
--
-- The default is YAYASAN because that release has only that merchant. The
-- current code does not rely on it: postTransaction refuses a posting that
-- names no entity, and the webhook handler takes it from the endpoint.
--
-- Metadata only: no row is rewritten, the append-only trigger is untouched, and
-- the ACCESS EXCLUSIVE lock lasts an instant. To be dropped again once no
-- release without the column can be a rollback target
-- (.scratch/review-2026-12-25/issues/01-lepas-default-merchant-entity.md).

-- AlterTable
ALTER TABLE "LedgerEntry" ALTER COLUMN "merchantEntity" SET DEFAULT 'YAYASAN';

-- AlterTable
ALTER TABLE "WebhookEvent" ALTER COLUMN "merchantEntity" SET DEFAULT 'YAYASAN';
