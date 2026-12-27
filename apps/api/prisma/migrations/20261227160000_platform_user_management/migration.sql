-- 总部用户权限：已注册用户列表需要跨店只读 TenantMember（显示每个用户
-- 在各店铺的成员角色）。原 TenantMember_platform 策略只放行当前租户
-- 行（开店事务用），此处新增仅 SELECT 的平台策略；INSERT 仍受原
-- 租户条件策略约束，成员角色/状态写回走对应租户事务（llx_app），
-- 不给 llx_platform 增加 UPDATE/DELETE。入口路由先做
-- platform.users.read/manage 校验，普通租户身份无法触发。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_platform') THEN
    RAISE NOTICE 'llx_platform 不存在，跳过平台用户管理策略；预建角色后重跑 db-init.sql 补齐';
    RETURN;
  END IF;

  DROP POLICY IF EXISTS "TenantMember_platform_select" ON "TenantMember";
  CREATE POLICY "TenantMember_platform_select" ON "TenantMember"
    FOR SELECT TO llx_platform
    USING (true);

  GRANT SELECT ON TABLE "TenantMember" TO llx_platform;
END $$;
