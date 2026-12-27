ALTER TABLE "GroupBuy" ADD COLUMN "variantId" TEXT;
CREATE INDEX "GroupBuy_tenantId_variantId_idx" ON "GroupBuy"("tenantId", "variantId");
ALTER TABLE "Bargain" ADD COLUMN "variantId" TEXT;
CREATE INDEX "Bargain_tenantId_variantId_idx" ON "Bargain"("tenantId", "variantId");
