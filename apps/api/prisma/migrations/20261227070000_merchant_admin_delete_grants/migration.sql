-- 商家管理「删除空商家」：给业务角色补商家/发货备注/商家域名表 DELETE。
-- 接口层只允许无商品/订单/结算/提现的空商家删除，RLS 按 tenantId 隔离。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    GRANT DELETE ON TABLE "Merchant" TO llx_app;
    GRANT DELETE ON TABLE "MerchantOrderNote" TO llx_app;
    GRANT DELETE ON TABLE "TenantDomain" TO llx_app;
  END IF;
END $$;
