-- AlterTable
ALTER TABLE "TenantCommerceSettings" ADD COLUMN     "baseCurrency" VARCHAR(3) NOT NULL DEFAULT 'CNY',
ADD COLUMN     "defaultLocale" TEXT NOT NULL DEFAULT 'zh-CN',
ADD COLUMN     "enabledCurrencies" JSONB,
ADD COLUMN     "enabledLocales" JSONB;

-- CreateTable
CREATE TABLE "ExchangeRate" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "baseCurrency" VARCHAR(3) NOT NULL,
    "quoteCurrency" VARCHAR(3) NOT NULL,
    "rateMicro" INTEGER NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'MANUAL',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExchangeRate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductTranslation" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "locale" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProductTranslation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CategoryTranslation" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "locale" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CategoryTranslation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ExchangeRate_tenantId_active_idx" ON "ExchangeRate"("tenantId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "ExchangeRate_tenantId_baseCurrency_quoteCurrency_key" ON "ExchangeRate"("tenantId", "baseCurrency", "quoteCurrency");

-- CreateIndex
CREATE UNIQUE INDEX "ExchangeRate_tenantId_id_key" ON "ExchangeRate"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ProductTranslation_tenantId_productId_locale_key" ON "ProductTranslation"("tenantId", "productId", "locale");

-- CreateIndex
CREATE UNIQUE INDEX "ProductTranslation_tenantId_id_key" ON "ProductTranslation"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "CategoryTranslation_tenantId_categoryId_locale_key" ON "CategoryTranslation"("tenantId", "categoryId", "locale");

-- CreateIndex
CREATE UNIQUE INDEX "CategoryTranslation_tenantId_id_key" ON "CategoryTranslation"("tenantId", "id");

-- AddForeignKey
ALTER TABLE "ExchangeRate" ADD CONSTRAINT "ExchangeRate_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductTranslation" ADD CONSTRAINT "ProductTranslation_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductTranslation" ADD CONSTRAINT "ProductTranslation_tenantId_productId_fkey" FOREIGN KEY ("tenantId", "productId") REFERENCES "Product"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CategoryTranslation" ADD CONSTRAINT "CategoryTranslation_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CategoryTranslation" ADD CONSTRAINT "CategoryTranslation_tenantId_categoryId_fkey" FOREIGN KEY ("tenantId", "categoryId") REFERENCES "Category"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "ExchangeRate" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ExchangeRate" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ExchangeRate" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "ProductTranslation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ProductTranslation" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ProductTranslation" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "CategoryTranslation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CategoryTranslation" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "CategoryTranslation" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "baseCurrency" VARCHAR(3) NOT NULL DEFAULT 'CNY',
ADD COLUMN     "exchangeRateMicro" INTEGER NOT NULL DEFAULT 1000000,
ADD COLUMN     "locale" TEXT NOT NULL DEFAULT 'zh-CN';

