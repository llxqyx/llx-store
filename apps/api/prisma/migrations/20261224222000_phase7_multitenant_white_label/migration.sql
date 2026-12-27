-- CreateEnum
CREATE TYPE "ResellerOrderStatus" AS ENUM ('PENDING', 'PAID', 'FULFILLED', 'REFUNDED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "SettlementEntryType" AS ENUM ('COMMISSION_FROZEN', 'COMMISSION_RELEASED', 'COMMISSION_REVERSED', 'WITHDRAWAL_HOLD', 'WITHDRAWAL_PAID', 'WITHDRAWAL_REJECTED', 'ADJUSTMENT');

-- CreateEnum
CREATE TYPE "SettlementEntryStatus" AS ENUM ('FROZEN', 'AVAILABLE', 'PAID', 'REVERSED', 'REJECTED');

-- CreateEnum
CREATE TYPE "WithdrawalStatus" AS ENUM ('PENDING', 'APPROVED', 'PAID', 'REJECTED', 'CANCELLED');

-- AlterTable
ALTER TABLE "Tenant" ADD COLUMN     "parentTenantId" TEXT;

-- AlterTable
ALTER TABLE "TenantDomain" ADD COLUMN     "lastCheckedAt" TIMESTAMP(3),
ADD COLUMN     "verificationMethod" TEXT NOT NULL DEFAULT 'DNS_TXT',
ADD COLUMN     "verificationToken" TEXT;

-- CreateTable
CREATE TABLE "TenantBrand" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "brandName" TEXT NOT NULL,
    "logoUrl" TEXT,
    "primaryColor" TEXT NOT NULL DEFAULT '#7c3aed',
    "accentColor" TEXT NOT NULL DEFAULT '#22d3ee',
    "backgroundColor" TEXT NOT NULL DEFAULT '#070b1a',
    "supportEmail" TEXT,
    "senderName" TEXT,
    "senderEmail" TEXT,
    "footerText" TEXT,
    "theme" TEXT NOT NULL DEFAULT 'dark',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TenantBrand_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CentralCatalogProduct" (
    "id" TEXT NOT NULL,
    "ownerTenantId" TEXT NOT NULL,
    "sourceProductId" TEXT,
    "sku" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "kind" "ProductKind" NOT NULL,
    "fulfillmentMode" "FulfillmentMode" NOT NULL,
    "wholesaleMinor" INTEGER NOT NULL,
    "suggestedMinor" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'CNY',
    "stock" INTEGER,
    "imageUrl" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CentralCatalogProduct_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ResellerListing" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "catalogProductId" TEXT NOT NULL,
    "localProductId" TEXT,
    "salePriceMinor" INTEGER NOT NULL,
    "commissionBps" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ResellerListing_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ResellerOrder" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "orderItemId" TEXT NOT NULL,
    "listingId" TEXT NOT NULL,
    "catalogProductId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "wholesaleMinor" INTEGER NOT NULL,
    "saleMinor" INTEGER NOT NULL,
    "profitMinor" INTEGER NOT NULL,
    "commissionMinor" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'CNY',
    "status" "ResellerOrderStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ResellerOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SettlementEntry" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "type" "SettlementEntryType" NOT NULL,
    "status" "SettlementEntryStatus" NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'CNY',
    "balanceAfterMinor" INTEGER NOT NULL,
    "referenceType" TEXT,
    "referenceId" TEXT,
    "description" TEXT,
    "availableAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SettlementEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WithdrawalRequest" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'CNY',
    "method" TEXT NOT NULL,
    "accountName" TEXT NOT NULL,
    "accountRef" TEXT NOT NULL,
    "status" "WithdrawalStatus" NOT NULL DEFAULT 'PENDING',
    "reviewedByUserId" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "paidAt" TIMESTAMP(3),
    "rejectionReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WithdrawalRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TenantBrand_tenantId_key" ON "TenantBrand"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "TenantBrand_tenantId_id_key" ON "TenantBrand"("tenantId", "id");

-- CreateIndex
CREATE INDEX "CentralCatalogProduct_active_kind_idx" ON "CentralCatalogProduct"("active", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "CentralCatalogProduct_ownerTenantId_sku_key" ON "CentralCatalogProduct"("ownerTenantId", "sku");

-- CreateIndex
CREATE UNIQUE INDEX "CentralCatalogProduct_id_key" ON "CentralCatalogProduct"("id");

-- CreateIndex
CREATE INDEX "ResellerListing_tenantId_active_idx" ON "ResellerListing"("tenantId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "ResellerListing_tenantId_catalogProductId_key" ON "ResellerListing"("tenantId", "catalogProductId");

-- CreateIndex
CREATE UNIQUE INDEX "ResellerListing_tenantId_id_key" ON "ResellerListing"("tenantId", "id");

-- CreateIndex
CREATE INDEX "ResellerOrder_tenantId_status_createdAt_idx" ON "ResellerOrder"("tenantId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "ResellerOrder_catalogProductId_status_idx" ON "ResellerOrder"("catalogProductId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ResellerOrder_tenantId_orderItemId_key" ON "ResellerOrder"("tenantId", "orderItemId");

-- CreateIndex
CREATE UNIQUE INDEX "ResellerOrder_tenantId_id_key" ON "ResellerOrder"("tenantId", "id");

-- CreateIndex
CREATE INDEX "SettlementEntry_tenantId_status_createdAt_idx" ON "SettlementEntry"("tenantId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "SettlementEntry_tenantId_referenceType_referenceId_idx" ON "SettlementEntry"("tenantId", "referenceType", "referenceId");

-- CreateIndex
CREATE UNIQUE INDEX "SettlementEntry_tenantId_id_key" ON "SettlementEntry"("tenantId", "id");

-- CreateIndex
CREATE INDEX "WithdrawalRequest_tenantId_status_createdAt_idx" ON "WithdrawalRequest"("tenantId", "status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "WithdrawalRequest_tenantId_id_key" ON "WithdrawalRequest"("tenantId", "id");

-- AddForeignKey
ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_parentTenantId_fkey" FOREIGN KEY ("parentTenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TenantBrand" ADD CONSTRAINT "TenantBrand_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CentralCatalogProduct" ADD CONSTRAINT "CentralCatalogProduct_ownerTenantId_fkey" FOREIGN KEY ("ownerTenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CentralCatalogProduct" ADD CONSTRAINT "CentralCatalogProduct_ownerTenantId_sourceProductId_fkey" FOREIGN KEY ("ownerTenantId", "sourceProductId") REFERENCES "Product"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ResellerListing" ADD CONSTRAINT "ResellerListing_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ResellerListing" ADD CONSTRAINT "ResellerListing_catalogProductId_fkey" FOREIGN KEY ("catalogProductId") REFERENCES "CentralCatalogProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ResellerListing" ADD CONSTRAINT "ResellerListing_tenantId_localProductId_fkey" FOREIGN KEY ("tenantId", "localProductId") REFERENCES "Product"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ResellerOrder" ADD CONSTRAINT "ResellerOrder_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ResellerOrder" ADD CONSTRAINT "ResellerOrder_tenantId_orderId_fkey" FOREIGN KEY ("tenantId", "orderId") REFERENCES "Order"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ResellerOrder" ADD CONSTRAINT "ResellerOrder_tenantId_listingId_fkey" FOREIGN KEY ("tenantId", "listingId") REFERENCES "ResellerListing"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SettlementEntry" ADD CONSTRAINT "SettlementEntry_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WithdrawalRequest" ADD CONSTRAINT "WithdrawalRequest_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- LLX Store Phase 7: reseller/settlement constraints and tenant isolation.
ALTER TABLE "CentralCatalogProduct"
  ADD CONSTRAINT "CentralCatalogProduct_prices_nonnegative" CHECK ("wholesaleMinor" >= 0 AND "suggestedMinor" >= 0),
  ADD CONSTRAINT "CentralCatalogProduct_currency_format" CHECK ("currency" ~ '^[A-Z]{3}$');

ALTER TABLE "ResellerListing"
  ADD CONSTRAINT "ResellerListing_price_nonnegative" CHECK ("salePriceMinor" >= 0),
  ADD CONSTRAINT "ResellerListing_commission_valid" CHECK ("commissionBps" >= 0 AND "commissionBps" <= 10000);

ALTER TABLE "ResellerOrder"
  ADD CONSTRAINT "ResellerOrder_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "ResellerOrder_currency_format" CHECK ("currency" ~ '^[A-Z]{3}$');

ALTER TABLE "WithdrawalRequest"
  ADD CONSTRAINT "WithdrawalRequest_amount_positive" CHECK ("amountMinor" > 0),
  ADD CONSTRAINT "WithdrawalRequest_currency_format" CHECK ("currency" ~ '^[A-Z]{3}$');

DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['TenantBrand','ResellerListing','ResellerOrder','SettlementEntry','WithdrawalRequest']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING ("tenantId" = NULLIF(current_setting(''app.current_tenant_id'', true), '''')) WITH CHECK ("tenantId" = NULLIF(current_setting(''app.current_tenant_id'', true), ''''))',
      table_name || '_tenant_isolation',
      table_name
    );
  END LOOP;
END
$$;
