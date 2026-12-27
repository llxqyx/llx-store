-- CreateEnum
CREATE TYPE "ReviewStatus" AS ENUM ('PENDING', 'APPROVED', 'HIDDEN');

-- CreateTable
CREATE TABLE "ProductReview" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "tenantCustomerId" TEXT,
    "userId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "orderId" TEXT,
    "orderItemId" TEXT,
    "rating" INTEGER NOT NULL,
    "title" TEXT,
    "body" TEXT NOT NULL,
    "status" "ReviewStatus" NOT NULL DEFAULT 'APPROVED',
    "verifiedPurchase" BOOLEAN NOT NULL DEFAULT false,
    "adminReply" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProductReview_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Favorite" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Favorite_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PointAccount" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "tenantCustomerId" TEXT,
    "userId" TEXT NOT NULL,
    "balance" INTEGER NOT NULL DEFAULT 0,
    "totalEarned" INTEGER NOT NULL DEFAULT 0,
    "totalUsed" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PointAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PointEntry" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "pointAccountId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "points" INTEGER NOT NULL,
    "balanceAfter" INTEGER NOT NULL,
    "orderId" TEXT,
    "description" TEXT,
    "dedupeKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PointEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProductReview_tenantId_productId_status_createdAt_idx" ON "ProductReview"("tenantId", "productId", "status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ProductReview_tenantId_id_key" ON "ProductReview"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ProductReview_tenantId_userId_productId_orderItemId_key" ON "ProductReview"("tenantId", "userId", "productId", "orderItemId");

-- CreateIndex
CREATE INDEX "Favorite_tenantId_userId_createdAt_idx" ON "Favorite"("tenantId", "userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Favorite_tenantId_userId_productId_key" ON "Favorite"("tenantId", "userId", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "Favorite_tenantId_id_key" ON "Favorite"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "PointAccount_tenantId_userId_key" ON "PointAccount"("tenantId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "PointAccount_tenantId_id_key" ON "PointAccount"("tenantId", "id");

-- CreateIndex
CREATE INDEX "PointEntry_tenantId_userId_createdAt_idx" ON "PointEntry"("tenantId", "userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "PointEntry_tenantId_id_key" ON "PointEntry"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "PointEntry_tenantId_dedupeKey_key" ON "PointEntry"("tenantId", "dedupeKey");

-- AddForeignKey
ALTER TABLE "ProductReview" ADD CONSTRAINT "ProductReview_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductReview" ADD CONSTRAINT "ProductReview_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductReview" ADD CONSTRAINT "ProductReview_tenantId_productId_fkey" FOREIGN KEY ("tenantId", "productId") REFERENCES "Product"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Favorite" ADD CONSTRAINT "Favorite_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Favorite" ADD CONSTRAINT "Favorite_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Favorite" ADD CONSTRAINT "Favorite_tenantId_productId_fkey" FOREIGN KEY ("tenantId", "productId") REFERENCES "Product"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PointAccount" ADD CONSTRAINT "PointAccount_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PointAccount" ADD CONSTRAINT "PointAccount_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PointEntry" ADD CONSTRAINT "PointEntry_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PointEntry" ADD CONSTRAINT "PointEntry_tenantId_pointAccountId_fkey" FOREIGN KEY ("tenantId", "pointAccountId") REFERENCES "PointAccount"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "ProductReview" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ProductReview" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ProductReview" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "Favorite" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Favorite" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Favorite" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "PointAccount" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PointAccount" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PointAccount" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "PointEntry" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PointEntry" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PointEntry" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')) WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
