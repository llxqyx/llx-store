import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { domainToASCII } from "node:url";
import { AppError, badRequest, conflict } from "./errors.js";

/**
 * 分店域名管理纯逻辑：不访问数据库、不做网络请求。
 * DNS / TLS 的真实探测在 routes/domain-center.ts 中完成，这里只负责
 * 规范化、状态机、守卫与对探测结果的判定，便于单元测试。
 */

export type DomainType = "SYSTEM_SUBDOMAIN" | "CUSTOM" | "EXTERNAL";
export type DomainVerificationStatus =
  | "UNVERIFIED"
  | "PENDING"
  | "VERIFIED"
  | "FAILED"
  | "EXPIRED";
export type DomainStatus =
  | "PENDING_REVIEW"
  | "PENDING_DNS"
  | "ACTIVE"
  | "FROZEN"
  | "UNBOUND"
  | "REJECTED"
  | "EXPIRED";
export type DomainSslStatus =
  | "UNKNOWN"
  | "PENDING"
  | "VALID"
  | "EXPIRING"
  | "EXPIRED"
  | "INVALID";
export type DomainDnsStatus =
  | "UNKNOWN"
  | "NOT_CONFIGURED"
  | "OK"
  | "MISMATCH"
  | "NOT_FOUND"
  | "ERROR";
export type DomainTransferStatus = "NONE" | "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED";

export interface DomainLike {
  id: string;
  tenantId: string;
  hostname: string;
  domainType: DomainType;
  verificationStatus: DomainVerificationStatus;
  domainStatus: DomainStatus;
  isPrimary: boolean;
  verified?: boolean;
  verifiedAt?: Date | null;
  activatedAt?: Date | null;
  expiresAt?: Date | null;
  sslStatus: DomainSslStatus;
  sslExpiresAt?: Date | null;
  lastDnsStatus: DomainDnsStatus;
  redirectToDomainId?: string | null;
  redirectStatusCode?: number | null;
  transferStatus?: DomainTransferStatus;
  transferToTenantId?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface DomainPolicyLike {
  systemDomainSuffix: string | null;
  allowSystemSubdomain: boolean;
  allowCustomDomains: boolean;
  allowExternalDomains: boolean;
  requireReview: boolean;
  maxDomainsPerTenant: number;
  maxCustomDomainsPerTenant: number;
  reservedWords: string[];
  verificationTokenTtlHours: number;
  sslExpiryWarningDays: number;
  domainExpiryWarningDays: number;
  redirectOldDomains: boolean;
}

/** 平台系统二级域名默认后缀：分站申请前缀 abc 即分配 abc.example.com。 */
export const DEFAULT_SYSTEM_DOMAIN_SUFFIX = "example.com";
/** 商家默认域名后缀：商家申请前缀 abc 即分配 abc.example.net。 */
export const DEFAULT_MERCHANT_DOMAIN_SUFFIX = "example.net";
/** 域名后缀用途：分站与商家后缀池严格分开，互不可选、互不占用默认位。 */
export type DomainSuffixPurpose = "BRANCH" | "MERCHANT";
export function defaultSuffixForPurpose(purpose: DomainSuffixPurpose): string {
  return purpose === "MERCHANT" ? DEFAULT_MERCHANT_DOMAIN_SUFFIX : DEFAULT_SYSTEM_DOMAIN_SUFFIX;
}
export function normalizeSuffixPurpose(input: unknown): DomainSuffixPurpose {
  return input === "MERCHANT" ? "MERCHANT" : "BRANCH";
}

/** 存储用途可为 BOTH（商家与分站均可选）；选择校验按目标用途匹配。 */
export function suffixPurposeMatches(stored: unknown, purpose: DomainSuffixPurpose): boolean {
  return stored === "BOTH" || normalizeSuffixPurpose(stored) === purpose;
}

export const DEFAULT_DOMAIN_POLICY: DomainPolicyLike = {
  systemDomainSuffix: DEFAULT_SYSTEM_DOMAIN_SUFFIX,
  allowSystemSubdomain: true,
  allowCustomDomains: true,
  allowExternalDomains: true,
  requireReview: true,
  maxDomainsPerTenant: 10,
  maxCustomDomainsPerTenant: 5,
  reservedWords: [],
  verificationTokenTtlHours: 72,
  sslExpiryWarningDays: 30,
  domainExpiryWarningDays: 30,
  redirectOldDomains: true,
};

export function effectivePolicy(
  stored: Partial<DomainPolicyLike> | null | undefined,
  envSystemSuffix?: string | null,
): DomainPolicyLike {
  const merged: DomainPolicyLike = { ...DEFAULT_DOMAIN_POLICY, ...(stored ?? {}) };
  // 优先级：域名策略表 > DOMAIN_SYSTEM_SUFFIX 环境变量 > 默认 example.com。
  // 关闭系统二级域名请用 allowSystemSubdomain=false，而不是清空后缀。
  const suffix = stored?.systemDomainSuffix ?? envSystemSuffix ?? DEFAULT_SYSTEM_DOMAIN_SUFFIX;
  merged.systemDomainSuffix = normalizeHostname(suffix) ?? DEFAULT_SYSTEM_DOMAIN_SUFFIX;
  merged.reservedWords = (merged.reservedWords ?? []).map((w) => w.trim().toLowerCase()).filter(Boolean);
  return merged;
}

/* ------------------------------------------------------------------ */
/* 可选系统域名后缀列表（后台可增删、启停、设默认）                    */
/* ------------------------------------------------------------------ */

export interface SystemDomainSuffixLike {
  id?: string;
  suffix: string;
  /** BRANCH=分站后缀池（默认 example.com）；MERCHANT=商家后缀池（默认 example.net）。存量行缺省 BRANCH。 */
  purpose?: DomainSuffixPurpose | string;
  enabled: boolean;
  isDefault: boolean;
  sortOrder?: number;
}

/** 规范化单个可选后缀；非法返回 null。后缀必须是完整域名（如 example.com）。 */
export function normalizeSystemDomainSuffix(input: unknown): string | null {
  const normalized = normalizeHostname(input);
  if (!normalized || isLocalHostname(normalized)) return null;
  return normalized;
}

export function assertSystemDomainSuffix(input: unknown): string {
  const suffix = normalizeSystemDomainSuffix(input);
  if (!suffix) throw badRequest("域名后缀格式不正确，请填写完整域名，例如 example.com");
  return suffix;
}

/**
 * 整理后缀列表：规范化、去重（同后缀保留首条）、排序，并保证至多一个默认。
 * 列表为空时回退到单后缀配置（策略/环境变量/默认 example.com），
 * 使未执行前向迁移的开发库与存量部署行为不变。
 */
export function normalizeSuffixOptions(
  rows: SystemDomainSuffixLike[] | null | undefined,
  fallbackSuffix?: string | null,
  purpose: DomainSuffixPurpose = "BRANCH",
): SystemDomainSuffixLike[] {
  const seen = new Set<string>();
  const list: SystemDomainSuffixLike[] = [];
  for (const row of rows ?? []) {
    if (!suffixPurposeMatches(row.purpose, purpose)) continue;
    const suffix = normalizeSystemDomainSuffix(row.suffix);
    if (!suffix || seen.has(suffix)) continue;
    seen.add(suffix);
    list.push({ ...row, suffix, purpose, sortOrder: row.sortOrder ?? 0 });
  }
  if (list.length === 0) {
    return [{
      suffix: normalizeSystemDomainSuffix(fallbackSuffix) ?? defaultSuffixForPurpose(purpose),
      purpose,
      enabled: true,
      isDefault: true,
      sortOrder: 0,
    }];
  }
  list.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.suffix.localeCompare(b.suffix));
  const defaultIndex = list.findIndex((item) => item.isDefault && item.enabled);
  const fallbackIndex = list.findIndex((item) => item.enabled);
  const chosen = defaultIndex >= 0 ? defaultIndex : fallbackIndex;
  return list.map((item, index) => ({ ...item, isDefault: index === chosen }));
}

