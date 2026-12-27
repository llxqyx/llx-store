-- 用户管理补齐：管理员删除账号（软删除匿名化）与账号积分跨店只读。
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_platform') THEN
    RAISE NOTICE 'llx_platform 不存在，跳过积分平台只读策略；预建角色后重跑 db-init.sql 补齐';
    RETURN;
  END IF;

  DROP POLICY IF EXISTS "PointAccount_platform_select" ON "PointAccount";
  CREATE POLICY "PointAccount_platform_select" ON "PointAccount"
    FOR SELECT TO llx_platform
    USING (true);

  GRANT SELECT ON TABLE "PointAccount" TO llx_platform;
END $$;
