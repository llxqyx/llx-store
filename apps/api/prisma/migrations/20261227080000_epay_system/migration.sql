-- 前向迁移：易支付系统（总部平台级，参考经典易支付功能模型自研，
-- 不复制任何 PHP 源码）。新增 EpayMerchant / EpayChannel / EpayOrder /
-- EpaySettle / EpayCallbackLog 及运营扩展九表（分组/黑名单/收款码/
-- 邀请码/域名白名单/投诉/分账/代付/公告）。
-- 隔离口径：各表均为平台表而非租户表，FORCE RLS + 仅 llx_platform
-- 策略；llx_app 明确 REVOKE 全部权限（默认权限可能已先授四权），
-- 店铺/商家路径不可见商户 key 密文与通道配置。商城订单关联只存
-- mallTenantId/mallOrderId 复合外键引用，回写走租户事务。
-- 角色缺失时跳过授权并 NOTICE，预建角色后须同步 db-init.sql 收敛清单
-- 并重跑（db-init 的 llx_platform 清单与 llx_app 例外清单均须登记
-- 本批表，否则重跑会撤销平台授权并给 llx_app 授普通表四权）。
-- 回滚：先停用全部通道与商户、处理未结订单/结算，再 DROP 各表；
-- 订单/结算/回调日志属财务记录，回滚前须导出留存。

CREATE TYPE "EpayMerchantStatus" AS ENUM ('ACTIVE', 'DISABLED');
CREATE TYPE "EpayChannelType" AS ENUM ('ALIPAY', 'WXPAY', 'QQPAY', 'BANK');
CREATE TYPE "EpayChannelMode" AS ENUM ('QR_MANUAL', 'MANUAL_CONFIRM', 'UPSTREAM');
CREATE TYPE "EpayOrderStatus" AS ENUM ('PENDING', 'PAID', 'CLOSED', 'FAILED');
CREATE TYPE "EpayNotifyStatus" AS ENUM ('NOT_REQUIRED', 'PENDING', 'SUCCESS', 'FAILED');
CREATE TYPE "EpaySettleStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'PAID');
CREATE TYPE "EpayCallbackDirection" AS ENUM ('INBOUND_CHANNEL', 'OUTBOUND_MERCHANT', 'MANUAL_CONFIRM');
CREATE TYPE "EpayOrderSource" AS ENUM ('EXTERNAL', 'MALL');

CREATE TABLE "EpayMerchant" (
  "id" TEXT NOT NULL,
  "pid" INTEGER NOT NULL,
  "name" TEXT NOT NULL,
  "encryptedKey" TEXT NOT NULL,
  "keyVersion" INTEGER NOT NULL DEFAULT 1,
  "keyRotatedAt" TIMESTAMP(3),
  "status" "EpayMerchantStatus" NOT NULL DEFAULT 'ACTIVE',
  "isMallInternal" BOOLEAN NOT NULL DEFAULT false,
  "feeBpsOverride" INTEGER,
  "balanceMinor" INTEGER NOT NULL DEFAULT 0,
  "frozenMinor" INTEGER NOT NULL DEFAULT 0,
  "contactName" TEXT,
  "contactEmail" TEXT,
  "encryptedSettleAccount" TEXT,
  "settleAccountMasked" TEXT,
  "remark" TEXT,
  "createdByUserId" TEXT,
  "updatedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EpayMerchant_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EpayMerchant_pid_check" CHECK ("pid" > 0),
  CONSTRAINT "EpayMerchant_fee_check" CHECK ("feeBpsOverride" IS NULL OR "feeBpsOverride" BETWEEN 0 AND 10000),
  CONSTRAINT "EpayMerchant_balance_check" CHECK ("balanceMinor" >= 0 AND "frozenMinor" >= 0 AND "frozenMinor" <= "balanceMinor")
);
CREATE UNIQUE INDEX "EpayMerchant_pid_key" ON "EpayMerchant" ("pid");
CREATE INDEX "EpayMerchant_status_createdAt_idx" ON "EpayMerchant" ("status", "createdAt");
CREATE INDEX "EpayMerchant_isMallInternal_status_idx" ON "EpayMerchant" ("isMallInternal", "status");
-- 商城内置商户全站至多一个。
CREATE UNIQUE INDEX "EpayMerchant_mall_internal_unique" ON "EpayMerchant" ("isMallInternal") WHERE "isMallInternal" = true;