export function enabledSuffixOptions(
  rows: SystemDomainSuffixLike[] | null | undefined,
  fallbackSuffix?: string | null,
  purpose: DomainSuffixPurpose = "BRANCH",
): SystemDomainSuffixLike[] {
  return normalizeSuffixOptions(rows, fallbackSuffix, purpose).filter((item) => item.enabled);
}

/**
 * 提交校验：客户未选时用默认后缀；选了则必须是后台已启用的后缀，
 * 已停用/已删除/伪造的后缀一律拒绝（不静默改用默认，避免域名与预期不符）。
 */
export function selectSystemDomainSuffix(
  requested: unknown,
  rows: SystemDomainSuffixLike[] | null | undefined,
  fallbackSuffix?: string | null,
  purpose: DomainSuffixPurpose = "BRANCH",
): string {
  const enabled = enabledSuffixOptions(rows, fallbackSuffix, purpose);
  if (enabled.length === 0) {
    throw badRequest(purpose === "MERCHANT"
      ? "总部尚未启用任何商家域名后缀，暂不能申请商家入驻"
      : "总部尚未启用任何可选域名后缀，暂不能申请分站");
  }
  if (requested === undefined || requested === null || requested === "") {
    return (enabled.find((item) => item.isDefault) ?? enabled[0]).suffix;
  }
  const suffix = normalizeSystemDomainSuffix(requested);
  if (!suffix) throw badRequest("域名后缀格式不正确，请从可选后缀中选择");
  if (!enabled.some((item) => item.suffix === suffix)) {
    throw badRequest(`域名后缀 ${suffix} 不在可选列表中或已停用，请重新选择`);
  }
  return suffix;
}

/** 后缀增删启停守卫：每个用途至少保留一个启用后缀，否则对应申请无域名可选。 */
export function assertSuffixChangeKeepsEnabled(
  rows: SystemDomainSuffixLike[],
  change: { deleteId?: string; disableId?: string },
  purpose?: DomainSuffixPurpose,
): void {
  const target = rows.find((row) => row.id === (change.deleteId ?? change.disableId));
  const scoped: DomainSuffixPurpose[] = purpose
    ? [purpose]
    : target?.purpose === "BOTH"
      ? ["BRANCH", "MERCHANT"]
      : [target ? normalizeSuffixPurpose(target.purpose) : "BRANCH"];
  for (const scopedPurpose of scoped) {
    const remaining = rows.filter((row) =>
      suffixPurposeMatches(row.purpose, scopedPurpose)
      && row.enabled && row.id !== change.deleteId && row.id !== change.disableId);
    if (remaining.length === 0) {
      throw badRequest(scopedPurpose === "MERCHANT"
        ? "至少保留一个启用的商家域名后缀，请先添加并启用其他商家后缀"
        : "至少保留一个启用的分站域名后缀，请先添加并启用其他分站后缀");
    }
  }
}

/* ------------------------------------------------------------------ */
/* 规范化与校验                                                        */
/* ------------------------------------------------------------------ */

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * 规范化主机名：去协议/路径/端口/尾点，转小写，IDN 转 punycode。
 * 不合法时返回 null（不抛错），由调用方决定错误文案。
 */
