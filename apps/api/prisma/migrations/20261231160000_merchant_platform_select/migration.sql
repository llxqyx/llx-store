-- 店铺分类判定：商家独立店铺与分站严格分离。Merchant 表有 RLS，
-- 普通连接无租户上下文时 merchantShop 关系被过滤，商家误判为分站。
-- 平台路径只窄读 shopTenantId 一列判定分类，不读商家资料/收款信息；
-- 入口路由先做平台/成员权限校验。仅 SELECT，无写权限。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_platform') THEN
    RAISE NOTICE 'llx_platform 不存在，跳过商家分类平台策略；预建角色后重跑 db-init.sql 补齐';
    RETURN;
  END IF;
  DROP POLICY IF EXISTS "Merchant_platform_select" ON "Merchant";
  CREATE POLICY "Merchant_platform_select" ON "Merchant"
    FOR SELECT TO llx_platform
    USING (true);
  GRANT SELECT ("shopTenantId") ON TABLE "Merchant" TO llx_platform;
END $$;
