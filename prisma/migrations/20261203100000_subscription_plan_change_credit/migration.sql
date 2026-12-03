BEGIN;

ALTER TYPE "PlatformAuditAction" ADD VALUE 'invoice_voided';

ALTER TABLE "PlatformSubscription"
  ADD COLUMN "creditBalance" INTEGER NOT NULL DEFAULT 0,
  ADD CONSTRAINT "PlatformSubscription_nonnegative_credit" CHECK ("creditBalance" >= 0);

ALTER TABLE "PlatformInvoice"
  ADD COLUMN "creditApplied" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "changeCredit" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "changeVersionId" TEXT,
  ADD CONSTRAINT "PlatformInvoice_changeVersionId_fkey"
    FOREIGN KEY ("changeVersionId") REFERENCES "PlatformPlanVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PlatformInvoice" DROP CONSTRAINT "PlatformInvoice_valid_period";
ALTER TABLE "PlatformInvoice" ADD CONSTRAINT "PlatformInvoice_valid_period"
  CHECK (
    "amount" >= 0 AND ("amount" > 0 OR "creditApplied" > 0) AND
    "creditApplied" >= 0 AND
    (("changeVersionId" IS NULL AND "changeCredit" = 0) OR
     ("changeVersionId" IS NOT NULL AND "changeCredit" >= "creditApplied")) AND
    "currency" = 'bdt' AND "periodIndex" >= 0 AND "periodEnd" > "periodStart"
  );

COMMIT;
