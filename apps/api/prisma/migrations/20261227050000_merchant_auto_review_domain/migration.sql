-- 前向迁移：商家申请自动通过 + 违禁词总部 CRUD + 商家/分站域名后缀分池。
--
-- 1. SystemDomainSuffix.purpose：BRANCH=分站后缀池（默认 example.com），
--    MERCHANT=商家后缀池（默认 example.net）；存量行回填 BRANCH，
--    默认位改为每池至多一个（部分唯一索引按 purpose），seed 商家默认
--    后缀 example.net；分站默认后缀缺失时补 example.com（不覆盖总部已
--    配置的其它分站默认后缀）。
-- 2. ForbiddenWord：总部后台增删改启停的违禁词表。商家申请资料命中
--    任一启用词时不自动通过、转人工审核；未命中提交即自动通过。
--    平台配置表，无 RLS（同 SystemDomainSuffix 先例），API 平台权限
--    校验负责；llx_app 需 DELETE（总部删除词条），仅限本表。
-- 3. MerchantApplication 商家域名预留列（domainPrefix/domainSuffix/
--    hostname 唯一）+ reviewMode（AUTO/MANUAL）+ matchedForbiddenWords
--    命中清单；Merchant 独立后台关联列（shopTenantId/hostname 唯一/
--    domainSuffix）。审核通过同事务自动生成子租户+店主成员+品牌+主
--    域名（无套餐订阅）；存量商家为空，管理员再次审核通过时补生成，
--    本迁移不批量建店、不改写存量域名。
--
-- 回滚：先停用自动通过与违禁词后台，再 DROP ForbiddenWord 与新增列/
-- 索引、恢复单默认部分唯一索引；已生成的商家子租户/域名属经营数据，
-- 回滚前须导出核对，不得直接删除。

-- ── 域名后缀分池 ────────────────────────────────────────────────────
ALTER TABLE "SystemDomainSuffix" ADD COLUMN IF NOT EXISTS "purpose" TEXT NOT NULL DEFAULT 'BRANCH';
UPDATE "SystemDomainSuffix" SET "purpose" = 'BRANCH' WHERE "purpose" IS NULL OR "purpose" NOT IN ('BRANCH', 'MERCHANT');
ALTER TABLE "SystemDomainSuffix" DROP CONSTRAINT IF EXISTS "SystemDomainSuffix_purpose_check";
ALTER TABLE "SystemDomainSuffix" ADD CONSTRAINT "SystemDomainSuffix_purpose_check"
  CHECK ("purpose" IN ('BRANCH', 'MERCHANT'));
DROP INDEX IF EXISTS "SystemDomainSuffix_single_default_idx";
CREATE UNIQUE INDEX IF NOT EXISTS "SystemDomainSuffix_single_default_per_purpose_idx"
  ON "SystemDomainSuffix"("purpose") WHERE "isDefault";
CREATE INDEX IF NOT EXISTS "SystemDomainSuffix_purpose_enabled_sortOrder_idx"
  ON "SystemDomainSuffix"("purpose", "enabled", "sortOrder");

-- 商家默认后缀 example.net：已存在同后缀行时只纠正用途（若它曾被当作
-- 分站后缀且是分站默认，先取消其默认位并把分站默认让给排序最前的启用项）。
DO $$
DECLARE
  v_was_branch_default boolean;
BEGIN
  SELECT ("purpose" = 'BRANCH' AND "isDefault") INTO v_was_branch_default
  FROM "SystemDomainSuffix" WHERE "suffix" = 'example.net';
  IF v_was_branch_default THEN
    UPDATE "SystemDomainSuffix" SET "isDefault" = false WHERE "suffix" = 'example.net';
    UPDATE "SystemDomainSuffix" SET "isDefault" = true
    WHERE "id" = (
      SELECT "id" FROM "SystemDomainSuffix"
      WHERE "purpose" = 'BRANCH' AND "enabled" AND "suffix" <> 'example.net'
      ORDER BY "sortOrder" ASC, "createdAt" ASC LIMIT 1
    );
  END IF;
END $$;
INSERT INTO "SystemDomainSuffix" ("id", "suffix", "purpose", "enabled", "isDefault", "sortOrder")
VALUES ('seed-example-online-merchant', 'example.net', 'MERCHANT', true, true, 0)
ON CONFLICT ("suffix") DO UPDATE SET "purpose" = 'MERCHANT', "enabled" = true;
-- 商家池无默认项时把 example.net 设为默认（上一步冲突更新未设默认位）。
UPDATE "SystemDomainSuffix" SET "isDefault" = true
WHERE "suffix" = 'example.net'
  AND NOT EXISTS (
    SELECT 1 FROM "SystemDomainSuffix" WHERE "purpose" = 'MERCHANT' AND "isDefault"
  );
