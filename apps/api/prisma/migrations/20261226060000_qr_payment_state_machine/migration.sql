-- 前向迁移：扫码支付状态机、监听设备注册/撤销/轮换、HMAC 时间戳+nonce
-- 回调与四层幂等唯一约束。禁止修改历史迁移，本迁移为唯一新增。
-- 依据：docs/支付回调幂等报告.md。
--
-- 四层幂等（数据库唯一约束兜底，应用层检查只是友好路径）：
--   L1 请求层：QrCallbackEvent(tenantId, deviceId, eventId) 唯一
--              + QrCallbackNonce(tenantId, deviceId, nonce) 唯一（防重放）；
--   L2 业务层：Payment(provider, providerTradeId) 既有唯一
--              + QrCallbackEvent 已确认流水部分唯一（见下）；
--   L3 状态层：Payment.qrStateVersion 条件更新（CAS）+ qrState/status
--              联动 CHECK，终态不可被回调改写；
--   L4 账务层：OutboxEvent(tenantId, dedupeKey) 唯一（order-paid:{orderId}）
--              + PointEntry(tenantId, dedupeKey) 既有唯一。
--
-- 回填：存量 QR_CODE 支付单按主状态映射 qrState（PAID 系->CONFIRMED、
-- FAILED->REJECTED、PENDING+已交凭证->USER_SUBMITTED、PENDING->AWAITING_SUBMISSION）；
-- 非 QR 支付单 qrState 保持 NULL。qrProofUrl 存量保留展示，新提交改走
-- 私有 StorageAsset（qrProofAssetId），接口不再接受外部链接。
--
-- RLS：三张新表均为租户表，启用 FORCE RLS + 租户隔离策略，与 A 类表同构；
-- 授权按代码路径收窄（nonce 需 DELETE 清理过期行；事件只增改不删）。
-- 角色缺失时跳过授权并 NOTICE，预建角色后重跑 db-init.sql 收敛
-- （db-init 例外清单须同步登记三张新表，见报告）。
--
-- 回滚：本迁移只增列/增表/增索引/增 CHECK。回滚须先停用设备回调与新
-- 凭证提交，再 DROP 三张新表、DROP 新增列与约束；已确认账务不回滚。

-- ── 枚举 ────────────────────────────────────────────────────────────
CREATE TYPE "QrPaymentState" AS ENUM (
  'AWAITING_SUBMISSION', 'USER_SUBMITTED', 'VERIFYING', 'REVIEW_REQUIRED',
  'CONFIRMED', 'REJECTED', 'EXPIRED'
);
CREATE TYPE "QrListenerDeviceStatus" AS ENUM ('ACTIVE', 'REVOKED');
CREATE TYPE "QrCallbackOutcome" AS ENUM (
  'RECEIVED', 'CONFIRMED', 'REVIEW_REQUIRED', 'REJECTED', 'DUPLICATE'
);

-- ── Payment 状态机列 ────────────────────────────────────────────────
ALTER TABLE "Payment" ADD COLUMN "qrState" "QrPaymentState";
ALTER TABLE "Payment" ADD COLUMN "qrProofAssetId" TEXT;
ALTER TABLE "Payment" ADD COLUMN "qrSubmittedAt" TIMESTAMP(3);
ALTER TABLE "Payment" ADD COLUMN "qrStateVersion" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Payment" ADD COLUMN "qrVerifyClaimedAt" TIMESTAMP(3);
ALTER TABLE "Payment" ADD COLUMN "qrVerifyClaimedByDeviceId" TEXT;
ALTER TABLE "Payment" ADD COLUMN "qrLastCallbackAt" TIMESTAMP(3);

-- 存量回填（仅 QR_CODE 网关的支付单；无网关但已交凭证的存量行一并映射）。
UPDATE "Payment" p
SET "qrState" = CASE
      WHEN p."status" IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED') THEN 'CONFIRMED'::"QrPaymentState"
      WHEN p."status" = 'FAILED' THEN 'REJECTED'::"QrPaymentState"
      WHEN p."status" = 'PENDING' AND p."qrReference" IS NOT NULL THEN 'USER_SUBMITTED'::"QrPaymentState"
      ELSE 'AWAITING_SUBMISSION'::"QrPaymentState"
    END,
    "qrSubmittedAt" = CASE
      WHEN p."status" = 'PENDING' AND p."qrReference" IS NOT NULL THEN p."updatedAt"
      ELSE p."qrSubmittedAt"
    END
