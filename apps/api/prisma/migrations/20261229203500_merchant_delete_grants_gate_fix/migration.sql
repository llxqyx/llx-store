-- 修正上一条全表授权：数据库角色启动门禁对 5 张限权表有硬性要求，
-- 全表 GRANT 会放大这些表的权限导致 API 启动被门禁拦截。
-- 这里精确收回越界授权，恢复门禁要求的最小权限；其余表的 DELETE
-- 保留（删除商家清理独立店铺关联行需要）。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    -- DomainEvent 追加式审计：不得 UPDATE（DELETE 保留，域名硬删除连带清除）。
    IF to_regclass('public."DomainEvent"') IS NOT NULL THEN
      REVOKE UPDATE ON TABLE "DomainEvent" FROM llx_app;
    END IF;
    -- MfaTotpUse 核销记录不可改写：不得 UPDATE。
    IF to_regclass('public."MfaTotpUse"') IS NOT NULL THEN
      REVOKE UPDATE ON TABLE "MfaTotpUse" FROM llx_app;
    END IF;
    -- SubscriptionReminder 由平台生成：llx_app 只读。
    IF to_regclass('public."SubscriptionReminder"') IS NOT NULL THEN
      REVOKE INSERT, UPDATE, DELETE ON TABLE "SubscriptionReminder" FROM llx_app;
    END IF;
    -- StoreSubscription 生命周期由平台管理：不得 INSERT/DELETE/表级 UPDATE，
    -- 只恢复允许的列级 UPDATE。
    IF to_regclass('public."StoreSubscription"') IS NOT NULL THEN
      REVOKE INSERT, UPDATE, DELETE ON TABLE "StoreSubscription" FROM llx_app;
      GRANT UPDATE ("pendingPlanCode", "pendingCycle", "effectiveAt", "autoRenew", "updatedAt")
        ON TABLE "StoreSubscription" TO llx_app;
    END IF;
    -- StorePlan 更新走 llx_platform：llx_app 不得 UPDATE/DELETE。
    IF to_regclass('public."StorePlan"') IS NOT NULL THEN
      REVOKE UPDATE, DELETE ON TABLE "StorePlan" FROM llx_app;
    END IF;
  END IF;
END $$;