export function normalizeHostname(input: unknown): string | null {
  if (typeof input !== "string") return null;
  let value = input.trim().toLowerCase();
  if (!value) return null;
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  value = value.split(/[/?#]/)[0];
  value = value.replace(/:\d+$/, "").replace(/\.$/, "");
  if (!value || value.length > 253) return null;
  if (value.includes("_") || value.includes(" ") || value.includes("*")) return null;
  if (IPV4_RE.test(value) || value.includes(":")) return null; // 不接受 IP 字面量
  const ascii = domainToASCII(value);
  if (!ascii || ascii.length > 253) return null;
  const labels = ascii.split(".");
  if (labels.length < 2) return null;
  if (labels.some((label) => !LABEL_RE.test(label))) return null;
  const tld = labels[labels.length - 1];
  if (!/^[a-z]{2,}$/.test(tld) && tld !== "localhost") return null;
  return ascii;
}

export function assertHostname(input: unknown): string {
  const hostname = normalizeHostname(input);
  if (!hostname) throw badRequest("域名格式不正确，请填写完整域名，例如 shop.example.com");
  return hostname;
}

export function isLocalHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost");
}

/** 系统二级域名保留词：平台基础设施与易混淆名称禁止分店占用。 */
export const RESERVED_LABELS: ReadonlySet<string> = new Set([
  "www", "api", "admin", "platform", "system", "root", "superadmin",
  "mail", "smtp", "pop", "imap", "ftp", "ns", "ns1", "ns2", "dns", "mx",
  "login", "auth", "account", "accounts", "sso", "oauth", "passport",
  "pay", "payment", "payments", "billing", "checkout", "wallet",
  "support", "help", "service", "official", "hq", "headquarters",
  "llx", "llxstore", "store", "shop", "mall", "cdn", "static", "assets",
  "dev", "test", "staging", "demo", "internal", "private", "secure",
  "abuse", "security", "legal", "privacy", "terms", "about", "contact",
]);

export function isReservedLabel(label: string, extraReserved: string[] = []): boolean {
  const normalized = label.trim().toLowerCase();
  if (RESERVED_LABELS.has(normalized)) return true;
  return extraReserved.some((word) => word.trim().toLowerCase() === normalized);
}

export function validateSystemLabel(
  label: unknown,
  extraReserved: string[] = [],
): { ok: true; label: string } | { ok: false; reason: string } {
  if (typeof label !== "string") return { ok: false, reason: "二级域名不能为空" };
  const normalized = label.trim().toLowerCase();
  if (!LABEL_RE.test(normalized) || normalized.length < 2 || normalized.length > 63) {
    return { ok: false, reason: "二级域名只能包含小写字母、数字和连字符，长度 2-63，且不能以连字符开头或结尾" };
  }
  if (isReservedLabel(normalized, extraReserved)) {
    return { ok: false, reason: `「${normalized}」是平台保留词，不能分配给分店` };
  }
  return { ok: true, label: normalized };
}

/** 分配系统二级域名；已被占用时抛 conflict 并给出建议名（不自动改名占用）。 */
export function allocateSystemHostname(input: {
  label: string;
  suffix: string | null | undefined;
  takenHostnames: Iterable<string>;
  extraReserved?: string[];
}): { hostname: string; label: string } {
  const suffix = input.suffix ? normalizeHostname(input.suffix) : null;
  if (!suffix) {
    throw badRequest("系统域名后缀未配置：请总部先在域名策略中设置 systemDomainSuffix，或配置 DOMAIN_SYSTEM_SUFFIX");
  }
  const checked = validateSystemLabel(input.label, input.extraReserved ?? []);
  if (!checked.ok) throw badRequest(checked.reason);
  const hostname = `${checked.label}.${suffix}`;
  const taken = new Set([...input.takenHostnames].map((h) => h.toLowerCase()));
  if (taken.has(hostname)) {
    let suggestion: string | null = null;
    for (let i = 2; i <= 99; i += 1) {
      const candidate = `${checked.label}-${i}.${suffix}`;
      if (!taken.has(candidate)) { suggestion = candidate; break; }
    }
    throw conflict(
      suggestion
        ? `域名 ${hostname} 已被占用，可改用 ${suggestion}`
        : `域名 ${hostname} 已被占用`,
    );
  }
  return { hostname, label: checked.label };
}

export function isUnderSuffix(hostname: string, suffix: string | null | undefined): boolean {
  if (!suffix) return false;
  const normalizedSuffix = normalizeHostname(suffix);
  if (!normalizedSuffix) return false;
  return hostname === normalizedSuffix || hostname.endsWith(`.${normalizedSuffix}`);
}

/* ------------------------------------------------------------------ */
/* 状态机                                                              */
/* ------------------------------------------------------------------ */

export const DOMAIN_TRANSITIONS: Record<DomainStatus, DomainStatus[]> = {
  PENDING_REVIEW: ["PENDING_DNS", "ACTIVE", "REJECTED", "UNBOUND"],
  PENDING_DNS: ["PENDING_REVIEW", "ACTIVE", "FROZEN", "UNBOUND", "EXPIRED"],
  ACTIVE: ["FROZEN", "UNBOUND", "EXPIRED", "PENDING_DNS"],
  FROZEN: ["ACTIVE", "PENDING_DNS", "UNBOUND", "EXPIRED"],
  UNBOUND: ["PENDING_REVIEW", "PENDING_DNS"],
  REJECTED: ["PENDING_REVIEW", "PENDING_DNS"],
  EXPIRED: ["PENDING_DNS", "ACTIVE", "UNBOUND"],
};

export function canTransition(from: DomainStatus, to: DomainStatus): boolean {
  return from === to || DOMAIN_TRANSITIONS[from].includes(to);
}

export function assertTransition(from: DomainStatus, to: DomainStatus, action: string): void {
  if (!canTransition(from, to)) {
    throw badRequest(`域名当前状态为 ${from}，不能执行「${action}」`);
  }
}

/** 申请自定义/外部域名后的初始状态。 */
export function initialDomainStatus(policy: DomainPolicyLike): DomainStatus {
  return policy.requireReview ? "PENDING_REVIEW" : "PENDING_DNS";
}

/** TXT 验证成功后应进入的状态：待审核的仍停留在审核，审核通过后再激活。 */
export function statusAfterVerification(current: DomainStatus): DomainStatus {
  if (current === "PENDING_REVIEW") return "PENDING_REVIEW";
  if (current === "PENDING_DNS" || current === "EXPIRED") return "ACTIVE";
  return current;
}

/** 总部审核通过后应进入的状态：已验证则直接激活，否则等 DNS。 */
export function statusAfterReviewApproval(domain: Pick<DomainLike, "verificationStatus">): DomainStatus {
  return domain.verificationStatus === "VERIFIED" ? "ACTIVE" : "PENDING_DNS";
}

/** 解冻后应回到的状态：已验证回 ACTIVE，未验证回 PENDING_DNS。 */
export function statusAfterUnfreeze(domain: Pick<DomainLike, "verificationStatus">): DomainStatus {
  return domain.verificationStatus === "VERIFIED" ? "ACTIVE" : "PENDING_DNS";
}

/* ------------------------------------------------------------------ */
/* 主域名 / 冻结 / 解绑守卫                                            */
/* ------------------------------------------------------------------ */

export function isExpiredAt(expiresAt: Date | null | undefined, now: Date): boolean {
  return Boolean(expiresAt && expiresAt.getTime() <= now.getTime());
}

export function canBePrimary(domain: DomainLike, now: Date = new Date()): { ok: boolean; reason?: string } {
  if (domain.domainStatus !== "ACTIVE") return { ok: false, reason: "只有已激活（ACTIVE）的域名可以设为主域名" };
  if (domain.verificationStatus !== "VERIFIED") return { ok: false, reason: "未通过所有权验证的域名不能设为主域名" };
  if (isExpiredAt(domain.expiresAt, now)) return { ok: false, reason: "域名已过期，不能设为主域名" };
  return { ok: true };
}

/** 切换主域名计划：目标设为 primary，其余同租户域名取消 primary。 */
export function planPrimarySwitch(
  domains: DomainLike[],
  targetId: string,
  now: Date = new Date(),
): { primaryId: string; unsetIds: string[] } {
  const target = domains.find((d) => d.id === targetId);
  if (!target) throw badRequest("目标域名不存在");
  const check = canBePrimary(target, now);
  if (!check.ok) throw badRequest(check.reason ?? "该域名不能设为主域名");
  return {
    primaryId: targetId,
    unsetIds: domains.filter((d) => d.tenantId === target.tenantId && d.id !== targetId && d.isPrimary).map((d) => d.id),
  };
}

export function planFreeze(domain: DomainLike): { clearPrimary: boolean } {
  if (domain.domainStatus === "FROZEN") throw badRequest("域名已经处于冻结状态");
  if (domain.domainStatus === "UNBOUND" || domain.domainStatus === "REJECTED") {
    throw badRequest(`域名当前状态为 ${domain.domainStatus}，无需冻结`);
  }
  assertTransition(domain.domainStatus, "FROZEN", "冻结");
  // 冻结主域名必须同时取消主域名标记，避免主域名指向不可用 Host。
  return { clearPrimary: domain.isPrimary };
}

export function planUnfreeze(domain: DomainLike): { nextStatus: DomainStatus } {
  if (domain.domainStatus !== "FROZEN") throw badRequest("只有冻结中的域名可以解冻");
  return { nextStatus: statusAfterUnfreeze(domain) };
}

/**
 * 解绑计划：主域名解绑时，若还有其他可用域名则自动提升最早激活的一个；
 * 若没有其他可用域名，普通解绑被拒绝（总部可 force）。
 */
export function planUnbind(
  domains: DomainLike[],
  targetId: string,
  options: { force?: boolean; now?: Date } = {},
): { promoteDomainId: string | null; clearPrimary: boolean } {
  const now = options.now ?? new Date();
  const target = domains.find((d) => d.id === targetId);
  if (!target) throw badRequest("目标域名不存在");
  if (target.domainStatus === "UNBOUND") throw badRequest("域名已经解绑");
  assertTransition(target.domainStatus, "UNBOUND", "解绑");
  if (!target.isPrimary) return { promoteDomainId: null, clearPrimary: false };
  const candidates = domains
    .filter((d) => d.tenantId === target.tenantId && d.id !== targetId && canBePrimary(d, now).ok)
    .sort((a, b) => (a.activatedAt?.getTime() ?? a.createdAt?.getTime() ?? 0) - (b.activatedAt?.getTime() ?? b.createdAt?.getTime() ?? 0));
  if (candidates.length === 0 && !options.force) {
    throw badRequest("这是店铺唯一可用的主域名，解绑后店铺将无法通过域名访问；请先绑定并激活其他域名，或由总部强制解绑");
  }
  return { promoteDomainId: candidates[0]?.id ?? null, clearPrimary: true };
}

/* ------------------------------------------------------------------ */
/* Host 校验（tenant 解析）                                            */
/* ------------------------------------------------------------------ */

export type HostRejectReason =
  | "TENANT_NOT_ACTIVE"
  | "DOMAIN_NOT_ACTIVE"
  | "DOMAIN_NOT_VERIFIED"
  | "DOMAIN_EXPIRED"
  | "DOMAIN_FROZEN"
  | "DOMAIN_UNBOUND";

export function checkDomainServable(
  domain: DomainLike,
  tenantStatus: string,
  now: Date = new Date(),
): { servable: boolean; reason?: HostRejectReason } {
  if (tenantStatus !== "ACTIVE") return { servable: false, reason: "TENANT_NOT_ACTIVE" };
  if (domain.domainStatus === "FROZEN") return { servable: false, reason: "DOMAIN_FROZEN" };
  if (domain.domainStatus === "UNBOUND") return { servable: false, reason: "DOMAIN_UNBOUND" };
  if (domain.domainStatus !== "ACTIVE") return { servable: false, reason: "DOMAIN_NOT_ACTIVE" };
  // verificationStatus 为权威字段；legacy verified 仅作迁移期兜底展示，不单独放行。
  if (domain.verificationStatus !== "VERIFIED") return { servable: false, reason: "DOMAIN_NOT_VERIFIED" };
  if (isExpiredAt(domain.expiresAt, now)) return { servable: false, reason: "DOMAIN_EXPIRED" };
  return { servable: true };
}

/* ------------------------------------------------------------------ */
/* 旧域名跳转                                                          */
/* ------------------------------------------------------------------ */

export interface DomainRedirect {
  fromHostname: string;
  toHostname: string;
  statusCode: 301 | 302 | 307 | 308;
  permanent: boolean;
  tenantId: string;
}

/**
 * 计算旧域名跳转：源域名配置了 redirectToDomainId、目标同租户且可用、
 * 且不构成自跳/环时返回跳转信息；否则返回 null（按普通域名处理）。
 */
export function resolveDomainRedirect(
  source: DomainLike,
  domainsById: ReadonlyMap<string, DomainLike>,
  options: { policyAllowsRedirect?: boolean; now?: Date } = {},
): DomainRedirect | null {
  if (options.policyAllowsRedirect === false) return null;
  if (!source.redirectToDomainId || source.redirectToDomainId === source.id) return null;
  const now = options.now ?? new Date();
  const seen = new Set<string>([source.id]);
  let target = domainsById.get(source.redirectToDomainId);
  // 跟随跳转链到最终目标，检测环。
  while (target?.redirectToDomainId && target.redirectToDomainId !== target.id) {
    if (seen.has(target.id)) return null;
    seen.add(target.id);
    const next = domainsById.get(target.redirectToDomainId);
    if (!next) break;
    target = next;
  }
  if (!target || target.id === source.id) return null;
  if (target.tenantId !== source.tenantId) return null; // 禁止跨租户跳转
  if (target.domainStatus !== "ACTIVE" || target.verificationStatus !== "VERIFIED") return null;
  if (isExpiredAt(target.expiresAt, now)) return null;
  const raw = source.redirectStatusCode ?? 301;
  const statusCode = ([301, 302, 307, 308].includes(raw) ? raw : 301) as DomainRedirect["statusCode"];
  return {
    fromHostname: source.hostname,
    toHostname: target.hostname,
    statusCode,
    permanent: statusCode === 301 || statusCode === 308,
    tenantId: source.tenantId,
  };
}

/* ------------------------------------------------------------------ */
/* SEO 隔离                                                            */
/* ------------------------------------------------------------------ */

export interface DomainSeoInput {
  seoTitle?: string | null;
  seoDescription?: string | null;
  seoKeywords?: string | null;
  faviconUrl?: string | null;
  shareImageUrl?: string | null;
  notFoundTitle?: string | null;
  notFoundBody?: string | null;
}

function cleanText(value: string | null | undefined, max: number, field: string): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > max) throw badRequest(`${field} 不能超过 ${max} 个字符`);
  return trimmed;
}

