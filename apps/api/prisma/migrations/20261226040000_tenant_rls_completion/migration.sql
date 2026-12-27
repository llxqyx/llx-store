-- 前向迁移：补齐 40 张含 tenantId 表的 RLS（A 类 34 + B 类 5 + C 类 1）。
-- 依据：docs/租户表RLS审计清单.md。禁止修改历史迁移，本迁移为唯一新增。
--
-- 代码前置条件（必须先于本迁移部署，否则功能会被 RLS 拦截）：
--   1. A 类表访问已全部改入 withTenantTransaction（事务级
--      app.current_tenant_id），裸 prisma.<A类模型> 已清零并有静态扫描守卫；
--   2. B 类平台路径改走 llx_platform 独立 client（PLATFORM_DATABASE_URL），
--      用户所有权路径改入 withUserTransaction（app.current_user_id）；
--   3. jobs 租户路径不再暴露 tenantId IS NULL 的平台行。
--
-- 角色前置条件：全新安装须先执行 scripts/db-init.sql（或一键脚本
-- scripts/db-fresh-install.sh）预建 llx_app 与 llx_platform 再迁移；
-- 历史迁移存在无条件 GRANT ... TO llx_app，角色缺失会在历史迁移处失败。
-- 本迁移对 llx_platform 策略/授权做条件执行：角色缺失时跳过并 NOTICE，
-- 之后预建角色并重跑 db-init.sql 可补齐平台策略与授权（db-init 为收敛口径）。
--
-- 回滚：见 scripts/db-rls-rollback.sql（DROP POLICY + DISABLE RLS +
-- 恢复授权），须在隔离库演练后经批准执行；回滚会重新暴露跨租户面，
-- 仅作故障处置，不得长期停留。

-- ── A 类（34 张）：标准租户隔离，与既有 65 张 RLS 表同构 ──────────────
-- 策略不写 TO 子句：对所有非 BYPASSRLS 角色生效，表所有者因 FORCE 受约束。
-- 无租户上下文时 SELECT 返回 0 行、INSERT/UPDATE 违反 WITH CHECK（42501）。
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'MerchantApplication',
    'ContentPage',
    'Advertisement',
    'FinanceLedgerEntry',
    'Warehouse',
    'ApiKey',
    'WebhookEndpoint',
    'UserMessage',
    'OrganizationUnit',
    'ProductBrand',
    'WarehouseStock',
    'InventoryMovement',
    'DeveloperApp',
    'ApiUsageLog',
    'WebhookDelivery',
    'PluginInstallation',
    'ReferralProfile',
    'BrowseHistory',
    'StoreFavorite',
    'FinanceApproval',
    'PurchaseOrder',
    'SupplierPayment',
    'SupplierReview',
    'AfterSalesCase',
    'FundAccount',
    'FundSplit',
    'CustomerFollowUp',
    'WarehouseZone',
    'InventoryBatch',
    'SupplierQuote',
    'AutomationRule',
    'AutomationLog',
    'SecurityEvent',
    'MerchantSubOrder'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I '
      'USING ("tenantId" = NULLIF(current_setting(''app.current_tenant_id'', true), '''')) '
      'WITH CHECK ("tenantId" = NULLIF(current_setting(''app.current_tenant_id'', true), ''''))',
      t || '_tenant_isolation', t
    );
    EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I FROM PUBLIC', t);
  END LOOP;
END $$;

