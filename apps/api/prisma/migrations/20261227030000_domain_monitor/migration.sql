-- 前向迁移：域名监控（接入现有 TenantDomain 域名中心，非独立系统）。
-- 新增 DomainMonitorConfig / DomainMonitorCheck / DomainMonitorAlert，
-- 均为租户表：FORCE RLS + tenantId 隔离策略，运行时角色仅
-- SELECT/INSERT/UPDATE（无 DELETE，历史与告警不物理删除）。
-- 角色缺失时跳过授权并 NOTICE，预建角色后重跑 db-init.sql 收敛。
-- 回滚：先停用监控调度，再 DROP 三张新表；检测历史与告警属运营记录，
-- 回滚前须导出留存。不改动 TenantDomain 既有列与数据。

CREATE TABLE "DomainMonitorConfig" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "domainId" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "intervalMinutes" INTEGER NOT NULL DEFAULT 30,
  "checkDns" BOOLEAN NOT NULL DEFAULT true,
  "checkSsl" BOOLEAN NOT NULL DEFAULT true,
  "checkHttp" BOOLEAN NOT NULL DEFAULT true,
  "checkSeo" BOOLEAN NOT NULL DEFAULT true,
  "httpPath" TEXT NOT NULL DEFAULT '/',
  "expectedStatus" INTEGER NOT NULL DEFAULT 200,
  "keyword" TEXT,
  "sslWarningDays" INTEGER NOT NULL DEFAULT 30,
  "domainExpiryWarningDays" INTEGER NOT NULL DEFAULT 30,
  "responseTimeWarningMs" INTEGER NOT NULL DEFAULT 3000,
  "consecutiveFailureThreshold" INTEGER NOT NULL DEFAULT 2,
  "alertCooldownMinutes" INTEGER NOT NULL DEFAULT 60,
  "nextCheckAt" TIMESTAMP(3),
  "lastCheckAt" TIMESTAMP(3),
  "lastStatus" TEXT NOT NULL DEFAULT 'UNKNOWN',
  "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
  "leaseUntil" TIMESTAMP(3),
  "leaseToken" TEXT,
  "createdByUserId" TEXT,
  "updatedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "DomainMonitorConfig_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DomainMonitorConfig_interval_check" CHECK ("intervalMinutes" BETWEEN 5 AND 1440),
  CONSTRAINT "DomainMonitorConfig_expected_status_check" CHECK ("expectedStatus" BETWEEN 100 AND 599),
  CONSTRAINT "DomainMonitorConfig_warning_days_check" CHECK ("sslWarningDays" BETWEEN 1 AND 365 AND "domainExpiryWarningDays" BETWEEN 1 AND 365),
  CONSTRAINT "DomainMonitorConfig_response_ms_check" CHECK ("responseTimeWarningMs" BETWEEN 100 AND 60000),
  CONSTRAINT "DomainMonitorConfig_threshold_check" CHECK ("consecutiveFailureThreshold" BETWEEN 1 AND 20),
  CONSTRAINT "DomainMonitorConfig_cooldown_check" CHECK ("alertCooldownMinutes" BETWEEN 0 AND 10080),
  CONSTRAINT "DomainMonitorConfig_last_status_check" CHECK ("lastStatus" IN ('UNKNOWN','HEALTHY','WARNING','CRITICAL')),
  CONSTRAINT "DomainMonitorConfig_http_path_check" CHECK ("httpPath" LIKE '/%' AND "httpPath" NOT LIKE '//%' AND position('\' in "httpPath") = 0)
);
CREATE UNIQUE INDEX "DomainMonitorConfig_domainId_key" ON "DomainMonitorConfig" ("domainId");
CREATE UNIQUE INDEX "DomainMonitorConfig_tenantId_id_key" ON "DomainMonitorConfig" ("tenantId", "id");
CREATE UNIQUE INDEX "DomainMonitorConfig_tenantId_domainId_key" ON "DomainMonitorConfig" ("tenantId", "domainId");
CREATE INDEX "DomainMonitorConfig_enabled_nextCheckAt_idx" ON "DomainMonitorConfig" ("enabled", "nextCheckAt");
CREATE INDEX "DomainMonitorConfig_tenantId_enabled_idx" ON "DomainMonitorConfig" ("tenantId", "enabled");
ALTER TABLE "DomainMonitorConfig" ADD CONSTRAINT "DomainMonitorConfig_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DomainMonitorConfig" ADD CONSTRAINT "DomainMonitorConfig_tenantId_domainId_fkey"
  FOREIGN KEY ("tenantId", "domainId") REFERENCES "TenantDomain" ("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "DomainMonitorCheck" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "domainId" TEXT NOT NULL,
  "configId" TEXT,
  "trigger" TEXT NOT NULL DEFAULT 'MANUAL',
  "overallStatus" TEXT NOT NULL,
  "dnsStatus" TEXT,
  "sslStatus" TEXT,
  "httpStatusCode" INTEGER,
  "responseTimeMs" INTEGER,
  "seoScore" INTEGER,
  "detail" JSONB,
  "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DomainMonitorCheck_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DomainMonitorCheck_trigger_check" CHECK ("trigger" IN ('MANUAL','SCHEDULED')),
  CONSTRAINT "DomainMonitorCheck_overall_check" CHECK ("overallStatus" IN ('HEALTHY','WARNING','CRITICAL','UNKNOWN')),
  CONSTRAINT "DomainMonitorCheck_seo_score_check" CHECK ("seoScore" IS NULL OR "seoScore" BETWEEN 0 AND 100)
);
CREATE UNIQUE INDEX "DomainMonitorCheck_tenantId_id_key" ON "DomainMonitorCheck" ("tenantId", "id");
CREATE INDEX "DomainMonitorCheck_tenantId_domainId_checkedAt_idx" ON "DomainMonitorCheck" ("tenantId", "domainId", "checkedAt");
CREATE INDEX "DomainMonitorCheck_domainId_checkedAt_idx" ON "DomainMonitorCheck" ("domainId", "checkedAt");
CREATE INDEX "DomainMonitorCheck_overallStatus_checkedAt_idx" ON "DomainMonitorCheck" ("overallStatus", "checkedAt");
ALTER TABLE "DomainMonitorCheck" ADD CONSTRAINT "DomainMonitorCheck_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DomainMonitorCheck" ADD CONSTRAINT "DomainMonitorCheck_tenantId_domainId_fkey"
  FOREIGN KEY ("tenantId", "domainId") REFERENCES "TenantDomain" ("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DomainMonitorCheck" ADD CONSTRAINT "DomainMonitorCheck_tenantId_configId_fkey"
  FOREIGN KEY ("tenantId", "configId") REFERENCES "DomainMonitorConfig" ("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "DomainMonitorAlert" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "domainId" TEXT NOT NULL,
  "configId" TEXT,
  "checkId" TEXT,
  "type" TEXT NOT NULL,
  "severity" TEXT NOT NULL DEFAULT 'WARNING',
  "status" TEXT NOT NULL DEFAULT 'OPEN',
  "title" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "dedupeKey" TEXT,
  "occurrences" INTEGER NOT NULL DEFAULT 1,
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "notifiedAt" TIMESTAMP(3),
  "acknowledgedByUserId" TEXT,
  "acknowledgedAt" TIMESTAMP(3),
  "resolvedByUserId" TEXT,
  "resolvedAt" TIMESTAMP(3),
  "resolutionNote" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "DomainMonitorAlert_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DomainMonitorAlert_severity_check" CHECK ("severity" IN ('WARNING','CRITICAL')),
  CONSTRAINT "DomainMonitorAlert_status_check" CHECK ("status" IN ('OPEN','ACKNOWLEDGED','RESOLVED')),
  CONSTRAINT "DomainMonitorAlert_occurrences_check" CHECK ("occurrences" >= 1)
);
CREATE UNIQUE INDEX "DomainMonitorAlert_dedupeKey_key" ON "DomainMonitorAlert" ("dedupeKey");
CREATE UNIQUE INDEX "DomainMonitorAlert_tenantId_id_key" ON "DomainMonitorAlert" ("tenantId", "id");
CREATE INDEX "DomainMonitorAlert_tenantId_status_severity_lastSeenAt_idx" ON "DomainMonitorAlert" ("tenantId", "status", "severity", "lastSeenAt");
CREATE INDEX "DomainMonitorAlert_domainId_status_lastSeenAt_idx" ON "DomainMonitorAlert" ("domainId", "status", "lastSeenAt");
ALTER TABLE "DomainMonitorAlert" ADD CONSTRAINT "DomainMonitorAlert_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DomainMonitorAlert" ADD CONSTRAINT "DomainMonitorAlert_tenantId_domainId_fkey"
  FOREIGN KEY ("tenantId", "domainId") REFERENCES "TenantDomain" ("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DomainMonitorAlert" ADD CONSTRAINT "DomainMonitorAlert_tenantId_configId_fkey"
  FOREIGN KEY ("tenantId", "configId") REFERENCES "DomainMonitorConfig" ("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['DomainMonitorConfig','DomainMonitorCheck','DomainMonitorAlert'] LOOP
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
    REVOKE ALL PRIVILEGES ON TABLE "DomainMonitorConfig" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "DomainMonitorConfig" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "DomainMonitorCheck" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "DomainMonitorCheck" TO llx_app;
    REVOKE ALL PRIVILEGES ON TABLE "DomainMonitorAlert" FROM llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "DomainMonitorAlert" TO llx_app;
  ELSE
    RAISE NOTICE 'llx_app 不存在，跳过域名监控新表授权；预建角色后重跑 db-init.sql 收敛';
  END IF;
END $$;
