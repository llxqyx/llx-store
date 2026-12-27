import {
  normalizeLocale,
  normalizeTimeZone,
  readStoredPreferences,
  t,
  type SupportedLocale,
} from "./i18n";

/**
 * 后台统一格式化：状态文案走五语词典，日期按账号语言 + IANA 时区
 * 显示（数据库存 UTC 时间戳，展示时转换；选 UTC 即按 UTC 显示）。
 * 未显式传参时读本机缓存的账号偏好（登录后由 /v1/admin/me 同步，
 * 个人设置保存后即时更新），商业/域名等子组件因此自动跟随。
 */

export function statusLabel(
  status: string | null | undefined,
  locale: SupportedLocale = readStoredPreferences().locale,
) {
  if (!status) return t(locale, "status.unknown");
  const key = `status.${status}`;
  const label = t(locale, key);
  return label === key ? t(locale, "status.other") : label;
}

export function formatDateTime(
  value: string | Date | null | undefined,
  locale: SupportedLocale = readStoredPreferences().locale,
  timeZone: string = readStoredPreferences().timezone,
) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat(normalizeLocale(locale), {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: normalizeTimeZone(timeZone),
  }).format(date);
}

export function formatMoney(
  minor: number,
  currency = "CNY",
  locale: SupportedLocale = readStoredPreferences().locale,
) {
  return new Intl.NumberFormat(normalizeLocale(locale), {
    style: "currency",
    currency,
  }).format(minor / 100);
}
