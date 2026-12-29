-- 已注册用户页 500 修复：PointAccount 有平台只读策略但缺表级授权，
-- llx_platform 查询被 permission denied。补 SELECT 授权（策略不变）。
GRANT SELECT ON TABLE "PointAccount" TO llx_platform;

-- 全站统一发信：平台角色可读 Plugin（仅内部统一发信解析使用，
-- 策略只允许 llx_platform 读，商家/分站仍走租户隔离策略）。
GRANT SELECT ON TABLE "Plugin" TO llx_platform;
DROP POLICY IF EXISTS "Plugin_platform_select" ON "Plugin";
CREATE POLICY "Plugin_platform_select" ON "Plugin"
  FOR SELECT TO llx_platform USING (true);

-- 商家申请邮箱验证：验证码令牌用途 + 联系邮箱验证时间。
ALTER TYPE "AuthTokenPurpose" ADD VALUE IF NOT EXISTS 'MERCHANT_EMAIL_VERIFICATION';
ALTER TABLE "MerchantApplication" ADD COLUMN IF NOT EXISTS "contactEmailVerifiedAt" TIMESTAMP(3);
