-- LLX Store 分店域名管理中心（Domain Center）
-- 安全原则：
--   1. 只做新增列/新增表/新增索引，不删除、不改名任何存量列，可在旧代码运行期间先行部署。
--   2. 存量明文 verificationToken 在回填后清空；新代码只存 SHA-256 哈希。
--      若数据库已安装 pgcrypto，则先把明文令牌哈希回填，未完成的验证可继续；
--      否则待验证域名需通过 API 重新签发令牌（reissue-token），已验证域名不受影响。
--   3. TenantDomain 维持无 RLS（Host 解析需要在租户上下文建立前按 hostname 查询，
--      与 Phase 1 决策一致）；写权限由 API 层权限校验 + 数据库 GRANT 双重约束。
--   4. DomainEvent 启用租户 RLS 且只授予 SELECT/INSERT（追加式审计）；
--      DomainPolicy 为平台单例，无 RLS，授权由平台权限校验负责，不授予 DELETE。

-- CreateEnum（幂等）
DO $$ BEGIN
  CREATE TYPE "DomainType" AS ENUM ('SYSTEM_SUBDOMAIN', 'CUSTOM', 'EXTERNAL');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE "DomainVerificationStatus" AS ENUM ('UNVERIFIED', 'PENDING', 'VERIFIED', 'FAILED', 'EXPIRED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE "DomainStatus" AS ENUM ('PENDING_REVIEW', 'PENDING_DNS', 'ACTIVE', 'FROZEN', 'UNBOUND', 'REJECTED', 'EXPIRED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE "DomainSslStatus" AS ENUM ('UNKNOWN', 'PENDING', 'VALID', 'EXPIRING', 'EXPIRED', 'INVALID');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE "DomainDnsStatus" AS ENUM ('UNKNOWN', 'NOT_CONFIGURED', 'OK', 'MISMATCH', 'NOT_FOUND', 'ERROR');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE "DomainTransferStatus" AS ENUM ('NONE', 'PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AlterTable TenantDomain：全部新增列带默认值或可空，不锁表改写存量数据语义。
ALTER TABLE "TenantDomain"
  ADD COLUMN IF NOT EXISTS "domainType" "DomainType" NOT NULL DEFAULT 'CUSTOM',
  ADD COLUMN IF NOT EXISTS "verificationTokenHash" TEXT,
  ADD COLUMN IF NOT EXISTS "verificationTokenExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "verificationStatus" "DomainVerificationStatus" NOT NULL DEFAULT 'UNVERIFIED',
  ADD COLUMN IF NOT EXISTS "domainStatus" "DomainStatus" NOT NULL DEFAULT 'PENDING_DNS',
  ADD COLUMN IF NOT EXISTS "isPrimary" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "activatedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "lastDnsStatus" "DomainDnsStatus" NOT NULL DEFAULT 'UNKNOWN',
  ADD COLUMN IF NOT EXISTS "lastDnsCheckedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "lastDnsDetail" JSONB,
  ADD COLUMN IF NOT EXISTS "sslStatus" "DomainSslStatus" NOT NULL DEFAULT 'UNKNOWN',
  ADD COLUMN IF NOT EXISTS "sslExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "sslIssuer" TEXT,
  ADD COLUMN IF NOT EXISTS "sslLastCheckedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "lastSslDetail" JSONB,
  ADD COLUMN IF NOT EXISTS "seoTitle" TEXT,
  ADD COLUMN IF NOT EXISTS "seoDescription" TEXT,
  ADD COLUMN IF NOT EXISTS "seoKeywords" TEXT,
  ADD COLUMN IF NOT EXISTS "faviconUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "shareImageUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "notFoundTitle" TEXT,
  ADD COLUMN IF NOT EXISTS "notFoundBody" TEXT,
  ADD COLUMN IF NOT EXISTS "redirectToDomainId" TEXT,
  ADD COLUMN IF NOT EXISTS "redirectStatusCode" INTEGER NOT NULL DEFAULT 301,
  ADD COLUMN IF NOT EXISTS "requestedByUserId" TEXT,
  ADD COLUMN IF NOT EXISTS "reviewedByUserId" TEXT,
  ADD COLUMN IF NOT EXISTS "reviewedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "reviewNote" TEXT,
  ADD COLUMN IF NOT EXISTS "frozenAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "frozenReason" TEXT,
  ADD COLUMN IF NOT EXISTS "unboundAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "transferToTenantId" TEXT,
  ADD COLUMN IF NOT EXISTS "transferStatus" "DomainTransferStatus" NOT NULL DEFAULT 'NONE',
  ADD COLUMN IF NOT EXISTS "transferRequestedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "transferReviewedByUserId" TEXT,
  ADD COLUMN IF NOT EXISTS "transferReviewedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "transferNote" TEXT;

-- 回填：已验证域名直接激活，未验证的进入待 DNS；*.localhost 视为系统二级域名。
UPDATE "TenantDomain" SET
  "domainType" = CASE WHEN "hostname" LIKE '%.localhost' THEN 'SYSTEM_SUBDOMAIN'::"DomainType" ELSE 'CUSTOM'::"DomainType" END,
  "verificationStatus" = CASE
    WHEN "verified" THEN 'VERIFIED'::"DomainVerificationStatus"
    WHEN "verificationToken" IS NOT NULL THEN 'PENDING'::"DomainVerificationStatus"
    ELSE 'UNVERIFIED'::"DomainVerificationStatus" END,
  "domainStatus" = CASE WHEN "verified" THEN 'ACTIVE'::"DomainStatus" ELSE 'PENDING_DNS'::"DomainStatus" END,
  "activatedAt" = CASE WHEN "verified" THEN COALESCE("activatedAt", "verifiedAt", "createdAt") ELSE "activatedAt" END
WHERE "domainStatus" = 'PENDING_DNS' AND "verificationStatus" = 'UNVERIFIED';

-- 回填主域名：每租户最早激活（或最早创建）的已验证域名设为主域名，其余保持 false，
-- 因此下面的部分唯一索引不会因存量数据冲突而失败。
UPDATE "TenantDomain" d SET "isPrimary" = true
WHERE d."id" IN (
  SELECT DISTINCT ON ("tenantId") "id"
  FROM "TenantDomain"
  WHERE "verified" = true AND "domainStatus" = 'ACTIVE'
  ORDER BY "tenantId", COALESCE("activatedAt", "createdAt") ASC, "createdAt" ASC
)
AND NOT EXISTS (
  SELECT 1 FROM "TenantDomain" p WHERE p."tenantId" = d."tenantId" AND p."isPrimary" = true
);

-- 明文令牌哈希回填（仅当 pgcrypto 已安装时）后清空明文列。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgcrypto') THEN
    UPDATE "TenantDomain"
    SET "verificationTokenHash" = encode(digest("verificationToken", 'sha256'), 'hex')
    WHERE "verificationToken" IS NOT NULL AND "verificationTokenHash" IS NULL;
  END IF;
END $$;
UPDATE "TenantDomain" SET "verificationToken" = NULL WHERE "verificationToken" IS NOT NULL;

-- 约束：跳转状态码与令牌哈希格式。
DO $$ BEGIN
  ALTER TABLE "TenantDomain" ADD CONSTRAINT "TenantDomain_redirectStatusCode_valid"
    CHECK ("redirectStatusCode" IN (301, 302, 307, 308));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "TenantDomain" ADD CONSTRAINT "TenantDomain_verificationTokenHash_format"
    CHECK ("verificationTokenHash" IS NULL OR "verificationTokenHash" ~ '^[0-9a-f]{64}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "TenantDomain" ADD CONSTRAINT "TenantDomain_redirect_not_self"
    CHECK ("redirectToDomainId" IS NULL OR "redirectToDomainId" <> "id");
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 旧域名跳转自引用外键：目标被删时置空，不级联删除源域名。
DO $$ BEGIN
  ALTER TABLE "TenantDomain" ADD CONSTRAINT "TenantDomain_redirectToDomainId_fkey"
    FOREIGN KEY ("redirectToDomainId") REFERENCES "TenantDomain"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 索引：含每租户至多一个主域名的部分唯一索引（Prisma schema 无法表达，勿用 migrate dev 删除）。
CREATE UNIQUE INDEX IF NOT EXISTS "TenantDomain_one_primary_per_tenant"
  ON "TenantDomain"("tenantId") WHERE "isPrimary" = true;
CREATE INDEX IF NOT EXISTS "TenantDomain_tenantId_domainStatus_idx"
  ON "TenantDomain"("tenantId", "domainStatus");
CREATE INDEX IF NOT EXISTS "TenantDomain_tenantId_isPrimary_idx"
  ON "TenantDomain"("tenantId", "isPrimary");
CREATE INDEX IF NOT EXISTS "TenantDomain_domainStatus_verificationStatus_idx"
  ON "TenantDomain"("domainStatus", "verificationStatus");
CREATE INDEX IF NOT EXISTS "TenantDomain_sslStatus_sslExpiresAt_idx"
  ON "TenantDomain"("sslStatus", "sslExpiresAt");
CREATE INDEX IF NOT EXISTS "TenantDomain_expiresAt_idx"
  ON "TenantDomain"("expiresAt");

-- CreateTable DomainPolicy（平台单例）
CREATE TABLE IF NOT EXISTS "DomainPolicy" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "systemDomainSuffix" TEXT,
    "allowSystemSubdomain" BOOLEAN NOT NULL DEFAULT true,
    "allowCustomDomains" BOOLEAN NOT NULL DEFAULT true,
    "allowExternalDomains" BOOLEAN NOT NULL DEFAULT true,
    "requireReview" BOOLEAN NOT NULL DEFAULT true,
    "maxDomainsPerTenant" INTEGER NOT NULL DEFAULT 10,
    "maxCustomDomainsPerTenant" INTEGER NOT NULL DEFAULT 5,
    "reservedWords" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "verificationTokenTtlHours" INTEGER NOT NULL DEFAULT 72,
    "sslExpiryWarningDays" INTEGER NOT NULL DEFAULT 30,
    "domainExpiryWarningDays" INTEGER NOT NULL DEFAULT 30,
    "redirectOldDomains" BOOLEAN NOT NULL DEFAULT true,
    "updatedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DomainPolicy_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DomainPolicy_singleton" CHECK ("id" = 1),
    CONSTRAINT "DomainPolicy_quotas_positive" CHECK (
      "maxDomainsPerTenant" >= 1 AND "maxCustomDomainsPerTenant" >= 0
      AND "verificationTokenTtlHours" BETWEEN 1 AND 720
      AND "sslExpiryWarningDays" BETWEEN 0 AND 365
      AND "domainExpiryWarningDays" BETWEEN 0 AND 365
    )
);
INSERT INTO "DomainPolicy" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING;

-- CreateTable DomainEvent（追加式审计，tenantId 为事件时租户快照）
CREATE TABLE IF NOT EXISTS "DomainEvent" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "domainId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "actorType" TEXT NOT NULL DEFAULT 'USER',
    "actorId" TEXT,
    "fromStatus" TEXT,
    "toStatus" TEXT,
    "detail" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DomainEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "DomainEvent_tenantId_createdAt_idx"
  ON "DomainEvent"("tenantId", "createdAt");
CREATE INDEX IF NOT EXISTS "DomainEvent_domainId_createdAt_idx"
  ON "DomainEvent"("domainId", "createdAt");
CREATE INDEX IF NOT EXISTS "DomainEvent_eventType_createdAt_idx"
  ON "DomainEvent"("eventType", "createdAt");
DO $$ BEGIN
  ALTER TABLE "DomainEvent" ADD CONSTRAINT "DomainEvent_domainId_fkey"
    FOREIGN KEY ("domainId") REFERENCES "TenantDomain"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- RLS：DomainEvent 按租户隔离（与 AuditLog 相同模式）。
-- 平台侧跨租户统计基于 TenantDomain 计算，不依赖绕过 DomainEvent 的 RLS；
-- 平台对某域名写事件时，API 以该域名所属租户上下文执行事务。
ALTER TABLE "DomainEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "DomainEvent" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "DomainEvent_tenant_isolation" ON "DomainEvent";
CREATE POLICY "DomainEvent_tenant_isolation" ON "DomainEvent"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

-- 最小授权（角色不存在时跳过，兼容本地单用户开发库）。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE "TenantDomain" TO llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "DomainPolicy" TO llx_app;
    GRANT SELECT, INSERT ON TABLE "DomainEvent" TO llx_app;
  END IF;
END $$;

COMMENT ON TABLE "DomainPolicy" IS '平台域名策略单例（id=1）；无 RLS，授权由 API 平台权限校验负责';
COMMENT ON TABLE "DomainEvent" IS '域名生命周期追加式审计；RLS 按 tenantId 隔离，运行时角色无 UPDATE/DELETE';
COMMENT ON COLUMN "TenantDomain"."verificationToken" IS '历史兼容列，已停用：新代码只写 verificationTokenHash，禁止写入明文';
