ALTER TABLE "Order" ADD COLUMN "campaignId" TEXT;
ALTER TABLE "Order" ADD COLUMN "campaignQuantity" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Order" ADD COLUMN "sourceType" TEXT;
ALTER TABLE "Order" ADD COLUMN "sourceId" TEXT;
CREATE INDEX "Order_tenantId_campaignId_idx" ON "Order"("tenantId", "campaignId");
CREATE INDEX "Order_tenantId_sourceType_sourceId_idx" ON "Order"("tenantId", "sourceType", "sourceId");

ALTER TABLE "ResellerOrder" ADD COLUMN "centralStatus" TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE "ResellerOrder" ADD COLUMN "centralOrderNo" TEXT;

ALTER TABLE "RefundClawback" ADD COLUMN "pointsClawed" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "RefundClawback" ADD COLUMN "pointsReturned" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "AfterSalesRequest" ADD COLUMN "refundId" TEXT;
ALTER TABLE "AfterSalesRequest" ADD COLUMN "inspectedAt" TIMESTAMP(3);
ALTER TABLE "AfterSalesRequest" ADD COLUMN "inspectionNote" TEXT;
ALTER TABLE "AfterSalesRequest" ADD COLUMN "restockedQuantity" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "AfterSalesRequest" ADD COLUMN "exchangeOrderId" TEXT;

ALTER TABLE "GroupBuyMember" ADD COLUMN "orderId" TEXT;
CREATE UNIQUE INDEX "GroupBuyMember_orderId_key" ON "GroupBuyMember"("orderId");

ALTER TABLE "Bargain" ADD COLUMN "orderId" TEXT;
CREATE UNIQUE INDEX "Bargain_orderId_key" ON "Bargain"("orderId");
