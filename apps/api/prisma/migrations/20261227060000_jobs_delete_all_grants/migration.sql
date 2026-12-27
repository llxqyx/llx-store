-- 系统任务「删除全部记录」：给业务角色补本店任务记录表 DELETE。
-- RLS 策略已按 tenantId 隔离，删除只能命中当前租户行。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    GRANT DELETE ON TABLE "OutboxEvent" TO llx_app;
    GRANT DELETE ON TABLE "JobDeadLetter" TO llx_app;
    GRANT DELETE ON TABLE "JobAlert" TO llx_app;
    GRANT DELETE ON TABLE "Notification" TO llx_app;
  END IF;
END $$;