-- A 类授权按实际代码路径收窄（追加式表不授予 UPDATE/DELETE，
-- StoreFavorite 是唯一需要 DELETE 者）。先 REVOKE 再 GRANT，
-- 撤销默认权限/历史全表授权带入的多余权限。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    REVOKE ALL PRIVILEGES ON TABLE "MerchantApplication" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "MerchantApplication" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "ContentPage" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "ContentPage" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "Advertisement" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "Advertisement" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "FinanceLedgerEntry" FROM llx_app;
    GRANT SELECT, INSERT ON TABLE "FinanceLedgerEntry" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "Warehouse" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "Warehouse" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "ApiKey" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "ApiKey" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "WebhookEndpoint" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "WebhookEndpoint" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "UserMessage" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "UserMessage" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "OrganizationUnit" FROM llx_app;
    GRANT SELECT, INSERT ON TABLE "OrganizationUnit" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "ProductBrand" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "ProductBrand" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "WarehouseStock" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "WarehouseStock" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "InventoryMovement" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "InventoryMovement" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "DeveloperApp" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "DeveloperApp" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "ApiUsageLog" FROM llx_app;
    GRANT SELECT, INSERT ON TABLE "ApiUsageLog" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "WebhookDelivery" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "WebhookDelivery" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "PluginInstallation" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "PluginInstallation" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "ReferralProfile" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "ReferralProfile" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "BrowseHistory" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "BrowseHistory" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "StoreFavorite" FROM llx_app;
    GRANT SELECT, INSERT, DELETE ON TABLE "StoreFavorite" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "FinanceApproval" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "FinanceApproval" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "PurchaseOrder" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "PurchaseOrder" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "SupplierPayment" FROM llx_app;
    GRANT SELECT, INSERT ON TABLE "SupplierPayment" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "SupplierReview" FROM llx_app;
    GRANT SELECT, INSERT ON TABLE "SupplierReview" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "AfterSalesCase" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "AfterSalesCase" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "FundAccount" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "FundAccount" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "FundSplit" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "FundSplit" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "CustomerFollowUp" FROM llx_app;
    GRANT SELECT, INSERT ON TABLE "CustomerFollowUp" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "WarehouseZone" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "WarehouseZone" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "InventoryBatch" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "InventoryBatch" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "SupplierQuote" FROM llx_app;
    GRANT SELECT, INSERT ON TABLE "SupplierQuote" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "AutomationRule" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "AutomationRule" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "AutomationLog" FROM llx_app;
    GRANT SELECT, INSERT ON TABLE "AutomationLog" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "SecurityEvent" FROM llx_app;
    GRANT SELECT, INSERT ON TABLE "SecurityEvent" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "MerchantSubOrder" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "MerchantSubOrder" TO llx_app;
  ELSE
    RAISE NOTICE 'llx_app 不存在，跳过 A 类授权收窄；预建角色后重跑 db-init.sql 收敛';
  END IF;
END $$;

-- ── B 类（5 张）：按角色拆分策略 ────────────────────────────────────
-- 租户/用户侧策略不写 TO（对所有角色生效，含平台角色在设了租户/用户
-- 上下文时）；平台侧策略 TO llx_platform 放行平台所需行与命令。
-- 平台权限由数据库角色区分，不使用可自设的 GUC 开关。
ALTER TABLE "JobDeadLetter" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "JobDeadLetter" FORCE ROW LEVEL SECURITY;
ALTER TABLE "JobAlert" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "JobAlert" FORCE ROW LEVEL SECURITY;
ALTER TABLE "StoreSubscription" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "StoreSubscription" FORCE ROW LEVEL SECURITY;
ALTER TABLE "PlatformSubscriptionOrder" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PlatformSubscriptionOrder" FORCE ROW LEVEL SECURITY;
ALTER TABLE "SubscriptionReminder" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SubscriptionReminder" FORCE ROW LEVEL SECURITY;

-- JobDeadLetter / JobAlert：租户只见本店行，NULL 平台行只归平台角色。
DROP POLICY IF EXISTS "JobDeadLetter_tenant" ON "JobDeadLetter";
CREATE POLICY "JobDeadLetter_tenant" ON "JobDeadLetter"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
DROP POLICY IF EXISTS "JobAlert_tenant" ON "JobAlert";
CREATE POLICY "JobAlert_tenant" ON "JobAlert"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

-- StoreSubscription：SELECT 放行本租户行或本人为 ACTIVE 成员的店铺行
-- （支撑「我的店铺」；EXISTS 子查询受 TenantMember 自身 RLS 约束，
-- 设了 current_user_id 时可读本人成员行，已在隔离库实测）；
-- UPDATE 仅本租户行，列范围靠下方列级授权收窄；INSERT/DELETE 不放行租户侧。
DROP POLICY IF EXISTS "StoreSubscription_tenant_select" ON "StoreSubscription";
CREATE POLICY "StoreSubscription_tenant_select" ON "StoreSubscription"
  FOR SELECT
  USING (
    "tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')
    OR EXISTS (
      SELECT 1 FROM "TenantMember" m
      WHERE m."tenantId" = "StoreSubscription"."tenantId"
        AND m."userId" = NULLIF(current_setting('app.current_user_id', true), '')
        AND m.status = 'ACTIVE'
    )
  );
DROP POLICY IF EXISTS "StoreSubscription_tenant_update" ON "StoreSubscription";
CREATE POLICY "StoreSubscription_tenant_update" ON "StoreSubscription"
  FOR UPDATE
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