CREATE TABLE "EpayChannel" (
  "id" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "type" "EpayChannelType" NOT NULL,
  "mode" "EpayChannelMode" NOT NULL DEFAULT 'QR_MANUAL',
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "weight" INTEGER NOT NULL DEFAULT 1,
  "feeBps" INTEGER NOT NULL DEFAULT 0,
  "minAmountMinor" INTEGER,
  "maxAmountMinor" INTEGER,
  "dailyLimitMinor" INTEGER,
  "qrCodeUrl" TEXT,
  "accountName" TEXT,
  "instructions" TEXT,
  "encryptedConfig" TEXT,
  "configKeys" JSONB,
  "sort" INTEGER NOT NULL DEFAULT 0,
  "remark" TEXT,
  "createdByUserId" TEXT,
  "updatedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EpayChannel_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EpayChannel_weight_check" CHECK ("weight" BETWEEN 0 AND 1000),
  CONSTRAINT "EpayChannel_fee_check" CHECK ("feeBps" BETWEEN 0 AND 10000),
  CONSTRAINT "EpayChannel_amount_check" CHECK (
    ("minAmountMinor" IS NULL OR "minAmountMinor" >= 0)
    AND ("maxAmountMinor" IS NULL OR "maxAmountMinor" >= 0)
    AND ("minAmountMinor" IS NULL OR "maxAmountMinor" IS NULL OR "minAmountMinor" <= "maxAmountMinor")
    AND ("dailyLimitMinor" IS NULL OR "dailyLimitMinor" >= 0)
  )
);
CREATE UNIQUE INDEX "EpayChannel_code_key" ON "EpayChannel" ("code");
CREATE INDEX "EpayChannel_type_enabled_weight_idx" ON "EpayChannel" ("type", "enabled", "weight");
CREATE INDEX "EpayChannel_enabled_sort_idx" ON "EpayChannel" ("enabled", "sort");

