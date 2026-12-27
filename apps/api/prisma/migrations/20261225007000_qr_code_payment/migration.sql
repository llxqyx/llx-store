ALTER TYPE "PaymentProviderType" ADD VALUE 'QR_CODE';
ALTER TABLE "Payment" ADD COLUMN "qrProofUrl" TEXT;
ALTER TABLE "Payment" ADD COLUMN "qrReference" TEXT;
ALTER TABLE "Payment" ADD COLUMN "qrReviewNote" TEXT;
ALTER TABLE "Payment" ADD COLUMN "qrReviewedAt" TIMESTAMP(3);
CREATE INDEX "Payment_tenantId_provider_status_idx" ON "Payment"("tenantId", "provider", "status");
