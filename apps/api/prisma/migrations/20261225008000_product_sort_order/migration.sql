ALTER TABLE "Product" ADD COLUMN "sortOrder" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX "Product_tenantId_status_sortOrder_createdAt_idx" ON "Product"("tenantId", "status", "sortOrder", "createdAt");