CREATE TABLE "EpayOrder" (
  "id" TEXT NOT NULL,
  "tradeNo" TEXT NOT NULL,
  "outTradeNo" TEXT NOT NULL,
  "merchantId" TEXT NOT NULL,
  "pid" INTEGER NOT NULL,
  "type" "EpayChannelType" NOT NULL,
  "channelId" TEXT,
  "source" "EpayOrderSource" NOT NULL DEFAULT 'EXTERNAL',
  "name" TEXT NOT NULL,
  "moneyMinor" INTEGER NOT NULL,
  "feeMinor" INTEGER NOT NULL DEFAULT 0,
  "netMinor" INTEGER NOT NULL DEFAULT 0,
  "status" "EpayOrderStatus" NOT NULL DEFAULT 'PENDING',
  "notifyUrl" TEXT,
  "returnUrl" TEXT,
  "param" TEXT,
  "clientIp" TEXT,
  "device" TEXT,
  "channelTradeNo" TEXT,
  "notifyStatus" "EpayNotifyStatus" NOT NULL DEFAULT 'PENDING',
  "notifyAttempts" INTEGER NOT NULL DEFAULT 0,
  "lastNotifyAt" TIMESTAMP(3),
  "paidAt" TIMESTAMP(3),
  "closedAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3),
  "mallTenantId" TEXT,
  "mallOrderId" TEXT,
  "mallPaymentId" TEXT,
  "mallSyncedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EpayOrder_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EpayOrder_money_check" CHECK ("moneyMinor" > 0 AND "feeMinor" >= 0 AND "netMinor" >= 0 AND "feeMinor" + "netMinor" <= "moneyMinor"),
  CONSTRAINT "EpayOrder_notify_attempts_check" CHECK ("notifyAttempts" >= 0),
  CONSTRAINT "EpayOrder_mall_ref_check" CHECK (
    ("mallTenantId" IS NULL AND "mallOrderId" IS NULL)
    OR ("mallTenantId" IS NOT NULL AND "mallOrderId" IS NOT NULL)
  ),
  CONSTRAINT "EpayOrder_source_check" CHECK (
    ("source" = 'MALL' AND "mallOrderId" IS NOT NULL)
    OR ("source" = 'EXTERNAL' AND "mallOrderId" IS NULL)
  ),
  CONSTRAINT "EpayOrder_paid_check" CHECK ("status" <> 'PAID' OR "paidAt" IS NOT NULL)
);
CREATE UNIQUE INDEX "EpayOrder_tradeNo_key" ON "EpayOrder" ("tradeNo");
CREATE UNIQUE INDEX "EpayOrder_merchantId_outTradeNo_key" ON "EpayOrder" ("merchantId", "outTradeNo");
CREATE INDEX "EpayOrder_pid_status_createdAt_idx" ON "EpayOrder" ("pid", "status", "createdAt");
CREATE INDEX "EpayOrder_status_createdAt_idx" ON "EpayOrder" ("status", "createdAt");
CREATE INDEX "EpayOrder_channelId_status_paidAt_idx" ON "EpayOrder" ("channelId", "status", "paidAt");
CREATE INDEX "EpayOrder_mallTenantId_mallOrderId_idx" ON "EpayOrder" ("mallTenantId", "mallOrderId");
CREATE INDEX "EpayOrder_notifyStatus_status_idx" ON "EpayOrder" ("notifyStatus", "status");
ALTER TABLE "EpayOrder" ADD CONSTRAINT "EpayOrder_merchantId_fkey"
  FOREIGN KEY ("merchantId") REFERENCES "EpayMerchant" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EpayOrder" ADD CONSTRAINT "EpayOrder_channelId_fkey"
  FOREIGN KEY ("channelId") REFERENCES "EpayChannel" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EpayOrder" ADD CONSTRAINT "EpayOrder_mallTenantId_mallOrderId_fkey"
  FOREIGN KEY ("mallTenantId", "mallOrderId") REFERENCES "Order" ("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "EpaySettle" (
  "id" TEXT NOT NULL,
  "settleNo" TEXT NOT NULL,
  "merchantId" TEXT NOT NULL,
  "pid" INTEGER NOT NULL,
  "amountMinor" INTEGER NOT NULL,
  "status" "EpaySettleStatus" NOT NULL DEFAULT 'PENDING',
  "encryptedAccount" TEXT,
  "accountMasked" TEXT,
  "remark" TEXT,
  "reviewedByUserId" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "reviewNote" TEXT,
  "paidAt" TIMESTAMP(3),
  "createdByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EpaySettle_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EpaySettle_amount_check" CHECK ("amountMinor" > 0),
  CONSTRAINT "EpaySettle_paid_check" CHECK ("status" <> 'PAID' OR "paidAt" IS NOT NULL)
);
CREATE UNIQUE INDEX "EpaySettle_settleNo_key" ON "EpaySettle" ("settleNo");
CREATE INDEX "EpaySettle_merchantId_status_createdAt_idx" ON "EpaySettle" ("merchantId", "status", "createdAt");
CREATE INDEX "EpaySettle_status_createdAt_idx" ON "EpaySettle" ("status", "createdAt");
ALTER TABLE "EpaySettle" ADD CONSTRAINT "EpaySettle_merchantId_fkey"
  FOREIGN KEY ("merchantId") REFERENCES "EpayMerchant" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "EpayCallbackLog" (
  "id" TEXT NOT NULL,
  "orderId" TEXT,
  "merchantId" TEXT,
  "channelId" TEXT,
  "direction" "EpayCallbackDirection" NOT NULL,
  "event" TEXT NOT NULL,
  "signatureValid" BOOLEAN,
  "status" TEXT NOT NULL,
  "httpStatus" INTEGER,
  "responseBody" TEXT,
  "payloadHash" TEXT,
  "detail" JSONB,
  "ip" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "EpayCallbackLog_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "EpayCallbackLog_orderId_createdAt_idx" ON "EpayCallbackLog" ("orderId", "createdAt");
CREATE INDEX "EpayCallbackLog_merchantId_createdAt_idx" ON "EpayCallbackLog" ("merchantId", "createdAt");
CREATE INDEX "EpayCallbackLog_direction_status_createdAt_idx" ON "EpayCallbackLog" ("direction", "status", "createdAt");
ALTER TABLE "EpayCallbackLog" ADD CONSTRAINT "EpayCallbackLog_orderId_fkey"
  FOREIGN KEY ("orderId") REFERENCES "EpayOrder" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EpayCallbackLog" ADD CONSTRAINT "EpayCallbackLog_merchantId_fkey"
  FOREIGN KEY ("merchantId") REFERENCES "EpayMerchant" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 运营扩展（参考同类易支付通用功能自研）：分组费率、黑名单、收款码
-- 轮询、邀请码、域名白名单、投诉、分账、代付、公告。
CREATE TYPE "EpayBlacklistType" AS ENUM ('IP', 'MERCHANT_PID', 'BUYER', 'DOMAIN');
CREATE TYPE "EpayDomainWhitelistType" AS ENUM ('NOTIFY', 'RETURN', 'ALL');
CREATE TYPE "EpayComplaintStatus" AS ENUM ('PENDING', 'PROCESSING', 'RESOLVED', 'REJECTED');
CREATE TYPE "EpaySplitStatus" AS ENUM ('PENDING', 'EXECUTED', 'CANCELLED');
CREATE TYPE "EpayTransferStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'PAID', 'FAILED');

CREATE TABLE "EpayMerchantGroup" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "feeBps" INTEGER NOT NULL DEFAULT 0,
  "remark" TEXT,
  "createdByUserId" TEXT,
  "updatedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EpayMerchantGroup_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EpayMerchantGroup_fee_check" CHECK ("feeBps" BETWEEN 0 AND 10000)
);
CREATE UNIQUE INDEX "EpayMerchantGroup_name_key" ON "EpayMerchantGroup" ("name");
CREATE INDEX "EpayMerchantGroup_createdAt_idx" ON "EpayMerchantGroup" ("createdAt");

