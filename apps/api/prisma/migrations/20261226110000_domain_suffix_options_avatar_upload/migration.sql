-- 前向迁移：申请分站可选域名后缀列表 + 头像直传资产引用。
-- 1. SystemDomainSuffix：总部后台可增删、启停、设默认、排序；
--    客户申请时从启用列表选择，提交由服务端按本表校验。
--    seed 取存量 DomainPolicy.systemDomainSuffix（为空则 example.com）为默认启用项，
--    保证升级后可选后缀与升级前实际分配后缀一致，不静默改变域名。
-- 2. StoreApplication.domainSuffix：客户所选后缀快照，存量按 hostname 回填；
--    avatarAssetId：本人直传头像资产引用，avatarUrl 改为服务端派生快照，
--    接口不再接受客户填写的头像链接（存量链接行保留展示，不回填资产）。
-- 本迁移只新增表/列与 seed，不改写、不删除任何存量域名与申请。

CREATE TABLE IF NOT EXISTS "SystemDomainSuffix" (
    "id" TEXT NOT NULL,
    "suffix" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdByUserId" TEXT,
    "updatedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SystemDomainSuffix_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SystemDomainSuffix_suffix_format" CHECK (
      "suffix" = lower("suffix")
      AND "suffix" ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
      AND length("suffix") <= 253
    ),
    CONSTRAINT "SystemDomainSuffix_default_enabled" CHECK (NOT "isDefault" OR "enabled")
);
CREATE UNIQUE INDEX IF NOT EXISTS "SystemDomainSuffix_suffix_key"
  ON "SystemDomainSuffix"("suffix");
CREATE INDEX IF NOT EXISTS "SystemDomainSuffix_enabled_sortOrder_idx"
  ON "SystemDomainSuffix"("enabled", "sortOrder");
-- 至多一个默认后缀（部分唯一索引）。
CREATE UNIQUE INDEX IF NOT EXISTS "SystemDomainSuffix_single_default_idx"
  ON "SystemDomainSuffix"("isDefault") WHERE "isDefault";

INSERT INTO "SystemDomainSuffix" ("id", "suffix", "enabled", "isDefault", "sortOrder")
SELECT
  'seed-' || md5(COALESCE(NULLIF(lower(trim("systemDomainSuffix")), ''), 'example.com')),
  COALESCE(NULLIF(lower(trim("systemDomainSuffix")), ''), 'example.com'),
  true, true, 0
FROM "DomainPolicy" WHERE "id" = 1
ON CONFLICT ("suffix") DO NOTHING;
-- DomainPolicy 单例行缺失的库兜底 seed 默认后缀。
INSERT INTO "SystemDomainSuffix" ("id", "suffix", "enabled", "isDefault", "sortOrder")
SELECT 'seed-example-icu', 'example.com', true, true, 0
WHERE NOT EXISTS (SELECT 1 FROM "SystemDomainSuffix")
ON CONFLICT ("suffix") DO NOTHING;

ALTER TABLE "StoreApplication" ADD COLUMN IF NOT EXISTS "domainSuffix" TEXT;
ALTER TABLE "StoreApplication" ADD COLUMN IF NOT EXISTS "avatarAssetId" TEXT;
-- 存量回填：hostname 去掉首段前缀即所选后缀；已释放行形如
-- abc.example.com.released.<id>，先剥离 released 尾巴再取后缀。
UPDATE "StoreApplication"
SET "domainSuffix" = substring(
      regexp_replace("hostname", '\.released\.[^.]+$', '')
      FROM position('.' IN regexp_replace("hostname", '\.released\.[^.]+$', '')) + 1
    )
WHERE "domainSuffix" IS NULL
  AND position('.' IN "hostname") > 0;

-- 最小授权（角色不存在时跳过，兼容本地单用户开发库）。
-- 后缀表为平台配置（同 DomainPolicy 先例，无 RLS，API 平台权限校验负责）；
-- 增删启停均经总部接口，故 llx_app 需 DELETE，仅限本表。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "SystemDomainSuffix" TO llx_app;
  END IF;
END $$;

COMMENT ON TABLE "SystemDomainSuffix" IS '申请分站可选系统域名后缀：后台增删启停设默认，客户选择后服务端校验；删除/停用不影响已分配域名';
COMMENT ON COLUMN "StoreApplication"."domainSuffix" IS '客户申请时选择的域名后缀快照';
COMMENT ON COLUMN "StoreApplication"."avatarAssetId" IS '本人直传头像资产 id（UserAvatarAsset）；avatarUrl 为服务端派生快照，不接受填写链接';