function cleanHttpsUrl(value: string | null | undefined, field: string): string | null {
  const trimmed = cleanText(value, 2000, field);
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw badRequest(`${field} 必须是合法的 https URL`);
  }
  if (url.protocol !== "https:" && !isLocalHostname(url.hostname)) {
    throw badRequest(`${field} 必须使用 https`);
  }
  return url.toString();
}

export function normalizeSeoKeywords(input: string | null | undefined): string | null {
  const cleaned = cleanText(input, 500, "SEO 关键词");
  if (!cleaned) return null;
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const part of cleaned.split(/[,，、]/)) {
    const keyword = part.trim();
    if (!keyword || seen.has(keyword.toLowerCase())) continue;
    seen.add(keyword.toLowerCase());
    keywords.push(keyword);
    if (keywords.length >= 20) break;
  }
  return keywords.length ? keywords.join(",") : null;
}

/**
 * 法律文本（隐私政策/服务条款开头）曾被误写进商家域名分享介绍，
 * QQ 卡片显示一整段法律条文。这类内容不是店铺介绍，保存时拒绝、
 * 输出时忽略，回落到店铺名生成的介绍。
 */
export function isLegalBoilerplate(value: string | null | undefined): boolean {
  const text = value?.trim() ?? "";
  if (!text) return false;
  return (
    text.startsWith("适用业务") ||
    text.startsWith("运营主体") ||
    (text.includes("生效日期") && text.includes("版本")) ||
    text.includes("规划中产品开通后同样适用")
  );
}

export function validateDomainSeo(input: DomainSeoInput): Required<DomainSeoInput> {
  if (isLegalBoilerplate(input.seoDescription)) {
    throw badRequest("分享介绍不能填写隐私政策或服务条款内容，请填写店铺介绍");
  }
  if (isLegalBoilerplate(input.seoKeywords)) {
    throw badRequest("SEO 关键词不能填写隐私政策或服务条款内容，请填写店铺关键词");
  }
  return {
    seoTitle: cleanText(input.seoTitle, 120, "SEO 标题"),
    seoDescription: cleanText(input.seoDescription, 300, "SEO 描述"),
    seoKeywords: normalizeSeoKeywords(input.seoKeywords),
    faviconUrl: cleanHttpsUrl(input.faviconUrl, "Favicon"),
    shareImageUrl: cleanHttpsUrl(input.shareImageUrl, "分享图"),
    notFoundTitle: cleanText(input.notFoundTitle, 120, "404 标题"),
    notFoundBody: cleanText(input.notFoundBody, 500, "404 文案"),
  };
}

/**
 * 按域名输出 SEO：只使用该域名自己的配置，缺省时仅回退到本租户店铺名，
 * 绝不借用其他分店/其他域名的标题、图标或分享图（SEO 隔离）。
 */