-- 分站池为空/无启用项时补 example.com；已有分站配置不覆盖。
INSERT INTO "SystemDomainSuffix" ("id", "suffix", "purpose", "enabled", "isDefault", "sortOrder")
SELECT 'seed-example-icu-branch', 'example.com', 'BRANCH', true, true, 0
WHERE NOT EXISTS (
  SELECT 1 FROM "SystemDomainSuffix" WHERE "purpose" = 'BRANCH' AND "enabled"
)
ON CONFLICT ("suffix") DO NOTHING;

-- ── 违禁词表 ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "ForbiddenWord" (
    "id" TEXT NOT NULL,
    "word" TEXT NOT NULL,
    "category" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,
    "createdByUserId" TEXT,
    "updatedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ForbiddenWord_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ForbiddenWord_word_check" CHECK (
      length(trim("word")) BETWEEN 1 AND 64 AND "word" = lower("word")
    )
);
CREATE UNIQUE INDEX IF NOT EXISTS "ForbiddenWord_word_key" ON "ForbiddenWord"("word");
CREATE INDEX IF NOT EXISTS "ForbiddenWord_enabled_createdAt_idx"
  ON "ForbiddenWord"("enabled", "createdAt");

-- ── 商家申请域名预留与自动审核留痕 ──────────────────────────────────
ALTER TABLE "MerchantApplication" ADD COLUMN IF NOT EXISTS "domainPrefix" TEXT;
ALTER TABLE "MerchantApplication" ADD COLUMN IF NOT EXISTS "domainSuffix" TEXT;
ALTER TABLE "MerchantApplication" ADD COLUMN IF NOT EXISTS "hostname" TEXT;
ALTER TABLE "MerchantApplication" ADD COLUMN IF NOT EXISTS "reviewMode" TEXT NOT NULL DEFAULT 'MANUAL';
ALTER TABLE "MerchantApplication" ADD COLUMN IF NOT EXISTS "matchedForbiddenWords" JSONB;
ALTER TABLE "MerchantApplication" DROP CONSTRAINT IF EXISTS "MerchantApplication_review_mode_check";
ALTER TABLE "MerchantApplication" ADD CONSTRAINT "MerchantApplication_review_mode_check"
  CHECK ("reviewMode" IN ('AUTO', 'MANUAL'));
CREATE UNIQUE INDEX IF NOT EXISTS "MerchantApplication_hostname_key"
  ON "MerchantApplication"("hostname");

-- ── 商家独立后台关联 ────────────────────────────────────────────────
ALTER TABLE "Merchant" ADD COLUMN IF NOT EXISTS "shopTenantId" TEXT;
ALTER TABLE "Merchant" ADD COLUMN IF NOT EXISTS "hostname" TEXT;
ALTER TABLE "Merchant" ADD COLUMN IF NOT EXISTS "domainSuffix" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "Merchant_shopTenantId_key" ON "Merchant"("shopTenantId");
CREATE UNIQUE INDEX IF NOT EXISTS "Merchant_hostname_key" ON "Merchant"("hostname");
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'Merchant_shopTenantId_fkey'
  ) THEN
    ALTER TABLE "Merchant" ADD CONSTRAINT "Merchant_shopTenantId_fkey"
      FOREIGN KEY ("shopTenantId") REFERENCES "Tenant" ("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

-- 最小授权（角色不存在时跳过，兼容本地单用户开发库）。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "ForbiddenWord" TO llx_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "SystemDomainSuffix" TO llx_app;
  END IF;
  -- llx_platform 不授本表：违禁词/后缀 CRUD 与商家申请均走 llx_app。
END $$;

COMMENT ON TABLE "ForbiddenWord" IS '违禁词：总部后台 CRUD，商家申请命中启用词转人工审核，未命中自动通过';
COMMENT ON COLUMN "SystemDomainSuffix"."purpose" IS 'BRANCH=分站后缀池（默认 example.com）；MERCHANT=商家后缀池（默认 example.net）';
COMMENT ON COLUMN "MerchantApplication"."reviewMode" IS 'AUTO=未命中违禁词自动通过；MANUAL=命中违禁词转人工';
COMMENT ON COLUMN "Merchant"."shopTenantId" IS '审核通过自动生成的商家独立后台子租户（无套餐订阅）';
