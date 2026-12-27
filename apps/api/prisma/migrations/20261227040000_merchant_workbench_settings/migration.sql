-- 前向迁移（第 55 个）：商家独立工作台设置。禁止修改历史迁移。
--
-- Merchant 新增商家自维护设置列：店标（只经商家直传资产写入，接口
-- 不接受图片链接）、店铺公告、默认承运商、默认收款方式/户名/账号
-- （账号加密存储，接口只回显末四位；提现未填收款信息时复用）。
-- 均为可空列，存量商家不受影响；不新增表，RLS 策略与授权不变
-- （Merchant 已是租户隔离表，SELECT/INSERT/UPDATE 授权覆盖新列）。
--
-- 回滚：停用商家设置页后 DROP 以下新增列；默认收款账号密文随列
-- 销毁，回滚前如需保留请先导出（密文不可逆，导出也无法还原明文）。

ALTER TABLE "Merchant" ADD COLUMN "logoUrl" TEXT;
ALTER TABLE "Merchant" ADD COLUMN "announcement" TEXT;
ALTER TABLE "Merchant" ADD COLUMN "defaultCarrier" TEXT;
ALTER TABLE "Merchant" ADD COLUMN "payoutMethod" TEXT;
ALTER TABLE "Merchant" ADD COLUMN "payoutAccountName" TEXT;
ALTER TABLE "Merchant" ADD COLUMN "encryptedPayoutAccount" TEXT;
ALTER TABLE "Merchant" ADD COLUMN "payoutAccountLast4" TEXT;

ALTER TABLE "Merchant" ADD CONSTRAINT "Merchant_payout_method_check"
  CHECK ("payoutMethod" IS NULL OR "payoutMethod" IN ('BANK', 'ALIPAY', 'WECHAT'));
ALTER TABLE "Merchant" ADD CONSTRAINT "Merchant_payout_account_check"
  CHECK (
    ("payoutMethod" IS NULL AND "payoutAccountName" IS NULL
      AND "encryptedPayoutAccount" IS NULL AND "payoutAccountLast4" IS NULL)
    OR
    ("payoutMethod" IS NOT NULL AND "payoutAccountName" IS NOT NULL
      AND "encryptedPayoutAccount" IS NOT NULL AND "payoutAccountLast4" IS NOT NULL)
  );