export function buildDomainSeo(
  domain: DomainLike & DomainSeoInput,
  tenant: {
    name: string;
    description?: string | null;
    shareImageUrl?: string | null;
    // 经营范围等本店词条：未配置关键词时拼进默认关键词，仍只用本店资料。
    keywordsHint?: string | null;
  },
): {
  hostname: string;
  canonicalUrl: string;
  title: string;
  description: string | null;
  keywords: string | null;
  faviconUrl: string | null;
  shareImageUrl: string | null;
  notFoundTitle: string;
  notFoundBody: string | null;
  indexable: boolean;
} {
  const scheme = isLocalHostname(domain.hostname) ? "http" : "https";
  const seoDescription = isLegalBoilerplate(domain.seoDescription) ? "" : domain.seoDescription?.trim() || "";
  const tenantDescription = isLegalBoilerplate(tenant.description) ? "" : tenant.description?.trim() || "";
  const rawDescription = seoDescription || tenantDescription;
  // 分享介绍太短（如只填了经营范围几个字）时 QQ/微信卡片不显示介绍，
  // 补成完整店铺介绍；已填完整介绍的原样使用。
  const description = !rawDescription
    ? `${tenant.name}官方店铺，商品、价格与服务以店铺页面为准，欢迎进店选购。`
    : rawDescription.length < 20
      ? `${tenant.name}官方店铺，主营${rawDescription}。商品、价格与服务以店铺页面为准，欢迎进店选购。`
      : rawDescription;
  // 关键词同样防法律文本污染（曾有商家域名关键词整段是隐私政策），
  // 输出路径绝不抛错：超长或污染时回落到按本店名/经营范围生成的关键词。
  const rawKeywords = domain.seoKeywords?.trim() || "";
  const configuredKeywords =
    rawKeywords && rawKeywords.length <= 500 && !isLegalBoilerplate(rawKeywords)
      ? normalizeSeoKeywords(rawKeywords)
      : null;
  const hint = tenant.keywordsHint?.trim();
  const keywords =
    configuredKeywords ??
    normalizeSeoKeywords(
      [
        tenant.name,
        `${tenant.name}官方店铺`,
        `${tenant.name}商城`,
        hint && !isLegalBoilerplate(hint) && hint.length <= 60 ? hint : null,
        hint && !isLegalBoilerplate(hint) && hint.length <= 60 ? `${hint}购买` : null,
        "官方店铺",
        "在线商城",
        "在线购物",
      ]
        .filter(Boolean)
        .join(","),
    );
  return {
    hostname: domain.hostname,
    canonicalUrl: `${scheme}://${domain.hostname}/`,
    title: domain.seoTitle?.trim() || `${tenant.name}官方店铺`,
    description,
    keywords,
    faviconUrl: domain.faviconUrl ?? null,
    // 分享图默认用店铺品牌图（店标/横幅），商家/分站可在后台直传覆盖。
    shareImageUrl: domain.shareImageUrl ?? tenant.shareImageUrl ?? null,
    notFoundTitle: domain.notFoundTitle?.trim() || "页面不存在",
    notFoundBody: domain.notFoundBody?.trim() || null,
    indexable: domain.domainStatus === "ACTIVE" && domain.verificationStatus === "VERIFIED",
  };
}

/* ------------------------------------------------------------------ */
/* 验证令牌（只存哈希）                                                */
/* ------------------------------------------------------------------ */

export const VERIFICATION_TXT_PREFIX = "llx-store-verification=";

export function generateVerificationToken(): string {
  return `${VERIFICATION_TXT_PREFIX}${randomBytes(24).toString("base64url")}`;
}

export function hashVerificationToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function verificationTxtHost(hostname: string): string {
  return `_llx-store.${hostname}`;
}

/** 用存储的哈希校验 DNS TXT 记录集合（常数时间比较）。 */
export function txtRecordsMatchTokenHash(records: string[][], tokenHash: string | null | undefined): boolean {
  if (!tokenHash) return false;
  const expected = Buffer.from(tokenHash, "hex");
  if (expected.length !== 32) return false;
  return records.some((parts) => {
    const candidate = Buffer.from(hashVerificationToken(parts.join("").trim()), "hex");
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
  });
}

export function isVerificationTokenExpired(
  expiresAt: Date | null | undefined,
  now: Date = new Date(),
): boolean {
  return Boolean(expiresAt && expiresAt.getTime() <= now.getTime());
}

/* ------------------------------------------------------------------ */
/* DNS / SSL 探测结果判定（纯逻辑）                                    */
/* ------------------------------------------------------------------ */

export function evaluateCname(
  records: string[] | null,
  expectedTarget: string | null | undefined,
): { status: DomainDnsStatus; matched: string | null; detail: string } {
  const target = expectedTarget ? normalizeHostname(expectedTarget) : null;
  if (!target) {
    return {
      status: "NOT_CONFIGURED",
      matched: null,
      detail: "DOMAIN_CNAME_TARGET 未配置，无法判定 CNAME 指向；请总部先配置平台接入域名",
    };
  }
  if (!records || records.length === 0) {
    return { status: "NOT_FOUND", matched: null, detail: `未查询到 CNAME 记录，应指向 ${target}` };
  }
  const normalized = records.map((r) => normalizeHostname(r)).filter((r): r is string => Boolean(r));
  const matched = normalized.find((r) => r === target) ?? null;
  if (matched) return { status: "OK", matched, detail: `CNAME 已正确指向 ${target}` };
  return {
    status: "MISMATCH",
    matched: null,
    detail: `CNAME 当前指向 ${normalized.join(", ") || records.join(", ")}，应指向 ${target}`,
  };
}

/**
 * DNS 真实检测判定：无任何 CNAME/A/AAAA 记录一律 NOT_FOUND（明确失败），
 * 配置了平台接入域名时必须 CNAME 指向它才算 OK；未配置接入域名时
 * 无法判定是否接入平台，一律 NOT_CONFIGURED（列明真实记录），
 * 绝不把“解析到任意地址”或“未配置”报成成功。
 */
export function evaluateDnsRecords(input: {
  cnameRecords: string[];
  aRecords: string[];
  aaaaRecords: string[];
  expectedTarget?: string | null;
  platformAddresses?: string[];
}): { status: DomainDnsStatus; matched: string | null; detail: string } {
  const target = input.expectedTarget ? normalizeHostname(input.expectedTarget) : null;
  const cname = input.cnameRecords.map((r) => normalizeHostname(r)).filter((r): r is string => Boolean(r));
  const addresses = [...input.aRecords, ...input.aaaaRecords].filter(Boolean);
  // A/AAAA 直接指向平台服务器即已接入（泛解析商家/分站域名就是这种），
  // 不必再要求 CNAME，也不因未配接入域名报无法判定。
  const platformHit = addresses.find((ip) => (input.platformAddresses ?? []).includes(ip));
  if (platformHit) {
    return { status: "OK", matched: platformHit, detail: `A 记录已指向平台服务器 ${platformHit}，域名已接入` };
  }
  if (target) {
    if (cname.includes(target)) {
      return { status: "OK", matched: target, detail: `CNAME 已正确指向 ${target}` };
    }
    if (cname.length > 0) {
      return { status: "MISMATCH", matched: null, detail: `CNAME 当前指向 ${cname.join(", ")}，应指向 ${target}` };
    }
    if (addresses.length > 0) {
      return {
        status: "MISMATCH",
        matched: null,
        detail: `未查询到 CNAME 记录（当前解析到 ${addresses.join(", ")}），应 CNAME 指向 ${target}`,
      };
    }
    return { status: "NOT_FOUND", matched: null, detail: `域名未解析：未查询到 CNAME/A/AAAA 记录，应 CNAME 指向 ${target}` };
  }
  if (cname.length === 0 && addresses.length === 0) {
    return { status: "NOT_FOUND", matched: null, detail: "域名未解析：未查询到 CNAME/A/AAAA 记录，请先在 DNS 服务商添加解析记录" };
  }
  const parts = [
    cname.length ? `CNAME ${cname.join(", ")}` : "",
    addresses.length ? `地址 ${addresses.join(", ")}` : "",
  ].filter(Boolean);
  return {
    status: "NOT_CONFIGURED",
    matched: null,
    detail: `DNS 已解析（${parts.join("；")}），但平台接入域名未配置（DOMAIN_CNAME_TARGET），无法判定是否已接入平台，不能判定为检测通过`,
  };
}

