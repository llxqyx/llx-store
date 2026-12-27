-- 第三阶段个人设置：用户归属头像资产 + 通知分类（前向迁移，不改历史迁移）。
-- 头像资产归属 User 本人而非 Tenant：总部管理员无店铺上下文也可上传；
-- 完成阶段仍走魔数校验、病毒扫描 fail-closed 与图片重编码剥离 EXIF，
-- 只有 READY 资产可写入 User.avatarUrl 并经公开接口读取。
-- Notification.category 供发送端按个人偏好过滤；SECURITY 恒开，
-- 历史行默认 SYSTEM，带 orderId 的历史行在发送端仍按 ORDER 判定。
-- 未获生产部署批准前不得在生产执行；回滚须先备份并在隔离库演练，
-- 删除 UserAvatarAsset 会丢失头像资产审计行，User.avatarUrl 需同步清理。

ALTER TABLE "Notification"
  ADD COLUMN "category" TEXT NOT NULL DEFAULT 'SYSTEM';
ALTER TABLE "Notification"
  ADD CONSTRAINT "Notification_category_check"
  CHECK ("category" IN ('ORDER', 'SYSTEM', 'MARKETING', 'SECURITY'));
CREATE INDEX "Notification_userId_category_status_idx"
  ON "Notification"("userId", "category", "status");

CREATE TABLE "UserAvatarAsset" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "bucket" TEXT,
    "objectKey" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT,
    "publicUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserAvatarAsset_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "UserAvatarAsset_status_check"
      CHECK ("status" IN ('PENDING', 'PENDING_SCAN', 'READY', 'REJECTED', 'REVOKED')),
    CONSTRAINT "UserAvatarAsset_content_type_check"
      CHECK ("contentType" IN ('image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif')),
    CONSTRAINT "UserAvatarAsset_size_check"
      CHECK ("sizeBytes" > 0 AND "sizeBytes" <= 5242880)
);

CREATE UNIQUE INDEX "UserAvatarAsset_objectKey_key"
  ON "UserAvatarAsset"("objectKey");
CREATE INDEX "UserAvatarAsset_userId_status_createdAt_idx"
  ON "UserAvatarAsset"("userId", "status", "createdAt");

ALTER TABLE "UserAvatarAsset"
  ADD CONSTRAINT "UserAvatarAsset_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- 用户所有权 RLS：本人路径必须经 withUserTransaction 设置
-- app.current_user_id。SELECT 另保留与 StorageAsset 相同的令牌读策略：
-- 本地直传令牌只含 assetId，服务端验签后需先按 id 读行才能确定
-- 所有者并设置 GUC；应用层公开接口只查 READY，直传接口只认验签
-- 通过的 assetId。INSERT/UPDATE 严格限本人，无 DELETE 策略，
-- 拒绝/移除只改状态或清 User.avatarUrl，资产行保留作审计。
ALTER TABLE "UserAvatarAsset" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "UserAvatarAsset" FORCE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE "UserAvatarAsset" FROM PUBLIC;

DROP POLICY IF EXISTS "UserAvatarAsset_token_read" ON "UserAvatarAsset";
CREATE POLICY "UserAvatarAsset_token_read" ON "UserAvatarAsset"
  FOR SELECT USING (true);

DROP POLICY IF EXISTS "UserAvatarAsset_owner_insert" ON "UserAvatarAsset";
CREATE POLICY "UserAvatarAsset_owner_insert" ON "UserAvatarAsset"
  FOR INSERT
  WITH CHECK ("userId" = NULLIF(current_setting('app.current_user_id', true), ''));

DROP POLICY IF EXISTS "UserAvatarAsset_owner_update" ON "UserAvatarAsset";
CREATE POLICY "UserAvatarAsset_owner_update" ON "UserAvatarAsset"
  FOR UPDATE
  USING ("userId" = NULLIF(current_setting('app.current_user_id', true), ''))
  WITH CHECK ("userId" = NULLIF(current_setting('app.current_user_id', true), ''));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    REVOKE ALL PRIVILEGES ON TABLE "UserAvatarAsset" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "UserAvatarAsset" TO llx_app;
  ELSE
    RAISE NOTICE 'llx_app 不存在，跳过 UserAvatarAsset 授权；预建角色后重跑 db-init.sql 收敛';
  END IF;
END $$;