FROM "PaymentProviderConfig" c
WHERE c."id" = p."providerConfigId"
  AND c."tenantId" = p."tenantId"
  AND c."type" = 'QR_CODE';

UPDATE "Payment"
SET "qrState" = CASE
      WHEN "status" IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED') THEN 'CONFIRMED'::"QrPaymentState"
      WHEN "status" = 'FAILED' THEN 'REJECTED'::"QrPaymentState"
      ELSE 'USER_SUBMITTED'::"QrPaymentState"
    END,
    "qrSubmittedAt" = COALESCE("qrSubmittedAt", "updatedAt")
WHERE "qrState" IS NULL AND "qrReference" IS NOT NULL;

-- 状态联动 CHECK：qrState 与账务主状态不得矛盾（应用层 CAS 之外的兜底）。
-- REVIEW_REQUIRED/VERIFYING 允许 FAILED（拒绝后设备报告到账转人工复核/再核验）；
-- EXPIRED 允许 PENDING/FAILED（订单过期清理由维护任务改主状态）。
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_qr_state_status_check" CHECK (
  "qrState" IS NULL
  OR ("qrState" = 'CONFIRMED' AND "status" IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'))
  OR ("qrState" IN ('AWAITING_SUBMISSION', 'USER_SUBMITTED') AND "status" = 'PENDING')
  OR ("qrState" IN ('VERIFYING', 'REVIEW_REQUIRED') AND "status" IN ('PENDING', 'FAILED'))
  OR ("qrState" = 'REJECTED' AND "status" = 'FAILED')
  OR ("qrState" = 'EXPIRED' AND "status" IN ('PENDING', 'FAILED'))
);
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_qr_state_version_check"
  CHECK ("qrStateVersion" >= 0);

CREATE INDEX "Payment_tenantId_qrState_qrSubmittedAt_idx"
  ON "Payment" ("tenantId", "qrState", "qrSubmittedAt");
CREATE INDEX "Payment_tenantId_qrReference_idx"
  ON "Payment" ("tenantId", "qrReference");

-- ── Outbox 账务去重键（L4） ─────────────────────────────────────────
ALTER TABLE "OutboxEvent" ADD COLUMN "dedupeKey" TEXT;
CREATE UNIQUE INDEX "OutboxEvent_tenantId_dedupeKey_key"
  ON "OutboxEvent" ("tenantId", "dedupeKey");

-- ── 监听设备 ────────────────────────────────────────────────────────
CREATE TABLE "QrListenerDevice" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "providerConfigId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "status" "QrListenerDeviceStatus" NOT NULL DEFAULT 'ACTIVE',
  "keyId" TEXT NOT NULL,
  "encryptedSecret" TEXT NOT NULL,
  "secretVersion" INTEGER NOT NULL DEFAULT 1,
  "createdById" TEXT,
  "lastSeenAt" TIMESTAMP(3),
  "lastCallbackAt" TIMESTAMP(3),
  "rotatedAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  "revokedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "QrListenerDevice_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "QrListenerDevice_secret_version_check" CHECK ("secretVersion" >= 1),
  CONSTRAINT "QrListenerDevice_revoked_check" CHECK (
    ("status" = 'REVOKED') = ("revokedAt" IS NOT NULL)
  )
);
CREATE UNIQUE INDEX "QrListenerDevice_tenantId_id_key"
  ON "QrListenerDevice" ("tenantId", "id");
CREATE UNIQUE INDEX "QrListenerDevice_tenantId_keyId_key"
  ON "QrListenerDevice" ("tenantId", "keyId");
CREATE INDEX "QrListenerDevice_tenantId_status_createdAt_idx"
  ON "QrListenerDevice" ("tenantId", "status", "createdAt");
