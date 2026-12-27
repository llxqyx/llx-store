-- 上传资产扫描状态标记：SCANNED_OK / UNSCANNED_REENCODED / NOT_SCANNED。
-- 图片在 ClamAV 未配置时经魔数校验与重编码后放行并标记未扫描；
-- 非图片仍 fail-closed。存量行统一 NOT_SCANNED，不冒充已扫描。
ALTER TABLE "StorageAsset" ADD COLUMN IF NOT EXISTS "scanStatus" TEXT NOT NULL DEFAULT 'NOT_SCANNED';
ALTER TABLE "UserAvatarAsset" ADD COLUMN IF NOT EXISTS "scanStatus" TEXT NOT NULL DEFAULT 'NOT_SCANNED';