/** 证书 SAN 是否覆盖目标域名（含单级通配符）。无 SAN 信息时返回 false。 */
export function certificateCoversHostname(
  subjectAltName: string | null | undefined,
  hostname: string,
): boolean {
  const host = normalizeHostname(hostname);
  if (!host || !subjectAltName) return false;
  const names = subjectAltName
    .split(",")
    .map((part) => part.trim().replace(/^DNS:/i, "").toLowerCase().replace(/\.$/, ""))
    .filter(Boolean);
  return names.some((name) => {
    if (name === host) return true;
    if (name.startsWith("*.")) {
      const suffix = name.slice(1);
      return host.endsWith(suffix) && host.split(".").length === name.split(".").length;
    }
    return false;
  });
}

export function evaluateSslCertificate(input: {
  validFrom: Date | null;
  validTo: Date | null;
  authorized: boolean;
  authorizationError?: string | null;
  now?: Date;
  warningDays?: number;
  hostname?: string;
  subjectAltName?: string | null;
}): { status: DomainSslStatus; daysRemaining: number | null; detail: string } {
  const now = input.now ?? new Date();
  const warningDays = input.warningDays ?? DEFAULT_DOMAIN_POLICY.sslExpiryWarningDays;
  if (!input.validTo) {
    return { status: "INVALID", daysRemaining: null, detail: "未能读取到证书有效期" };
  }
  const daysRemaining = Math.floor((input.validTo.getTime() - now.getTime()) / 86_400_000);
  if (input.validTo.getTime() <= now.getTime()) {
    return { status: "EXPIRED", daysRemaining, detail: `证书已于 ${input.validTo.toISOString()} 过期` };
  }
  if (input.validFrom && input.validFrom.getTime() > now.getTime()) {
    return { status: "INVALID", daysRemaining, detail: "证书尚未生效" };
  }
  if (input.hostname && !certificateCoversHostname(input.subjectAltName, input.hostname)) {
    return {
      status: "INVALID",
      daysRemaining,
      detail: `证书不覆盖域名 ${input.hostname}（SAN：${input.subjectAltName ?? "无"}），证书无效`,
    };
  }
  if (!input.authorized) {
    return {
      status: "INVALID",
      daysRemaining,
      detail: `证书链校验未通过${input.authorizationError ? `：${input.authorizationError}` : ""}`,
    };
  }
  if (daysRemaining <= warningDays) {
    return { status: "EXPIRING", daysRemaining, detail: `证书将在 ${daysRemaining} 天后过期，请提前续期` };
  }
  return { status: "VALID", daysRemaining, detail: `证书有效，剩余 ${daysRemaining} 天` };
}

/* ------------------------------------------------------------------ */
/* 配额与转移守卫                                                      */
/* ------------------------------------------------------------------ */

export function checkDomainQuota(input: {
  policy: DomainPolicyLike;
  domainType: DomainType;
  existing: Pick<DomainLike, "domainType" | "domainStatus">[];
}): { ok: boolean; reason?: string } {
  const { policy, domainType } = input;
  if (domainType === "SYSTEM_SUBDOMAIN" && !policy.allowSystemSubdomain) {
    return { ok: false, reason: "总部策略已关闭系统二级域名分配" };
  }
  if (domainType === "CUSTOM" && !policy.allowCustomDomains) {
    return { ok: false, reason: "总部策略已关闭自定义域名绑定" };
  }
  if (domainType === "EXTERNAL" && !policy.allowExternalDomains) {
    return { ok: false, reason: "总部策略已关闭外部域名接入" };
  }
  const counted = input.existing.filter((d) => d.domainStatus !== "UNBOUND" && d.domainStatus !== "REJECTED");
  if (counted.length >= policy.maxDomainsPerTenant) {
    return { ok: false, reason: `已达到单店域名上限（${policy.maxDomainsPerTenant} 个），请先解绑不用的域名或联系总部调整策略` };
  }
  if (domainType !== "SYSTEM_SUBDOMAIN") {
    const customCount = counted.filter((d) => d.domainType !== "SYSTEM_SUBDOMAIN").length;
    if (customCount >= policy.maxCustomDomainsPerTenant) {
      return { ok: false, reason: `已达到单店自定义/外部域名上限（${policy.maxCustomDomainsPerTenant} 个）` };
    }
  }
  return { ok: true };
}

export function assertCanRequestTransfer(domain: DomainLike, toTenantId: string): void {
  if (!toTenantId || toTenantId === domain.tenantId) {
    throw badRequest("转移目标必须是其他店铺");
  }
  if (domain.domainType === "SYSTEM_SUBDOMAIN") {
    throw badRequest("系统二级域名属于平台分配，不能转移；请解绑后由目标店铺重新申请");
  }
  if (domain.domainStatus === "UNBOUND" || domain.domainStatus === "REJECTED") {
    throw badRequest(`域名当前状态为 ${domain.domainStatus}，不能发起转移`);
  }
  if (domain.transferStatus === "PENDING") {
    throw badRequest("该域名已有待审核的转移申请");
  }
}

export function assertCanReviewTransfer(domain: DomainLike): void {
  if (domain.transferStatus !== "PENDING" || !domain.transferToTenantId) {
    throw badRequest("该域名没有待审核的转移申请");
  }
}

/* ------------------------------------------------------------------ */
/* 异常统计                                                            */
/* ------------------------------------------------------------------ */

export interface DomainAnomaly {
  domainId: string;
  tenantId: string;
  hostname: string;
  kind:
    | "SSL_EXPIRED"
    | "SSL_EXPIRING"
    | "SSL_INVALID"
    | "DNS_MISMATCH"
    | "DNS_NOT_FOUND"
    | "PENDING_VERIFICATION_TOO_LONG"
    | "PENDING_REVIEW_TOO_LONG"
    | "DOMAIN_EXPIRING"
    | "DOMAIN_EXPIRED"
    | "FROZEN"
    | "ACTIVE_BUT_UNVERIFIED"
    | "PRIMARY_NOT_ACTIVE"
    | "TENANT_WITHOUT_PRIMARY";
  detail: string;
}

