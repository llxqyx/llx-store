-- 第三阶段（2/2）：退款 8 态状态机列、唯一约束与金额 CHECK。
-- CREATED 已预留额度待提交；SUBMITTING 已抢占提交权；PROCESSING
-- 网关已受理；PENDING 待回调/人工确认；UNKNOWN 结果未知待对账
-- （额度继续占用）；SUCCEEDED/FAILED/CANCELLED 为终态。
-- 只增列/索引/CHECK，不改存量数据。回滚：先停用 ALIPAY/WECHAT_PAY
-- 网关与退款同步入口，再删除新增列/索引/CHECK 并恢复默认状态。
-- 生产部署须另行审批，本迁移未在生产执行。

ALTER TABLE "Refund" ALTER COLUMN "status" SET DEFAULT 'CREATED';
ALTER TABLE "Refund"
  ADD COLUMN "stateVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "attemptCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "failureCode" TEXT,
  ADD COLUMN "submittedAt" TIMESTAMP(3),
  ADD COLUMN "completedAt" TIMESTAMP(3),
  ADD COLUMN "nextRetryAt" TIMESTAMP(3);

-- 同一租户网关退款号唯一：NULL 在 PostgreSQL 唯一索引下互不冲突，
-- 仅约束已取得网关退款号的记录，防同一网关退款重复入账。
CREATE UNIQUE INDEX "Refund_tenantId_providerRefundId_key"
  ON "Refund"("tenantId", "providerRefundId");

-- 金额兜底：应用层预留/CAS 之外的最后一道防线。
-- 存量若存在违反约束的数据，迁移会明确失败而非静默改账，须人工核对后处理。
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_amount_positive_check"
  CHECK ("amountMinor" > 0);
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_state_version_check"
  CHECK ("stateVersion" >= 0 AND "attemptCount" >= 0);
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_amount_positive_check"
  CHECK ("amountMinor" > 0);
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_refunded_range_check"
  CHECK ("refundedMinor" >= 0 AND "refundedMinor" <= "amountMinor");
