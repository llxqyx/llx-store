ALTER TABLE "AfterSalesRequest" ADD COLUMN "exchangeDiffMinor" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "PointEntry" ADD COLUMN "expiresAt" TIMESTAMP(3);
ALTER TABLE "PointEntry" ADD COLUMN "expiredAt" TIMESTAMP(3);
CREATE INDEX "PointEntry_tenantId_expiresAt_expiredAt_idx" ON "PointEntry"("tenantId", "expiresAt", "expiredAt");
ALTER TABLE "LotteryPrize" ADD COLUMN "couponCode" TEXT;
ALTER TABLE "LotteryPrize" ADD COLUMN "productId" TEXT;
ALTER TABLE "SupportTicketMessage" ADD COLUMN "attachmentUrl" TEXT;
