-- 登录风险步进验证：邮箱一次性验证码用途 + 登录审计/会话查询索引。
-- 不新增锁号字段：风险策略永不自动锁定账户。
ALTER TYPE "AuthTokenPurpose" ADD VALUE IF NOT EXISTS 'LOGIN_CHALLENGE';

CREATE INDEX IF NOT EXISTS "Session_userId_createdAt_idx"
  ON "Session" ("userId", "createdAt");

CREATE INDEX IF NOT EXISTS "PlatformAuditLog_action_targetId_createdAt_idx"
  ON "PlatformAuditLog" ("action", "targetId", "createdAt");