-- PlatformSubscriptionOrder：以 userId 为所有权键（NEW 订单 tenantId 可空）。
DROP POLICY IF EXISTS "PlatformSubscriptionOrder_user" ON "PlatformSubscriptionOrder";
CREATE POLICY "PlatformSubscriptionOrder_user" ON "PlatformSubscriptionOrder"
  USING ("userId" = NULLIF(current_setting('app.current_user_id', true), ''))
  WITH CHECK ("userId" = NULLIF(current_setting('app.current_user_id', true), ''));

-- SubscriptionReminder：租户侧仅 SELECT 本店行（后台展示预留），不放行写。
DROP POLICY IF EXISTS "SubscriptionReminder_tenant_select" ON "SubscriptionReminder";
CREATE POLICY "SubscriptionReminder_tenant_select" ON "SubscriptionReminder"
  FOR SELECT
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

REVOKE ALL PRIVILEGES ON TABLE "JobDeadLetter" FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE "JobAlert" FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE "StoreSubscription" FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE "PlatformSubscriptionOrder" FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE "SubscriptionReminder" FROM PUBLIC;

-- B 类 llx_app 授权收窄。StoreSubscription 只给表级 SELECT 与
-- pendingPlanCode/pendingCycle/effectiveAt/autoRenew/updatedAt 列级 UPDATE
-- （updatedAt 为 Prisma @updatedAt 自动写入列）；生命周期列
-- planCode/status/currentPeriodEnd 等租户侧不可改写。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    REVOKE ALL PRIVILEGES ON TABLE "JobDeadLetter" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "JobDeadLetter" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "JobAlert" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "JobAlert" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "StoreSubscription" FROM llx_app;
    GRANT SELECT ON TABLE "StoreSubscription" TO llx_app;
    GRANT UPDATE ("pendingPlanCode", "pendingCycle", "effectiveAt", "autoRenew", "updatedAt")
      ON TABLE "StoreSubscription" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "PlatformSubscriptionOrder" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "PlatformSubscriptionOrder" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "SubscriptionReminder" FROM llx_app;
    GRANT SELECT ON TABLE "SubscriptionReminder" TO llx_app;
    -- StorePlan 套餐更新已改走平台 client，租户侧只保留读与 seed 建档。
    REVOKE UPDATE, DELETE ON TABLE "StorePlan" FROM llx_app;
  ELSE
    RAISE NOTICE 'llx_app 不存在，跳过 B 类授权收窄；预建角色后重跑 db-init.sql 收敛';
  END IF;
END $$;

