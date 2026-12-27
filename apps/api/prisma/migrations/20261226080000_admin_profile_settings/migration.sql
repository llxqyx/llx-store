-- 后台个人设置：为 User 增加本人可编辑的资料字段（前向迁移，不改历史迁移）。
-- email 仍为登录用户名，个人设置接口不提供修改入口；displayName 沿用既有列，
-- 存量为空时后台顶栏显示通用称呼，不回退显示邮箱。
-- avatarUrl 仅由头像上传完成流程写入（复用存储资产的图片校验/重编码/扫描），
-- 接口不接受任意外部 URL。notificationPrefs 为本人通知偏好 JSON，
-- 结构由接口层严格校验（安全通知恒开），存量 NULL 按默认偏好读取。
ALTER TABLE "User"
  ADD COLUMN "avatarUrl" TEXT,
  ADD COLUMN "bio" TEXT,
  ADD COLUMN "phone" TEXT,
  ADD COLUMN "locale" TEXT NOT NULL DEFAULT 'zh-CN',
  ADD COLUMN "timezone" TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  ADD COLUMN "notificationPrefs" JSONB;
