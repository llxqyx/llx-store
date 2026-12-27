-- 退款 Worker 对账调度：到期扫描索引（tenantId, status, nextRetryAt）。
-- 只增索引，不改数据。回滚：DROP INDEX "Refund_tenantId_status_nextRetryAt_idx"。
-- 独立副本新增，生产部署须另行审批，本迁移未在生产执行。
CREATE INDEX "Refund_tenantId_status_nextRetryAt_idx"
  ON "Refund"("tenantId", "status", "nextRetryAt");
