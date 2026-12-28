-- 前向迁移：LLX Store 正式对接 LLX Pay（独立支付中心）。
-- 1. PaymentProviderType 新增 LLX_PAY（code 固定 llx-pay，配置
--    config={apiBaseUrl,credentialId,llxMerchantId,mode}，
--    encryptedSecret 存 API secret，merchantId 列存 llxMerchantId）。
--    PG 限制：同一事务内新增的枚举值不可被使用；本迁移只加值、
--    不写入任何 LLX_PAY 行，与 20261226090000 同口径。
-- 2. Payment 增 llxPayOrderNo（LLX Pay order_no，仅 LLX_PAY 支付单
--    写入；商户订单号 out_trade_no 存 providerTradeId）。
-- 3. 新增 LlxPayNotifyEvent 通知事件表：(orderNo,eventType) 全局
--    唯一做幂等键，重复通知只递增 attempts 不重复入账；未验签
--    拒绝不锁死事件，真实通知可接管同一行（与 AlipayNotifyEvent
--    同口径）。detail 只写白名单字段，不存签名、密钥与原始报文。
-- 隔离口径：LlxPayNotifyEvent 为租户表，FORCE RLS + tenantId 隔离
-- 策略（参照 20261228120000 支付宝通知写法）；运行时角色 llx_app
-- 仅 SELECT/INSERT/UPDATE（通知审计不物理删除，不授 DELETE）。
-- 角色缺失时跳过授权并 NOTICE，预建角色后须把本表登记进
-- scripts/db-init.sql 收敛清单（llx_app 例外清单）并重跑，
-- 否则重跑会按普通表四权重新授权 DELETE。
-- 回滚：先停用 llx-pay 网关并确认无在途通知/待对账支付单，再 DROP
-- LlxPayNotifyEvent、删除 llxPayOrderNo 列；枚举值 LLX_PAY 不可
-- 删除（PG 不支持），回滚后保留无害。通知事件属财务审计记录，
-- 回滚前须导出留存。

ALTER TYPE "PaymentProviderType" ADD VALUE IF NOT EXISTS 'LLX_PAY';

ALTER TABLE "Payment" ADD COLUMN "llxPayOrderNo" TEXT;
CREATE INDEX "Payment_tenantId_llxPayOrderNo_idx"
  ON "Payment" ("tenantId", "llxPayOrderNo");

CREATE TABLE "LlxPayNotifyEvent" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "providerConfigId" TEXT,
  "paymentId" TEXT,
  "orderNo" TEXT NOT NULL,
  "eventType" TEXT NOT NULL,
  "outTradeNo" TEXT,
  "llxMerchantId" TEXT,
  "amountMinor" INTEGER,
  "signatureValid" BOOLEAN NOT NULL DEFAULT false,
  "status" "WebhookStatus" NOT NULL DEFAULT 'RECEIVED',
  "payloadHash" TEXT NOT NULL,
  "detail" JSONB,
  "attempts" INTEGER NOT NULL DEFAULT 1,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "processedAt" TIMESTAMP(3),
  CONSTRAINT "LlxPayNotifyEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "LlxPayNotifyEvent_amount_check"
    CHECK ("amountMinor" IS NULL OR "amountMinor" >= 0),
  CONSTRAINT "LlxPayNotifyEvent_attempts_check" CHECK ("attempts" >= 1)
);
CREATE UNIQUE INDEX "LlxPayNotifyEvent_orderNo_eventType_key"
  ON "LlxPayNotifyEvent" ("orderNo", "eventType");
CREATE UNIQUE INDEX "LlxPayNotifyEvent_tenantId_id_key"
  ON "LlxPayNotifyEvent" ("tenantId", "id");
CREATE INDEX "LlxPayNotifyEvent_tenantId_status_receivedAt_idx"
  ON "LlxPayNotifyEvent" ("tenantId", "status", "receivedAt");
CREATE INDEX "LlxPayNotifyEvent_tenantId_paymentId_receivedAt_idx"
  ON "LlxPayNotifyEvent" ("tenantId", "paymentId", "receivedAt");
CREATE INDEX "LlxPayNotifyEvent_tenantId_outTradeNo_idx"
  ON "LlxPayNotifyEvent" ("tenantId", "outTradeNo");
ALTER TABLE "LlxPayNotifyEvent" ADD CONSTRAINT "LlxPayNotifyEvent_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LlxPayNotifyEvent" ADD CONSTRAINT "LlxPayNotifyEvent_tenantId_providerConfigId_fkey"
  FOREIGN KEY ("tenantId", "providerConfigId") REFERENCES "PaymentProviderConfig" ("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LlxPayNotifyEvent" ADD CONSTRAINT "LlxPayNotifyEvent_tenantId_paymentId_fkey"
  FOREIGN KEY ("tenantId", "paymentId") REFERENCES "Payment" ("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['LlxPayNotifyEvent'] LOOP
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
    REVOKE ALL PRIVILEGES ON TABLE "LlxPayNotifyEvent" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "LlxPayNotifyEvent" TO llx_app;
  ELSE
    RAISE NOTICE 'llx_app 不存在，跳过 LLX Pay 通知事件表授权；预建角色后重跑 db-init.sql 收敛';
  END IF;
END $$;
