-- 分站自助申请补齐站点设置：SEO 与后台管理员账号。
-- adminPasswordHash 只存 Argon2id 哈希，接口永不回显；开通后即清空。
ALTER TABLE "StoreApplication" ADD COLUMN IF NOT EXISTS "seoTitle" TEXT;
ALTER TABLE "StoreApplication" ADD COLUMN IF NOT EXISTS "seoDescription" TEXT;
ALTER TABLE "StoreApplication" ADD COLUMN IF NOT EXISTS "seoKeywords" TEXT;
ALTER TABLE "StoreApplication" ADD COLUMN IF NOT EXISTS "adminEmail" TEXT;
ALTER TABLE "StoreApplication" ADD COLUMN IF NOT EXISTS "adminPasswordHash" TEXT;
