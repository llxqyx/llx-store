-- 第三阶段（1/2）：支付渠道与退款状态枚举扩展。
-- PostgreSQL 要求新枚举值提交后才能使用，因此本迁移只增枚举值，
-- 列/默认值/索引/CHECK 在下一迁移 20261226090100 中完成。
-- 存量 PENDING/SUCCEEDED/FAILED 语义不变。枚举值不可删除，
-- 回滚时保留无害。生产部署须另行审批，本迁移未在生产执行。

ALTER TYPE "PaymentProviderType" ADD VALUE IF NOT EXISTS 'ALIPAY';
ALTER TYPE "PaymentProviderType" ADD VALUE IF NOT EXISTS 'WECHAT_PAY';

ALTER TYPE "RefundStatus" ADD VALUE IF NOT EXISTS 'CREATED';
ALTER TYPE "RefundStatus" ADD VALUE IF NOT EXISTS 'SUBMITTING';
ALTER TYPE "RefundStatus" ADD VALUE IF NOT EXISTS 'PROCESSING';
ALTER TYPE "RefundStatus" ADD VALUE IF NOT EXISTS 'UNKNOWN';
ALTER TYPE "RefundStatus" ADD VALUE IF NOT EXISTS 'CANCELLED';
