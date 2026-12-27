-- 认证加固：TOTP 同时间步原子核销 + 登录审计保留/归档清理。
-- 不新增锁号字段：任何风险等级与通道故障都不自动锁定账户。

-- TOTP 核销表：唯一约束是并发防重放的裁决者，先查后改不再使用。
CREATE TABLE IF NOT EXISTS "MfaTotpUse" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "counter" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MfaTotpUse_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "MfaTotpUse_userId_counter_key"
  ON "MfaTotpUse" ("userId", "counter");
CREATE INDEX IF NOT EXISTS "MfaTotpUse_createdAt_idx"
  ON "MfaTotpUse" ("createdAt");
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'MfaTotpUse_userId_fkey'
  ) THEN
    ALTER TABLE "MfaTotpUse"
      ADD CONSTRAINT "MfaTotpUse_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User" ("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- 登录审计聚合归档：明细超期删除前按天/动作/原因计数，只存聚合。
CREATE TABLE IF NOT EXISTS "AuthAuditArchive" (
  "id" TEXT NOT NULL,
  "day" DATE NOT NULL,
  "action" TEXT NOT NULL,
  "reason" TEXT NOT NULL DEFAULT '',
  "count" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AuthAuditArchive_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "AuthAuditArchive_day_action_reason_key"
  ON "AuthAuditArchive" ("day", "action", "reason");
CREATE INDEX IF NOT EXISTS "AuthAuditArchive_action_day_idx"
  ON "AuthAuditArchive" ("action", "day");

-- 维护清理按 (action, createdAt) 扫描超期审计。
CREATE INDEX IF NOT EXISTS "PlatformAuditLog_action_createdAt_idx"
  ON "PlatformAuditLog" ("action", "createdAt");

-- 运行时账号最小授权（角色不存在时跳过，与既有条件授权迁移一致）。
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'llx_app') THEN
    GRANT SELECT, INSERT, DELETE ON TABLE "MfaTotpUse" TO llx_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE "AuthAuditArchive" TO llx_app;
  END IF;
END $$;
