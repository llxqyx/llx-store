-- LLX Store 商业模式（Commercial Center）：套餐 / 申请开店 / 订阅 / 平台订阅订单 / 提醒。
-- 安全原则：
--   1. 只新增列/表/索引与回填，不删除、不改名存量列，可先行部署。
--   2. StorePlan seed 为建议价，priceStatus=PENDING_CONFIRMATION，总部确认前不作已定价承诺；
--      ON CONFLICT DO NOTHING，重跑迁移/种子不覆盖总部已改价格。
--   3. 平台级表无 RLS（同 DomainPolicy/PlatformAuditLog 先例）：申请发生在租户创建前，
--      总部需跨店扫描；授权由 API 层登录/成员/平台权限校验负责，禁止上级写下级。
--   4. Tenant.inviteCode 回填为确定性随机样式码；hierarchyPath/depth 按 parentTenantId 递归回填。

-- CreateEnum（幂等）
DO $$ BEGIN CREATE TYPE "BillingCycle" AS ENUM ('MONTHLY', 'YEARLY');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "PlanPriceStatus" AS ENUM ('PENDING_CONFIRMATION', 'CONFIRMED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "StoreApplicationStatus" AS ENUM ('PENDING_PAYMENT', 'APPROVED', 'REJECTED', 'EXPIRED', 'CANCELLED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "StoreSubscriptionStatus" AS ENUM ('ACTIVE', 'GRACE', 'SUSPENDED', 'CANCELLED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "PlatformSubscriptionOrderType" AS ENUM ('NEW', 'RENEW', 'UPGRADE');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "PlatformSubscriptionOrderStatus" AS ENUM ('PENDING', 'PAID', 'CANCELLED', 'EXPIRED', 'REFUNDED', 'PARTIALLY_REFUNDED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SubscriptionReminderKind" AS ENUM ('EXPIRING_7D', 'EXPIRING_3D', 'EXPIRING_1D', 'GRACE_STARTED', 'SUSPENDED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SubscriptionReminderStatus" AS ENUM ('PENDING', 'SENT', 'SKIPPED', 'FAILED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AlterTable Tenant：店铺简介/头像/邀请码/层级路径与深度。
ALTER TABLE "Tenant"
  ADD COLUMN IF NOT EXISTS "description" TEXT,
  ADD COLUMN IF NOT EXISTS "avatarUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "inviteCode" TEXT,
  ADD COLUMN IF NOT EXISTS "hierarchyPath" TEXT NOT NULL DEFAULT '/',
  ADD COLUMN IF NOT EXISTS "depth" INTEGER NOT NULL DEFAULT 0;

-- 回填邀请码（md5 派生 10 位大写，冲突概率极低；唯一索引在下方建立）。
UPDATE "Tenant" SET "inviteCode" = upper(substr(md5("id" || ':llx-invite'), 1, 10))
WHERE "inviteCode" IS NULL;

-- 回填层级路径/深度：递归 CTE，环数据以深度上限截断（防环由 API 层写入时保证）。
WITH RECURSIVE tree AS (
  SELECT "id", '/' || "id" || '/' AS path, 0 AS depth
  FROM "Tenant" WHERE "parentTenantId" IS NULL
  UNION ALL
  SELECT t."id", tree.path || t."id" || '/', tree.depth + 1
  FROM "Tenant" t JOIN tree ON t."parentTenantId" = tree."id"
  WHERE tree.depth < 32
)
UPDATE "Tenant" t SET "hierarchyPath" = tree.path, "depth" = tree.depth
FROM tree WHERE t."id" = tree."id" AND t."hierarchyPath" = '/';

CREATE UNIQUE INDEX IF NOT EXISTS "Tenant_inviteCode_key" ON "Tenant"("inviteCode");
CREATE INDEX IF NOT EXISTS "Tenant_parentTenantId_status_idx" ON "Tenant"("parentTenantId", "status");
CREATE INDEX IF NOT EXISTS "Tenant_hierarchyPath_idx" ON "Tenant"("hierarchyPath");
DO $$ BEGIN
  ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_depth_nonnegative" CHECK ("depth" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_parent_not_self"
    CHECK ("parentTenantId" IS NULL OR "parentTenantId" <> "id");
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateTable StorePlan
CREATE TABLE IF NOT EXISTS "StorePlan" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "monthlyPriceMinor" INTEGER NOT NULL,
    "yearlyPriceMinor" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'CNY',
    "priceStatus" "PlanPriceStatus" NOT NULL DEFAULT 'PENDING_CONFIRMATION',
    "features" JSONB NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "StorePlan_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "StorePlan_prices_nonnegative" CHECK ("monthlyPriceMinor" >= 0 AND "yearlyPriceMinor" >= 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS "StorePlan_code_key" ON "StorePlan"("code");
CREATE INDEX IF NOT EXISTS "StorePlan_active_sortOrder_idx" ON "StorePlan"("active", "sortOrder");

-- seed 建议价（分）：basic 2900/29000，pro 6900/69000，enterprise 19900/199000。
INSERT INTO "StorePlan" ("id", "code", "name", "description", "monthlyPriceMinor", "yearlyPriceMinor", "currency", "priceStatus", "features", "sortOrder", "active") VALUES
  ('plan_basic', 'basic', '基础版', '适合刚起步的单店经营（建议价，待总部确认）', 2900, 29000, 'CNY', 'PENDING_CONFIRMATION',
   '{"maxProducts":100,"maxMembers":3,"maxChildStores":0,"customDomain":false,"subStores":false,"subtreeStats":false,"removeBranding":false,"apiAccess":false,"prioritySupport":false}'::jsonb, 10, true),
  ('plan_pro', 'pro', '专业版', '适合成长型店铺与小规模分店网络（建议价，待总部确认）', 6900, 69000, 'CNY', 'PENDING_CONFIRMATION',
   '{"maxProducts":2000,"maxMembers":20,"maxChildStores":20,"customDomain":true,"subStores":true,"subtreeStats":true,"removeBranding":true,"apiAccess":false,"prioritySupport":false}'::jsonb, 20, true),
  ('plan_enterprise', 'enterprise', '企业版', '适合多层级分店网络与品牌连锁（建议价，待总部确认）', 19900, 199000, 'CNY', 'PENDING_CONFIRMATION',
   '{"maxProducts":-1,"maxMembers":-1,"maxChildStores":-1,"customDomain":true,"subStores":true,"subtreeStats":true,"removeBranding":true,"apiAccess":true,"prioritySupport":true}'::jsonb, 30, true)
ON CONFLICT ("code") DO NOTHING;

-- CreateTable StoreApplication（hostname 唯一即预留）
CREATE TABLE IF NOT EXISTS "StoreApplication" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "storeName" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "hostname" TEXT NOT NULL,
    "intro" TEXT,
    "avatarUrl" TEXT,
    "planCode" TEXT NOT NULL,
    "billingCycle" "BillingCycle" NOT NULL,
    "parentTenantId" TEXT,
    "inviteCode" TEXT,
    "status" "StoreApplicationStatus" NOT NULL DEFAULT 'PENDING_PAYMENT',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "createdTenantId" TEXT,
    "reviewedByUserId" TEXT,
    "reviewNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "StoreApplication_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "StoreApplication_hostname_key" ON "StoreApplication"("hostname");
CREATE UNIQUE INDEX IF NOT EXISTS "StoreApplication_createdTenantId_key" ON "StoreApplication"("createdTenantId");
CREATE UNIQUE INDEX IF NOT EXISTS "StoreApplication_userId_idempotencyKey_key" ON "StoreApplication"("userId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "StoreApplication_status_expiresAt_idx" ON "StoreApplication"("status", "expiresAt");
CREATE INDEX IF NOT EXISTS "StoreApplication_userId_createdAt_idx" ON "StoreApplication"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "StoreApplication_parentTenantId_status_idx" ON "StoreApplication"("parentTenantId", "status");
CREATE INDEX IF NOT EXISTS "StoreApplication_prefix_status_idx" ON "StoreApplication"("prefix", "status");

-- CreateTable StoreSubscription
CREATE TABLE IF NOT EXISTS "StoreSubscription" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "planCode" TEXT NOT NULL,
    "cycle" "BillingCycle" NOT NULL,
    "status" "StoreSubscriptionStatus" NOT NULL DEFAULT 'ACTIVE',
    "currentPeriodStart" TIMESTAMP(3) NOT NULL,
    "currentPeriodEnd" TIMESTAMP(3) NOT NULL,
    "graceEndsAt" TIMESTAMP(3),
    "pendingPlanCode" TEXT,
    "pendingCycle" "BillingCycle",
    "effectiveAt" TIMESTAMP(3),
    "autoRenew" BOOLEAN NOT NULL DEFAULT false,
    "suspendedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "StoreSubscription_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "StoreSubscription_period_valid" CHECK ("currentPeriodEnd" > "currentPeriodStart")
);
CREATE UNIQUE INDEX IF NOT EXISTS "StoreSubscription_tenantId_key" ON "StoreSubscription"("tenantId");
CREATE INDEX IF NOT EXISTS "StoreSubscription_status_currentPeriodEnd_idx" ON "StoreSubscription"("status", "currentPeriodEnd");
CREATE INDEX IF NOT EXISTS "StoreSubscription_planCode_status_idx" ON "StoreSubscription"("planCode", "status");

-- CreateTable PlatformSubscriptionOrder
CREATE TABLE IF NOT EXISTS "PlatformSubscriptionOrder" (
    "id" TEXT NOT NULL,
    "orderNo" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "applicationId" TEXT,
    "tenantId" TEXT,
    "type" "PlatformSubscriptionOrderType" NOT NULL,
    "planCode" TEXT NOT NULL,
    "cycle" "BillingCycle" NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'CNY',
    "status" "PlatformSubscriptionOrderStatus" NOT NULL DEFAULT 'PENDING',
    "idempotencyKey" TEXT NOT NULL,
    "provider" TEXT,
    "providerTradeId" TEXT,
    "paidAt" TIMESTAMP(3),
    "refundMinor" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3),
    "meta" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PlatformSubscriptionOrder_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PlatformSubscriptionOrder_amounts_valid"
      CHECK ("amountMinor" >= 0 AND "refundMinor" >= 0 AND "refundMinor" <= "amountMinor")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PlatformSubscriptionOrder_orderNo_key" ON "PlatformSubscriptionOrder"("orderNo");
CREATE UNIQUE INDEX IF NOT EXISTS "PlatformSubscriptionOrder_idempotencyKey_key" ON "PlatformSubscriptionOrder"("idempotencyKey");
CREATE UNIQUE INDEX IF NOT EXISTS "PlatformSubscriptionOrder_provider_providerTradeId_key"
  ON "PlatformSubscriptionOrder"("provider", "providerTradeId");
CREATE INDEX IF NOT EXISTS "PlatformSubscriptionOrder_userId_createdAt_idx" ON "PlatformSubscriptionOrder"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "PlatformSubscriptionOrder_tenantId_status_createdAt_idx" ON "PlatformSubscriptionOrder"("tenantId", "status", "createdAt");
CREATE INDEX IF NOT EXISTS "PlatformSubscriptionOrder_applicationId_status_idx" ON "PlatformSubscriptionOrder"("applicationId", "status");
CREATE INDEX IF NOT EXISTS "PlatformSubscriptionOrder_status_paidAt_idx" ON "PlatformSubscriptionOrder"("status", "paidAt");
CREATE INDEX IF NOT EXISTS "PlatformSubscriptionOrder_type_status_idx" ON "PlatformSubscriptionOrder"("type", "status");

-- CreateTable SubscriptionReminder
CREATE TABLE IF NOT EXISTS "SubscriptionReminder" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "kind" "SubscriptionReminderKind" NOT NULL,
    "status" "SubscriptionReminderStatus" NOT NULL DEFAULT 'PENDING',
    "scheduledFor" TIMESTAMP(3) NOT NULL,
    "sentAt" TIMESTAMP(3),
    "dedupeKey" TEXT NOT NULL,
    "detail" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SubscriptionReminder_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "SubscriptionReminder_dedupeKey_key" ON "SubscriptionReminder"("dedupeKey");
CREATE INDEX IF NOT EXISTS "SubscriptionReminder_tenantId_createdAt_idx" ON "SubscriptionReminder"("tenantId", "createdAt");
CREATE INDEX IF NOT EXISTS "SubscriptionReminder_status_scheduledFor_idx" ON "SubscriptionReminder"("status", "scheduledFor");

-- 外键（幂等添加）
DO $$ BEGIN ALTER TABLE "StoreApplication" ADD CONSTRAINT "StoreApplication_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "StoreApplication" ADD CONSTRAINT "StoreApplication_planCode_fkey"
  FOREIGN KEY ("planCode") REFERENCES "StorePlan"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "StoreApplication" ADD CONSTRAINT "StoreApplication_parentTenantId_fkey"
  FOREIGN KEY ("parentTenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "StoreApplication" ADD CONSTRAINT "StoreApplication_createdTenantId_fkey"
  FOREIGN KEY ("createdTenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "StoreSubscription" ADD CONSTRAINT "StoreSubscription_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "StoreSubscription" ADD CONSTRAINT "StoreSubscription_planCode_fkey"
  FOREIGN KEY ("planCode") REFERENCES "StorePlan"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "StoreSubscription" ADD CONSTRAINT "StoreSubscription_pendingPlanCode_fkey"
  FOREIGN KEY ("pendingPlanCode") REFERENCES "StorePlan"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "PlatformSubscriptionOrder" ADD CONSTRAINT "PlatformSubscriptionOrder_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "PlatformSubscriptionOrder" ADD CONSTRAINT "PlatformSubscriptionOrder_applicationId_fkey"
  FOREIGN KEY ("applicationId") REFERENCES "StoreApplication"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "PlatformSubscriptionOrder" ADD CONSTRAINT "PlatformSubscriptionOrder_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "PlatformSubscriptionOrder" ADD CONSTRAINT "PlatformSubscriptionOrder_planCode_fkey"
  FOREIGN KEY ("planCode") REFERENCES "StorePlan"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "SubscriptionReminder" ADD CONSTRAINT "SubscriptionReminder_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "SubscriptionReminder" ADD CONSTRAINT "SubscriptionReminder_subscriptionId_fkey"
  FOREIGN KEY ("subscriptionId") REFERENCES "StoreSubscription"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 最小授权（角色不存在时跳过，兼容本地单用户开发库）。不授予 DELETE：
-- 申请/订单/提醒只做状态流转，保留审计链。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE "StorePlan" TO llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "StoreApplication" TO llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "StoreSubscription" TO llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "PlatformSubscriptionOrder" TO llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "SubscriptionReminder" TO llx_app;
  END IF;
END $$;

-- “我的店铺”跨店切换：TenantMember 原有租户隔离策略之外，追加一条仅 SELECT 的
-- 本人策略（permissive 策略取 OR）。API 必须在事务内 set_config('app.current_user_id', 登录用户 id)，
-- 未设置时 NULLIF 为 NULL 永不匹配；不放宽任何写权限，也不暴露他人成员关系。
DROP POLICY IF EXISTS "TenantMember_self_read" ON "TenantMember";
CREATE POLICY "TenantMember_self_read" ON "TenantMember"
  FOR SELECT
  USING ("userId" = NULLIF(current_setting('app.current_user_id', true), ''));

COMMENT ON TABLE "StorePlan" IS '可配置套餐；seed 建议价 PENDING_CONFIRMATION，总部确认后置 CONFIRMED';
COMMENT ON TABLE "StoreApplication" IS '申请开店；hostname 唯一即预留，过期由扫描释放';
COMMENT ON TABLE "PlatformSubscriptionOrder" IS '平台订阅订单；provider 仅记录人工确认/真实渠道标识，不虚构渠道协议';
COMMENT ON COLUMN "Tenant"."hierarchyPath" IS '层级路径 /rootId/.../selfId/，后代判断与防环依据';
