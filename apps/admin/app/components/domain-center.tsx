"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { formatDateTime, statusLabel } from "../lib/format";
import { DomainMonitorPanel } from "./domain-monitor";
import { readStoredPreferences, t, type SupportedLocale } from "../lib/i18n";

type UnknownRecord = Record<string, unknown>;
type DomainItem = UnknownRecord & { id: string };
type DraftValue = string | boolean;
type Draft = Record<string, DraftValue>;

interface StoreOpening extends UnknownRecord {
  tenantId: string;
  name: string;
  slug: string;
  kind: string;
  state: string;
  planCode?: string | null;
  cycle?: string | null;
  openedAt?: string | null;
  expiresAt?: string | null;
  graceEndsAt?: string | null;
  daysRemaining?: number | null;
  parentName?: string | null;
  parentSlug?: string | null;
  domainCount?: number;
  primaryHostname?: string | null;
}

interface DomainCenterResponse extends UnknownRecord {
  items?: DomainItem[];
  stats?: UnknownRecord | null;
  policy?: UnknownRecord | null;
  isPlatformAdmin?: boolean;
  dns?: { cnameTarget?: string | null; configured?: boolean } | null;
  stores?: StoreOpening[];
  scope?: string;
}

const storeStateLabels: Record<string, string> = {
  MAIN: "主站",
  MERCHANT: "商家店铺",
  ACTIVE: "已开通",
  EXPIRING_SOON: "即将到期",
  GRACE: "宽限期",
  EXPIRED: "已过期",
  SUSPENDED: "已暂停",
  CANCELLED: "已取消",
  PENDING: "待开通",
};

function storeStateClass(state: string): string {
  if (state === "ACTIVE" || state === "MAIN") return "domain-pill domain-pill-ok";
  if (state === "EXPIRING_SOON" || state === "GRACE" || state === "PENDING") return "domain-pill domain-pill-warn";
  if (state === "EXPIRED" || state === "SUSPENDED" || state === "CANCELLED") return "domain-pill domain-pill-bad";
  return "domain-pill";
}

function sslPillClass(status: string): string {
  if (status === "VALID") return "domain-pill domain-pill-ok";
  if (status === "EXPIRING" || status === "PENDING" || status === "UNKNOWN") return "domain-pill domain-pill-warn";
  return "domain-pill domain-pill-bad";
}

export type DomainCenterRequest = <T>(path: string, init?: RequestInit) => Promise<T>;

const BASE = "/v1/domain-center";

const statusLabels: Record<string, string> = {
  ACTIVE: "正常使用",
  APPROVED: "已批准",
  DISABLED: "已停用",
  DNS_ERROR: "DNS 异常",
  DNS_FAILED: "DNS 检测失败",
  DNS_OK: "DNS 正常",
  DNS_PENDING: "DNS 待检测",
  DNS_VALID: "DNS 正常",
  ERROR: "异常",
  EXPIRED: "已过期",
  EXPIRING_SOON: "即将过期",
  FAILED: "失败",
  FROZEN: "已冻结",
  ISSUED: "已签发",
  NOT_CONFIGURED: "未配置",
  NOT_VERIFIED: "未验证",
  PENDING: "待处理",
  PENDING_REVIEW: "待审核",
  PENDING_VERIFICATION: "待验证",
  REJECTED: "已拒绝",
  SSL_ACTIVE: "SSL 正常",
  SSL_ERROR: "SSL 异常",
  SSL_EXPIRED: "SSL 已过期",
  SSL_FAILED: "SSL 检测失败",
  SSL_ISSUED: "SSL 已签发",
  SSL_OK: "SSL 正常",
  SSL_PENDING: "SSL 待检测",
  SSL_VALID: "SSL 正常",
  SUSPENDED: "已停用",
  TRANSFER_PENDING: "转移待处理",
  UNBOUND: "已解绑",
  UNKNOWN: "未知",
  VALID: "正常",
  PENDING_DNS: "待验证",
  EXPIRING: "即将过期",
  VERIFIED: "已验证",
  VERIFYING: "验证中",
};

const typeLabels: Record<string, string> = {
  BRANCH: "分站域名",
  SYSTEM_SUBDOMAIN: "系统子域名",
  EXTERNAL: "外部域名",
  CUSTOM: "自有域名",
  HEADQUARTERS: "总部域名",
  HQ: "总部域名",
  PLATFORM: "平台域名",
  SYSTEM: "系统域名",
};

const statLabels: Record<string, string> = {
  active: "正常域名",
  activeCount: "正常域名",
  anomalies: "异常域名",
  anomalyCount: "异常域名",
  approved: "已批准",
  branch: "分站域名",
  branchCount: "分站域名",
  custom: "自有域名",
  customCount: "自有域名",
  dnsErrors: "DNS 异常",
  dnsErrorCount: "DNS 异常",
  dnsPending: "DNS 待检测",
  error: "异常域名",
  errors: "异常域名",
  expired: "已过期",
  expiringSoon: "即将过期",
  expiringSoonCount: "即将过期",
  frozen: "已冻结",
  frozenCount: "已冻结",
  headquarters: "总部域名",
  headquartersCount: "总部域名",
  pending: "待处理",
  pendingCount: "待处理",
  pendingReview: "待审核",
  pendingVerification: "待验证",
  primary: "主域名",
  rejected: "已拒绝",
  sslErrors: "SSL 异常",
  sslErrorCount: "SSL 异常",
  sslExpired: "SSL 已过期",
  sslExpiringSoon: "SSL 即将过期",
  sslPending: "SSL 待配置",
  sslValid: "SSL 正常",
  sslInvalid: "SSL 异常",
  tenantCount: "店铺数",
  system: "系统域名",
  systemCount: "系统域名",
  total: "域名总数",
  totalCount: "域名总数",
  transferPending: "转移待处理",
  unbound: "已解绑",
  unverified: "未验证",
  verified: "已验证",
};

const fieldLabels: Record<string, string> = {
  allowBranchCustomDomain: "允许分站绑定自有域名",
  allowCustomDomain: "允许绑定自有域名",
  allowCustomDomains: "允许绑定自有域名",
  allowHeadquartersCustomDomain: "允许总部绑定自有域名",
  allowSystemDomain: "允许分配系统域名",
  allowSystemDomains: "允许分配系统域名",
  allowTransfer: "允许域名转移",
  autoApprove: "自动批准申请",
  canonicalUrl: "Canonical URL",
  defaultDomainType: "默认域名类型",
  description: "SEO 描述",
  enabled: "启用域名管理",
  indexable: "允许搜索引擎收录",
  keywords: "SEO 关键词",
  maxDomains: "域名数量上限",
  maxDomainsPerTenant: "每店铺域名上限",
  ogDescription: "分享描述",
  ogImage: "分享图片 URL",
  ogImageUrl: "分享图片 URL",
  ogTitle: "分享标题",
  requireApproval: "申请需要审核",
  requireDnsVerification: "要求 DNS 所有权验证",
  requireReview: "申请需要审核",
  requireSsl: "要求启用 SSL",
  reservedLabels: "保留的系统域名前缀",
  robots: "Robots 规则",
  seoDescription: "分享/SEO 介绍",
  seoKeywords: "SEO 关键词",
  seoTitle: "分享/SEO 标题",
  shareImageUrl: "分享图 URL（微信/QQ 卡片图）",
  faviconUrl: "Favicon URL",
  notFoundTitle: "404 标题",
  notFoundBody: "404 文案",
  sslAutoRenew: "SSL 自动续期",
  systemDomainSuffix: "系统域名后缀",
  title: "SEO 标题",
};

const commonStatuses = [
  "PENDING_REVIEW",
  "PENDING_VERIFICATION",
  "ACTIVE",
  "VERIFIED",
  "FROZEN",
  "REJECTED",
  "UNBOUND",
  "TRANSFER_PENDING",
];
const commonTypes = ["SYSTEM", "CUSTOM", "HEADQUARTERS", "BRANCH"];
const metadataKeys = new Set(["id", "tenantId", "domainId", "createdAt", "updatedAt", "deletedAt"]);

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): UnknownRecord {
  return isRecord(value) ? value : {};
}

function asArray(value: unknown): UnknownRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function firstText(record: UnknownRecord, keys: string[]): string {
  for (const key of keys) {
    const value = text(record[key]).trim();
    if (value) return value;
  }
  return "";
}

function statusText(value: unknown, locale: SupportedLocale = readStoredPreferences().locale): string {
  const raw = text(value).trim();
  if (!raw) return t(locale, "status.unknown");
  const label = statusLabel(raw, locale);
  return label === t(locale, "status.other") ? (statusLabels[raw] ?? raw) : label;
}

function typeText(value: unknown): string {
  const raw = text(value).trim();
  if (!raw) return "类型未返回";
  return typeLabels[raw] ?? raw;
}

/** 后缀适用范围：BRANCH 只进分站池、MERCHANT 只进商家池、BOTH 两池通用。 */
function suffixPurposeLabel(purpose: string | null | undefined): string {
  if (purpose === "MERCHANT") return "商家后缀";
  if (purpose === "BOTH") return "两者通用后缀（商家 + 分站）";
  return "分站后缀";
}

function hostnameOf(item: DomainItem): string {
  return firstText(item, ["hostname", "domain", "host", "name"]) || "域名未返回";
}

function typeOf(item: DomainItem): string {
  return firstText(item, ["domainType", "type", "kind"]);
}

function tenantOf(item: DomainItem): UnknownRecord {
  return asRecord(item.tenant);
}

function tenantNameOf(item: DomainItem): string {
  return firstText(tenantOf(item), ["name", "displayName"]) || firstText(item, ["tenantName", "storeName", "shopName"]);
}