ALTER TABLE "EpayMerchant" ADD COLUMN "groupId" TEXT;
ALTER TABLE "EpayMerchant" ADD COLUMN "inviteCodeUsed" TEXT;
CREATE INDEX "EpayMerchant_groupId_status_idx" ON "EpayMerchant" ("groupId", "status");
ALTER TABLE "EpayMerchant" ADD CONSTRAINT "EpayMerchant_groupId_fkey"
  FOREIGN KEY ("groupId") REFERENCES "EpayMerchantGroup" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "EpayBlacklist" (
  "id" TEXT NOT NULL,
  "type" "EpayBlacklistType" NOT NULL,
  "value" TEXT NOT NULL,
  "reason" TEXT,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "expiresAt" TIMESTAMP(3),
  "createdByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EpayBlacklist_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EpayBlacklist_type_value_key" ON "EpayBlacklist" ("type", "value");
CREATE INDEX "EpayBlacklist_type_enabled_idx" ON "EpayBlacklist" ("type", "enabled");

CREATE TABLE "EpayReceivingCode" (
  "id" TEXT NOT NULL,
  "channelId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "qrCodeUrl" TEXT,
  "accountName" TEXT,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "weight" INTEGER NOT NULL DEFAULT 1,
  "dailyLimitMinor" INTEGER,
  "sort" INTEGER NOT NULL DEFAULT 0,
  "remark" TEXT,
  "createdByUserId" TEXT,
  "updatedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EpayReceivingCode_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EpayReceivingCode_weight_check" CHECK ("weight" BETWEEN 0 AND 1000),
  CONSTRAINT "EpayReceivingCode_limit_check" CHECK ("dailyLimitMinor" IS NULL OR "dailyLimitMinor" >= 0)
);
CREATE INDEX "EpayReceivingCode_channelId_enabled_weight_idx" ON "EpayReceivingCode" ("channelId", "enabled", "weight");
ALTER TABLE "EpayReceivingCode" ADD CONSTRAINT "EpayReceivingCode_channelId_fkey"
  FOREIGN KEY ("channelId") REFERENCES "EpayChannel" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "EpayOrder" ADD COLUMN "buyer" TEXT;
ALTER TABLE "EpayOrder" ADD COLUMN "receivingCodeId" TEXT;
ALTER TABLE "EpayOrder" ADD COLUMN "receivingQrCodeUrl" TEXT;
ALTER TABLE "EpayOrder" ADD COLUMN "receivingAccountName" TEXT;
CREATE INDEX "EpayOrder_receivingCodeId_status_paidAt_idx" ON "EpayOrder" ("receivingCodeId", "status", "paidAt");
ALTER TABLE "EpayOrder" ADD CONSTRAINT "EpayOrder_receivingCodeId_fkey"
  FOREIGN KEY ("receivingCodeId") REFERENCES "EpayReceivingCode" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "EpayInviteCode" (
  "id" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "groupId" TEXT,
  "maxUses" INTEGER NOT NULL DEFAULT 1,
  "usedCount" INTEGER NOT NULL DEFAULT 0,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "expiresAt" TIMESTAMP(3),
  "remark" TEXT,
  "createdByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EpayInviteCode_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EpayInviteCode_uses_check" CHECK ("maxUses" >= 1 AND "usedCount" >= 0 AND "usedCount" <= "maxUses")
);
CREATE UNIQUE INDEX "EpayInviteCode_code_key" ON "EpayInviteCode" ("code");
CREATE INDEX "EpayInviteCode_enabled_expiresAt_idx" ON "EpayInviteCode" ("enabled", "expiresAt");
ALTER TABLE "EpayInviteCode" ADD CONSTRAINT "EpayInviteCode_groupId_fkey"
  FOREIGN KEY ("groupId") REFERENCES "EpayMerchantGroup" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "EpayDomainWhitelist" (
  "id" TEXT NOT NULL,
  "merchantId" TEXT NOT NULL,
  "domain" TEXT NOT NULL,
  "type" "EpayDomainWhitelistType" NOT NULL DEFAULT 'ALL',
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "remark" TEXT,
  "createdByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EpayDomainWhitelist_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EpayDomainWhitelist_merchantId_domain_type_key" ON "EpayDomainWhitelist" ("merchantId", "domain", "type");
CREATE INDEX "EpayDomainWhitelist_merchantId_enabled_idx" ON "EpayDomainWhitelist" ("merchantId", "enabled");
ALTER TABLE "EpayDomainWhitelist" ADD CONSTRAINT "EpayDomainWhitelist_merchantId_fkey"
  FOREIGN KEY ("merchantId") REFERENCES "EpayMerchant" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "EpayComplaint" (
  "id" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "merchantId" TEXT NOT NULL,
  "category" TEXT,
  "contact" TEXT NOT NULL,
  "content" TEXT NOT NULL,
  "status" "EpayComplaintStatus" NOT NULL DEFAULT 'PENDING',
  "reply" TEXT,
  "handledByUserId" TEXT,
  "handledAt" TIMESTAMP(3),
  "ip" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EpayComplaint_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "EpayComplaint_status_createdAt_idx" ON "EpayComplaint" ("status", "createdAt");
CREATE INDEX "EpayComplaint_merchantId_status_createdAt_idx" ON "EpayComplaint" ("merchantId", "status", "createdAt");
CREATE INDEX "EpayComplaint_orderId_createdAt_idx" ON "EpayComplaint" ("orderId", "createdAt");
ALTER TABLE "EpayComplaint" ADD CONSTRAINT "EpayComplaint_orderId_fkey"
  FOREIGN KEY ("orderId") REFERENCES "EpayOrder" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EpayComplaint" ADD CONSTRAINT "EpayComplaint_merchantId_fkey"
  FOREIGN KEY ("merchantId") REFERENCES "EpayMerchant" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "EpaySplitRecord" (
  "id" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "sourceMerchantId" TEXT NOT NULL,
  "receiverMerchantId" TEXT NOT NULL,
  "receiverPid" INTEGER NOT NULL,
  "amountMinor" INTEGER NOT NULL,
  "status" "EpaySplitStatus" NOT NULL DEFAULT 'PENDING',
  "remark" TEXT,
  "executedAt" TIMESTAMP(3),
  "createdByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EpaySplitRecord_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EpaySplitRecord_amount_check" CHECK ("amountMinor" > 0),
  CONSTRAINT "EpaySplitRecord_distinct_check" CHECK ("sourceMerchantId" <> "receiverMerchantId")
);
CREATE INDEX "EpaySplitRecord_orderId_status_idx" ON "EpaySplitRecord" ("orderId", "status");
CREATE INDEX "EpaySplitRecord_sourceMerchantId_status_createdAt_idx" ON "EpaySplitRecord" ("sourceMerchantId", "status", "createdAt");
CREATE INDEX "EpaySplitRecord_receiverMerchantId_status_createdAt_idx" ON "EpaySplitRecord" ("receiverMerchantId", "status", "createdAt");
ALTER TABLE "EpaySplitRecord" ADD CONSTRAINT "EpaySplitRecord_orderId_fkey"
  FOREIGN KEY ("orderId") REFERENCES "EpayOrder" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "EpayTransfer" (
  "id" TEXT NOT NULL,
  "transferNo" TEXT NOT NULL,
  "merchantId" TEXT NOT NULL,
  "pid" INTEGER NOT NULL,
  "amountMinor" INTEGER NOT NULL,
  "feeMinor" INTEGER NOT NULL DEFAULT 0,
  "status" "EpayTransferStatus" NOT NULL DEFAULT 'PENDING',
  "encryptedAccount" TEXT,
  "accountMasked" TEXT,
  "remark" TEXT,
  "reviewedByUserId" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "reviewNote" TEXT,
  "paidAt" TIMESTAMP(3),
  "createdByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EpayTransfer_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EpayTransfer_amount_check" CHECK ("amountMinor" > 0 AND "feeMinor" >= 0),
  CONSTRAINT "EpayTransfer_paid_check" CHECK ("status" <> 'PAID' OR "paidAt" IS NOT NULL)
);
CREATE UNIQUE INDEX "EpayTransfer_transferNo_key" ON "EpayTransfer" ("transferNo");
CREATE INDEX "EpayTransfer_merchantId_status_createdAt_idx" ON "EpayTransfer" ("merchantId", "status", "createdAt");
CREATE INDEX "EpayTransfer_status_createdAt_idx" ON "EpayTransfer" ("status", "createdAt");
ALTER TABLE "EpayTransfer" ADD CONSTRAINT "EpayTransfer_merchantId_fkey"
  FOREIGN KEY ("merchantId") REFERENCES "EpayMerchant" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "EpayAnnouncement" (
  "id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "content" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "pinned" BOOLEAN NOT NULL DEFAULT false,
  "startsAt" TIMESTAMP(3),
  "endsAt" TIMESTAMP(3),
  "createdByUserId" TEXT,
  "updatedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EpayAnnouncement_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EpayAnnouncement_window_check" CHECK ("startsAt" IS NULL OR "endsAt" IS NULL OR "startsAt" <= "endsAt")
);
CREATE INDEX "EpayAnnouncement_enabled_pinned_createdAt_idx" ON "EpayAnnouncement" ("enabled", "pinned", "createdAt");

-- 平台表 RLS：FORCE + 仅 llx_platform 策略（与 B 类平台策略同口径）。
-- llx_platform 缺失时仍启用 FORCE RLS 且不建策略，失败关闭；
-- 预建角色后重跑 db-init.sql（须先把本批表登记进其收敛清单）补齐。
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['EpayMerchant','EpayChannel','EpayOrder','EpaySettle','EpayCallbackLog','EpayMerchantGroup','EpayBlacklist','EpayReceivingCode','EpayInviteCode','EpayDomainWhitelist','EpayComplaint','EpaySplitRecord','EpayTransfer','EpayAnnouncement'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I FROM PUBLIC', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_platform') THEN
      EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_platform', t);
      EXECUTE format(
        'CREATE POLICY %I ON %I TO llx_platform USING (true) WITH CHECK (true)',
        t || '_platform', t
      );
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_platform') THEN
    RAISE NOTICE 'llx_platform 不存在，易支付各表仅启用 FORCE RLS 未建平台策略；预建角色并登记 db-init.sql 后重跑收敛';
  END IF;
END $$;

-- 授权收敛：llx_app 零授权（撤销默认权限已给的四权）；
-- llx_platform 仅 SELECT/INSERT/UPDATE（商户/通道停用代替删除，
-- 订单/结算/日志为财务记录不物理删除，故不授 DELETE）。
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['EpayMerchant','EpayChannel','EpayOrder','EpaySettle','EpayCallbackLog','EpayMerchantGroup','EpayBlacklist','EpayReceivingCode','EpayInviteCode','EpayDomainWhitelist','EpayComplaint','EpaySplitRecord','EpayTransfer','EpayAnnouncement'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I FROM llx_app', t);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_platform') THEN
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I FROM llx_platform', t);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE %I TO llx_platform', t);
    END IF;
  END LOOP;
  -- 配置类表（分组/黑名单/收款码/邀请码/白名单/公告）允许总部删除；
  -- 商户/通道/订单/结算/日志/投诉/分账/代付为财务与审计记录，不授 DELETE。
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_platform') THEN
    FOREACH t IN ARRAY ARRAY['EpayMerchantGroup','EpayBlacklist','EpayReceivingCode','EpayInviteCode','EpayDomainWhitelist','EpayAnnouncement'] LOOP
      EXECUTE format('GRANT DELETE ON TABLE %I TO llx_platform', t);
    END LOOP;
  END IF;
END $$;
