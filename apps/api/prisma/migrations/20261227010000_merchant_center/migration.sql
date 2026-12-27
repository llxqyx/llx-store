-- 前向迁移（第 52 个）：商家中心。禁止修改历史迁移，本迁移为唯一新增。
--
-- 商家≠分站：Merchant 是平台店铺内入驻经营者，隶属单个租户，没有独立
-- 租户、域名、套餐订阅与店铺后台。入驻申请审核通过时由应用层同事务
-- 创建 Merchant；本迁移回填存量已审核（APPROVED/FROZEN 且绑定账号）的
-- 申请为 Merchant，佣金率默认 1000 基点（10%），管理员可在后台调整。
--
-- 新增：Merchant / MerchantSettlement（结算佣金流水）/
-- MerchantWithdrawal（提现申请，收款账号加密存储）/ MerchantOrderNote
-- （商家发货备注）；Product.merchantId 商品归属（NULL=店铺自营）；
-- OrderItem.merchantId 下单归属快照；MerchantApplication 审核人/时间。
--
-- RLS：四张新表均为租户表，启用 FORCE RLS + 租户隔离策略，与 A 类表
-- 同构；授权收窄为 SELECT/INSERT/UPDATE（无 DELETE，账务与商家记录
-- 不物理删除）。角色缺失时跳过授权并 NOTICE，预建角色后重跑
-- db-init.sql 收敛（db-init 例外清单与 check-rls-access 商家清单同步）。
--
-- 回滚：先停用商家工作台与结算/提现审核，再 DROP 四张新表与新增列/
-- 约束/索引；已审核结算与提现记录属账务数据，回滚前须导出留存，
-- 已线下打款不回滚。MerchantApplication 审核列可保留不删。

-- ── MerchantApplication 审核留痕 ────────────────────────────────────
ALTER TABLE "MerchantApplication" ADD COLUMN "reviewedByUserId" TEXT;
ALTER TABLE "MerchantApplication" ADD COLUMN "reviewedAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "MerchantApplication_tenantId_id_key"
  ON "MerchantApplication" ("tenantId", "id");

-- ── 商家实体 ────────────────────────────────────────────────────────
CREATE TABLE "Merchant" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "applicationId" TEXT,
  "userId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "contactName" TEXT NOT NULL,
  "contactEmail" TEXT NOT NULL,
  "contactPhone" TEXT,
  "businessScope" TEXT,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "commissionRateBps" INTEGER NOT NULL DEFAULT 1000,
  "frozenReason" TEXT,
  "frozenAt" TIMESTAMP(3),
  "approvedByUserId" TEXT,
  "approvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Merchant_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Merchant_status_check" CHECK ("status" IN ('ACTIVE', 'FROZEN')),
  CONSTRAINT "Merchant_commission_rate_check"
    CHECK ("commissionRateBps" >= 0 AND "commissionRateBps" <= 10000),
  CONSTRAINT "Merchant_frozen_check" CHECK (
    ("status" = 'FROZEN') = ("frozenAt" IS NOT NULL)
  )
);
CREATE UNIQUE INDEX "Merchant_applicationId_key" ON "Merchant" ("applicationId");
CREATE UNIQUE INDEX "Merchant_tenantId_userId_key" ON "Merchant" ("tenantId", "userId");
CREATE UNIQUE INDEX "Merchant_tenantId_id_key" ON "Merchant" ("tenantId", "id");
CREATE INDEX "Merchant_tenantId_status_createdAt_idx"
  ON "Merchant" ("tenantId", "status", "createdAt");