function tenantSlugOf(item: DomainItem): string {
  return firstText(tenantOf(item), ["slug", "code"]) || firstText(item, ["tenantSlug", "storeSlug", "shopSlug"]);
}

function scopeOf(item: DomainItem): "HEADQUARTERS" | "BRANCH" | "STORE" {
  const tenant = tenantOf(item);
  const candidates = [
    typeOf(item),
    firstText(item, ["scope", "ownerType", "tenantType", "level"]),
    firstText(tenant, ["mode", "type", "level", "scope"]),
  ].map((value) => value.toUpperCase());
  if (item.isHeadquarters === true || item.headquarters === true || candidates.some((v) => ["HEADQUARTERS", "HQ", "PLATFORM"].includes(v))) {
    return "HEADQUARTERS";
  }
  if (item.isBranch === true || item.branch === true || candidates.some((v) => ["BRANCH", "RESELLER", "CHILD", "SUB_STORE"].includes(v))) {
    return "BRANCH";
  }
  return "STORE";
}

function isFrozen(item: DomainItem): boolean {
  return item.frozen === true || item.isFrozen === true || text(item.status).toUpperCase() === "FROZEN";
}

function verificationText(item: DomainItem): string {
  const raw = firstText(item, ["verificationStatus", "verifyStatus", "ownershipStatus"]);
  if (raw) return statusText(raw);
  if (typeof item.verified === "boolean") return item.verified ? "已验证" : "未验证";
  if (item.verifiedAt) return "已验证";
  return "未返回";
}

function nestedStatus(item: DomainItem, statusKeys: string[], nestedKey: string): string {
  const raw = firstText(item, statusKeys) || firstText(asRecord(item[nestedKey]), ["status", "state"]);
  return raw ? statusText(raw) : "未返回";
}

function dateText(value: unknown): string {
  const raw = text(value);
  return raw ? formatDateTime(raw) : "—";
}

function flattenStats(stats: UnknownRecord | null | undefined): Array<[string, string]> {
  if (!stats) return [];
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(stats)) {
    if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") {
      entries.push([key, typeof value === "boolean" ? (value ? "是" : "否") : String(value)]);
    } else if (isRecord(value)) {
      for (const [childKey, childValue] of Object.entries(value)) {
        if (typeof childValue === "number" || typeof childValue === "string") {
          entries.push([`${key}.${childKey}`, String(childValue)]);
        }
      }
    }
  }
  return entries.slice(0, 18);
}

function statLabel(key: string): string {
  const last = key.split(".").pop() ?? key;
  return statLabels[last] ?? statusLabels[last.toUpperCase()] ?? typeLabels[last.toUpperCase()] ?? last;
}

function isAnomalyStat(key: string): boolean {
  return /error|fail|expired|frozen|rejected|anomal|unverified|pending/i.test(key);
}

function draftFromRecord(record: UnknownRecord): Draft {
  const draft: Draft = {};
  for (const [key, value] of Object.entries(record)) {
    if (metadataKeys.has(key) || value === null || value === undefined) continue;
    if (typeof value === "boolean") draft[key] = value;
    else if (Array.isArray(value)) draft[key] = value.map((entry) => text(entry)).filter(Boolean).join(", ");
    else if (isRecord(value)) draft[key] = JSON.stringify(value, null, 2);
    else draft[key] = text(value);
  }
  return draft;
}

function payloadFromDraft(draft: Draft, original: UnknownRecord): UnknownRecord {
  const payload: UnknownRecord = {};
  for (const [key, value] of Object.entries(draft)) {
    const originalValue = original[key];
    const stringValue = typeof value === "string" ? value : "";
    if (typeof value === "boolean" || typeof originalValue === "boolean") {
      payload[key] = value === true;
    } else if (typeof originalValue === "number") {
      payload[key] = stringValue.trim() === "" ? null : Number(stringValue);
    } else if (Array.isArray(originalValue)) {
      payload[key] = stringValue.split(/[,，\n]/).map((entry) => entry.trim()).filter(Boolean);
    } else if (isRecord(originalValue)) {
      payload[key] = stringValue.trim() ? JSON.parse(stringValue) : {};
    } else {
      payload[key] = stringValue.trim() || null;
    }
  }
  return payload;
}

function operationRecords(data: DomainCenterResponse | null, item: DomainItem | null): UnknownRecord[] {
  const keys = ["operations", "operationLogs", "logs", "history", "auditLogs", "events", "activity"];
  for (const source of [item, data]) {
    if (!source) continue;
    for (const key of keys) {
      const records = asArray(source[key]);
      if (records.length) return records;
    }
  }
  return [];
}

function DynamicFields({
  draft,
  original,
  disabled,
  onChange,
}: {
  draft: Draft;
  original: UnknownRecord;
  disabled?: boolean;
  onChange: (key: string, value: DraftValue) => void;
}) {
  const keys = Object.keys(draft);
  if (!keys.length) return <p className="muted">接口未返回可编辑字段。</p>;
  return (
    <div className="domain-form-grid">
      {keys.map((key) => {
        const value = draft[key];
        const label = fieldLabels[key] ?? key;
        if (typeof value === "boolean") {
          return (
            <label key={key} className="domain-check">
              <input
                type="checkbox"
                checked={value}
                disabled={disabled}
                onChange={(event) => onChange(key, event.target.checked)}
              />
              <span>{label}</span>
            </label>
          );
        }
        const multiline = /description|keywords|robots|reserved/i.test(key) || isRecord(original[key]) || Array.isArray(original[key]);
        return (
          <label key={key}>
            {label}
            {multiline ? (
              <textarea
                value={value}
                disabled={disabled}
                rows={/description/i.test(key) ? 3 : 2}
                onChange={(event) => onChange(key, event.target.value)}
              />
            ) : (
              <input
                value={value}
                disabled={disabled}
                type={typeof original[key] === "number" ? "number" : /url|image/i.test(key) ? "url" : "text"}
                onChange={(event) => onChange(key, event.target.value)}
              />
            )}
            <small>{key}</small>
          </label>
        );
      })}
    </div>
  );
}

