-- AlterTable
ALTER TABLE "DigitalAsset" ADD COLUMN     "storageAssetId" TEXT;

-- CreateTable
CREATE TABLE "StorageAsset" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "visibility" TEXT NOT NULL DEFAULT 'PRIVATE',
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "bucket" TEXT,
    "objectKey" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT,
    "publicUrl" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "orderId" TEXT,

    CONSTRAINT "StorageAsset_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StorageAsset_objectKey_key" ON "StorageAsset"("objectKey");

-- CreateIndex
CREATE INDEX "StorageAsset_tenantId_kind_status_createdAt_idx" ON "StorageAsset"("tenantId", "kind", "status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "StorageAsset_tenantId_id_key" ON "StorageAsset"("tenantId", "id");

-- AddForeignKey
ALTER TABLE "DigitalAsset" ADD CONSTRAINT "DigitalAsset_tenantId_storageAssetId_fkey" FOREIGN KEY ("tenantId", "storageAssetId") REFERENCES "StorageAsset"("tenantId", "id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StorageAsset" ADD CONSTRAINT "StorageAsset_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StorageAsset" ADD CONSTRAINT "StorageAsset_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE SET NULL ON UPDATE CASCADE;


ALTER TABLE "StorageAsset" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "StorageAsset" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "StorageAsset"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
CREATE POLICY storage_asset_token_read ON "StorageAsset" FOR SELECT USING (true);
