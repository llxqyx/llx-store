-- 域名管理「删除域名」：硬删除连同域名事件与监控配置/记录/告警一并清除，
-- 给业务角色补这三张表的 DELETE（TenantDomain 已由 20261227070000 授权）。
-- 接口层守卫：转移待审核不可删；唯一可用主域名仅总部 force 可删；
-- 主域名删除自动提升候选；删除写入租户/平台审计。
-- llx_platform 维持无 DELETE（域名表无 RLS 的既有缓解措施不回退）。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    GRANT DELETE ON TABLE "DomainEvent" TO llx_app;
    GRANT DELETE ON TABLE "DomainMonitorConfig" TO llx_app;
    GRANT DELETE ON TABLE "DomainMonitorCheck" TO llx_app;
    GRANT DELETE ON TABLE "DomainMonitorAlert" TO llx_app;
  END IF;
END $$;