export function summarizeDomains(
  domains: DomainLike[],
  options: { now?: Date; sslWarningDays?: number; domainWarningDays?: number; pendingTooLongHours?: number } = {},
): {
  total: number;
  byStatus: Record<string, number>;
  byType: Record<string, number>;
  byVerification: Record<string, number>;
  bySsl: Record<string, number>;
  byDns: Record<string, number>;
  primaryCount: number;
  tenantCount: number;
  tenantsWithoutPrimary: string[];
  anomalies: DomainAnomaly[];
} {
  const now = options.now ?? new Date();
  const sslWarningDays = options.sslWarningDays ?? DEFAULT_DOMAIN_POLICY.sslExpiryWarningDays;
  const domainWarningDays = options.domainWarningDays ?? DEFAULT_DOMAIN_POLICY.domainExpiryWarningDays;
  const pendingTooLongMs = (options.pendingTooLongHours ?? 72) * 3_600_000;
  const count = (values: string[]) => {
    const out: Record<string, number> = {};
    for (const value of values) out[value] = (out[value] ?? 0) + 1;
    return out;
  };
  const anomalies: DomainAnomaly[] = [];
  const push = (d: DomainLike, kind: DomainAnomaly["kind"], detail: string) =>
    anomalies.push({ domainId: d.id, tenantId: d.tenantId, hostname: d.hostname, kind, detail });

  for (const d of domains) {
    if (d.domainStatus === "UNBOUND" || d.domainStatus === "REJECTED") continue;
    if (d.sslStatus === "EXPIRED" || isExpiredAt(d.sslExpiresAt, now)) {
      push(d, "SSL_EXPIRED", "SSL 证书已过期");
    } else if (
      d.sslStatus === "EXPIRING" ||
      (d.sslExpiresAt && d.sslExpiresAt.getTime() - now.getTime() <= sslWarningDays * 86_400_000)
    ) {
      push(d, "SSL_EXPIRING", `SSL 证书将在 ${sslWarningDays} 天内过期`);
    }
    if (d.sslStatus === "INVALID") push(d, "SSL_INVALID", "SSL 证书校验未通过");
    if (d.lastDnsStatus === "MISMATCH") push(d, "DNS_MISMATCH", "CNAME 指向与平台接入域名不一致");
    if (d.lastDnsStatus === "NOT_FOUND") push(d, "DNS_NOT_FOUND", "未查询到 CNAME 记录");
    const ageMs = now.getTime() - (d.createdAt?.getTime() ?? now.getTime());
    if (d.domainStatus === "PENDING_DNS" && ageMs > pendingTooLongMs) {
      push(d, "PENDING_VERIFICATION_TOO_LONG", "域名长时间未完成 DNS 验证");
    }
    if (d.domainStatus === "PENDING_REVIEW" && ageMs > pendingTooLongMs) {
      push(d, "PENDING_REVIEW_TOO_LONG", "域名申请长时间未审核");
    }
    if (isExpiredAt(d.expiresAt, now)) push(d, "DOMAIN_EXPIRED", "域名注册已过期");
    else if (d.expiresAt && d.expiresAt.getTime() - now.getTime() <= domainWarningDays * 86_400_000) {
      push(d, "DOMAIN_EXPIRING", `域名将在 ${domainWarningDays} 天内到期`);
    }
    if (d.domainStatus === "FROZEN") push(d, "FROZEN", "域名处于冻结状态");
    if (d.domainStatus === "ACTIVE" && d.verificationStatus !== "VERIFIED") {
      push(d, "ACTIVE_BUT_UNVERIFIED", "域名已激活但未通过所有权验证，Host 解析会被拒绝");
    }
    if (d.isPrimary && d.domainStatus !== "ACTIVE") {
      push(d, "PRIMARY_NOT_ACTIVE", "主域名未处于激活状态");
    }
  }

  const tenantIds = [...new Set(domains.map((d) => d.tenantId))];
  const tenantsWithoutPrimary = tenantIds.filter(
    (tenantId) =>
      domains.some((d) => d.tenantId === tenantId && d.domainStatus === "ACTIVE") &&
      !domains.some((d) => d.tenantId === tenantId && d.isPrimary && d.domainStatus === "ACTIVE"),
  );
  for (const tenantId of tenantsWithoutPrimary) {
    const sample = domains.find((d) => d.tenantId === tenantId && d.domainStatus === "ACTIVE");
    if (sample) push(sample, "TENANT_WITHOUT_PRIMARY", "店铺有可用域名但未设置主域名");
  }

  return {
    total: domains.length,
    byStatus: count(domains.map((d) => d.domainStatus)),
    byType: count(domains.map((d) => d.domainType)),
    byVerification: count(domains.map((d) => d.verificationStatus)),
    bySsl: count(domains.map((d) => d.sslStatus)),
    byDns: count(domains.map((d) => d.lastDnsStatus)),
    primaryCount: domains.filter((d) => d.isPrimary).length,
    tenantCount: tenantIds.length,
    tenantsWithoutPrimary,
    anomalies,
  };
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

/* ------------------------------------------------------------------ */
/* 域名池自动解析配置生成与检测（只生成/检测，不改任何 DNS）           */
/* ------------------------------------------------------------------ */

export interface DomainPoolConfig {
  hostname: string;
  prefix: string;
  suffix: string;
  purpose: DomainSuffixPurpose;
  /** 独立后台地址（域名解析与证书落地后可用）。 */
  backendUrl: string;
  allocation: "AFTER_PAYMENT_CONFIRMED" | "AFTER_MERCHANT_APPROVED";
  dnsMode: "WILDCARD";
  cnameTarget: string | null;
  records: Array<{ type: "CNAME"; host: string; value: string | null; purpose: string }>;
  reverseProxy: string;
  blocked: string[];
}

/**
 * 前缀 + 所选后缀自动生成接入配置：泛域名 CNAME、单域名 CNAME、
 * 反向代理 server_name 片段。只生成文本配置供总部核对与手工/另行自动化
 * 落地，绝不调用任何 DNS 服务商接口、不改生产 DNS、不签发证书。
 * 未配置平台接入域名（DOMAIN_CNAME_TARGET）时 value 为 null 并列入 blocked。
 */
export function buildDomainPoolConfig(input: {
  prefix: string;
  suffix: string;
  cnameTarget?: string | null;
  purpose?: DomainSuffixPurpose;
}): DomainPoolConfig {
  const purpose = input.purpose ?? "BRANCH";
  const suffix = assertSystemDomainSuffix(input.suffix);
  const checked = validateSystemLabel(input.prefix);
  if (!checked.ok) throw badRequest(checked.reason);
  const hostname = `${checked.label}.${suffix}`;
  const cnameTarget = input.cnameTarget ? normalizeHostname(input.cnameTarget) : null;
  const blocked: string[] = [
    `真实泛解析 *.${suffix} 尚未验证：需总部在 DNS 服务商处配置并确认生效（BLOCKED，本系统不改生产 DNS）`,
    `泛域名证书 *.${suffix} 尚未签发/部署：需 DNS-01 验证与证书部署后 HTTPS 才能访问（BLOCKED）`,
  ];
  if (!cnameTarget) {
    blocked.unshift("平台接入域名未配置（DOMAIN_CNAME_TARGET），CNAME 指向待总部确认（BLOCKED）");
  }
  return {
    hostname,
    prefix: checked.label,
    suffix,
    purpose,
    backendUrl: purpose === "MERCHANT" ? `http://${hostname}/merchant-admin` : `http://${hostname}/admin`,
    allocation: purpose === "MERCHANT" ? "AFTER_MERCHANT_APPROVED" : "AFTER_PAYMENT_CONFIRMED",
    dnsMode: "WILDCARD",
    cnameTarget,
    records: [
      {
        type: "CNAME",
        host: `*.${suffix}`,
        value: cnameTarget,
        purpose: `泛解析：该后缀下所有${purpose === "MERCHANT" ? "商家" : "分站"}域名统一接入平台（总部在 DNS 服务商处配置一次）`,
      },
      {
        type: "CNAME",
        host: hostname,
        value: cnameTarget,
        purpose: "单域名接入（未启用泛解析时的备选，泛解析生效后可不单独添加）",
      },
    ],
    reverseProxy: [
      `server {`,
      `    listen 443 ssl;`,
      `    server_name ${hostname} *.${suffix};`,
      `    # ssl_certificate 需部署 *.${suffix} 泛域名证书（BLOCKED：尚未签发）`,
      `    location / { proxy_set_header Host $host; proxy_pass http://127.0.0.1:3000; }`,
      `}`,
    ].join("\n"),
    blocked,
  };
}

export type WildcardDnsStatus = "OK" | "NOT_FOUND" | "MISMATCH" | "NOT_CONFIGURED" | "ERROR";

/** 泛解析检测判定（纯逻辑）：探测标签的 CNAME 是否指向平台接入域名。 */
export function evaluateWildcardDns(input: {
  probeHostname: string;
  cnameRecords: string[] | null;
  aRecords?: string[] | null;
  cnameTarget?: string | null;
  errorCode?: string | null;
}): { status: WildcardDnsStatus; detail: string } {
  const target = input.cnameTarget ? normalizeHostname(input.cnameTarget) : null;
  if (!target) {
    return {
      status: "NOT_CONFIGURED",
      detail: "DOMAIN_CNAME_TARGET 未配置，无法判定泛解析指向（BLOCKED）",
    };
  }
  if (input.errorCode && input.errorCode !== "ENOTFOUND" && input.errorCode !== "ENODATA") {
    return { status: "ERROR", detail: `DNS 查询失败（${input.errorCode}），请稍后重试检测` };
  }
  const cnames = (input.cnameRecords ?? [])
    .map((record) => normalizeHostname(record))
    .filter((record): record is string => Boolean(record));
  if (cnames.includes(target)) {
    return { status: "OK", detail: `泛解析已生效：${input.probeHostname} CNAME 指向 ${target}` };
  }
  if (cnames.length > 0) {
    return {
      status: "MISMATCH",
      detail: `泛解析指向不一致：${input.probeHostname} 当前 CNAME 为 ${cnames.join(", ")}，应指向 ${target}`,
    };
  }
  if ((input.aRecords ?? []).length > 0) {
    return {
      status: "MISMATCH",
      detail: `${input.probeHostname} 只有 A 记录（${(input.aRecords ?? []).join(", ")}），未按 CNAME 接入平台`,
    };
  }
  return {
    status: "NOT_FOUND",
    detail: `未检测到泛解析：${input.probeHostname} 无 CNAME/A 记录，需总部配置 *.${input.probeHostname.split(".").slice(1).join(".")}（BLOCKED）`,
  };
}

/**
 * DNS 查询超时保护：解析服务无响应时不能让绑定/验证请求无限挂起。
 * 超时以 code=ETIMEOUT 的错误拒绝，调用方按普通 DNS 失败处理并提示重试。
 */
export async function withDnsTimeout<T>(promise: Promise<T>, timeoutMs = 4000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(Object.assign(new Error("DNS 查询超时，请稍后重试"), { code: "ETIMEOUT" })),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* 删除计划 / 下级开通到期状态                                          */
/* ------------------------------------------------------------------ */

/**
 * 删除域名计划（硬删除，区别于解绑保留记录）：
 * - 转移待审核的域名不能删，先取消/审核转移；
 * - 主域名删除时自动提升最早激活的其他可用域名；
 * - 店铺最后一个可用主域名且无可提升候选时，普通删除被拒绝，
 *   总部 force 可删（删后店铺无域名入口，须明确确认）。
 */
export function planDomainDelete(
  domains: DomainLike[],
  targetId: string,
  options: { force?: boolean; now?: Date } = {},
): { promoteDomainId: string | null; wasPrimary: boolean; remainingCount: number } {
  const now = options.now ?? new Date();
  const target = domains.find((d) => d.id === targetId);
  if (!target) throw badRequest("目标域名不存在");
  if (target.transferStatus === "PENDING") {
    throw badRequest("该域名有待审核的转移申请，请先取消或审核转移后再删除");
  }
  const siblings = domains.filter((d) => d.tenantId === target.tenantId && d.id !== targetId);
  if (!target.isPrimary) {
    return { promoteDomainId: null, wasPrimary: false, remainingCount: siblings.length };
  }
  const candidates = siblings
    .filter((d) => canBePrimary(d, now).ok)
    .sort((a, b) => (a.activatedAt?.getTime() ?? a.createdAt?.getTime() ?? 0) - (b.activatedAt?.getTime() ?? b.createdAt?.getTime() ?? 0));
  if (candidates.length === 0 && !options.force) {
    throw badRequest("这是店铺唯一可用的主域名，删除后店铺将无法通过域名访问；请先绑定并激活其他域名设为主域名，或由总部强制删除");
  }
  return { promoteDomainId: candidates[0]?.id ?? null, wasPrimary: true, remainingCount: siblings.length };
}

export interface StoreSubscriptionLike {
  planCode: string;
  cycle: string;
  status: string;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  graceEndsAt?: Date | null;
  autoRenew?: boolean;
}

export type StoreOpeningState =
  | "MAIN" // 主站/独立店，无套餐订阅
  | "MERCHANT" // 商家店铺，无套餐订阅
  | "ACTIVE" // 已开通，未到期
  | "EXPIRING_SOON" // 已开通，30 天内到期
  | "GRACE" // 已到期，宽限期内
  | "EXPIRED" // 已过期（超宽限）
  | "SUSPENDED" // 已暂停
  | "CANCELLED" // 已取消
  | "PENDING"; // 店铺未激活

/**
 * 下级分站开通/到期状态汇总：以订阅周期为准实时判定，
 * 不依赖后台扫描是否已把状态落库（到期未扫描也如实显示已过期）。
 */
export function summarizeStoreOpening(input: {
  tenantStatus: string;
  parentTenantId?: string | null;
  isMerchantShop?: boolean;
  tenantCreatedAt?: Date | null;
  subscription?: StoreSubscriptionLike | null;
  now?: Date;
  expiringSoonDays?: number;
}): {
  state: StoreOpeningState;
  openedAt: Date | null;
  expiresAt: Date | null;
  graceEndsAt: Date | null;
  daysRemaining: number | null;
  planCode: string | null;
  cycle: string | null;
} {
  const now = input.now ?? new Date();
  const sub = input.subscription ?? null;
  if (!sub) {
    return {
      state: input.isMerchantShop ? "MERCHANT" : input.parentTenantId ? "PENDING" : "MAIN",
      openedAt: input.tenantCreatedAt ?? null,
      expiresAt: null,
      graceEndsAt: null,
      daysRemaining: null,
      planCode: null,
      cycle: null,
    };
  }
  const graceEndsAt = sub.graceEndsAt
    ?? new Date(sub.currentPeriodEnd.getTime() + 7 * 86_400_000);
  const daysRemaining = Math.ceil((sub.currentPeriodEnd.getTime() - now.getTime()) / 86_400_000);
  let state: StoreOpeningState;
  if (sub.status === "CANCELLED") state = "CANCELLED";
  else if (now.getTime() > graceEndsAt.getTime() && now.getTime() > sub.currentPeriodEnd.getTime()) state = "EXPIRED";
  else if (now.getTime() > sub.currentPeriodEnd.getTime()) state = "GRACE";
  else if (sub.status === "SUSPENDED" || input.tenantStatus === "SUSPENDED") state = "SUSPENDED";
  else if (input.tenantStatus !== "ACTIVE") state = "PENDING";
  else if (daysRemaining <= (input.expiringSoonDays ?? 30)) state = "EXPIRING_SOON";
  else state = "ACTIVE";
  return {
    state,
    openedAt: sub.currentPeriodStart,
    expiresAt: sub.currentPeriodEnd,
    graceEndsAt,
    daysRemaining,
    planCode: sub.planCode,
    cycle: sub.cycle,
  };
}