ALTER TABLE "QrListenerDevice" ADD CONSTRAINT "QrListenerDevice_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "QrListenerDevice" ADD CONSTRAINT "QrListenerDevice_tenantId_providerConfigId_fkey"
  FOREIGN KEY ("tenantId", "providerConfigId")
  REFERENCES "PaymentProviderConfig" ("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- Payment 认领设备与截图资产外键（复合租户键，防跨租户引用）。
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_tenantId_qrProofAssetId_fkey"
  FOREIGN KEY ("tenantId", "qrProofAssetId")
  REFERENCES "StorageAsset" ("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_tenantId_qrVerifyClaimedByDeviceId_fkey"
  FOREIGN KEY ("tenantId", "qrVerifyClaimedByDeviceId")
  REFERENCES "QrListenerDevice" ("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── 回调 nonce（L1 防重放） ─────────────────────────────────────────
CREATE TABLE "QrCallbackNonce" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "deviceId" TEXT NOT NULL,
  "nonce" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "QrCallbackNonce_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "QrCallbackNonce_tenantId_deviceId_nonce_key"
  ON "QrCallbackNonce" ("tenantId", "deviceId", "nonce");
CREATE UNIQUE INDEX "QrCallbackNonce_tenantId_id_key"
  ON "QrCallbackNonce" ("tenantId", "id");
CREATE INDEX "QrCallbackNonce_tenantId_expiresAt_idx"
  ON "QrCallbackNonce" ("tenantId", "expiresAt");
ALTER TABLE "QrCallbackNonce" ADD CONSTRAINT "QrCallbackNonce_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "QrCallbackNonce" ADD CONSTRAINT "QrCallbackNonce_tenantId_deviceId_fkey"
  FOREIGN KEY ("tenantId", "deviceId")
  REFERENCES "QrListenerDevice" ("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── 回调事件（L1 事件幂等 + L2 已确认流水部分唯一） ─────────────────
CREATE TABLE "QrCallbackEvent" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "deviceId" TEXT NOT NULL,
  "providerConfigId" TEXT NOT NULL,
  "paymentId" TEXT,
  "eventId" TEXT NOT NULL,
  "nonceHash" TEXT NOT NULL,
  "providerTradeId" TEXT,
  "amountMinor" INTEGER,
  "currency" VARCHAR(3),
  "outcome" "QrCallbackOutcome" NOT NULL DEFAULT 'RECEIVED',
  "reason" TEXT,
  "payloadHash" TEXT NOT NULL,
  "signatureValid" BOOLEAN NOT NULL DEFAULT true,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "processedAt" TIMESTAMP(3),
  CONSTRAINT "QrCallbackEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "QrCallbackEvent_amount_check"
    CHECK ("amountMinor" IS NULL OR "amountMinor" >= 0)
);
CREATE UNIQUE INDEX "QrCallbackEvent_tenantId_deviceId_eventId_key"
  ON "QrCallbackEvent" ("tenantId", "deviceId", "eventId");
CREATE UNIQUE INDEX "QrCallbackEvent_tenantId_id_key"
  ON "QrCallbackEvent" ("tenantId", "id");
-- L2：同一网关同一渠道流水号至多一条已确认回调（重复到账报告只能
-- 落 DUPLICATE/REVIEW_REQUIRED 行，不能二次确认）。
CREATE UNIQUE INDEX "QrCallbackEvent_confirmed_trade_key"
  ON "QrCallbackEvent" ("tenantId", "providerConfigId", "providerTradeId")
  WHERE "outcome" = 'CONFIRMED' AND "providerTradeId" IS NOT NULL;
CREATE INDEX "QrCallbackEvent_tenantId_outcome_receivedAt_idx"
  ON "QrCallbackEvent" ("tenantId", "outcome", "receivedAt");
CREATE INDEX "QrCallbackEvent_tenantId_paymentId_receivedAt_idx"
  ON "QrCallbackEvent" ("tenantId", "paymentId", "receivedAt");
ALTER TABLE "QrCallbackEvent" ADD CONSTRAINT "QrCallbackEvent_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "QrCallbackEvent" ADD CONSTRAINT "QrCallbackEvent_tenantId_deviceId_fkey"
  FOREIGN KEY ("tenantId", "deviceId")
  REFERENCES "QrListenerDevice" ("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "QrCallbackEvent" ADD CONSTRAINT "QrCallbackEvent_tenantId_providerConfigId_fkey"
  FOREIGN KEY ("tenantId", "providerConfigId")
  REFERENCES "PaymentProviderConfig" ("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "QrCallbackEvent" ADD CONSTRAINT "QrCallbackEvent_tenantId_paymentId_fkey"
  FOREIGN KEY ("tenantId", "paymentId")
  REFERENCES "Payment" ("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── RLS 与授权收窄 ──────────────────────────────────────────────────
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['QrListenerDevice', 'QrCallbackNonce', 'QrCallbackEvent'] LOOP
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
    REVOKE ALL PRIVILEGES ON TABLE "QrListenerDevice" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "QrListenerDevice" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "QrCallbackNonce" FROM llx_app;
    GRANT SELECT, INSERT, DELETE ON TABLE "QrCallbackNonce" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "QrCallbackEvent" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "QrCallbackEvent" TO llx_app;
  ELSE
    RAISE NOTICE 'llx_app 不存在，跳过扫码支付新表授权；预建角色后重跑 db-init.sql 收敛';
  END IF;
END $$;
