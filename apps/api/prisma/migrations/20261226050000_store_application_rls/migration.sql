-- 前向迁移：StoreApplication B-U 隔离（用户所有权 + 平台）与邀请码明文整改。
-- 依据：docs/StoreApplication专项审计报告.md 第 6 节、docs/StoreApplication隔离整改报告.md。
-- 禁止修改历史迁移，本迁移为唯一新增；未获生产部署批准前不得在生产执行。
--
-- 代码前置条件（必须先于本迁移部署，否则功能会被 RLS 拦截）：
--   1. 本人路径（幂等回放/创建/我的申请/取消/NEW 订单前置校验）已全部
--      改入 withUserTransaction（事务级 app.current_user_id），裸
--      prisma.storeApplication 已清零并有静态守卫（check-rls-access.mjs）；
--   2. hostname 全局判定/释放已改走 llx_platform 独立 client 窄 select
--      与条件更新（updateMany 固定原 hostname + 可释放状态，APPROVED
--      永不释放），释放与 PlatformAuditLog 同事务；
--   3. 创建申请不再写 inviteCode，只存 parentTenantId。
--
-- 角色前置条件：全新安装须先执行 scripts/db-init.sql 预建 llx_app 与
-- llx_platform 再迁移。本迁移对 llx_platform 策略/授权条件执行：角色
-- 缺失时跳过并 NOTICE，之后预建角色并重跑 db-init.sql 可补齐平台策略
-- 与授权（db-init 为收敛口径）；补齐前平台路径被 RLS 拒绝（失败关闭）。
--
-- 回滚：DROP 本迁移四条策略 + NO FORCE/DISABLE RLS 可恢复无 RLS 状态，
-- 但 inviteCode 列删除不可逆（明文凭据不应恢复）；回滚须经批准、先备份、
-- 隔离库演练，且不得长期停留无 RLS 状态。

-- ── 邀请码明文整改：删除列，存量明文随列一并销毁 ────────────────────
-- 上级关系保留 parentTenantId；邀请码本身仍在 Tenant.inviteCode，
-- 申请行不再复制保存开子店凭据。
ALTER TABLE "StoreApplication" DROP COLUMN IF EXISTS "inviteCode";

-- ── B-U RLS：启用 + 强制（表所有者亦受约束） ────────────────────────
ALTER TABLE "StoreApplication" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "StoreApplication" FORCE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE "StoreApplication" FROM PUBLIC;

-- llx_app 本人策略（不写 TO，对所有非 BYPASSRLS 角色生效；平台角色
-- 另有下方 TO llx_platform 策略， permissive 策略取并集）。
-- 无 app.current_user_id 上下文时 SELECT 0 行、INSERT/UPDATE 被拒。
DROP POLICY IF EXISTS "StoreApplication_owner_select" ON "StoreApplication";
CREATE POLICY "StoreApplication_owner_select" ON "StoreApplication"
  FOR SELECT
  USING ("userId" = NULLIF(current_setting('app.current_user_id', true), ''));

-- 本人只能以 PENDING_PAYMENT 创建申请，且不得预填建店/审核字段：
-- 伪造 APPROVED、createdTenantId、reviewedByUserId、reviewNote 均被拒。
DROP POLICY IF EXISTS "StoreApplication_owner_insert" ON "StoreApplication";
CREATE POLICY "StoreApplication_owner_insert" ON "StoreApplication"
  FOR INSERT
  WITH CHECK (
    "userId" = NULLIF(current_setting('app.current_user_id', true), '')
    AND "status" = 'PENDING_PAYMENT'
    AND "createdTenantId" IS NULL
    AND "reviewedByUserId" IS NULL
    AND "reviewNote" IS NULL
  );

-- 本人只能更新自己的待付申请（取消路径），目标状态仅
-- PENDING_PAYMENT/CANCELLED；自置 APPROVED/EXPIRED、回填
-- createdTenantId/reviewedByUserId 均被 WITH CHECK 拒绝；
-- 已 APPROVED/EXPIRED/CANCELLED 行 USING 不放行，不可再改。
DROP POLICY IF EXISTS "StoreApplication_owner_update" ON "StoreApplication";
CREATE POLICY "StoreApplication_owner_update" ON "StoreApplication"
  FOR UPDATE
  USING (
    "userId" = NULLIF(current_setting('app.current_user_id', true), '')
    AND "status" = 'PENDING_PAYMENT'
  )
  WITH CHECK (
    "userId" = NULLIF(current_setting('app.current_user_id', true), '')
    AND "status" IN ('PENDING_PAYMENT', 'CANCELLED')
    AND "createdTenantId" IS NULL
    AND "reviewedByUserId" IS NULL
  );

-- 无 DELETE 策略：任何角色经 RLS 均不可删；授权层亦不授 DELETE。

-- ── 授权收窄 ────────────────────────────────────────────────────────
-- llx_app：SELECT/INSERT/UPDATE（行与状态范围由上方本人策略收窄）。
-- llx_platform：表级 SELECT + 列级 UPDATE，仅平台实际改写的五列
-- （释放/扫描改 status+hostname，确认建店改 status+createdTenantId+
-- reviewedByUserId，updatedAt 为 Prisma @updatedAt 自动写入列）；
-- 不授 INSERT/DELETE，平台不能伪造申请、不能删申请。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    REVOKE ALL PRIVILEGES ON TABLE "StoreApplication" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "StoreApplication" TO llx_app;
  ELSE
    RAISE NOTICE 'llx_app 不存在，跳过 StoreApplication 本人授权；预建角色后重跑 db-init.sql 收敛';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_platform') THEN
    DROP POLICY IF EXISTS "StoreApplication_platform" ON "StoreApplication";
    CREATE POLICY "StoreApplication_platform" ON "StoreApplication" TO llx_platform
      USING (true) WITH CHECK (true);
    REVOKE ALL PRIVILEGES ON TABLE "StoreApplication" FROM llx_platform;
    GRANT SELECT ON TABLE "StoreApplication" TO llx_platform;
    GRANT UPDATE ("status", "hostname", "createdTenantId", "reviewedByUserId", "updatedAt")
      ON TABLE "StoreApplication" TO llx_platform;
  ELSE
    RAISE NOTICE 'llx_platform 不存在，跳过 StoreApplication 平台策略与授权；预建角色后重跑 db-init.sql 补齐，补齐前平台路径将被 RLS 拒绝（失败关闭）';
  END IF;
END $$;
