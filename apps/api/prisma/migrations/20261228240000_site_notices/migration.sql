ALTER TABLE "TenantBrand" ADD COLUMN "footerNotice" TEXT;
ALTER TABLE "Merchant" ADD COLUMN "footerTitle" TEXT;
ALTER TABLE "Merchant" ADD COLUMN "footerText" TEXT;
ALTER TABLE "Merchant" ADD COLUMN "footerNotice" TEXT;
ALTER TABLE "Advertisement" ADD COLUMN "merchantId" TEXT;
ALTER TABLE "Advertisement" ADD COLUMN "sortOrder" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX "Advertisement_tenantId_merchantId_placement_active_idx" ON "Advertisement"("tenantId", "merchantId", "placement", "active");
CREATE TABLE "RegistrationNoticeConfig" (
  "id" INTEGER NOT NULL DEFAULT 1,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "title" TEXT NOT NULL DEFAULT '经营规范提示',
  "body" TEXT NOT NULL DEFAULT '禁止发布或销售违规商品、从事欺诈引流等违规经营行为。一经发现，平台有权冻结店铺、封停账号并追究责任。',
  "updatedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RegistrationNoticeConfig_pkey" PRIMARY KEY ("id")
);
INSERT INTO "RegistrationNoticeConfig" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE "RegistrationNoticeConfig" TO llx_app;
  END IF;
END $$;
