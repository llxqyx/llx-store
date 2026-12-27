-- 只读财务角色：仅 orders.read + finance.read，可查看支付管理列表、
-- 付款截图、渠道流水与设备回调；确认/拒绝/人工复核/重新开放、退款、
-- 监听设备注册/轮换/撤销均要求 finance.manage，该角色一律无权写入。
-- 仅新增枚举值，不改存量成员角色；回滚时先把该角色成员改回其他角色，
-- 再按 PostgreSQL 枚举重建流程移除该值（不得直接删除仍被引用的值）。
ALTER TYPE "TenantMemberRole" ADD VALUE IF NOT EXISTS 'FINANCE_READONLY';
