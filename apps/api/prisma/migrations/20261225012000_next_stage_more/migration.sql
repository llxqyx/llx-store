CREATE TABLE "BrowseHistory" ("id" TEXT NOT NULL,"tenantId" TEXT NOT NULL,"userId" TEXT NOT NULL,"productId" TEXT NOT NULL,"viewedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,CONSTRAINT "BrowseHistory_pkey" PRIMARY KEY ("id"));
CREATE UNIQUE INDEX "BrowseHistory_tenantId_userId_productId_key" ON "BrowseHistory"("tenantId","userId","productId");
CREATE INDEX "BrowseHistory_tenantId_userId_viewedAt_idx" ON "BrowseHistory"("tenantId","userId","viewedAt");
CREATE TABLE "StoreFavorite" ("id" TEXT NOT NULL,"tenantId" TEXT NOT NULL,"userId" TEXT NOT NULL,"storeTenantId" TEXT NOT NULL,"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,CONSTRAINT "StoreFavorite_pkey" PRIMARY KEY ("id"));
CREATE UNIQUE INDEX "StoreFavorite_tenantId_userId_storeTenantId_key" ON "StoreFavorite"("tenantId","userId","storeTenantId");
CREATE TABLE "FinanceApproval" ("id" TEXT NOT NULL,"tenantId" TEXT NOT NULL,"type" TEXT NOT NULL,"amountMinor" INTEGER NOT NULL,"reference" TEXT,"reason" TEXT,"status" TEXT NOT NULL DEFAULT 'PENDING',"reviewerId" TEXT,"reviewNote" TEXT,"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"updatedAt" TIMESTAMP(3) NOT NULL,CONSTRAINT "FinanceApproval_pkey" PRIMARY KEY ("id"));
CREATE INDEX "FinanceApproval_tenantId_status_createdAt_idx" ON "FinanceApproval"("tenantId","status","createdAt");
GRANT SELECT, INSERT, UPDATE, DELETE ON "BrowseHistory","StoreFavorite","FinanceApproval" TO llx_app;