ALTER TABLE "Merchant" ADD CONSTRAINT "Merchant_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Merchant" ADD CONSTRAINT "Merchant_applicationId_fkey"
  FOREIGN KEY ("applicationId") REFERENCES "MerchantApplication" ("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Merchant" ADD CONSTRAINT "Merchant_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User" ("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- 存量回填：已通过/已冻结且绑定账号的申请建商家（同店同账号取最早一条，
-- 其余申请保留原状态供管理员核对，不重复建商家）。
INSERT INTO "Merchant" (
  "id", "tenantId", "applicationId", "userId", "name", "contactName",
  "contactEmail", "contactPhone", "businessScope", "status",
  "commissionRateBps", "frozenAt", "approvedAt", "createdAt", "updatedAt"
)
SELECT
  'mrc_' || substr(md5(a."id"), 1, 24),
  a."tenantId", a."id", a."userId", a."name", a."contactName",
  a."contactEmail", a."contactPhone", a."businessScope",
  CASE WHEN a."status" = 'FROZEN' THEN 'FROZEN' ELSE 'ACTIVE' END,
  1000,
  CASE WHEN a."status" = 'FROZEN' THEN a."updatedAt" ELSE NULL END,
  a."updatedAt", a."createdAt", a."updatedAt"
FROM (
  SELECT DISTINCT ON ("tenantId", "userId") *
  FROM "MerchantApplication"
  WHERE "status" IN ('APPROVED', 'FROZEN') AND "userId" IS NOT NULL
  ORDER BY "tenantId", "userId", "createdAt" ASC
) a
ON CONFLICT ("tenantId", "userId") DO NOTHING;

-- ── 商品与订单明细商家归属 ──────────────────────────────────────────
ALTER TABLE "Product" ADD COLUMN "merchantId" TEXT;
CREATE INDEX "Product_tenantId_merchantId_status_idx"
  ON "Product" ("tenantId", "merchantId", "status");
ALTER TABLE "Product" ADD CONSTRAINT "Product_tenantId_merchantId_fkey"
  FOREIGN KEY ("tenantId", "merchantId") REFERENCES "Merchant" ("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "OrderItem" ADD COLUMN "merchantId" TEXT;
CREATE INDEX "OrderItem_tenantId_merchantId_orderId_idx"
  ON "OrderItem" ("tenantId", "merchantId", "orderId");
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_tenantId_merchantId_fkey"
  FOREIGN KEY ("tenantId", "merchantId") REFERENCES "Merchant" ("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── 结算单（佣金流水） ──────────────────────────────────────────────
CREATE TABLE "MerchantSettlement" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "merchantId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "orderNo" TEXT NOT NULL,
  "grossMinor" INTEGER NOT NULL,
  "commissionRateBps" INTEGER NOT NULL,
  "commissionMinor" INTEGER NOT NULL,
  "netMinor" INTEGER NOT NULL,
  "currency" VARCHAR(3) NOT NULL DEFAULT 'CNY',
  "itemCount" INTEGER NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "reviewNote" TEXT,
  "reviewedByUserId" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MerchantSettlement_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MerchantSettlement_status_check"
    CHECK ("status" IN ('PENDING', 'APPROVED', 'REJECTED')),
  CONSTRAINT "MerchantSettlement_amounts_check" CHECK (
    "grossMinor" >= 0 AND "commissionMinor" >= 0 AND "netMinor" >= 0
    AND "netMinor" = "grossMinor" - "commissionMinor"
    AND "commissionRateBps" >= 0 AND "commissionRateBps" <= 10000
    AND "itemCount" >= 0
  )
);
CREATE UNIQUE INDEX "MerchantSettlement_tenantId_merchantId_orderId_key"
  ON "MerchantSettlement" ("tenantId", "merchantId", "orderId");
CREATE UNIQUE INDEX "MerchantSettlement_tenantId_id_key"
  ON "MerchantSettlement" ("tenantId", "id");
CREATE INDEX "MerchantSettlement_tenantId_merchantId_status_createdAt_idx"
  ON "MerchantSettlement" ("tenantId", "merchantId", "status", "createdAt");
CREATE INDEX "MerchantSettlement_tenantId_status_createdAt_idx"
  ON "MerchantSettlement" ("tenantId", "status", "createdAt");
ALTER TABLE "MerchantSettlement" ADD CONSTRAINT "MerchantSettlement_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MerchantSettlement" ADD CONSTRAINT "MerchantSettlement_tenantId_merchantId_fkey"
  FOREIGN KEY ("tenantId", "merchantId") REFERENCES "Merchant" ("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MerchantSettlement" ADD CONSTRAINT "MerchantSettlement_tenantId_orderId_fkey"
  FOREIGN KEY ("tenantId", "orderId") REFERENCES "Order" ("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── 提现申请 ────────────────────────────────────────────────────────
CREATE TABLE "MerchantWithdrawal" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "merchantId" TEXT NOT NULL,
  "amountMinor" INTEGER NOT NULL,
  "currency" VARCHAR(3) NOT NULL DEFAULT 'CNY',
  "payoutMethod" TEXT NOT NULL,
  "payoutAccountName" TEXT NOT NULL,
  "encryptedPayoutAccount" TEXT NOT NULL,
  "payoutAccountLast4" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "reviewNote" TEXT,
  "reviewedByUserId" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "paidAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MerchantWithdrawal_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MerchantWithdrawal_status_check"
    CHECK ("status" IN ('PENDING', 'APPROVED', 'PAID', 'REJECTED', 'CANCELLED')),
  CONSTRAINT "MerchantWithdrawal_method_check"
    CHECK ("payoutMethod" IN ('BANK', 'ALIPAY', 'WECHAT')),
  CONSTRAINT "MerchantWithdrawal_amount_check" CHECK ("amountMinor" > 0),
  CONSTRAINT "MerchantWithdrawal_paid_check" CHECK (
    ("status" = 'PAID') = ("paidAt" IS NOT NULL)
  )
);
CREATE UNIQUE INDEX "MerchantWithdrawal_tenantId_id_key"
  ON "MerchantWithdrawal" ("tenantId", "id");
CREATE INDEX "MerchantWithdrawal_tenantId_merchantId_status_createdAt_idx"
  ON "MerchantWithdrawal" ("tenantId", "merchantId", "status", "createdAt");
CREATE INDEX "MerchantWithdrawal_tenantId_status_createdAt_idx"
  ON "MerchantWithdrawal" ("tenantId", "status", "createdAt");
ALTER TABLE "MerchantWithdrawal" ADD CONSTRAINT "MerchantWithdrawal_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MerchantWithdrawal" ADD CONSTRAINT "MerchantWithdrawal_tenantId_merchantId_fkey"
  FOREIGN KEY ("tenantId", "merchantId") REFERENCES "Merchant" ("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── 商家发货备注 ────────────────────────────────────────────────────
CREATE TABLE "MerchantOrderNote" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "merchantId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "note" TEXT,
  "carrier" TEXT,
  "trackingNumber" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MerchantOrderNote_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MerchantOrderNote_tenantId_merchantId_orderId_key"
  ON "MerchantOrderNote" ("tenantId", "merchantId", "orderId");
CREATE UNIQUE INDEX "MerchantOrderNote_tenantId_id_key"
  ON "MerchantOrderNote" ("tenantId", "id");
CREATE INDEX "MerchantOrderNote_tenantId_merchantId_createdAt_idx"
  ON "MerchantOrderNote" ("tenantId", "merchantId", "createdAt");
ALTER TABLE "MerchantOrderNote" ADD CONSTRAINT "MerchantOrderNote_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MerchantOrderNote" ADD CONSTRAINT "MerchantOrderNote_tenantId_merchantId_fkey"
  FOREIGN KEY ("tenantId", "merchantId") REFERENCES "Merchant" ("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MerchantOrderNote" ADD CONSTRAINT "MerchantOrderNote_tenantId_orderId_fkey"
  FOREIGN KEY ("tenantId", "orderId") REFERENCES "Order" ("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── RLS 与授权收窄 ──────────────────────────────────────────────────
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'Merchant', 'MerchantSettlement', 'MerchantWithdrawal', 'MerchantOrderNote'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I '
      'USING ("tenantId" = NULLIF(current_setting(''app.current_tenant_id'', true), '''')) '
      'WITH CHECK ("tenantId" = NULLIF(current_setting(''app.current_tenant_id'', true), ''''))',
      t || '_tenant_isolation', t
    );
    EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I FROM PUBLIC', t);
  END LOOP;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    REVOKE ALL PRIVILEGES ON TABLE "Merchant" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "Merchant" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "MerchantSettlement" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "MerchantSettlement" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "MerchantWithdrawal" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "MerchantWithdrawal" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "MerchantOrderNote" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "MerchantOrderNote" TO llx_app;
  ELSE
    RAISE NOTICE 'llx_app 不存在，跳过商家中心新表授权；预建角色后重跑 db-init.sql 收敛';
  END IF;
END $$;
