-- 前向迁移：支付宝官方渠道 DB 集成（保留易支付与既有模拟/码支付）。
-- 1. Payment 增支付宝主体快照列 alipayAppId / alipaySellerId /
--    alipayBuyerId（仅 ALIPAY 支付单写入，存量与其它渠道为 NULL）；
-- 2. Refund 增商户退款请求号 providerRequestNo（支付宝
--    out_request_no），同一租户内唯一（NULL 互不冲突），提交网关前
--    落库、重试与查退款以此定位，防重复退款；
-- 3. 新增 AlipayNotifyEvent 异步通知事件表：notify_id 全局唯一做
--    幂等键，重复通知只递增 attempts 不重复入账；未验签拒绝不锁死
--    notify_id，真实通知可接管同一行（与 WebhookEvent 同口径）。
--    detail 只写白名单字段，不存 sign、密钥与完整原始报文。
-- 隔离口径：AlipayNotifyEvent 为租户表，FORCE RLS + tenantId 隔离
-- 策略（参照 20261227030000 域名监控写法）；运行时角色 llx_app 仅
-- SELECT/INSERT/UPDATE（通知审计不物理删除，不授 DELETE）。
-- 角色缺失时跳过授权并 NOTICE，预建角色后须把本表登记进
-- scripts/db-init.sql 收敛清单（llx_app 例外清单）并重跑，
-- 否则重跑会按普通表四权重新授权 DELETE。
-- 回滚：先停用 ALIPAY 网关并确认无在途通知，再 DROP
-- AlipayNotifyEvent、删除三列快照与 providerRequestNo 及其唯一
-- 索引；通知事件属财务审计记录，回滚前须导出留存。

ALTER TABLE "Payment" ADD COLUMN "alipayAppId" TEXT;
ALTER TABLE "Payment" ADD COLUMN "alipaySellerId" TEXT;
ALTER TABLE "Payment" ADD COLUMN "alipayBuyerId" TEXT;

ALTER TABLE "Refund" ADD COLUMN "providerRequestNo" TEXT;
CREATE UNIQUE INDEX "Refund_tenantId_providerRequestNo_key"
  ON "Refund" ("tenantId", "providerRequestNo");

CREATE TABLE "AlipayNotifyEvent" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "providerConfigId" TEXT,
  "paymentId" TEXT,
  "notifyId" TEXT NOT NULL,
  "notifyType" TEXT,
  "notifyTime" TIMESTAMP(3),
  "tradeStatus" TEXT,
  "outTradeNo" TEXT,
  "tradeNo" TEXT,
  "appId" TEXT,
  "sellerId" TEXT,
  "buyerId" TEXT,
  "totalAmountMinor" INTEGER,
  "signatureValid" BOOLEAN NOT NULL DEFAULT false,
  "status" "WebhookStatus" NOT NULL DEFAULT 'RECEIVED',
  "payloadHash" TEXT NOT NULL,
  "detail" JSONB,
  "attempts" INTEGER NOT NULL DEFAULT 1,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "processedAt" TIMESTAMP(3),
  CONSTRAINT "AlipayNotifyEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AlipayNotifyEvent_amount_check"
    CHECK ("totalAmountMinor" IS NULL OR "totalAmountMinor" >= 0),
  CONSTRAINT "AlipayNotifyEvent_attempts_check" CHECK ("attempts" >= 1)
);
CREATE UNIQUE INDEX "AlipayNotifyEvent_notifyId_key"
  ON "AlipayNotifyEvent" ("notifyId");
CREATE UNIQUE INDEX "AlipayNotifyEvent_tenantId_id_key"
  ON "AlipayNotifyEvent" ("tenantId", "id");
CREATE INDEX "AlipayNotifyEvent_tenantId_status_receivedAt_idx"
  ON "AlipayNotifyEvent" ("tenantId", "status", "receivedAt");
CREATE INDEX "AlipayNotifyEvent_tenantId_paymentId_receivedAt_idx"
  ON "AlipayNotifyEvent" ("tenantId", "paymentId", "receivedAt");
CREATE INDEX "AlipayNotifyEvent_tenantId_outTradeNo_idx"
  ON "AlipayNotifyEvent" ("tenantId", "outTradeNo");
ALTER TABLE "AlipayNotifyEvent" ADD CONSTRAINT "AlipayNotifyEvent_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AlipayNotifyEvent" ADD CONSTRAINT "AlipayNotifyEvent_tenantId_providerConfigId_fkey"
  FOREIGN KEY ("tenantId", "providerConfigId") REFERENCES "PaymentProviderConfig" ("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AlipayNotifyEvent" ADD CONSTRAINT "AlipayNotifyEvent_tenantId_paymentId_fkey"
  FOREIGN KEY ("tenantId", "paymentId") REFERENCES "Payment" ("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['AlipayNotifyEvent'] LOOP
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

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    REVOKE ALL PRIVILEGES ON TABLE "AlipayNotifyEvent" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "AlipayNotifyEvent" TO llx_app;
  ELSE
    RAISE NOTICE 'llx_app 不存在，跳过支付宝通知事件表授权；预建角色后重跑 db-init.sql 收敛';
  END IF;
END $$;