export function DomainCenter({
  request,
  locale = readStoredPreferences().locale,
}: {
  request: DomainCenterRequest;
  locale?: SupportedLocale;
}) {
  const tr = (key: string, vars?: Record<string, string | number>) => t(locale, key, vars);
  const [data, setData] = useState<DomainCenterResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [type, setType] = useState("");
  const [applied, setApplied] = useState({ search: "", status: "", type: "" });
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [bulkAction, setBulkAction] = useState("CHECK_DNS");
  const [systemLabel, setSystemLabel] = useState("");
  const [requestHostname, setRequestHostname] = useState("");
  const [requestType, setRequestType] = useState("CUSTOM");
  const [transferSlug, setTransferSlug] = useState("");
  const [policyDraft, setPolicyDraft] = useState<Draft>({});
  const [suffixes, setSuffixes] = useState<Array<{ id: string | null; suffix: string; purpose?: string; enabled: boolean; isDefault: boolean; sortOrder: number; domainCount?: number }>>([]);
  const [suffixesVisible, setSuffixesVisible] = useState(false);
  const [newSuffix, setNewSuffix] = useState("");
  const [newSuffixDefault, setNewSuffixDefault] = useState(false);
  const [newSuffixPurpose, setNewSuffixPurpose] = useState<"BRANCH" | "MERCHANT" | "BOTH">("BRANCH");
  const [suffixConfig, setSuffixConfig] = useState<null | {
    suffix: string;
    config: { hostname: string; records: Array<{ type: string; host: string; value: string | null; purpose: string }>; reverseProxy: string; blocked: string[] };
    detection?: {
      status: string; detail: string; probeHostname: string; checkedAt: string;
      certificate: string; note: string;
      certificateDetail?: {
        status: string; ok: boolean; source: string; issuer?: string | null;
        expiresAt?: string | null; subjectAltName?: string | null;
        daysRemaining?: number | null; detail: string;
      };
    };
    ok?: boolean;
    dnsOk?: boolean;
    certificateReady?: boolean;
  }>(null);
  const [seoDraft, setSeoDraft] = useState<Draft>({});
  const [editHostname, setEditHostname] = useState("");
  const [editType, setEditType] = useState("CUSTOM");
  const [editExpiresAt, setEditExpiresAt] = useState("");

  const items = useMemo(() => (Array.isArray(data?.items) ? data.items.filter((item) => item && typeof item.id === "string") : []), [data]);
  const selectedItem = useMemo(
    () => items.find((item) => item.id === selectedId) ?? items[0] ?? null,
    [items, selectedId],
  );
  const policy = useMemo(() => asRecord(data?.policy), [data]);
  const seoOriginal = useMemo<UnknownRecord>(() => {
    // 字段名与接口一致（seoTitle/seoDescription/shareImageUrl 等），
    // 分享标题/介绍/分享图即微信/QQ 分享卡片内容，留空用店铺名/简介/品牌图。
    const nested = asRecord(selectedItem?.seo);
    const source = { ...asRecord(selectedItem), ...nested };
    return {
      seoTitle: text(source.seoTitle) || text(source.title),
      seoDescription: text(source.seoDescription) || text(source.description),
      seoKeywords: text(source.seoKeywords) || text(source.keywords),
      shareImageUrl: text(source.shareImageUrl),
      faviconUrl: text(source.faviconUrl),
      notFoundTitle: text(source.notFoundTitle),
      notFoundBody: text(source.notFoundBody),
    };
  }, [selectedItem]);
  const stats = useMemo(() => flattenStats(data?.stats), [data]);
  const records = useMemo(() => operationRecords(data, selectedItem), [data, selectedItem]);
  const statusOptions = useMemo(
    () => Array.from(new Set([...commonStatuses, ...items.map((item) => text(item.status)).filter(Boolean)])),
    [items],
  );
  const typeOptions = useMemo(
    () => Array.from(new Set([...commonTypes, ...items.map(typeOf).filter(Boolean)])),
    [items],
  );
  const groups = useMemo(() => {
    const grouped = new Map<string, { title: string; scope: string; items: DomainItem[] }>();
    for (const item of items) {
      const scope = scopeOf(item);
      const tenantName = tenantNameOf(item);
      const tenantSlug = tenantSlugOf(item);
      const scopeLabel = scope === "HEADQUARTERS" ? "总部" : scope === "BRANCH" ? "分站" : "店铺";
      const key = tenantSlug || tenantName || scope;
      const title = tenantName
        ? `${scopeLabel} · ${tenantName}${tenantSlug ? `（${tenantSlug}）` : ""}`
        : scope === "STORE"
          ? "全部域名（总部与分站）"
          : `${scopeLabel}域名`;
      const group = grouped.get(key) ?? { title, scope, items: [] };
      group.items.push(item);
      grouped.set(key, group);
    }
    const rank = (scope: string) => (scope === "HEADQUARTERS" ? 0 : scope === "BRANCH" ? 1 : 2);
    return Array.from(grouped.values()).sort((a, b) => rank(a.scope) - rank(b.scope) || a.title.localeCompare(b.title, "zh-CN"));
  }, [items]);

  const load = useCallback(
    async (filters = applied) => {
      setLoading(true);
      try {
        const query = new URLSearchParams({
          scope: "platform",
          search: filters.search,
          status: filters.status,
          type: filters.type,
          pageSize: "200",
        });
        let result: DomainCenterResponse;
        try {
          result = await request<DomainCenterResponse>(`${BASE}?${query.toString()}`);
        } catch {
          query.set("scope", "tenant");
          result = await request<DomainCenterResponse>(`${BASE}?${query.toString()}`);
        }
        setData(result);
        // 可选后缀仅总部可管理；非总部视角接口返回 403 时隐藏该区，不影响域名列表。
        try {
          const suffixResult = await request<{ suffixes: typeof suffixes }>(`${BASE}/system-suffixes`);
          setSuffixes(suffixResult.suffixes);
          setSuffixesVisible(true);
        } catch {
          setSuffixesVisible(false);
        }
        const nextItems = Array.isArray(result.items) ? result.items : [];
        setSelectedIds((current) => current.filter((id) => nextItems.some((item) => item.id === id)));
        setSelectedId((current) => (nextItems.some((item) => item.id === current) ? current : nextItems[0]?.id ?? ""));
        setError(null);
      } catch (loadError) {
        setError(loadError instanceof Error ? loadError.message : "域名数据加载失败");
      } finally {
        setLoading(false);
      }
    },
    [applied, request],
  );

  useEffect(() => {
    void load({ search: "", status: "", type: "" });
    // 首次进入加载；后续筛选由表单显式触发，避免输入时频繁请求。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  useEffect(() => {
    setPolicyDraft(draftFromRecord(policy));
  }, [policy]);

  useEffect(() => {
    setSeoDraft(draftFromRecord(seoOriginal));
    setTransferSlug("");
    if (selectedItem) {
      setEditHostname(hostnameOf(selectedItem));
      setEditType(typeOf(selectedItem) || "CUSTOM");
      const expires = text(selectedItem.expiresAt);
      setEditExpiresAt(expires ? expires.slice(0, 10) : "");
    }
  }, [selectedItem?.id, seoOriginal]); // eslint-disable-line react-hooks/exhaustive-deps

  async function run(key: string, action: () => Promise<unknown>, success: string) {
    setBusy(key);
    setMessage(null);
    setError(null);
    try {
      const result = await action();
      // DNS/SSL 检测必须按真实结果提示：未解析、指向错误、证书无效、
      // 未绑定等一律明确失败，绝不显示“已完成”的成功假象。
      if (isRecord(result)) {
        const status = text(result.status).trim().toUpperCase();
        const detail = text(result.detail).trim();
        const failedStatuses = ["NOT_FOUND", "MISMATCH", "NOT_CONFIGURED", "ERROR", "INVALID", "EXPIRED", "UNKNOWN"];
        if (result.ok === false || result.checked === false || failedStatuses.includes(status)) {
          setError(detail || `检测未通过（${status || "未返回结果"}），请按提示处理后重试`);
          await load();
          return false;
        }
        if (status === "EXPIRING" && detail) {
          setError(detail);
          await load();
          return false;
        }
        if (["OK", "VALID"].includes(status) && detail) {
          setMessage(detail);
          await load();
          return true;
        }
      }
      if (isRecord(result) && typeof result.failed === "number" && typeof result.succeeded === "number") {
        const failedCount = result.failed as number;
        const succeededCount = result.succeeded as number;
        if (failedCount > 0) {
          setError(`批量处理完成：成功 ${succeededCount} 个，失败 ${failedCount} 个。失败项请逐个查看状态与提示后重试，不要视为全部成功。`);
          await load();
          return false;
        }
        setMessage(`批量处理完成：成功 ${succeededCount} 个，失败 0 个。`);
        await load();
        return true;
      }
      const responseMessage = isRecord(result) ? text(result.message).trim() : "";
      setMessage(responseMessage || success);
      await load();
      return true;
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "操作失败，请稍后重试");
      return false;
    } finally {
      setBusy(null);
    }
  }

  function post(path: string, body: UnknownRecord = {}) {
    return request(path, { method: "POST", body: JSON.stringify(body) });
  }

  async function submitFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const filters = { search: search.trim(), status, type };
    setApplied(filters);
    await load(filters);
  }

  async function resetFilters() {
    const filters = { search: "", status: "", type: "" };
    setSearch("");
    setStatus("");
    setType("");
    setApplied(filters);
    await load(filters);
  }

  async function allocateSystem(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const label = systemLabel.trim();
    const ok = await run(
      "allocate-system",
      () => post(`${BASE}/allocate-system`, label ? { label } : {}),
      "系统域名已分配",
    );
    if (ok) setSystemLabel("");
  }

  async function requestDomain(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const ok = await run(
      "request-domain",
      () => post(`${BASE}/request`, { hostname: requestHostname.trim(), domainType: requestType }),
      "域名申请已提交",
    );
    if (ok) setRequestHostname("");
  }

  async function itemAction(item: DomainItem, action: string, label: string, confirmText?: string) {
    if (confirmText && !window.confirm(confirmText)) return;
    const path = `${BASE}/${encodeURIComponent(item.id)}/${action}`;
    await run(`${item.id}:${action}`, () => {
      if (action === "primary") return request(path, { method: "PATCH", body: JSON.stringify({}) });
      return post(path);
    }, `${hostnameOf(item)}：${label}已完成`);
  }

  async function deleteDomain(item: DomainItem) {
    const hostname = hostnameOf(item);
    const primary = item.isPrimary === true;
    const typed = window.prompt(
      `删除域名 ${hostname} 后记录、检测历史与监控配置一并清除，不可恢复。${primary ? "这是主域名，删除后将自动提升其他可用域名为新主域名；若无可用候选，总部可强制删除。" : ""}\n请输入完整域名确认删除：`,
    );
    if (typed === null) return;
    if (typed.trim().toLowerCase() !== hostname.toLowerCase()) {
      setError("输入的域名不一致，已取消删除");
      return;
    }
    const path = `${BASE}/${encodeURIComponent(item.id)}`;
    const ok = await run(
      `${item.id}:delete`,
      () => request(path, { method: "DELETE", body: JSON.stringify({ confirmHostname: hostname }) }),
      `${hostname} 已删除`,
    );
    if (!ok && primary && data?.isPlatformAdmin
      && window.confirm(`${hostname} 是唯一可用主域名，普通删除被拒绝。确认总部强制删除吗？删除后该店铺将无域名入口。`)) {
      await run(
        `${item.id}:delete-force`,
        () => request(path, { method: "DELETE", body: JSON.stringify({ confirmHostname: hostname, force: true }) }),
        `${hostname} 已强制删除`,
      );
    }
  }

  async function submitEditDomain(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedItem) return;
    const payload: UnknownRecord = {
      hostname: editHostname.trim(),
      domainType: editType,
      expiresAt: editExpiresAt ? new Date(`${editExpiresAt}T23:59:59`).toISOString() : null,
    };
    await run(
      `${selectedItem.id}:edit`,
      async () => {
        const result = await request<UnknownRecord>(`${BASE}/${encodeURIComponent(selectedItem.id)}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        const ssl = asRecord(result.ssl);
        if (ssl && text(ssl.detail)) {
          return { ...result, message: `域名已保存。自动 SSL 实测：${text(ssl.detail)}` };
        }
        if (result.dnsRecord) {
          const record = asRecord(result.dnsRecord);
          return {
            ...result,
            message: `域名已保存，等待所有权验证：请添加 TXT 记录 ${text(record.host)} → ${text(record.value)}，生效后点“验证”。`,
          };
        }
        return result;
      },
      "域名已保存",
    );
  }

  async function submitBulk(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedIds.length) {
      setError("请先勾选要批量处理的域名");
      return;
    }
    const actionLabel = bulkAction === "CHECK_DNS" ? "检测 DNS" : bulkAction === "CHECK_SSL" ? "检测 SSL" : bulkAction === "VERIFY" ? "验证" : bulkAction === "FREEZE" ? "冻结" : bulkAction === "UNFREEZE" ? "解冻" : bulkAction === "DELETE" ? "删除" : "解绑";
    if (["FREEZE", "UNBIND", "DELETE"].includes(bulkAction)
      && !window.confirm(`确认批量${actionLabel} ${selectedIds.length} 个域名吗？${bulkAction === "DELETE" ? "删除后记录不可恢复。" : ""}`)) return;
    const ok = await run(
      "bulk",
      () => post(`${BASE}/bulk`, { ids: selectedIds, action: bulkAction }),
      `已批量${actionLabel} ${selectedIds.length} 个域名`,
    );
    if (ok) setSelectedIds([]);
  }

  async function submitTransfer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedItem) return;
    const targetTenantSlug = transferSlug.trim();
    if (!window.confirm(`确认把 ${hostnameOf(selectedItem)} 转移到店铺 ${targetTenantSlug} 吗？`)) return;
    const ok = await run(
      `${selectedItem.id}:transfer`,
      () => post(`${BASE}/${encodeURIComponent(selectedItem.id)}/transfer-request`, { targetTenantSlug }),
      "域名转移申请已提交",
    );
    if (ok) setTransferSlug("");
  }

  async function review(action: "APPROVE" | "REJECT") {
    if (!selectedItem) return;
    if (action === "REJECT" && !window.confirm(`确认拒绝 ${hostnameOf(selectedItem)} 的申请吗？`)) return;
    await run(
      `${selectedItem.id}:review:${action}`,
      () => post(`${BASE}/${encodeURIComponent(selectedItem.id)}/review`, { decision: action }),
      action === "APPROVE" ? "域名申请已批准" : "域名申请已拒绝",
    );
  }

  async function suffixAction(key: string, action: () => Promise<{ suffixes: typeof suffixes }>, success: string) {
    setBusy(key);
    setMessage(null);
    setError(null);
    try {
      const result = await action();
      setSuffixes(result.suffixes);
      setMessage(success);
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "后缀操作失败，请稍后重试");
    } finally {
      setBusy(null);
    }
  }

  async function createSuffix(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const suffix = newSuffix.trim().toLowerCase();
    if (!suffix) return;
    await suffixAction(
      "suffix-create",
      () => post(`${BASE}/system-suffixes`, { suffix, purpose: newSuffixPurpose, enabled: true, isDefault: newSuffixDefault }) as Promise<{ suffixes: typeof suffixes }>,
      `${suffixPurposeLabel(newSuffixPurpose)} ${suffix} 已添加，申请时可选择`,
    );
    setNewSuffix("");
    setNewSuffixDefault(false);
  }

  async function checkSuffixResolution(item: { id: string | null; suffix: string }) {
    if (!item.id) return;
    setBusy(`suffix-check:${item.id}`);
    setError(null);
    try {
      const result = await post(`${BASE}/system-suffixes/${encodeURIComponent(item.id)}/resolution-check`, { prefix: "shop" }) as typeof suffixConfig & { ok?: boolean };
      setSuffixConfig(result);
      if (result.ok) {
        setMessage(`后缀 ${item.suffix} 检测通过：泛解析与泛域名证书均已实际生效（仅检测，未改动任何 DNS）`);
      } else {
        setMessage(null);
        const dnsPart = result.detection?.status === "OK" ? "泛解析已生效" : `泛解析未生效（${result.detection?.status ?? "未返回结果"}）`;
        const certPart = result.certificateReady ? "泛证书已实际生效" : "泛证书未实际生效";
        setError(`后缀 ${item.suffix} 检测未全部通过：${dnsPart}，${certPart}。详情见下方检测结果，不要视为已可自动启用 HTTPS。`);
      }
    } catch (checkError) {
      setError(checkError instanceof Error ? checkError.message : "解析检测失败");
    } finally {
      setBusy(null);
    }
  }

  async function moveSuffix(index: number, direction: -1 | 1) {
    const current = suffixes[index];
    const other = suffixes[index + direction];
    if (!current?.id || !other?.id || (current.purpose ?? "BRANCH") !== (other.purpose ?? "BRANCH")) return;
    await suffixAction(
      `suffix-move:${current.id}`,
      async () => {
        await request(`${BASE}/system-suffixes/${encodeURIComponent(current.id as string)}`, {
          method: "PATCH",
          body: JSON.stringify({ sortOrder: other.sortOrder }),
        });
        return request(`${BASE}/system-suffixes/${encodeURIComponent(other.id as string)}`, {
          method: "PATCH",
          body: JSON.stringify({ sortOrder: current.sortOrder }),
        }) as Promise<{ suffixes: typeof suffixes }>;
      },
      "后缀排序已调整，客户申请页按此顺序显示",
    );
  }

  async function submitPolicy(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      const payload = payloadFromDraft(policyDraft, policy);
      await run("policy", () => request(`${BASE}/policy`, { method: "PUT", body: JSON.stringify(payload) }), "域名策略已保存");
    } catch {
      setError("策略中有无法解析的 JSON，请检查后重试");
    }
  }

  async function submitSeo(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedItem) return;
    try {
      const payload = payloadFromDraft(seoDraft, seoOriginal);
      await run(
        `${selectedItem.id}:seo`,
        () => request(`${BASE}/${encodeURIComponent(selectedItem.id)}/seo`, { method: "PUT", body: JSON.stringify(payload) }),
        `${hostnameOf(selectedItem)} 的 SEO 已保存`,
      );
    } catch {
      setError("SEO 中有无法解析的 JSON，请检查后重试");
    }
  }

  async function copyText(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setMessage("已复制");
      setError(null);
    } catch {
      setError("复制失败，请长按或手动选中文本复制");
    }
  }

  const dnsConfigured = data?.dns?.configured === true && Boolean(data.dns.cnameTarget?.trim());
  const cnameTarget = data?.dns?.cnameTarget?.trim() ?? "";

  if (loading && !data) {
    return (
      <section className="card domain-center">
        <DomainStyles />
        <h2>{tr("domain.title")}</h2>
        <p className="muted">{tr("domain.loading")}</p>
        {error ? <div className="alert alert-error">{error}</div> : null}
      </section>
    );
  }

  return (
    <div className="domain-center">
      <DomainStyles />
      <section className="hero-card domain-hero">
        <div>
          <p className="eyebrow">DOMAIN CENTER</p>
          <h1>{tr("domain.title")}</h1>
          <p className="muted">{tr("domain.subtitle")}</p>
        </div>
        <div className="domain-hero-side">
          <span className="status">{data?.isPlatformAdmin ? tr("domain.platformView") : tr("domain.storeView")}</span>
          <button className="button button-secondary" type="button" disabled={loading || busy !== null} onClick={() => void load()}>
            {loading ? tr("domain.refreshing") : tr("common.refresh")}
          </button>
        </div>
      </section>

      {message ? <div className="alert alert-success" role="status">{message}</div> : null}
      {error ? <div className="alert alert-error" role="alert">{error}</div> : null}

      <section className="card" aria-labelledby="domain-stats-title">
        <div className="domain-section-head">
          <h2 id="domain-stats-title">{tr("domain.stats")}</h2>
          <span className="muted">{tr("domain.listCount", { count: items.length })}</span>
        </div>
        {stats.length ? (
          <div className="domain-stats">
            {stats.map(([key, value]) => (
              <div key={key} className={isAnomalyStat(key) && value !== "0" ? "domain-stat domain-stat-alert" : "domain-stat"}>
                <small>{statLabel(key)}</small>
                <strong>{value}</strong>
                <span>{key}</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="muted">{tr("domain.noStats")}</p>
        )}
      </section>

      <section className="card" aria-labelledby="domain-stores-title">
        <div className="domain-section-head">
          <div>
            <h2 id="domain-stores-title">下级分站开通与到期</h2>
            <p className="muted">
              {data?.scope === "platform"
                ? "全部店铺的开通时间、套餐与到期状态；主站无套餐订阅，商家店铺单独标注。"
                : "本店下级分站的开通时间、套餐与到期状态。"}
            </p>
          </div>
          <span className="status">{(data?.stores ?? []).length} 个店铺</span>
        </div>
        {(data?.stores ?? []).length ? (
          <div className="domain-store-grid">
            {(data?.stores ?? []).map((store) => (
              <article key={store.tenantId} className="domain-store-card">
                <div className="domain-store-head">
                  <div>
                    <strong>{store.name}</strong>
                    <small>{store.slug}{store.parentSlug ? ` · 上级 ${store.parentName ?? store.parentSlug}` : ""}</small>
                  </div>
                  <span className={storeStateClass(store.state)}>
                    {storeStateLabels[store.state] ?? store.state}
                  </span>
                </div>
                <dl className="domain-store-meta">
                  <div><dt>类型</dt><dd>{store.kind === "MAIN" ? "主站" : store.kind === "MERCHANT" ? "商家店铺" : "分站"}</dd></div>
                  <div><dt>套餐</dt><dd>{store.planCode ? `${store.planCode}${store.cycle ? ` · ${store.cycle === "YEARLY" ? "年付" : "月付"}` : ""}` : "—"}</dd></div>
                  <div><dt>开通时间</dt><dd>{dateText(store.openedAt)}</dd></div>
                  <div>
                    <dt>到期时间</dt>
                    <dd>
                      {dateText(store.expiresAt)}
                      {typeof store.daysRemaining === "number" && store.expiresAt
                        ? store.daysRemaining >= 0
                          ? `（剩 ${store.daysRemaining} 天）`
                          : `（已过期 ${Math.abs(store.daysRemaining)} 天）`
                        : ""}
                    </dd>
                  </div>
                  <div><dt>主域名</dt><dd>{store.primaryHostname ?? "未设置"}</dd></div>
                  <div><dt>域名数</dt><dd>{store.domainCount ?? 0}</dd></div>
                </dl>
              </article>
            ))}
          </div>
        ) : (
          <p className="muted">暂无下级分站。客户在个人中心申请分店并付款确认后，这里会显示开通与到期状态。</p>
        )}
      </section>

      <DomainMonitorPanel request={request} isPlatformAdmin={Boolean(data?.isPlatformAdmin)} />

      <section className={`card domain-dns ${dnsConfigured ? "" : "domain-dns-warning"}`} aria-labelledby="domain-dns-title">
        <h2 id="domain-dns-title">{tr("domain.dnsGuide")}</h2>
        {dnsConfigured ? (
          <>
            <p>为自有域名添加一条 <strong>CNAME</strong> 记录，记录值填写平台返回的目标地址：</p>
            <div className="domain-record">
              <div><small>记录类型</small><strong>CNAME</strong></div>
              <div><small>主机记录</small><strong>按申请域名填写</strong></div>
              <div className="domain-record-value"><small>记录值</small><strong>{cnameTarget}</strong></div>
              <button className="button button-secondary" type="button" onClick={() => void copyText(cnameTarget)}>{tr("domain.copyRecord")}</button>
            </div>
            <p className="muted">保存解析后回到本页依次点击“检测 DNS”“验证”“检测 SSL”。DNS 生效时间由域名服务商决定。</p>
          </>
        ) : (
          <>
            <p className="domain-warning-text"><strong>平台尚未配置 CNAME 目标。</strong>当前不能提供可填写的解析值，请先由平台管理员完成配置，再添加 DNS 解析。</p>
            <p className="muted">不要填写猜测的服务器地址或第三方地址；配置完成后刷新本页，这里会显示接口返回的准确记录值。</p>
          </>
        )}
      </section>

      <div className="grid domain-top-grid">
        <section className="card">
          <h2>{tr("domain.assignSystem")}</h2>
          <p className="muted">填写自己想要的前缀，例如 abc，系统域名为 abc.example.com；留空则自动分配。</p>
          <form onSubmit={allocateSystem}>
            <label>
              域名前缀（可选）
              <input value={systemLabel} onChange={(event) => setSystemLabel(event.target.value)} placeholder="例如：abc（生成 abc.example.com）" autoComplete="off" />
            </label>
            <button className="button button-primary" type="submit" disabled={busy !== null}>
              {busy === "allocate-system" ? tr("domain.assigning") : tr("domain.assignSystem")}
            </button>
          </form>
        </section>

        <section className="card">
          <h2>{tr("domain.apply")}</h2>
          <p className="muted">提交后按平台策略审核；自有域名还需完成 DNS 与所有权验证。</p>
          <form onSubmit={requestDomain}>
            <label>
              完整域名
              <input
                value={requestHostname}
                onChange={(event) => setRequestHostname(event.target.value)}
                placeholder="例如：shop.example.com"
                autoComplete="off"
                inputMode="url"
                required
              />
            </label>
            <label>
              域名类型
              <select value={requestType} onChange={(event) => setRequestType(event.target.value)}>
                <option value="EXTERNAL">{tr("domain.customDomain")}</option>
                <option value="CUSTOM">自定义二级域名</option>
                <option value="SYSTEM_SUBDOMAIN">系统二级域名</option>
                
              </select>
            </label>
            <button className="button button-primary" type="submit" disabled={busy !== null}>
              {busy === "request-domain" ? tr("domain.submitting") : tr("domain.submitApplication")}
            </button>
          </form>
        </section>
      </div>

      <section className="card" aria-labelledby="domain-list-title">
        <div className="domain-section-head">
          <div>
            <h2 id="domain-list-title">{tr("domain.listTitle")}</h2>
            <p className="muted">按所属店铺分组；勾选后可批量检测、冻结、解冻或解绑。</p>
          </div>
          <span className="status">{tr("domain.selected", { count: selectedIds.length })}</span>
        </div>

        <form className="domain-filter" onSubmit={submitFilters}>
          <label>
            搜索域名或店铺
            <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder={tr("domain.keyword")} autoComplete="off" />
          </label>
          <label>
            状态
            <select value={status} onChange={(event) => setStatus(event.target.value)}>
              <option value="">{tr("commercial.allStatus")}</option>
              {statusOptions.map((option) => <option key={option} value={option}>{statusText(option, locale)}（{option}）</option>)}
            </select>
          </label>
          <label>
            类型
            <select value={type} onChange={(event) => setType(event.target.value)}>
              <option value="">{tr("domain.allTypes")}</option>
              {typeOptions.map((option) => <option key={option} value={option}>{typeText(option)}（{option}）</option>)}
            </select>
          </label>
          <div className="domain-filter-actions">
            <button className="button button-primary" type="submit" disabled={loading}>{tr("domain.filter")}</button>
            <button className="button button-secondary" type="button" disabled={loading} onClick={() => void resetFilters()}>{tr("domain.reset")}</button>
          </div>
        </form>

        <form className="domain-bulk" onSubmit={submitBulk}>
          <label>
            批量操作
            <select value={bulkAction} onChange={(event) => setBulkAction(event.target.value)}>
              <option value="CHECK_DNS">{tr("domain.checkDns")}</option>
              <option value="CHECK_SSL">{tr("domain.checkSsl")}</option>
                            <option value="FREEZE">{tr("domain.freeze")}</option>
              <option value="UNFREEZE">{tr("domain.unfreeze")}</option>
              <option value="UNBIND">{tr("domain.unbind")}</option>
              <option value="DELETE">删除域名</option>
            </select>
          </label>
          <button className="button button-secondary" type="submit" disabled={busy !== null || !selectedIds.length}>
            {busy === "bulk" ? tr("domain.processing") : tr("domain.executeCount", { count: selectedIds.length })}
          </button>
          {items.length ? (
            <button
              className="button button-secondary"
              type="button"
              onClick={() => setSelectedIds(selectedIds.length === items.length ? [] : items.map((item) => item.id))}
            >
              {selectedIds.length === items.length ? tr("domain.deselectAll") : tr("domain.selectAll")}
            </button>
          ) : null}
        </form>

        {!items.length ? (
          <div className="domain-empty">
            <strong>{tr("domain.noDomains")}</strong>
            <p className="muted">可调整筛选条件，或先分配系统域名、提交域名申请。</p>
          </div>
        ) : (
          groups.map((group) => (
            <div key={group.title} className="domain-group">
              <h3>{group.title}<span>{group.items.length} 个</span></h3>
              <ul className="domain-list">
                {group.items.map((item) => {
                  const hostname = hostnameOf(item);
                  const frozen = isFrozen(item);
                  const primary = item.isPrimary === true || item.primary === true || item.isDefault === true;
                  const itemError = firstText(item, ["lastError", "errorMessage", "error", "dnsError", "sslError"]);
                  const dnsRecord = asRecord(item.dnsRecord);
                  const verificationToken = firstText(item, ["verificationToken", "verifyToken"]);
                  const sslExpiry = item.sslExpiresAt ?? asRecord(item.ssl).expiresAt ?? item.certificateExpiresAt;
                  const checkedAt = item.lastCheckedAt ?? item.dnsCheckedAt ?? item.sslCheckedAt;
                  return (
                    <li key={item.id} className={selectedItem?.id === item.id ? "domain-item domain-item-selected" : "domain-item"}>
                      <div className="domain-item-head">
                        <label className="domain-select">
                          <input
                            type="checkbox"
                            checked={selectedIds.includes(item.id)}
                            aria-label={`选择 ${hostname}`}
                            onChange={(event) => setSelectedIds((current) => event.target.checked ? Array.from(new Set([...current, item.id])) : current.filter((id) => id !== item.id))}
                          />
                          <span className="domain-hostname">{hostname}</span>
                        </label>
                        <div className="domain-badges">
                          {primary ? <span className="status domain-primary">主域名</span> : null}
                          <span className="status">{typeText(typeOf(item))}</span>
                          <span className="status">{statusText(item.domainStatus ?? item.status, locale)}</span>
                          <span className={sslPillClass(text(item.sslStatus))}>
                            SSL {statusText(item.sslStatus, locale)}
                          </span>
                          {asRecord(item.store).state ? (
                            <span className={storeStateClass(text(asRecord(item.store).state))}>
                              {storeStateLabels[text(asRecord(item.store).state)] ?? text(asRecord(item.store).state)}
                            </span>
                          ) : null}
                        </div>
                      </div>

                      <dl className="domain-meta">
                        <div><dt>所属店铺</dt><dd>{tenantNameOf(item) || "未返回"}{tenantSlugOf(item) ? `（${tenantSlugOf(item)}）` : ""}</dd></div>
                        <div><dt>所有权验证</dt><dd>{verificationText(item)}</dd></div>
                        <div><dt>DNS</dt><dd>{nestedStatus(item, ["dnsStatus", "lastDnsStatus", "dnsState"], "dns")}</dd></div>
                        <div><dt>SSL</dt><dd>{nestedStatus(item, ["sslStatus", "sslState", "certificateStatus"], "ssl")}</dd></div>
                        <div><dt>SSL 到期</dt><dd>{dateText(sslExpiry)}</dd></div>
                        <div><dt>最近检测</dt><dd>{dateText(checkedAt)}</dd></div>
                        <div><dt>创建时间</dt><dd>{dateText(item.createdAt)}</dd></div>
                        <div><dt>更新时间</dt><dd>{dateText(item.updatedAt)}</dd></div>
                        <div><dt>开通时间</dt><dd>{dateText(asRecord(item.store).openedAt)}</dd></div>
                        <div>
                          <dt>套餐到期</dt>
                          <dd>
                            {dateText(asRecord(item.store).expiresAt)}
                            {typeof asRecord(item.store).daysRemaining === "number" && asRecord(item.store).expiresAt
                              ? Number(asRecord(item.store).daysRemaining) >= 0
                                ? `（剩 ${String(asRecord(item.store).daysRemaining)} 天）`
                                : `（已过期 ${Math.abs(Number(asRecord(item.store).daysRemaining))} 天）`
                              : ""}
                          </dd>
                        </div>
                        <div><dt>套餐</dt><dd>{text(asRecord(item.store).planCode) || "—"}</dd></div>
                        <div><dt>域名注册到期</dt><dd>{dateText(item.expiresAt)}</dd></div>
                      </dl>
                      {text(asRecord(item.lastSslDetail).note) ? (
                        <p className="domain-ssl-note">SSL 说明：{text(asRecord(item.lastSslDetail).note)}</p>
                      ) : null}

                      {itemError ? <p className="domain-item-error">异常：{itemError}</p> : null}
                      {Object.keys(dnsRecord).length ? (
                        <p className="domain-token">
                          验证记录：{firstText(dnsRecord, ["type"]) || "DNS"} {firstText(dnsRecord, ["host", "name"])} → {firstText(dnsRecord, ["value", "target"])}
                        </p>
                      ) : verificationToken ? (
                        <p className="domain-token">验证令牌：{verificationToken}</p>
                      ) : null}

                      <div className="inline-actions domain-actions">
                        <button type="button" disabled={busy !== null} onClick={() => void itemAction(item, "verify", "所有权验证")}>{tr("domain.verify")}</button>
                        <button type="button" disabled={busy !== null} onClick={() => void itemAction(item, "check-dns", "DNS 检测")}>{tr("domain.checkDns")}</button>
                        <button type="button" disabled={busy !== null} onClick={() => void itemAction(item, "check-ssl", "SSL 检测")}>{tr("domain.checkSsl")}</button>
                        <button type="button" disabled={busy !== null || primary} onClick={() => void itemAction(item, "primary", "设为主域名")}>{primary ? tr("domain.isPrimary") : tr("domain.setPrimary")}</button>
                        {frozen ? (
                          <button type="button" disabled={busy !== null} onClick={() => void itemAction(item, "unfreeze", "解冻")}>{tr("domain.unfreeze")}</button>
                        ) : (
                          <button type="button" disabled={busy !== null} onClick={() => void itemAction(item, "freeze", "冻结", `确认冻结 ${hostname} 吗？冻结后该域名可能无法访问。`)}>{tr("domain.freeze")}</button>
                        )}
                        <button type="button" disabled={busy !== null} onClick={() => setSelectedId(item.id)}>{tr("domain.detailsSeoTransfer")}</button>
                        <button type="button" disabled={busy !== null} onClick={() => setSelectedId(item.id)}>编辑域名</button>
                        <button className="domain-danger-button" type="button" disabled={busy !== null} onClick={() => void itemAction(item, "unbind", "解绑", `确认解绑 ${hostname} 吗？解绑后需重新申请和验证。`)}>{tr("domain.unbind")}</button>
                        <button className="domain-danger-button" type="button" disabled={busy !== null} onClick={() => void deleteDomain(item)}>删除域名</button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))
        )}
      </section>

      {selectedItem ? (
        <section className="card" aria-labelledby="domain-detail-title">
          <p className="eyebrow">当前选中域名</p>
          <h2 id="domain-detail-title" className="domain-detail-host">{hostnameOf(selectedItem)}</h2>
          <p className="muted">
            {tenantNameOf(selectedItem) || "所属店铺未返回"} · {typeText(typeOf(selectedItem))} · {statusText(selectedItem.status, locale)} · DNS {nestedStatus(selectedItem, ["dnsStatus", "dnsState"], "dns")} · SSL {nestedStatus(selectedItem, ["sslStatus", "sslState", "certificateStatus"], "ssl")}
          </p>

          <form className="domain-edit-form" onSubmit={submitEditDomain}>
            <h3>编辑域名</h3>
            <p className="muted">
              改主机名后旧验证与检测结论作废：系统子域名直接激活并自动实测 SSL；
              自有/外部域名回到待验证，需按新 TXT 记录完成验证。
            </p>
            <div className="domain-form-grid">
              <label>
                完整域名
                <input
                  value={editHostname}
                  onChange={(event) => setEditHostname(event.target.value.toLowerCase())}
                  placeholder="例如：abc.example.com 或 shop.example.com"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  required
                />
              </label>
              <label>
                域名类型
                <select value={editType} onChange={(event) => setEditType(event.target.value)}>
                  <option value="SYSTEM_SUBDOMAIN">系统子域名（分站/商家后缀）</option>
                  <option value="CUSTOM">自有域名</option>
                  <option value="EXTERNAL">外部域名</option>
                </select>
              </label>
              <label>
                域名注册到期（可选）
                <input
                  type="date"
                  value={editExpiresAt}
                  onChange={(event) => setEditExpiresAt(event.target.value)}
                />
              </label>
            </div>
            <div className="inline-actions domain-actions">
              <button className="button button-primary" type="submit" disabled={busy !== null}>
                {busy === `${selectedItem.id}:edit` ? "保存中…" : "保存域名修改"}
              </button>
              <button
                className="domain-danger-button"
                type="button"
                disabled={busy !== null}
                onClick={() => void deleteDomain(selectedItem)}
              >
                删除域名
              </button>
            </div>
          </form>

          <div className="grid domain-detail-grid">
            <div className="domain-subcard">
              <h3>{tr("domain.transfer")}</h3>
              <p className="muted">填写接收店铺的 slug，提交后按平台规则审核或生效。</p>
              <form onSubmit={submitTransfer}>
                <label>
                  目标店铺 slug
                  <input value={transferSlug} onChange={(event) => setTransferSlug(event.target.value)} placeholder="例如：branch-shop" autoComplete="off" required />
                </label>
                <button className="button button-secondary" type="submit" disabled={busy !== null}>
                  {busy === `${selectedItem.id}:transfer` ? "提交中…" : "提交转移申请"}
                </button>
              </form>
            </div>

            <div className="domain-subcard">
              <h3>{tr("domain.review")}</h3>
              {data?.isPlatformAdmin ? (
                <>
                  <p className="muted">平台管理员可批准或拒绝当前域名申请。</p>
                  <div className="inline-actions domain-actions">
                    <button type="button" disabled={busy !== null} onClick={() => void review("APPROVE")}>{tr("domain.approve")}</button>
                    <button className="domain-danger-button" type="button" disabled={busy !== null} onClick={() => void review("REJECT")}>{tr("domain.reject")}</button>
                  </div>
                </>
              ) : (
                <p className="muted">当前不是平台管理员视角，审核操作由平台管理员处理。</p>
              )}
            </div>
          </div>

          <form className="domain-seo-form" onSubmit={submitSeo}>
            <h3>{tr("domain.seoSettings")}</h3>
            <p className="muted">只保存当前选中域名的 SEO；留空的字段会按接口规则清空或使用默认值。</p>
            <DynamicFields
              draft={seoDraft}
              original={seoOriginal}
              disabled={busy !== null}
              onChange={(key, value) => setSeoDraft((current) => ({ ...current, [key]: value }))}
            />
            <button className="button button-primary" type="submit" disabled={busy !== null}>
              {busy === `${selectedItem.id}:seo` ? "保存中…" : "保存 SEO"}
            </button>
          </form>

          {records.length ? (
            <div className="domain-records">
              <h3>{tr("domain.operationLog")}</h3>
              <ul className="list">
                {records.slice(0, 30).map((record, index) => {
                  const title = firstText(record, ["action", "type", "event", "title", "message", "description"]) || "域名操作";
                  const detail = [
                    firstText(record, ["hostname", "domain"]),
                    firstText(record, ["actorName", "actorEmail", "operator", "createdBy"]),
                    firstText(record, ["status", "result"]),
                    firstText(record, ["message", "description", "note"]),
                  ].filter(Boolean).join(" · ");
                  return (
                    <li key={text(record.id) || index}>
                      <div><strong>{title}</strong>{detail ? <small>{detail}</small> : null}</div>
                      <small>{dateText(record.createdAt ?? record.occurredAt ?? record.updatedAt)}</small>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
        </section>
      ) : null}

      {suffixesVisible ? (
        <section className="card" aria-labelledby="domain-suffix-title">
          <div className="domain-section-head">
            <div>
              <h2 id="domain-suffix-title">域名后缀池（分站 / 商家）</h2>
              <p className="muted">分站后缀与商家后缀分开管理、互不可选；设为「两者通用」的后缀会同时出现在分站与商家申请中。停用或删除只影响新申请，已分配域名不受影响。每个池至少保留一个启用后缀。</p>
            </div>
            <span className="status">{suffixes.filter((item) => item.enabled).length} 个启用</span>
          </div>
          <form className="domain-suffix-create" onSubmit={createSuffix}>
            <label>
              新增后缀
              <input
                value={newSuffix}
                onChange={(event) => setNewSuffix(event.target.value.toLowerCase())}
                placeholder="例如：shop.example.com"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                required
              />
            </label>
            <label>
              用途
              <select
                value={newSuffixPurpose}
                onChange={(event) => setNewSuffixPurpose(event.target.value as "BRANCH" | "MERCHANT" | "BOTH")}
                aria-label="选择后缀适用范围"
              >
                <option value="BRANCH">分站后缀（仅分站申请可选）</option>
                <option value="MERCHANT">商家后缀（仅商家入驻可选）</option>
                <option value="BOTH">两者通用（分站与商家都可选）</option>
              </select>
            </label>
            <label className="domain-suffix-check">
              <input type="checkbox" checked={newSuffixDefault} onChange={(event) => setNewSuffixDefault(event.target.checked)} />
              设为默认后缀
            </label>
            <button className="button button-primary" type="submit" disabled={busy !== null}>
              {busy === "suffix-create" ? "添加中…" : "添加后缀"}
            </button>
          </form>
          {suffixes.length === 0 ? (
            <p className="muted">暂无可选后缀，添加分站、商家或两者通用后缀后，客户才能在对应申请中选择域名。</p>
          ) : (
            <ul className="list domain-suffix-list">
              {suffixes.map((item, index) => (
                <li key={`${item.id ?? item.suffix}-${item.purpose ?? "BRANCH"}-${index}`}>
                  <div>
                    <strong>.{item.suffix}</strong>
                    <small>
                      {suffixPurposeLabel(item.purpose)} · {item.isDefault ? "默认后缀 · " : ""}排序 {item.sortOrder} · 已分配域名 {item.domainCount ?? 0} 个
                    </small>
                  </div>
                  <span className="status">{item.enabled ? "已启用" : "已停用"}</span>
                  <div className="domain-suffix-actions">
                    {item.id ? (
                      <>
                        <button
                          className="button button-secondary"
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void suffixAction(
                            `suffix-toggle:${item.id}`,
                            () => request(`${BASE}/system-suffixes/${encodeURIComponent(item.id as string)}`, {
                              method: "PATCH",
                              body: JSON.stringify({ enabled: !item.enabled }),
                            }),
                            item.enabled ? `后缀 ${item.suffix} 已停用` : `后缀 ${item.suffix} 已启用`,
                          )}
                        >
                          {item.enabled ? "停用" : "启用"}
                        </button>
                        {!item.isDefault && item.enabled ? (
                          <button
                            className="button button-secondary"
                            type="button"
                            disabled={busy !== null}
                            onClick={() => void suffixAction(
                              `suffix-default:${item.id}`,
                              () => request(`${BASE}/system-suffixes/${encodeURIComponent(item.id as string)}`, {
                                method: "PATCH",
                                body: JSON.stringify({ isDefault: true }),
                              }),
                              `后缀 ${item.suffix} 已设为默认`,
                            )}
                          >
                            设为默认
                          </button>
                        ) : null}
                        <button className="button button-secondary" type="button" disabled={busy !== null || index === 0 || (suffixes[index - 1]?.purpose ?? "BRANCH") !== (item.purpose ?? "BRANCH")} onClick={() => void moveSuffix(index, -1)}>上移</button>
                        <button className="button button-secondary" type="button" disabled={busy !== null || index === suffixes.length - 1 || (suffixes[index + 1]?.purpose ?? "BRANCH") !== (item.purpose ?? "BRANCH")} onClick={() => void moveSuffix(index, 1)}>下移</button>
                        <button
                          className="button button-secondary"
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void checkSuffixResolution(item)}
                        >
                          {busy === `suffix-check:${item.id}` ? "检测中…" : "生成配置并检测解析"}
                        </button>
                        <button
                          className="button button-secondary"
                          type="button"
                          disabled={busy !== null}
                          onClick={() => {
                            if (!window.confirm(`确认删除可选后缀 ${item.suffix} 吗？已分配的域名不受影响，新申请将不能再选择它。`)) return;
                            void suffixAction(
                              `suffix-delete:${item.id}`,
                              () => request(`${BASE}/system-suffixes/${encodeURIComponent(item.id as string)}`, { method: "DELETE" }),
                              `后缀 ${item.suffix} 已删除`,
                            );
                          }}
                        >
                          删除
                        </button>
                      </>
                    ) : (
                      <span className="muted">系统默认（保存策略后可管理）</span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {suffixConfig ? (
            <div className="domain-check-result" aria-label="域名池检测结果">
              <div className="domain-section-head">
                <div>
                  <h3>检测结果 · 示例域名 {suffixConfig.config.hostname}</h3>
                  <p className="muted">只检测、不改 DNS、不签发证书；客户新申请分站时按此实际状态自动记录 SSL。</p>
                </div>
                <span className={suffixConfig.ok ? "domain-pill domain-pill-ok" : "domain-pill domain-pill-bad"}>
                  {suffixConfig.ok ? "泛解析与泛证书均已生效" : "尚未全部生效"}
                </span>
              </div>
              <div className="domain-check-grid">
                <article className={`domain-check-card ${suffixConfig.detection?.status === "OK" ? "domain-check-ok" : "domain-check-bad"}`}>
                  <small>泛解析（DNS）</small>
                  <strong>{suffixConfig.detection?.status === "OK" ? "已生效" : "未生效"}</strong>
                  <p>{suffixConfig.detection?.detail ?? "尚未检测"}</p>
                  {suffixConfig.detection ? (
                    <small>探测域名 {suffixConfig.detection.probeHostname} · {dateText(suffixConfig.detection.checkedAt)}</small>
                  ) : null}
                </article>
                <article className={`domain-check-card ${suffixConfig.detection?.certificateDetail?.ok ? "domain-check-ok" : "domain-check-bad"}`}>
                  <small>泛域名证书实际状态</small>
                  <strong>
                    {suffixConfig.detection?.certificateDetail?.ok
                      ? "已实际生效"
                      : `未实际生效（${suffixConfig.detection?.certificateDetail?.status ?? "未检测"}）`}
                  </strong>
                  <p>{suffixConfig.detection?.certificateDetail?.detail ?? suffixConfig.detection?.certificate ?? "尚未检测"}</p>
                  {suffixConfig.detection?.certificateDetail ? (
                    <small>
                      来源 {suffixConfig.detection.certificateDetail.source === "tls-probe" ? "TLS 实测" : suffixConfig.detection.certificateDetail.source === "cert-file" ? "证书文件实测" : "无可信证据"}
                      {suffixConfig.detection.certificateDetail.issuer ? ` · 签发者 ${suffixConfig.detection.certificateDetail.issuer}` : ""}
                      {suffixConfig.detection.certificateDetail.expiresAt ? ` · 到期 ${dateText(suffixConfig.detection.certificateDetail.expiresAt)}` : ""}
                      {suffixConfig.detection.certificateDetail.subjectAltName ? ` · SAN ${suffixConfig.detection.certificateDetail.subjectAltName}` : ""}
                    </small>
                  ) : null}
                </article>
              </div>
              <h4>应配置的解析记录</h4>
              <div className="domain-record-table">
                {suffixConfig.config.records.map((record) => (
                  <div key={record.host} className="domain-record-row">
                    <span className="domain-pill">{record.type}</span>
                    <strong>{record.host}</strong>
                    <span className="domain-record-arrow">→</span>
                    <span>{record.value ?? "待总部配置"}</span>
                    <small>{record.purpose}</small>
                  </div>
                ))}
              </div>
              <h4>反向代理参考配置</h4>
              <pre>{suffixConfig.config.reverseProxy}</pre>
              {suffixConfig.config.blocked.length ? (
                <>
                  <h4>待总部落地事项</h4>
                  <ul className="domain-blocked-list">
                    {suffixConfig.config.blocked.map((item) => <li key={item}>{item}</li>)}
                  </ul>
                </>
              ) : null}
              {suffixConfig.detection?.note ? <p className="muted">{suffixConfig.detection.note}</p> : null}
              <button
                className="button button-secondary"
                type="button"
                onClick={() => void copyText(JSON.stringify(suffixConfig.config, null, 2))}
              >
                复制配置
              </button>
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="card" aria-labelledby="domain-policy-title">
        <div className="domain-section-head">
          <div>
            <h2 id="domain-policy-title">{tr("domain.policy")}</h2>
            <p className="muted">字段来自接口返回的 policy；保存时原字段名和数据类型保持不变。</p>
          </div>
          <span className="status">{data?.isPlatformAdmin ? "可编辑" : "只读"}</span>
        </div>
        {Object.keys(policyDraft).length ? (
          <form onSubmit={submitPolicy}>
            <DynamicFields
              draft={policyDraft}
              original={policy}
              disabled={!data?.isPlatformAdmin || busy !== null}
              onChange={(key, value) => setPolicyDraft((current) => ({ ...current, [key]: value }))}
            />
            {data?.isPlatformAdmin ? (
              <button className="button button-primary" type="submit" disabled={busy !== null}>
                {busy === "policy" ? "保存中…" : "保存策略"}
              </button>
            ) : (
              <p className="muted">策略由平台管理员维护，当前视角仅查看。</p>
            )}
          </form>
        ) : (
          <p className="muted">接口未返回域名策略，页面不会自行生成默认策略。</p>
        )}
      </section>
    </div>
  );
}

function DomainStyles() {
  return (
    <style>{`
      .domain-center { display: grid; gap: 16px; color: #1a2433; font-size: 15px; line-height: 1.55; }
      .domain-center .card, .domain-center .hero-card { background: #fff; border: 1px solid #e1e7ef; border-radius: 10px; color: #1a2433; }
      .domain-center .muted, .domain-center small { color: #667085; }
      .domain-center label { color: #344054; font-size: 14px; font-weight: 600; }
      .domain-center input, .domain-center select, .domain-center textarea {
        background: #fff; border: 1px solid #ccd6e4; border-radius: 8px; color: #1a2433; font-size: 15px; min-height: 44px;
      }
      .domain-center textarea { line-height: 1.5; }
      .domain-center .button-primary { background: #175cd3; border: 1px solid #175cd3; color: #fff; }
      .domain-center .button-primary:hover:not(:disabled) { background: #144db3; }
      .domain-center .button-secondary { background: #fff; border: 1px solid #ccd6e4; color: #344054; }
      .domain-hero { display: flex; align-items: flex-start; justify-content: space-between; gap: 20px; margin: 24px 0 0; }
      .domain-hero h1 { margin-bottom: 8px; }
      .domain-hero p { margin-bottom: 0; }
      .domain-hero-side { display: grid; justify-items: end; gap: 10px; flex: 0 0 auto; }
      .domain-section-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 16px; }
      .domain-section-head h2, .domain-section-head h3, .domain-section-head p { margin-bottom: 4px; }
      .domain-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(132px, 1fr)); gap: 10px; }
      .domain-stat { display: grid; gap: 2px; padding: 14px; border: 1px solid #e1e7ef; border-radius: 8px; background: #f8fafc; }
      .domain-stat strong { font-size: 26px; line-height: 1.15; }
      .domain-stat span { color: #98a2b3; font-size: 12px; overflow-wrap: anywhere; }
      .domain-stat-alert { border-color: #fedf89; background: #fffaeb; }
      .domain-dns-warning { border-color: #fedf89 !important; background: #fffaeb !important; }
      .domain-warning-text { color: #b54708; font-size: 16px; }
      .domain-record { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)) auto; gap: 12px; align-items: end; padding: 14px; border: 1px solid #e1e7ef; border-radius: 8px; background: #f8fafc; }
      .domain-record small, .domain-record strong { display: block; overflow-wrap: anywhere; }
      .domain-top-grid, .domain-detail-grid { align-items: start; }
      .domain-filter { display: grid; grid-template-columns: minmax(180px, 2fr) minmax(150px, 1fr) minmax(150px, 1fr) auto; gap: 12px; align-items: end; }
      .domain-filter-actions { display: flex; gap: 8px; }
      .domain-bulk { display: flex; flex-wrap: wrap; align-items: end; gap: 10px; margin-top: 16px; padding: 14px; border: 1px solid #e1e7ef; border-radius: 8px; background: #f8fafc; }
      .domain-bulk label { min-width: min(240px, 100%); }
      .domain-empty { padding: 28px 16px; text-align: center; border: 1px dashed #ccd6e4; border-radius: 8px; margin-top: 16px; }
      .domain-suffix-create { display: flex; flex-wrap: wrap; align-items: end; gap: 12px; margin-bottom: 16px; }
      .domain-suffix-create label:first-child { flex: 1 1 260px; }
      .domain-suffix-check { display: flex; align-items: center; gap: 8px; min-height: 44px; }
      .domain-suffix-check input { width: 20px; min-height: 20px; }
      .domain-suffix-list li { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
      .domain-suffix-list li > div:first-child { flex: 1 1 220px; min-width: 0; }
      .domain-suffix-list strong, .domain-suffix-list small { display: block; overflow-wrap: anywhere; }
      .domain-suffix-actions { display: flex; flex-wrap: wrap; gap: 8px; }
      .domain-group { margin-top: 22px; }
      .domain-group > h3 { display: flex; justify-content: space-between; gap: 12px; padding-bottom: 8px; border-bottom: 2px solid #0b2a52; font-size: 17px; }
      .domain-group > h3 span { color: #175cd3; font-size: 14px; white-space: nowrap; }
      .domain-list { display: grid; gap: 12px; margin: 0; padding: 0; list-style: none; }
      .domain-item { padding: 16px; border: 1px solid #e1e7ef; border-radius: 8px; background: #fff; }
      .domain-item-selected { border-color: #175cd3; box-shadow: inset 3px 0 0 #175cd3; }
      .domain-item-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; }
      .domain-select { display: flex !important; align-items: flex-start; gap: 10px; min-width: 0; cursor: pointer; }
      .domain-select input { flex: 0 0 auto; margin-top: 3px; }
      .domain-hostname, .domain-detail-host { overflow-wrap: anywhere; word-break: break-word; }
      .domain-hostname { font-size: 18px; font-weight: 700; line-height: 1.35; }
      .domain-badges { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; flex: 0 0 auto; }
      .domain-center .status { background: #eef4ff; border: 1px solid #b9d2f7; color: #175cd3; }
      .domain-center .domain-primary { background: #0b2a52; border-color: #0b2a52; color: #fff; }
      .domain-pill { display: inline-flex; align-items: center; padding: 2px 10px; border-radius: 999px; border: 1px solid #ccd6e4; background: #f8fafc; color: #344054; font-size: 13px; font-weight: 600; white-space: nowrap; }
      .domain-pill-ok { background: #ecfdf3; border-color: #a6f4c5; color: #067647; }
      .domain-pill-warn { background: #fffaeb; border-color: #fedf89; color: #b54708; }
      .domain-pill-bad { background: #fef3f2; border-color: #f3c2bb; color: #b42318; }
      .domain-meta { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin: 16px 0 0; }
      .domain-meta dt { color: #667085; font-size: 13px; font-weight: 700; }
      .domain-meta dd { margin: 2px 0 0; overflow-wrap: anywhere; }
      .domain-item-error { padding: 10px 12px; border-radius: 6px; background: #fef3f2; color: #b42318; overflow-wrap: anywhere; }
      .domain-token, .domain-ssl-note { padding: 10px 12px; border-radius: 6px; background: #f8fafc; border: 1px solid #e1e7ef; overflow-wrap: anywhere; }
      .domain-actions button { background: #fff; border: 1px solid #ccd6e4; color: #344054; min-height: 42px; border-radius: 8px; padding: 6px 14px; }
      .domain-actions button:hover:not(:disabled) { border-color: #175cd3; color: #175cd3; background: #eef4ff; }
      .domain-actions button:disabled { cursor: not-allowed; opacity: .48; }
      .domain-actions .domain-danger-button { border-color: #f3c2bb; color: #b42318; }
      .domain-actions .domain-danger-button:hover:not(:disabled) { background: #fef3f2; border-color: #b42318; color: #b42318; }
      .domain-subcard { padding: 16px; border: 1px solid #e1e7ef; border-radius: 8px; background: #f8fafc; }
      .domain-subcard h3 { margin-top: 0; }
      .domain-seo-form, .domain-records, .domain-edit-form { margin-top: 22px; padding-top: 20px; border-top: 1px solid #e1e7ef; }
      .domain-edit-form { margin-top: 16px; }
      .domain-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
      .domain-form-grid label small { font-weight: 400; overflow-wrap: anywhere; }
      .domain-check { display: flex !important; align-items: center; gap: 10px; min-height: 44px; padding: 10px 12px; border: 1px solid #e1e7ef; border-radius: 8px; background: #fff; }
      .domain-records .list li { background: #fff; }
      .domain-store-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 12px; }
      .domain-store-card { padding: 16px; border: 1px solid #e1e7ef; border-radius: 8px; background: #fff; }
      .domain-store-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
      .domain-store-head strong, .domain-store-head small { display: block; overflow-wrap: anywhere; }
      .domain-store-head strong { font-size: 16px; }
      .domain-store-meta { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin: 14px 0 0; }
      .domain-store-meta dt { color: #667085; font-size: 13px; font-weight: 700; }
      .domain-store-meta dd { margin: 2px 0 0; overflow-wrap: anywhere; }
      .domain-check-result { margin-top: 18px; padding: 18px; border: 1px solid #e1e7ef; border-radius: 10px; background: #f8fafc; }
      .domain-check-result h4 { margin: 18px 0 8px; }
      .domain-check-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; }
      .domain-check-card { padding: 16px; border-radius: 8px; border: 1px solid #e1e7ef; background: #fff; }
      .domain-check-card small { display: block; }
      .domain-check-card strong { display: block; font-size: 19px; margin: 4px 0 8px; }
      .domain-check-card p { margin: 0 0 8px; overflow-wrap: anywhere; }
      .domain-check-ok { border-color: #a6f4c5; background: #ecfdf3; }
      .domain-check-ok strong { color: #067647; }
      .domain-check-bad { border-color: #f3c2bb; background: #fef3f2; }
      .domain-check-bad strong { color: #b42318; }
      .domain-record-table { display: grid; gap: 8px; }
      .domain-record-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 10px 12px; border: 1px solid #e1e7ef; border-radius: 8px; background: #fff; overflow-wrap: anywhere; }
      .domain-record-arrow { color: #98a2b3; }
      .domain-check-result pre { overflow-x: auto; padding: 14px; border-radius: 8px; background: #0b2a52; color: #e6eefc; font-size: 13px; line-height: 1.6; }
      .domain-blocked-list { margin: 0; padding-left: 20px; }
      .domain-blocked-list li { margin: 4px 0; }
      @media (max-width: 900px) {
        .domain-filter { grid-template-columns: 1fr 1fr; }
        .domain-meta { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .domain-record { grid-template-columns: 1fr 1fr; }
      }
      @media (max-width: 640px) {
        .domain-center { gap: 12px; }
        .domain-hero, .domain-section-head, .domain-item-head { flex-direction: column; }
        .domain-hero-side { justify-items: start; }
        .domain-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .domain-stat { padding: 12px; }
        .domain-stat strong { font-size: 24px; }
        .domain-filter, .domain-form-grid, .domain-record { grid-template-columns: 1fr; }
        .domain-filter-actions .button, .domain-bulk .button, .domain-record .button { flex: 1 1 140px; }
        .domain-bulk label { width: 100%; }
        .domain-badges { justify-content: flex-start; }
        .domain-hostname { font-size: 17px; }
        .domain-meta { grid-template-columns: 1fr 1fr; gap: 10px; }
        .domain-store-grid, .domain-check-grid { grid-template-columns: 1fr; }
        .domain-actions button { flex: 1 1 132px; }
        .domain-center input, .domain-center select, .domain-center textarea, .domain-center .button { min-height: 48px; }
      }
      @media (max-width: 380px) {
        .domain-meta { grid-template-columns: 1fr; }
        .domain-stats { grid-template-columns: 1fr 1fr; }
      }
    `}</style>
  );
}
