-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "pricesIncludeTax" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "shippingRuleName" TEXT,
ADD COLUMN     "taxRateBps" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "weightGrams" INTEGER NOT NULL DEFAULT 1000;

-- CreateTable
CREATE TABLE "TenantCommerceSettings" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "shippingEnabled" BOOLEAN NOT NULL DEFAULT true,
    "defaultShippingMinor" INTEGER NOT NULL DEFAULT 800,
    "freeShippingThresholdMinor" INTEGER DEFAULT 9900,
    "shippingPerKgMinor" INTEGER NOT NULL DEFAULT 200,
    "remoteProvinces" JSONB,
    "remoteSurchargeMinor" INTEGER NOT NULL DEFAULT 1500,
    "taxEnabled" BOOLEAN NOT NULL DEFAULT false,
    "taxRateBps" INTEGER NOT NULL DEFAULT 600,
    "pricesIncludeTax" BOOLEAN NOT NULL DEFAULT true,
    "taxOnShipping" BOOLEAN NOT NULL DEFAULT true,
    "invoiceEnabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TenantCommerceSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShippingRule" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "country" TEXT,
    "province" TEXT,
    "baseMinor" INTEGER NOT NULL,
    "freeThresholdMinor" INTEGER,
    "perKgMinor" INTEGER NOT NULL DEFAULT 0,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShippingRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InvoiceRequest" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "taxId" TEXT,
    "email" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "invoiceNo" TEXT,
    "fileUrl" TEXT,
    "note" TEXT,
    "issuedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InvoiceRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TenantCommerceSettings_tenantId_key" ON "TenantCommerceSettings"("tenantId");

-- CreateIndex
CREATE INDEX "ShippingRule_tenantId_active_priority_idx" ON "ShippingRule"("tenantId", "active", "priority");

-- CreateIndex
CREATE UNIQUE INDEX "ShippingRule_tenantId_id_key" ON "ShippingRule"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "InvoiceRequest_orderId_key" ON "InvoiceRequest"("orderId");

-- CreateIndex
CREATE INDEX "InvoiceRequest_tenantId_status_createdAt_idx" ON "InvoiceRequest"("tenantId", "status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "InvoiceRequest_tenantId_id_key" ON "InvoiceRequest"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "InvoiceRequest_tenantId_orderId_key" ON "InvoiceRequest"("tenantId", "orderId");

-- AddForeignKey
ALTER TABLE "TenantCommerceSettings" ADD CONSTRAINT "TenantCommerceSettings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShippingRule" ADD CONSTRAINT "ShippingRule_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoiceRequest" ADD CONSTRAINT "InvoiceRequest_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoiceRequest" ADD CONSTRAINT "InvoiceRequest_tenantId_orderId_fkey" FOREIGN KEY ("tenantId", "orderId") REFERENCES "Order"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "TenantCommerceSettings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TenantCommerceSettings" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "TenantCommerceSettings" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
ALTER TABLE "ShippingRule" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ShippingRule" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ShippingRule" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
ALTER TABLE "InvoiceRequest" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "InvoiceRequest" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "InvoiceRequest" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
