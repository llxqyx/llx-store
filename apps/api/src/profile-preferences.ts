/**
 * 后台个人偏好的共享口径：个人设置接口负责校验与持久化，
 * 通知发送端负责在真正发送前按同一口径过滤。
 * 安全通知恒开，任何存量脏数据或调用方传参都不能关闭。
 */

export const SUPPORTED_LOCALES = ["zh-CN", "zh-TW", "en-US", "ja-JP", "ko-KR"] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

export interface NotificationPrefs {
  email: boolean;
  order: boolean;
  system: boolean;
  marketing: boolean;
  /** 安全通知（登录异常、密码变更等）恒开，不可关闭。 */
  security: true;
}

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  email: true,
  order: true,
  system: true,
  marketing: false,
  security: true,
};

/** 存量 JSON 防御式读取：只认布尔字段，其余回落默认值。 */
export function normalizeNotificationPrefs(raw: unknown): NotificationPrefs {
  const prefs = { ...DEFAULT_NOTIFICATION_PREFS };
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    for (const key of ["email", "order", "system", "marketing"] as const) {
      if (typeof record[key] === "boolean") prefs[key] = record[key];
    }
  }
  prefs.security = true;
  return prefs;
}

export const NOTIFICATION_CATEGORIES = ["ORDER", "SYSTEM", "MARKETING", "SECURITY"] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

/**
 * 通知分类判定：SECURITY/MARKETING 显式分类优先；带 orderId 的
 * 其余通知一律按订单处理（覆盖历史行默认 SYSTEM 与手工重发支付
 * 成功邮件等未写分类的创建路径）；未知分类统一按系统。
 */
export function resolveNotificationCategory(input: {
  category?: string | null;
  orderId?: string | null;
}): NotificationCategory {
  const category = input.category?.trim().toUpperCase();
  // SECURITY / MARKETING 显式分类优先；带 orderId 的其余通知一律按
  // 订单处理，覆盖历史行与手工重发等未写分类（落库默认 SYSTEM）的路径。
  if (category === "SECURITY" || category === "MARKETING") return category;
  if (input.orderId) return "ORDER";
  if (category && (NOTIFICATION_CATEGORIES as readonly string[]).includes(category)) {
    return category as NotificationCategory;
  }
  return "SYSTEM";
}

export type NotificationSuppressionReason =
  | "EMAIL_DISABLED"
  | "ORDER_DISABLED"
  | "SYSTEM_DISABLED"
  | "MARKETING_DISABLED";

export interface NotificationPreferenceDecision {
  allowed: boolean;
  category: NotificationCategory;
  reason?: NotificationSuppressionReason;
}

/**
 * 发送端偏好闸门：
 * - SECURITY 恒开，连邮件总开关关闭也不能拦截；
 * - EMAIL 渠道先看邮件总开关，再看分类开关；
 * - 非邮件渠道只看分类开关（邮件开关不误伤 Telegram 等渠道）。
 */
export function evaluateNotificationPreference(input: {
  prefs: unknown;
  channel: string;
  category?: string | null;
  orderId?: string | null;
}): NotificationPreferenceDecision {
  const category = resolveNotificationCategory(input);
  if (category === "SECURITY") return { allowed: true, category };
  const prefs = normalizeNotificationPrefs(input.prefs);
  if (input.channel.toUpperCase() === "EMAIL" && !prefs.email) {
    return { allowed: false, category, reason: "EMAIL_DISABLED" };
  }
  if (category === "ORDER" && !prefs.order) {
    return { allowed: false, category, reason: "ORDER_DISABLED" };
  }
  if (category === "SYSTEM" && !prefs.system) {
    return { allowed: false, category, reason: "SYSTEM_DISABLED" };
  }
  if (category === "MARKETING" && !prefs.marketing) {
    return { allowed: false, category, reason: "MARKETING_DISABLED" };
  }
  return { allowed: true, category };
}

const TIME_ZONES = new Set<string>([
  "UTC",
  ...(typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : []),
]);

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return typeof value === "string" && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

export function isValidIanaTimeZone(value: unknown): value is string {
  return typeof value === "string" && TIME_ZONES.has(value);
}