-- ── llx_platform：平台策略与最小授权（角色存在时） ──────────────────
-- 平台事务边界（确认付款单事务写多表）的解法：给 TenantMember /
-- TenantBrand / AuditLog 加 TO llx_platform 且带 tenantId 等值条件的
-- 窄策略（事务内先 set_config 当前租户），禁止无条件 true 扩散到
-- 租户业务表；其余平台表为无 RLS 的平台表，按表授予最小权限。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_platform') THEN
    RAISE NOTICE 'llx_platform 不存在，跳过平台策略与授权；预建角色后重跑 db-init.sql 补齐，补齐前平台路径将被 RLS 拒绝（失败关闭）';
    RETURN;
  END IF;

  DROP POLICY IF EXISTS "JobDeadLetter_platform" ON "JobDeadLetter";
  CREATE POLICY "JobDeadLetter_platform" ON "JobDeadLetter" TO llx_platform
    USING (true) WITH CHECK (true);
  DROP POLICY IF EXISTS "JobAlert_platform" ON "JobAlert";
  CREATE POLICY "JobAlert_platform" ON "JobAlert" TO llx_platform
    USING (true) WITH CHECK (true);
  DROP POLICY IF EXISTS "StoreSubscription_platform" ON "StoreSubscription";
  CREATE POLICY "StoreSubscription_platform" ON "StoreSubscription" TO llx_platform
    USING (true) WITH CHECK (true);
  DROP POLICY IF EXISTS "PlatformSubscriptionOrder_platform" ON "PlatformSubscriptionOrder";
  CREATE POLICY "PlatformSubscriptionOrder_platform" ON "PlatformSubscriptionOrder" TO llx_platform
    USING (true) WITH CHECK (true);
  DROP POLICY IF EXISTS "SubscriptionReminder_platform" ON "SubscriptionReminder";
  CREATE POLICY "SubscriptionReminder_platform" ON "SubscriptionReminder" TO llx_platform
    USING (true) WITH CHECK (true);

  DROP POLICY IF EXISTS "TenantMember_platform" ON "TenantMember";
  CREATE POLICY "TenantMember_platform" ON "TenantMember" TO llx_platform
    USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
    WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
  DROP POLICY IF EXISTS "TenantBrand_platform" ON "TenantBrand";
  CREATE POLICY "TenantBrand_platform" ON "TenantBrand" TO llx_platform
    USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
    WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
  DROP POLICY IF EXISTS "AuditLog_platform" ON "AuditLog";
  CREATE POLICY "AuditLog_platform" ON "AuditLog" TO llx_platform
    USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
    WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

  REVOKE ALL PRIVILEGES ON TABLE "JobDeadLetter" FROM llx_platform;
  GRANT SELECT, INSERT, UPDATE ON TABLE "JobDeadLetter" TO llx_platform;
  REVOKE ALL PRIVILEGES ON TABLE "JobAlert" FROM llx_platform;
  GRANT SELECT, INSERT, UPDATE ON TABLE "JobAlert" TO llx_platform;
  REVOKE ALL PRIVILEGES ON TABLE "StoreSubscription" FROM llx_platform;
  GRANT SELECT, INSERT, UPDATE ON TABLE "StoreSubscription" TO llx_platform;
  REVOKE ALL PRIVILEGES ON TABLE "PlatformSubscriptionOrder" FROM llx_platform;
  GRANT SELECT, UPDATE ON TABLE "PlatformSubscriptionOrder" TO llx_platform;
  REVOKE ALL PRIVILEGES ON TABLE "SubscriptionReminder" FROM llx_platform;
  GRANT SELECT, INSERT, UPDATE ON TABLE "SubscriptionReminder" TO llx_platform;

  REVOKE ALL PRIVILEGES ON TABLE "TenantMember" FROM llx_platform;
  GRANT SELECT, INSERT ON TABLE "TenantMember" TO llx_platform;
  REVOKE ALL PRIVILEGES ON TABLE "TenantBrand" FROM llx_platform;
  GRANT SELECT, INSERT ON TABLE "TenantBrand" TO llx_platform;
  REVOKE ALL PRIVILEGES ON TABLE "AuditLog" FROM llx_platform;
  GRANT SELECT, INSERT ON TABLE "AuditLog" TO llx_platform;

  -- 无 RLS 的平台表：仅授予平台路径实际需要的权限，不授予 DELETE。
  REVOKE ALL PRIVILEGES ON TABLE "Tenant" FROM llx_platform;
  GRANT SELECT, INSERT, UPDATE ON TABLE "Tenant" TO llx_platform;
  REVOKE ALL PRIVILEGES ON TABLE "TenantDomain" FROM llx_platform;
  GRANT SELECT, INSERT, UPDATE ON TABLE "TenantDomain" TO llx_platform;
  REVOKE ALL PRIVILEGES ON TABLE "StoreApplication" FROM llx_platform;
  GRANT SELECT, UPDATE ON TABLE "StoreApplication" TO llx_platform;
  REVOKE ALL PRIVILEGES ON TABLE "StorePlan" FROM llx_platform;
  GRANT SELECT, INSERT, UPDATE ON TABLE "StorePlan" TO llx_platform;
  REVOKE ALL PRIVILEGES ON TABLE "PlatformAuditLog" FROM llx_platform;
  GRANT SELECT, INSERT ON TABLE "PlatformAuditLog" TO llx_platform;
  -- 确认付款事务 include 订单用户邮箱：仅 id/email 两列 SELECT。
  REVOKE ALL PRIVILEGES ON TABLE "User" FROM llx_platform;
  GRANT SELECT ("id", "email") ON TABLE "User" TO llx_platform;
END $$;

-- ── C 类（1 张）：TenantDomain 维持无 RLS ───────────────────────────
-- Host 解析在租户上下文之前、全局唯一扫描、平台跨店管理与转移改写
-- tenantId 均与单租户策略冲突（见审计清单第 6 节）；替代控制为
-- 应用层 tenantId 过滤/归属判定 + 序列化不回显验证令牌 + 审计。
-- 本迁移仅收窄授权：代码无删除路径，解绑靠状态字段。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    REVOKE DELETE ON TABLE "TenantDomain" FROM llx_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_platform') THEN
    REVOKE DELETE ON TABLE "TenantDomain" FROM llx_platform;
  END IF;
END $$;
