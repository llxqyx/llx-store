"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { formatDateTime, statusLabel } from "../lib/format";
import { DomainMonitorPanel } from "./domain-monitor";
import { readStoredPreferences, t, type SupportedLocale } from "../lib/i18n";

type UnknownRecord = Record<string, unknown>;
type DomainItem = UnknownRecord & { id: string };
type DraftValue = string | boolean;
type Draft = Record<string, DraftValue>;

interface DomainCenterResponse extends UnknownRecord {
  items?: DomainItem[];
  stats?: UnknownRecord | null;
  policy?: UnknownRecord | null;
  isPlatformAdmin?: boolean;
  dns?: { cnameTarget?: string | null; configured?: boolean } | null;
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
  VERIFIED: "已验证",
  VERIFYING: "验证中",
};

const typeLabels: Record<string, string> = {
  BRANCH: "分站域名",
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
  sslPending: "SSL 待检测",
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
  seoDescription: "SEO 描述",
  seoKeywords: "SEO 关键词",
  seoTitle: "SEO 标题",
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
  const [newSuffixPurpose, setNewSuffixPurpose] = useState("BRANCH");
  const [suffixConfig, setSuffixConfig] = useState<null | {
    suffix: string;
    config: { hostname: string; records: Array<{ type: string; host: string; value: string | null; purpose: string }>; reverseProxy: string; blocked: string[] };
    detection?: { status: string; detail: string; probeHostname: string; checkedAt: string; certificate: string; note: string };
  }>(null);
  const [seoDraft, setSeoDraft] = useState<Draft>({});

  const items = useMemo(() => (Array.isArray(data?.items) ? data.items.filter((item) => item && typeof item.id === "string") : []), [data]);
  const selectedItem = useMemo(
    () => items.find((item) => item.id === selectedId) ?? items[0] ?? null,
    [items, selectedId],
  );
  const policy = useMemo(() => asRecord(data?.policy), [data]);
  const seoOriginal = useMemo<UnknownRecord>(() => {
    if (!selectedItem) return {};
    const nested = asRecord(selectedItem.seo);
    if (Object.keys(nested).length) return nested;
    const flat: UnknownRecord = {};
    for (const key of ["seoTitle", "seoDescription", "seoKeywords", "canonicalUrl", "ogTitle", "ogDescription", "ogImageUrl", "robots"]) {
      if (selectedItem[key] !== undefined) flat[key] = selectedItem[key];
    }
    if (Object.keys(flat).length) return flat;
    return {
      title: "",
      description: "",
      keywords: "",
      canonicalUrl: "",
      ogTitle: "",
      ogDescription: "",
      ogImageUrl: "",
      robots: "",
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
          search: filters.search,
          status: filters.status,
          type: filters.type,
        });
        const result = await request<DomainCenterResponse>(`${BASE}?${query.toString()}`);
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
  }, [selectedItem?.id, seoOriginal]);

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

  async function submitBulk(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedIds.length) {
      setError("请先勾选要批量处理的域名");
      return;
    }
    const actionLabel = bulkAction === "CHECK_DNS" ? "检测 DNS" : bulkAction === "CHECK_SSL" ? "检测 SSL" : bulkAction === "VERIFY" ? "验证" : bulkAction === "FREEZE" ? "冻结" : bulkAction === "UNFREEZE" ? "解冻" : "解绑";
    if (["FREEZE", "UNBIND"].includes(bulkAction) && !window.confirm(`确认批量${actionLabel} ${selectedIds.length} 个域名吗？`)) return;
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
      `${newSuffixPurpose === "MERCHANT" ? "商家" : "分站"}域名后缀 ${suffix} 已添加，申请时可选择`,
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
      if (result.ok && result.detection?.status === "OK") {
        setMessage(`后缀 ${item.suffix} 泛解析检测通过：${result.detection.detail}（仅检测，未改动任何 DNS）`);
      } else {
        setMessage(null);
        setError(`后缀 ${item.suffix} 泛解析检测未通过（${result.detection?.status ?? "未返回结果"}）：${result.detection?.detail ?? "请按提示配置后重新检测"}`);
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
          <p className="muted">填写自己想要的前缀，例如 abc，系统域名为 abc.llxqy.icu；留空则自动分配。</p>
          <form onSubmit={allocateSystem}>
            <label>
              域名前缀（可选）
              <input value={systemLabel} onChange={(event) => setSystemLabel(event.target.value)} placeholder="例如：abc（生成 abc.llxqy.icu）" autoComplete="off" />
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
                          <span className="status">{statusText(item.status, locale)}</span>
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
                      </dl>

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
                        <button className="domain-danger-button" type="button" disabled={busy !== null} onClick={() => void itemAction(item, "unbind", "解绑", `确认解绑 ${hostname} 吗？解绑后需重新申请和验证。`)}>{tr("domain.unbind")}</button>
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
              <p className="muted">分站后缀默认 llxqy.icu、商家后缀默认 llxqy.online，两池分开管理、互不可选；停用或删除只影响新申请，已分配域名不受影响。每个池至少保留一个启用后缀。</p>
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
              <select value={newSuffixPurpose} onChange={(event) => setNewSuffixPurpose(event.target.value)}>
                <option value="BRANCH">分站后缀（默认 llxqy.icu）</option>
                <option value="MERCHANT">商家后缀（默认 llxqy.online）</option>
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
            <p className="muted">暂无可选后缀，添加后客户才能申请分站域名。</p>
          ) : (
            <ul className="list domain-suffix-list">
              {suffixes.map((item, index) => (
                <li key={item.id ?? item.suffix}>
                  <div>
                    <strong>.{item.suffix}</strong>
                    <small>
                      {item.purpose === "MERCHANT" ? "商家后缀" : "分站后缀"} · {item.isDefault ? "默认后缀 · " : ""}排序 {item.sortOrder} · 已分配域名 {item.domainCount ?? 0} 个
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
                        <button className="button button-secondary" type="button" disabled={busy !== null || index === 0} onClick={() => void moveSuffix(index, -1)}>上移</button>
                        <button className="button button-secondary" type="button" disabled={busy !== null || index === suffixes.length - 1} onClick={() => void moveSuffix(index, 1)}>下移</button>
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
            <div className="domain-suffix-config" aria-label="自动生成的解析配置">
              <h3>自动生成的解析配置（示例域名 {suffixConfig.config.hostname}）</h3>
              <ul className="list">
                {suffixConfig.config.records.map((record) => (
                  <li key={record.host}>
                    <div>
                      <strong>{record.type} {record.host} → {record.value ?? "待总部配置（BLOCKED）"}</strong>
                      <small>{record.purpose}</small>
                    </div>
                  </li>
                ))}
              </ul>
              <pre>{suffixConfig.config.reverseProxy}</pre>
              {suffixConfig.detection ? (
                <p>
                  <strong>泛解析检测：{suffixConfig.detection.status}</strong>
                  <br />{suffixConfig.detection.detail}
                  <br /><small>探测域名 {suffixConfig.detection.probeHostname} · {suffixConfig.detection.checkedAt}</small>
                  <br />{suffixConfig.detection.certificate}
                  <br /><small>{suffixConfig.detection.note}</small>
                </p>
              ) : null}
              <ul>
                {suffixConfig.config.blocked.map((item) => <li key={item}>{item}</li>)}
              </ul>
              <button
                className="button button-secondary"
                type="button"
                onClick={() => void copyText(JSON.stringify(suffixConfig.config, null, 2),)}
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
      .domain-center { display: grid; gap: 16px; color: #171717; font-size: 16px; line-height: 1.55; }
      .domain-center .card, .domain-center .hero-card { background: #fff; border-color: #e3e0d8; color: #171717; }
      .domain-center .muted, .domain-center small { color: #5f5a50; }
      .domain-center label { color: #2b2b2b; font-size: 15px; }
      .domain-center input, .domain-center select, .domain-center textarea {
        background: #fff; border-color: #d8d2c4; color: #171717; font-size: 16px; min-height: 48px;
      }
      .domain-center textarea { line-height: 1.5; }
      .domain-center .button-primary { background: #171717; color: #fff; }
      .domain-center .button-secondary { background: #fff; border-color: #cfc7b4; color: #171717; }
      .domain-hero { display: flex; align-items: flex-start; justify-content: space-between; gap: 20px; margin: 24px 0 0; }
      .domain-hero h1 { margin-bottom: 8px; }
      .domain-hero p { margin-bottom: 0; }
      .domain-hero-side { display: grid; justify-items: end; gap: 10px; flex: 0 0 auto; }
      .domain-section-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 16px; }
      .domain-section-head h2, .domain-section-head p { margin-bottom: 4px; }
      .domain-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(132px, 1fr)); gap: 10px; }
      .domain-stat { display: grid; gap: 2px; padding: 14px; border: 1px solid #e3e0d8; border-radius: 8px; background: #fffdf7; }
      .domain-stat strong { font-size: 26px; line-height: 1.15; }
      .domain-stat span { color: #8a7a52; font-size: 12px; overflow-wrap: anywhere; }
      .domain-stat-alert { border-color: #d8b45a; background: #fff8e6; }
      .domain-dns-warning { border-color: #d8b45a !important; background: #fffaf0 !important; }
      .domain-warning-text { color: #6b5518; font-size: 17px; }
      .domain-record { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)) auto; gap: 12px; align-items: end; padding: 14px; border: 1px solid #e3e0d8; border-radius: 8px; background: #fffdf7; }
      .domain-record small, .domain-record strong { display: block; overflow-wrap: anywhere; }
      .domain-top-grid, .domain-detail-grid { align-items: start; }
      .domain-filter { display: grid; grid-template-columns: minmax(180px, 2fr) minmax(150px, 1fr) minmax(150px, 1fr) auto; gap: 12px; align-items: end; }
      .domain-filter-actions { display: flex; gap: 8px; }
      .domain-bulk { display: flex; flex-wrap: wrap; align-items: end; gap: 10px; margin-top: 16px; padding: 14px; border: 1px solid #e3e0d8; border-radius: 8px; background: #faf9f6; }
      .domain-bulk label { min-width: min(240px, 100%); }
      .domain-empty { padding: 28px 16px; text-align: center; border: 1px dashed #cfc7b4; border-radius: 8px; margin-top: 16px; }
      .domain-suffix-create { display: flex; flex-wrap: wrap; align-items: end; gap: 12px; margin-bottom: 16px; }
      .domain-suffix-create label:first-child { flex: 1 1 260px; }
      .domain-suffix-check { display: flex; align-items: center; gap: 8px; min-height: 48px; }
      .domain-suffix-check input { width: 20px; min-height: 20px; }
      .domain-suffix-list li { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
      .domain-suffix-list li > div:first-child { flex: 1 1 220px; min-width: 0; }
      .domain-suffix-list strong, .domain-suffix-list small { display: block; overflow-wrap: anywhere; }
      .domain-suffix-actions { display: flex; flex-wrap: wrap; gap: 8px; }
      .domain-suffix-config { margin-top: 18px; padding: 16px; border: 1px solid #e3e0d8; border-radius: 8px; background: #fffdf7; }
      .domain-suffix-config pre { overflow-x: auto; padding: 12px; border-radius: 8px; background: #171717; color: #f5f0e6; font-size: 13px; line-height: 1.6; }
      .domain-group { margin-top: 22px; }
      .domain-group > h3 { display: flex; justify-content: space-between; gap: 12px; padding-bottom: 8px; border-bottom: 2px solid #171717; font-size: 18px; }
      .domain-group > h3 span { color: #9a7b2d; font-size: 14px; white-space: nowrap; }
      .domain-list { display: grid; gap: 12px; margin: 0; padding: 0; list-style: none; }
      .domain-item { padding: 16px; border: 1px solid #e3e0d8; border-radius: 8px; background: #fff; }
      .domain-item-selected { border-color: #9a7b2d; box-shadow: inset 3px 0 0 #d8b45a; }
      .domain-item-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; }
      .domain-select { display: flex !important; align-items: flex-start; gap: 10px; min-width: 0; cursor: pointer; }
      .domain-select input { flex: 0 0 auto; margin-top: 3px; }
      .domain-hostname, .domain-detail-host { overflow-wrap: anywhere; word-break: break-word; }
      .domain-hostname { font-size: 19px; font-weight: 800; line-height: 1.35; }
      .domain-badges { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; flex: 0 0 auto; }
      .domain-center .status { background: #fbf7ea; border-color: #e2d5ae; color: #6b5518; }
      .domain-center .domain-primary { background: #171717; border-color: #171717; color: #f3d98b; }
      .domain-meta { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin: 16px 0 0; }
      .domain-meta dt { color: #777064; font-size: 13px; font-weight: 700; }
      .domain-meta dd { margin: 2px 0 0; overflow-wrap: anywhere; }
      .domain-item-error { padding: 10px 12px; border-radius: 6px; background: #fff1f0; color: #8f1d14; overflow-wrap: anywhere; }
      .domain-token { padding: 10px 12px; border-radius: 6px; background: #faf9f6; overflow-wrap: anywhere; }
      .domain-actions button { background: #fff; border-color: #cfc7b4; color: #171717; min-height: 44px; }
      .domain-actions button:hover:not(:disabled) { border-color: #9a7b2d; color: #6b5518; }
      .domain-actions button:disabled { cursor: not-allowed; opacity: .48; }
      .domain-actions .domain-danger-button { border-color: #e5b8b3; color: #a42318; }
      .domain-subcard { padding: 16px; border: 1px solid #e3e0d8; border-radius: 8px; background: #fffdf7; }
      .domain-subcard h3 { margin-top: 0; }
      .domain-seo-form, .domain-records { margin-top: 22px; padding-top: 20px; border-top: 1px solid #e3e0d8; }
      .domain-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
      .domain-form-grid label small { font-weight: 400; overflow-wrap: anywhere; }
      .domain-check { display: flex !important; align-items: center; gap: 10px; min-height: 48px; padding: 10px 12px; border: 1px solid #e3e0d8; border-radius: 8px; background: #fff; }
      .domain-records .list li { background: #fff; }
      @media (max-width: 900px) {
        .domain-filter { grid-template-columns: 1fr 1fr; }
        .domain-meta { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .domain-record { grid-template-columns: 1fr 1fr; }
      }
      @media (max-width: 640px) {
        .domain-center { gap: 12px; font-size: 16px; }
        .domain-hero, .domain-section-head, .domain-item-head { flex-direction: column; }
        .domain-hero-side { justify-items: start; }
        .domain-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .domain-stat { padding: 12px; }
        .domain-stat strong { font-size: 24px; }
        .domain-filter, .domain-form-grid, .domain-record { grid-template-columns: 1fr; }
        .domain-filter-actions .button, .domain-bulk .button, .domain-record .button { flex: 1 1 140px; }
        .domain-bulk label { width: 100%; }
        .domain-badges { justify-content: flex-start; }
        .domain-hostname { font-size: 18px; }
        .domain-meta { grid-template-columns: 1fr 1fr; gap: 10px; }
        .domain-actions button { flex: 1 1 132px; }
        .domain-center input, .domain-center select, .domain-center textarea, .domain-center .button { min-height: 50px; }
      }
      @media (max-width: 380px) {
        .domain-meta { grid-template-columns: 1fr; }
        .domain-stats { grid-template-columns: 1fr 1fr; }
      }
    `}</style>
  );
}
