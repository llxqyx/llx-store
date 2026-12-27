-- CreateEnum
CREATE TYPE "CampaignType" AS ENUM ('FLASH_SALE', 'PERCENT_OFF', 'FULL_REDUCTION');

-- CreateTable
CREATE TABLE "MarketingCampaign" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "productId" TEXT,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "type" "CampaignType" NOT NULL,
    "discountPercent" INTEGER NOT NULL DEFAULT 0,
    "discountMinor" INTEGER NOT NULL DEFAULT 0,
    "thresholdMinor" INTEGER NOT NULL DEFAULT 0,
    "salePriceMinor" INTEGER,
    "stockLimit" INTEGER,
    "soldCount" INTEGER NOT NULL DEFAULT 0,
    "perUserLimit" INTEGER,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MarketingCampaign_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MarketingCampaign_tenantId_active_startsAt_endsAt_idx" ON "MarketingCampaign"("tenantId", "active", "startsAt", "endsAt");

-- CreateIndex
CREATE INDEX "MarketingCampaign_tenantId_productId_idx" ON "MarketingCampaign"("tenantId", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "MarketingCampaign_tenantId_id_key" ON "MarketingCampaign"("tenantId", "id");

-- AddForeignKey
ALTER TABLE "MarketingCampaign" ADD CONSTRAINT "MarketingCampaign_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MarketingCampaign" ADD CONSTRAINT "MarketingCampaign_tenantId_productId_fkey" FOREIGN KEY ("tenantId", "productId") REFERENCES "Product"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "MarketingCampaign" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "MarketingCampaign" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "MarketingCampaign" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
