-- RLS 前向迁移 20261226040000_tenant_rls_completion 的逆操作（回滚）。
--
-- 警告：执行后 A 类 34 张 + B 类 5 张表回到无 RLS 状态，跨租户隔离只剩
-- 应用层手写 tenantId 过滤；仅作故障处置，须经批准、先备份、并在隔离库
-- 演练。执行后应尽快以修复后的前向迁移重新启用，不得长期停留。
-- 本脚本不删除 llx_platform 角色，不改历史迁移记录；Prisma 迁移历史中
-- 20261226040000 仍记为已应用，重新启用须新增前向迁移，不得改旧文件。
--
-- 用法（管理员连接，密码不写进脚本）：
--   psql "$ADMIN_DATABASE_URL" -f scripts/db-rls-rollback.sql

\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'MerchantApplication','ContentPage','Advertisement','FinanceLedgerEntry',
    'Warehouse','ApiKey','WebhookEndpoint','UserMessage','OrganizationUnit',
    'ProductBrand','WarehouseStock','InventoryMovement','DeveloperApp',
    'ApiUsageLog','WebhookDelivery','PluginInstallation','ReferralProfile',
    'BrowseHistory','StoreFavorite','FinanceApproval','PurchaseOrder',
    'SupplierPayment','SupplierReview','AfterSalesCase','FundAccount',
    'FundSplit','CustomerFollowUp','WarehouseZone','InventoryBatch',
    'SupplierQuote','AutomationRule','AutomationLog','SecurityEvent',
    'MerchantSubOrder'
  ] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I DISABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

DROP POLICY IF EXISTS "JobDeadLetter_tenant" ON "JobDeadLetter";
DROP POLICY IF EXISTS "JobDeadLetter_platform" ON "JobDeadLetter";
DROP POLICY IF EXISTS "JobAlert_tenant" ON "JobAlert";
DROP POLICY IF EXISTS "JobAlert_platform" ON "JobAlert";
DROP POLICY IF EXISTS "StoreSubscription_tenant_select" ON "StoreSubscription";
DROP POLICY IF EXISTS "StoreSubscription_tenant_update" ON "StoreSubscription";
DROP POLICY IF EXISTS "StoreSubscription_platform" ON "StoreSubscription";
DROP POLICY IF EXISTS "PlatformSubscriptionOrder_user" ON "PlatformSubscriptionOrder";
DROP POLICY IF EXISTS "PlatformSubscriptionOrder_platform" ON "PlatformSubscriptionOrder";
DROP POLICY IF EXISTS "SubscriptionReminder_tenant_select" ON "SubscriptionReminder";
DROP POLICY IF EXISTS "SubscriptionReminder_platform" ON "SubscriptionReminder";
DROP POLICY IF EXISTS "TenantMember_platform" ON "TenantMember";
DROP POLICY IF EXISTS "TenantBrand_platform" ON "TenantBrand";
DROP POLICY IF EXISTS "AuditLog_platform" ON "AuditLog";

ALTER TABLE "JobDeadLetter" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "JobDeadLetter" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "JobAlert" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "JobAlert" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "StoreSubscription" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "StoreSubscription" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "PlatformSubscriptionOrder" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "PlatformSubscriptionOrder" DISABLE ROW LEVEL SECURITY;
ALTER TABLE "SubscriptionReminder" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "SubscriptionReminder" DISABLE ROW LEVEL SECURITY;

-- 恢复回滚前授权口径：llx_app 对业务表四权（与旧 db-init 一致），
-- 特殊表例外仍由 db-init.sql 重跑收敛；llx_platform 授权保留不撤销，
-- 避免平台路径在回滚窗口内因授权缺失二次故障。
DO $$
DECLARE
  t text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    FOREACH t IN ARRAY ARRAY[
      'MerchantApplication','ContentPage','Advertisement','FinanceLedgerEntry',
      'Warehouse','ApiKey','WebhookEndpoint','UserMessage','OrganizationUnit',
      'ProductBrand','WarehouseStock','InventoryMovement','DeveloperApp',
      'ApiUsageLog','WebhookDelivery','PluginInstallation','ReferralProfile',
      'BrowseHistory','StoreFavorite','FinanceApproval','PurchaseOrder',
      'SupplierPayment','SupplierReview','AfterSalesCase','FundAccount',
      'FundSplit','CustomerFollowUp','WarehouseZone','InventoryBatch',
      'SupplierQuote','AutomationRule','AutomationLog','SecurityEvent',
      'MerchantSubOrder','JobDeadLetter','JobAlert','StoreSubscription',
      'PlatformSubscriptionOrder','SubscriptionReminder','TenantDomain',
      'StorePlan'
    ] LOOP
      EXECUTE format(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I TO llx_app', t);
    END LOOP;
  END IF;
END $$;

COMMIT;
