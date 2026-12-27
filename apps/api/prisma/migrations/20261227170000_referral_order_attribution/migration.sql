-- 推广员订单归因：结算时校验推广码后把推广码与当时费率快照到订单，
-- 佣金按已支付订单派生计算，退款订单不计佣。
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "referralCode" TEXT;
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "referralRateBps" INTEGER;

CREATE INDEX IF NOT EXISTS "Order_tenantId_referralCode_idx"
  ON "Order" ("tenantId", "referralCode");

-- 推广员删除（仅无归因订单时接口才放行）：RLS 已按 tenantId 隔离，
-- 给业务角色补本店 ReferralProfile 的 DELETE。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    GRANT DELETE ON TABLE "ReferralProfile" TO llx_app;
  END IF;
END $$;
