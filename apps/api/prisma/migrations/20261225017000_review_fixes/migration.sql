ALTER TABLE "WarehouseStock" ADD COLUMN IF NOT EXISTS "variantId" TEXT NOT NULL DEFAULT '';
DROP INDEX IF EXISTS "WarehouseStock_tenantId_warehouseId_productId_key";
CREATE UNIQUE INDEX IF NOT EXISTS "WarehouseStock_tenantId_warehouseId_productId_variantId_key" ON "WarehouseStock"("tenantId","warehouseId","productId","variantId");
CREATE INDEX IF NOT EXISTS "WarehouseStock_tenantId_productId_variantId_idx" ON "WarehouseStock"("tenantId","productId","variantId");
CREATE UNIQUE INDEX IF NOT EXISTS "InventoryMovement_tenantId_reference_key" ON "InventoryMovement"("tenantId","reference");
