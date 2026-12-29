"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { formatDateTime, formatMoney, statusLabel } from "../lib/format";
import { readStoredPreferences, t, type SupportedLocale } from "../lib/i18n";
import { AdminDialog, DataTable } from "./ui";

/**
 * 商业中心（总部管理视角）：套餐管理 / 订阅管理 / 分站开通申请查看 / 订阅订单 /
 * 店铺与下级只读统计。客户自助分站开通申请不在管理后台提交，后台只查看与处理。
 *
 * 接口（无总部权限或接口未就绪时各区块独立容错，绝不展示估算数据）：
 *   GET  /v1/commercial/plans
 *   PUT  /v1/commercial/platform/plans/:code            总部编辑套餐
 *   GET  /v1/commercial/platform/applications           分站开通申请查看
 *   GET  /v1/commercial/platform/subscriptions          订阅管理
 *   GET  /v1/commercial/platform/subscription-orders    订阅订单
 *   POST /v1/commercial/platform/subscription-orders/:id/confirm-payment  确认收款
 *   POST /v1/commercial/platform/subscription-orders/:id/refund           登记退款
 *   POST /v1/commercial/platform/tenants/:tenantId/freeze|restore         冻结/恢复店铺
 *   GET  /v1/commercial/my/stores
 *   POST /v1/commercial/subscription-orders             总部代办开通/续费/升级
 *   GET  /v1/commercial/my/stores/:tenantId/subtree-stats
 *   GET  /v1/commercial/platform/overview
 */

export type CommercialCenterRequest = <T>(path: string, init?: RequestInit) => Promise<T>;

type Rec = Record<string, unknown>;
type BillingCycle = "MONTHLY" | "YEARLY";
type OrderAction = "SUBSCRIBE" | "UPGRADE" | "DOWNGRADE" | "RENEW";

interface Plan {
  code: string;
  id: string | null;
  name: string;
  description: string | null;
  monthlyMinor: number | null;
  yearlyMinor: number | null;
  features: string[];
  fromServer: boolean;
}

interface StoreAccess {
  switchable: boolean;
  mode: string;
  reasonCode: string;
  message: string;
  headquartersManageable: boolean;
}

interface MyStore {
  tenantId: string;
  name: string;
  slug: string | null;
  domain: string | null;
  status: string | null;
  role: string | null;
  planName: string | null;
  access: StoreAccess | null;
  raw: Rec;
}

/** 接口未返回套餐时仅作展示的建议价目录（待确认），不可据此下单。 */
const SUGGESTED_PLANS: Plan[] = [
  { code: "basic", id: null, name: "基础版", description: "适合刚起步的单店经营。", monthlyMinor: 2900, yearlyMinor: 29000, features: [], fromServer: false },
  { code: "pro", id: null, name: "专业版", description: "适合成长中的店铺与小团队。", monthlyMinor: 6900, yearlyMinor: 69000, features: [], fromServer: false },
  { code: "enterprise", id: null, name: "企业版", description: "适合多店与规模化经营。", monthlyMinor: 19900, yearlyMinor: 199000, features: [], fromServer: false },
];

const statusText = (value: unknown, locale: SupportedLocale = readStoredPreferences().locale) => {
  const text = typeof value === "string" ? value : "";
  if (!text) return t(locale, "status.unknown");
  const label = statusLabel(text, locale);
  // 词典未收录的状态保留原码，避免把真实状态吞成“其他状态”。
  return label === t(locale, "status.other") ? text : label;
};

function asRecord(value: unknown): Rec {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {};
}
function asList(value: unknown, keys: string[]): Rec[] {
  if (Array.isArray(value)) return value.map(asRecord);
  const record = asRecord(value);
  for (const key of keys) {
    if (Array.isArray(record[key])) return (record[key] as unknown[]).map(asRecord);
  }
  if (record.data !== undefined) return asList(record.data, keys);
  return [];
}
function pick(record: Rec, keys: string[]): unknown {
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null && record[key] !== "") return record[key];
  }
  return undefined;
}
function pickString(record: Rec, keys: string[]): string | null {
  const value = pick(record, keys);
  return typeof value === "string" && value ? value : typeof value === "number" ? String(value) : null;
}
function pickNumber(record: Rec, keys: string[]): number | null {
  const value = pick(record, keys);
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
/** 金额字段：*Minor 按分；无 Minor 后缀的价格字段按元换算为分。 */
function pickMinor(record: Rec, minorKeys: string[], yuanKeys: string[]): number | null {
  const minor = pickNumber(record, minorKeys);
  if (minor !== null) return minor;
  const yuan = pickNumber(record, yuanKeys);
  return yuan === null ? null : Math.round(yuan * 100);
}
const moneyText = (minor: number | null) => (minor === null ? "—" : formatMoney(minor));
const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

function normalizePlan(raw: Rec): Plan | null {
  const code = pickString(raw, ["code", "planCode", "key", "id"]);
  const name = pickString(raw, ["name", "title", "label"]);
  if (!code && !name) return null;
  const featuresRaw = pick(raw, ["features", "benefits", "highlights"]);
  return {
    code: code ?? name ?? "",
    id: pickString(raw, ["id"]),
    name: name ?? code ?? "未命名套餐",
    description: pickString(raw, ["description", "summary", "remark"]),
    monthlyMinor: pickMinor(raw, ["monthlyPriceMinor", "priceMonthlyMinor", "monthlyMinor", "monthPriceMinor"], ["monthlyPrice", "priceMonthly", "monthPrice"]),
    yearlyMinor: pickMinor(raw, ["yearlyPriceMinor", "priceYearlyMinor", "yearlyMinor", "annualPriceMinor", "yearPriceMinor"], ["yearlyPrice", "priceYearly", "annualPrice", "yearPrice"]),
    features: Array.isArray(featuresRaw) ? featuresRaw.filter((item): item is string => typeof item === "string") : [],
    fromServer: true,
  };
}

function normalizeStore(raw: Rec): MyStore | null {
  const tenant = asRecord(raw.tenant);
  const tenantId = pickString(raw, ["tenantId", "id"]) ?? pickString(tenant, ["id"]);
  if (!tenantId) return null;
  const slug = pickString(raw, ["slug", "subdomain", "tenantSlug"]) ?? pickString(tenant, ["slug", "subdomain"]);
  const subscription = asRecord(raw.subscription);
  return {
    tenantId,
    name: pickString(raw, ["name", "storeName", "tenantName"]) ?? pickString(tenant, ["name"]) ?? slug ?? tenantId,
    slug,
    domain: pickString(raw, ["domain", "hostname", "url"]) ?? (slug ? `${slug}.example.com` : null),
    status: pickString(raw, ["status", "tenantStatus"]) ?? pickString(tenant, ["status"]),
    role: pickString(raw, ["role", "memberRole"]),
    planName: pickString(raw, ["planName"]) ?? pickString(asRecord(raw.plan), ["name"]) ?? pickString(subscription, ["planName", "planCode"]),
    access: (() => {
      const access = asRecord(raw.access);
      return typeof access.switchable === "boolean"
        ? {
            switchable: access.switchable,
            mode: pickString(access, ["mode"]) ?? "",
            reasonCode: pickString(access, ["reasonCode"]) ?? "",
            message: pickString(access, ["message"]) ?? "",
            headquartersManageable: access.headquartersManageable === true,
          }
        : null;
    })(),
    raw,
  };
}

export function CommercialCenter({
  request,
  currentTenantSlug,
  currentTenantName,
  feature,
  locale = readStoredPreferences().locale,
}: {
  request: CommercialCenterRequest;
  currentTenantSlug: string;
  currentTenantName: string;
  // 独立功能页：applications / subscriptions / descendants；不传为商业中心总览。
  feature?: string;
  locale?: SupportedLocale;
}) {
  const tr = (key: string, vars?: Record<string, string | number>) => t(locale, key, vars);
  // 菜单精简：商业中心只有一个入口，根页同时显示开通申请、套餐订阅与下级统计。
  const showFeature = (...names: string[]) => !feature || names.includes(feature);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [plansError, setPlansError] = useState<string | null>(null);
  const [stores, setStores] = useState<MyStore[]>([]);
  const [storesError, setStoresError] = useState<string | null>(null);
  const [selectedTenantId, setSelectedTenantId] = useState<string>("");
  const [subscription, setSubscription] = useState<Rec | null>(null);
  const [subscriptionError, setSubscriptionError] = useState<string | null>(null);
  const [descendants, setDescendants] = useState<Rec[]>([]);
  const [descendantsSummary, setDescendantsSummary] = useState<Rec>({});
  const [descendantsError, setDescendantsError] = useState<string | null>(null);
  const [overview, setOverview] = useState<Rec | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [orderingCode, setOrderingCode] = useState<string | null>(null);
  const [lastOrder, setLastOrder] = useState<Rec | null>(null);
  // 总部查看：分站开通申请 / 全部订阅 / 订阅订单
  const [applications, setApplications] = useState<Rec[]>([]);
  const [applicationsError, setApplicationsError] = useState<string | null>(null);
  const [allSubscriptions, setAllSubscriptions] = useState<Rec[]>([]);
  const [allSubscriptionsError, setAllSubscriptionsError] = useState<string | null>(null);
  const [subscriptionOrders, setSubscriptionOrders] = useState<Rec[]>([]);
  const [subscriptionOrdersError, setSubscriptionOrdersError] = useState<string | null>(null);
  const [applicationFilter, setApplicationFilter] = useState("");
  const [applicationQuery, setApplicationQuery] = useState("");
  const [dialog, setDialog] = useState<
    | { kind: "confirm"; order: Rec }
    | { kind: "refund"; order: Rec }
    | { kind: "plan"; plan: Plan }
    | null
  >(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  // 套餐中心计费周期
  const [planCycle, setPlanCycle] = useState<BillingCycle>("MONTHLY");

  const displayPlans = plans.length ? plans : SUGGESTED_PLANS;
  const plansFromServer = plans.length > 0;
  const selectedStore = stores.find((store) => store.tenantId === selectedTenantId) ?? null;

  const loadBase = useCallback(async () => {
    setLoading(true);
    const [plansResult, storesResult, overviewResult, applicationsResult, subscriptionsResult, ordersResult] = await Promise.allSettled([
      request<unknown>("/v1/commercial/plans"),
      request<unknown>("/v1/commercial/my/stores"),
      request<unknown>("/v1/commercial/platform/overview"),
      request<unknown>("/v1/commercial/platform/applications"),
      request<unknown>("/v1/commercial/platform/subscriptions"),
      request<unknown>("/v1/commercial/platform/subscription-orders"),
    ]);
    if (plansResult.status === "fulfilled") {
      const parsed = asList(plansResult.value, ["plans", "items"]).map(normalizePlan).filter((plan): plan is Plan => plan !== null);
      setPlans(parsed);
      setPlansError(parsed.length ? null : "套餐接口暂未返回套餐，以下为建议价（待确认），暂不可下单。");
    } else {
      setPlans([]);
      setPlansError(`套餐接口暂不可用（${errorText(plansResult.reason, "请求失败")}），以下为建议价（待确认），暂不可下单。`);
    }
    if (storesResult.status === "fulfilled") {
      const parsed = asList(storesResult.value, ["stores", "items", "tenants"]).map(normalizeStore).filter((store): store is MyStore => store !== null);
      setStores(parsed);
      setStoresError(null);
      setSelectedTenantId((current) => {
        if (current && parsed.some((store) => store.tenantId === current)) return current;
        return (parsed.find((store) => store.slug === currentTenantSlug) ?? parsed[0])?.tenantId ?? "";
      });
    } else {
      setStores([]);
      setStoresError(`店铺列表接口暂不可用（${errorText(storesResult.reason, "请求失败")}）。`);
    }
    if (overviewResult.status === "fulfilled") {
      setOverview(asRecord(overviewResult.value));
      setOverviewError(null);
    } else {
      setOverview(null);
      setOverviewError(`总部商业数据暂不可用（${errorText(overviewResult.reason, "请求失败")}）；无总部权限或接口未就绪时不展示估算数据。`);
    }
    if (applicationsResult.status === "fulfilled") {
      setApplications(asList(applicationsResult.value, ["applications", "items"]));
      setApplicationsError(null);
    } else {
      setApplications([]);
      setApplicationsError(`分站开通申请暂不可用（${errorText(applicationsResult.reason, "请求失败")}）；无总部权限时不展示申请数据。`);
    }
    if (subscriptionsResult.status === "fulfilled") {
      setAllSubscriptions(asList(subscriptionsResult.value, ["subscriptions", "items"]));
      setAllSubscriptionsError(null);
    } else {
      setAllSubscriptions([]);
      setAllSubscriptionsError(`订阅列表暂不可用（${errorText(subscriptionsResult.reason, "请求失败")}）；无总部权限时不展示订阅数据。`);
    }
    if (ordersResult.status === "fulfilled") {
      setSubscriptionOrders(asList(ordersResult.value, ["orders", "items"]));
      setSubscriptionOrdersError(null);
    } else {
      setSubscriptionOrders([]);
      setSubscriptionOrdersError(`订阅订单暂不可用（${errorText(ordersResult.reason, "请求失败")}）；无总部权限时不展示订单数据。`);
    }
    setLoading(false);
  }, [request, currentTenantSlug]);

  const loadDetail = useCallback(async (tenantId: string) => {
    if (!tenantId) {
      setSubscription(null);
      setDescendants([]);
      setDescendantsSummary({});
      return;
    }
    setDetailLoading(true);
    const [subscriptionResult, descendantsResult] = await Promise.allSettled([
      request<unknown>("/v1/commercial/my/stores"),
      request<unknown>(`/v1/commercial/my/stores/${encodeURIComponent(tenantId)}/subtree-stats`),
    ]);
    if (subscriptionResult.status === "fulfilled") {
      const record = asRecord(subscriptionResult.value);
      const mine=asList(subscriptionResult.value,["stores","items"]).map(asRecord).find(x=>pickString(x,["tenantId","id"])===tenantId); const nested = asRecord(mine?.subscription ?? record.subscription ?? record.data);
      setSubscription(Object.keys(nested).length ? nested : record);
      setSubscriptionError(null);
    } else {
      setSubscription(null);
      setSubscriptionError(`订阅接口暂不可用（${errorText(subscriptionResult.reason, "请求失败")}）。`);
    }
    if (descendantsResult.status === "fulfilled") {
      setDescendants(asList(descendantsResult.value, ["descendants", "items", "stores", "children"]));
      const record = asRecord(descendantsResult.value);
      setDescendantsSummary(asRecord(record.summary ?? record.stats));
      setDescendantsError(null);
    } else {
      setDescendants([]);
      setDescendantsSummary({});
      setDescendantsError(`下级店铺接口暂不可用（${errorText(descendantsResult.reason, "请求失败")}）。`);
    }
    setDetailLoading(false);
  }, [request]);

  useEffect(() => { void loadBase(); }, [loadBase]);
  useEffect(() => { void loadDetail(selectedTenantId); }, [loadDetail, selectedTenantId]);

  const currentPlanCode = subscription
    ? pickString(subscription, ["planCode", "code"]) ?? pickString(asRecord(subscription.plan), ["code", "planCode", "id"])
    : null;
  const planRank = useMemo(() => {
    const sorted = [...displayPlans].sort((a, b) => (a.monthlyMinor ?? a.yearlyMinor ?? 0) - (b.monthlyMinor ?? b.yearlyMinor ?? 0));
    return new Map(sorted.map((plan, index) => [plan.code, index]));
  }, [displayPlans]);

  function actionFor(plan: Plan): { action: OrderAction; label: string } {
    if (!currentPlanCode) return { action: "SUBSCRIBE", label: "开通此套餐" };
    if (plan.code === currentPlanCode) return { action: "RENEW", label: "续费" };
    return (planRank.get(plan.code) ?? 0) > (planRank.get(currentPlanCode) ?? 0)
      ? { action: "UPGRADE", label: "升级到此套餐" }
      : { action: "DOWNGRADE", label: "降级到此套餐" };
  }

  async function runHeadquartersAction(action: () => Promise<unknown>, success: string) {
    if (dialogBusy) return;
    setDialogBusy(true);
    setMessage(null);
    setActionError(null);
    try {
      await action();
      setMessage(success);
      setDialog(null);
      await loadBase();
      await loadDetail(selectedTenantId);
    } catch (error) {
      setActionError(errorText(error, "操作失败"));
    } finally {
      setDialogBusy(false);
    }
  }

  function submitConfirmPayment(event: FormEvent<HTMLFormElement>, order: Rec) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const orderId = pickString(order, ["id"]);
    if (!orderId) return;
    void runHeadquartersAction(
      () => request(`/v1/commercial/platform/subscription-orders/${encodeURIComponent(orderId)}/confirm-payment`, {
        method: "POST",
        body: JSON.stringify({
          provider: String(form.get("provider") ?? "").trim() || undefined,
          providerTradeId: String(form.get("providerTradeId") ?? "").trim() || undefined,
          note: String(form.get("note") ?? "").trim() || undefined,
        }),
      }),
      "已确认收款，店铺开通或订阅生效以服务端处理结果为准。",
    );
  }

  function submitRefund(event: FormEvent<HTMLFormElement>, order: Rec) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const orderId = pickString(order, ["id"]);
    const refundMinor = Math.round(Number(form.get("refundYuan")) * 100);
    if (!orderId || !Number.isFinite(refundMinor) || refundMinor <= 0) {
      setActionError("退款金额必须大于 0。");
      return;
    }
    void runHeadquartersAction(
      () => request(`/v1/commercial/platform/subscription-orders/${encodeURIComponent(orderId)}/refund`, {
        method: "POST",
        body: JSON.stringify({ refundMinor, reason: String(form.get("reason") ?? "").trim() || undefined }),
      }),
      "退款已登记（人工登记，未调用支付渠道；实际到账以原收款渠道为准）。",
    );
  }

  function submitPlanEdit(event: FormEvent<HTMLFormElement>, plan: Plan) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void runHeadquartersAction(
      () => request(`/v1/commercial/platform/plans/${encodeURIComponent(plan.code.toLowerCase())}`, {
        method: "PUT",
        body: JSON.stringify({
          name: String(form.get("name") ?? "").trim() || undefined,
          description: String(form.get("description") ?? "").trim() || null,
          monthlyPriceMinor: Math.round(Number(form.get("monthlyYuan")) * 100),
          yearlyPriceMinor: Math.round(Number(form.get("yearlyYuan")) * 100),
          priceStatus: String(form.get("priceStatus") ?? "PENDING_CONFIRMATION"),
          active: form.get("active") === "on",
        }),
      }),
      `套餐「${plan.name}」已保存。`,
    );
  }

  function toggleTenantFrozen(subscriptionRow: Rec, freeze: boolean) {
    const tenant = asRecord(subscriptionRow.tenant);
    const tenantId = pickString(subscriptionRow, ["tenantId"]) ?? pickString(tenant, ["id"]);
    const tenantName = pickString(tenant, ["name"]) ?? tenantId ?? "";
    if (!tenantId) return;
    if (!window.confirm(freeze ? `冻结店铺「${tenantName}」？冻结后该店将暂停经营。` : `恢复店铺「${tenantName}」？`)) return;
    void runHeadquartersAction(
      () => request(`/v1/commercial/platform/tenants/${encodeURIComponent(tenantId)}/${freeze ? "freeze" : "restore"}`, {
        method: "POST",
        body: JSON.stringify(freeze ? {} : { force: false }),
      }),
      freeze ? `店铺「${tenantName}」已冻结。` : `店铺「${tenantName}」已恢复。`,
    );
  }

  async function placeOrder(plan: Plan) {
    if (orderingCode || !plan.fromServer) return;
    if (!selectedTenantId) {
      setActionError("请先在“店铺与订阅查看”中选择要代办开通/变更套餐的店铺。");
      return;
    }
    const { action, label } = actionFor(plan);
    const price = planCycle === "MONTHLY" ? plan.monthlyMinor : plan.yearlyMinor;
    if (!window.confirm(`总部代办：为店铺「${selectedStore?.name ?? selectedTenantId}」${label}「${plan.name}」（${planCycle === "MONTHLY" ? "月付" : "年付"}${price !== null ? ` ${moneyText(price)}` : ""}）？将创建商业订单，支付与生效以服务端为准。`)) return;
    setMessage(null);
    setActionError(null);
    setOrderingCode(plan.code);
    try {
      const result = asRecord(await request<unknown>(action === "DOWNGRADE" ? `/v1/commercial/my/stores/${encodeURIComponent(selectedTenantId)}/downgrade` : "/v1/commercial/subscription-orders", {
        method: "POST",
        body: JSON.stringify({
          tenantId: selectedTenantId,
          planCode: plan.code,
          billingCycle: planCycle,
          type: action === "SUBSCRIBE" ? "RENEW" : action,
        }),
      }));
      const nested = asRecord(result.order ?? result.data);
      setLastOrder(Object.keys(nested).length ? nested : result);
      setMessage("商业订单已创建，请按订单状态完成支付；套餐生效以服务端确认结果为准。");
      await loadDetail(selectedTenantId);
    } catch (error) {
      setActionError(errorText(error, "创建商业订单失败"));
    } finally {
      setOrderingCode(null);
    }
  }

  // 待开通/已停用/总部只读店铺不可切换：优先用服务端 access 判定，
  // 旧接口未返回 access 时按状态本地兜底，绝不先写本机标识再刷新。
  function storeSwitchBlock(store: MyStore): { label: string; hint: string } | null {
    if (store.access && !store.access.switchable) {
      const label = store.status === "PENDING"
        ? tr("commercial.pendingCannotSwitch")
        : store.status === "SUSPENDED"
          ? tr("commercial.suspendedCannotSwitch")
          : tr("commercial.readOnlyCannotSwitch");
      return { label, hint: store.access.message || (store.status === "PENDING" ? tr("commercial.pendingStoreHint") : tr("commercial.suspendedStoreHint")) };
    }
    if (!store.access && store.status === "PENDING") {
      return { label: tr("commercial.pendingCannotSwitch"), hint: tr("commercial.pendingStoreHint") };
    }
    if (!store.access && store.status === "SUSPENDED") {
      return { label: tr("commercial.suspendedCannotSwitch"), hint: tr("commercial.suspendedStoreHint") };
    }
    return null;
  }

  async function switchStore(store: MyStore) {
    if (!store.slug || store.slug === currentTenantSlug) return;
    const block = storeSwitchBlock(store);
    if (block) {
      setActionError(block.hint);
      return;
    }
    // 切换前必须经服务端校验（成员关系 + 店铺状态），校验不过不切换，
    // 防止改本机标识越权进入他店或待开通店铺。
    try {
      const check = asRecord(await request<unknown>(`/v1/admin/store-switch-check?slug=${encodeURIComponent(store.slug)}`));
      const access = asRecord(check.access);
      if (access.switchable !== true) {
        setActionError(pickString(access, ["message"]) ?? tr("commercial.pendingStoreHint"));
        return;
      }
    } catch (error) {
      setActionError(tr("commercial.switchCheckFailed", { message: errorText(error, "请求失败") }));
      return;
    }
    if (!window.confirm(`切换到店铺「${store.name}」（${store.slug}）？后续后台操作将只作用于该店铺。`)) return;
    localStorage.setItem("llx-admin-tenant", store.slug);
    window.location.reload();
  }

  const overviewStats = useMemo(() => {
    if (!overview) return [];
    const source = { ...asRecord(overview.summary ?? overview.stats), ...overview };
    const rows: Array<{ label: string; value: string }> = [];
    const netRevenue = pickMinor(source, ["netRevenueMinor"], []);
    if (netRevenue !== null) rows.push({ label: "订阅净收入", value: moneyText(netRevenue) });
    const grossRevenue = pickMinor(source, ["grossRevenueMinor", "totalRevenueMinor", "revenueMinor"], ["totalRevenue", "revenue"]);
    if (grossRevenue !== null) rows.push({ label: "订阅总收入", value: moneyText(grossRevenue) });
    const refund = pickMinor(source, ["refundMinor"], []);
    if (refund !== null) rows.push({ label: "已登记退款", value: moneyText(refund) });
    const paidOrders = pickNumber(source, ["paidOrderCount"]);
    if (paidOrders !== null) rows.push({ label: "已付款订阅订单", value: String(paidOrders) });
    const pendingApplications = pickNumber(source, ["pendingApplications", "pendingApplicationCount"]);
    if (pendingApplications !== null) rows.push({ label: "待付款分站开通申请", value: String(pendingApplications) });
    const countByStatus = (value: unknown, status: string) =>
      asList(value, []).find((row) => pickString(row, ["status"]) === status);
    const activeTenants = countByStatus(overview.tenantsByStatus, "ACTIVE");
    const activeTenantCount = activeTenants ? pickNumber(asRecord(activeTenants._count), ["_all"]) : null;
    if (activeTenantCount !== null) rows.push({ label: "正常分站", value: String(activeTenantCount) });
    const suspendedTenants = countByStatus(overview.tenantsByStatus, "SUSPENDED");
    const suspendedTenantCount = suspendedTenants ? pickNumber(asRecord(suspendedTenants._count), ["_all"]) : null;
    if (suspendedTenantCount !== null) rows.push({ label: "暂停 / 冻结分站", value: String(suspendedTenantCount) });
    const activeSubs = countByStatus(overview.subscriptionsByStatus, "ACTIVE");
    const activeSubCount = activeSubs ? pickNumber(asRecord(activeSubs._count), ["_all"]) : null;
    if (activeSubCount !== null) rows.push({ label: "有效订阅", value: String(activeSubCount) });
    const graceSubs = countByStatus(overview.subscriptionsByStatus, "GRACE");
    const graceSubCount = graceSubs ? pickNumber(asRecord(graceSubs._count), ["_all"]) : null;
    if (graceSubCount !== null) rows.push({ label: "宽限期订阅", value: String(graceSubCount) });
    return rows;
  }, [overview]);
  const visibleApplications = useMemo(() => {
    const query = applicationQuery.trim().toLowerCase();
    return applications.filter((application) => {
      if (applicationFilter && pickString(application, ["status"]) !== applicationFilter) return false;
      if (!query) return true;
      const haystack = [
        pickString(application, ["storeName", "name"]),
        pickString(application, ["hostname", "prefix"]),
        pickString(application, ["planCode"]),
      ].filter(Boolean).join(" ").toLowerCase();
      return haystack.includes(query);
    });
  }, [applications, applicationFilter, applicationQuery]);
  const overviewRelations = overview ? asList(overview, ["relations", "relationships", "recentRelations"]) : [];

  const descendantTotals = useMemo(() => {
    const count = pickNumber(descendantsSummary, ["total", "count", "descendantCount"]) ?? descendants.length;
    const orders = pickNumber(descendantsSummary, ["orderCount", "orders", "paidOrderCount"])
      ?? (descendants.some((item) => pickNumber(item, ["orderCount", "orders", "paidOrderCount"]) !== null)
        ? descendants.reduce((sum, item) => sum + (pickNumber(item, ["orderCount", "orders", "paidOrderCount"]) ?? 0), 0)
        : null);
    const revenue = pickMinor(descendantsSummary, ["revenueMinor", "totalRevenueMinor"], ["revenue"])
      ?? (descendants.some((item) => pickMinor(item, ["revenueMinor", "totalRevenueMinor"], ["revenue"]) !== null)
        ? descendants.reduce((sum, item) => sum + (pickMinor(item, ["revenueMinor", "totalRevenueMinor"], ["revenue"]) ?? 0), 0)
        : null);
    return { count, orders, revenue };
  }, [descendants, descendantsSummary]);

  const subscriptionPlanName = subscription
    ? pickString(subscription, ["planName"]) ?? pickString(asRecord(subscription.plan), ["name"]) ?? currentPlanCode
    : null;
  const subscriptionEndsAt = subscription
    ? pickString(subscription, ["currentPeriodEnd", "expiresAt", "endsAt", "endAt", "renewAt"])
    : null;
  const lastOrderPayUrl = lastOrder ? pickString(lastOrder, ["payUrl", "paymentUrl", "checkoutUrl"]) : null;

  return (
    <div className="commercial-center">
      <section className="hero-card">
        <p className="eyebrow">HEADQUARTERS · COMMERCIAL</p>
        <h1>{tr("commercial.title")}</h1>
        <p className="muted">{tr("commercial.subtitle", { store: currentTenantName, slug: currentTenantSlug })}</p>
        <div className="inline-actions">
          <button type="button" onClick={() => { void loadBase(); void loadDetail(selectedTenantId); }}>{tr("commercial.refresh")}</button>
        </div>
      </section>

      {message ? <div className="alert alert-success">{message}</div> : null}
      {actionError ? <div className="alert alert-error">{actionError}</div> : null}
      {loading ? <p className="muted">{tr("commercial.loading")}</p> : null}

      {!feature && overviewStats.length ? (
        <div className="kpi-grid commercial-kpis">
          {overviewStats.slice(0, 8).map((stat) => (
            <section key={stat.label} className="kpi-card">
              <div><small>{stat.label}</small><strong>{stat.value}</strong></div>
            </section>
          ))}
        </div>
      ) : null}

      {showFeature("applications") ? (<>
      <section className="card" id="applications">
        <div className="panel-head">
          <h2>{tr("commercial.applications")}</h2>
          <small>共 {applications.length} 条{applicationFilter || applicationQuery ? ` · 筛选后 ${visibleApplications.length} 条` : ""}</small>
        </div>
        <p className="muted">{tr("commercial.applicationsHint")}</p>
        <div className="filter-bar">
          <label>状态
            <select value={applicationFilter} onChange={(event) => setApplicationFilter(event.target.value)}>
              <option value="">{tr("commercial.allStatus")}</option>
              <option value="PENDING_PAYMENT">待支付</option>
              <option value="APPROVED">已开通</option>
              <option value="REJECTED">已拒绝</option>
              <option value="EXPIRED">已过期</option>
              <option value="CANCELLED">已取消</option>
            </select>
          </label>
          <label>搜索店名 / 域名 / 套餐
            <input value={applicationQuery} onChange={(event) => setApplicationQuery(event.target.value)} placeholder="如：示例 / linxi.example.com" />
          </label>
        </div>
        {applicationsError ? <p className="muted">{applicationsError}</p> : null}
        {visibleApplications.length ? (
          <DataTable label="分站开通申请列表">
            <thead><tr><th>{tr("commercial.store")}</th><th>{tr("commercial.domain")}</th><th>{tr("commercial.planCycle")}</th><th>{tr("common.status")}</th><th>{tr("commercial.appliedAt")}</th><th>{tr("commercial.latestOrder")}</th><th>{tr("commercial.actions")}</th></tr></thead>
            <tbody>
              {visibleApplications.slice(0, 100).map((application, index) => {
                const latestOrder = asRecord(application.latestOrder);
                const latestStatus = pickString(latestOrder, ["status"]);
                return (
                  <tr key={pickString(application, ["id"]) ?? index}>
                    <td><strong>{pickString(application, ["storeName", "name"]) ?? "未命名店铺"}</strong>{pickString(application, ["intro"]) ? <small>{pickString(application, ["intro"])}</small> : null}</td>
                    <td>{pickString(application, ["hostname"]) ?? pickString(application, ["prefix"]) ?? "—"}</td>
                    <td>{pickString(application, ["planCode"]) ?? "—"} · {pickString(application, ["billingCycle"]) === "YEARLY" ? tr("commercial.yearly") : tr("commercial.monthly")}</td>
                    <td><span className="status">{statusText(pickString(application, ["status"]), locale)}</span></td>
                    <td>{pickString(application, ["createdAt"]) ? formatDateTime(pickString(application, ["createdAt"]) as string) : "—"}</td>
                    <td>{pickString(latestOrder, ["orderNo"]) ? <>{pickString(latestOrder, ["orderNo"])}<small>{statusText(latestStatus, locale)} · {moneyText(pickMinor(latestOrder, ["amountMinor"], []))}</small></> : "—"}</td>
                    <td>
                      {latestStatus === "PENDING" ? (
                        <button type="button" className="button button-primary button-small" onClick={() => setDialog({ kind: "confirm", order: latestOrder })}>{tr("commercial.confirmPayment")}</button>
                      ) : <span className="muted">—</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </DataTable>
        ) : !applicationsError && !loading ? <p className="muted">暂无符合条件的分站开通申请。</p> : null}
      </section>

      </>) : null}
      {!feature ? (<>
      <div className="grid">
        <section className="card span-full">
          <h2>{tr("commercial.storesSubscriptions")}</h2>
          <p className="muted">{tr("commercial.storesHint")}</p>
          {storesError ? <p className="muted">{storesError}</p> : null}
          {stores.length ? (
            <ul className="list commercial-store-list">
              {stores.map((store) => {
                const block = storeSwitchBlock(store);
                return (
                <li key={store.tenantId} className={store.tenantId === selectedTenantId ? "commercial-selected" : ""}>
                  <div>
                    <strong>{store.name}{store.slug === currentTenantSlug ? "（当前后台店铺）" : ""}</strong>
                    <small>{store.domain ?? store.slug ?? store.tenantId}{store.role ? ` · ${store.role}` : ""}{store.planName ? ` · ${store.planName}` : ""}</small>
                    <span className="status">{statusText(store.status, locale)}</span>
                    {block ? <small>{block.hint}</small> : null}
                  </div>
                  <div className="inline-actions">
                    <button type="button" onClick={() => setSelectedTenantId(store.tenantId)} disabled={store.tenantId === selectedTenantId}>
                      {store.tenantId === selectedTenantId ? tr("commercial.viewing") : tr("commercial.viewSubscription")}
                    </button>
                    <button type="button" onClick={() => void switchStore(store)} disabled={!store.slug || store.slug === currentTenantSlug || Boolean(block)} title={block?.hint}>
                      {store.slug === currentTenantSlug ? tr("commercial.alreadyInStore") : block ? block.label : tr("commercial.switchToStore")}
                    </button>
                  </div>
                </li>
                );
              })}
            </ul>
          ) : !storesError && !loading ? (
            <p className="muted">暂无分站数据。客户分站开通申请确认收款开通后，分站会显示在这里。</p>
          ) : null}

          <h3>当前查看店铺的订阅{selectedStore ? `：${selectedStore.name}` : ""}</h3>
          {detailLoading ? <p className="muted">正在加载订阅…</p> : null}
          {subscriptionError ? <p className="muted">{subscriptionError}</p> : null}
          {subscription && (subscriptionPlanName || pickString(subscription, ["status"])) ? (
            <dl className="finance-rows">
              <div><dt>{tr("commercial.currentPlan")}</dt><dd>{subscriptionPlanName ?? "—"}</dd></div>
              <div><dt>{tr("commercial.subscriptionStatus")}</dt><dd>{statusText(pickString(subscription, ["status"]), locale)}</dd></div>
              <div><dt>{tr("commercial.billingCycle")}</dt><dd>{pickString(subscription, ["billingCycle", "cycle"]) === "YEARLY" ? tr("commercial.yearly") : pickString(subscription, ["billingCycle", "cycle"]) === "MONTHLY" ? tr("commercial.monthly") : "—"}</dd></div>
              <div><dt>{tr("commercial.expiresAt")}</dt><dd>{subscriptionEndsAt ? formatDateTime(subscriptionEndsAt) : "—"}</dd></div>
              {typeof subscription.autoRenew === "boolean" ? (
                <div><dt>{tr("commercial.autoRenew")}</dt><dd>{subscription.autoRenew ? "已开启" : "未开启"}</dd></div>
              ) : null}
            </dl>
          ) : !subscriptionError && !detailLoading ? (
            <p className="muted">{selectedTenantId ? "该店铺暂无订阅信息，可在下方套餐管理中总部代办开通。" : "暂无可查看的店铺。"}</p>
          ) : null}
        </section>
      </div>

      </>) : null}
      {showFeature("subscriptions") ? (<>
      <section className="card commercial-plans-card">
        <div className="panel-head">
          <h2>{tr("commercial.plans")}</h2>
          <div className="inline-actions commercial-cycle-toggle" role="group" aria-label={tr("commercial.billingCycle")}>
            <button type="button" className={planCycle === "MONTHLY" ? "commercial-cycle-active" : ""} onClick={() => setPlanCycle("MONTHLY")}>{tr("commercial.monthly")}</button>
            <button type="button" className={planCycle === "YEARLY" ? "commercial-cycle-active" : ""} onClick={() => setPlanCycle("YEARLY")}>{tr("commercial.yearly")}</button>
          </div>
        </div>
        <p className="muted">
          {plansFromServer
            ? "套餐与价格来自服务端接口；总部可编辑套餐，也可为所选店铺代办开通、升级、降级与续费，均创建订阅订单，支付与生效以服务端确认结果为准。"
            : "以下为建议价（待确认）：基础 ¥29/月·¥290/年，专业 ¥69/月·¥690/年，企业 ¥199/月·¥1990/年。套餐接口返回真实套餐后才可编辑或代办下单。"}
          {selectedStore ? ` 操作对象：${selectedStore.name}。` : " 请先选择店铺。"}
        </p>
        {plansError ? <p className="muted">{plansError}</p> : null}
        <div className="commercial-plan-grid">
          {displayPlans.map((plan) => {
            const { label } = actionFor(plan);
            const price = planCycle === "MONTHLY" ? plan.monthlyMinor : plan.yearlyMinor;
            const isCurrent = Boolean(currentPlanCode && plan.code === currentPlanCode);
            return (
              <article key={plan.code} className={`commercial-plan${isCurrent ? " commercial-plan-current" : ""}`}>
                <div className="commercial-plan-head">
                  <h3>{plan.name}</h3>
                  {isCurrent ? <span className="status">当前套餐</span> : null}
                  {!plan.fromServer ? <span className="status">建议价待确认</span> : null}
                </div>
                <p className="commercial-price">
                  <strong>{moneyText(price)}</strong>
                  <span> / {planCycle === "MONTHLY" ? "月" : "年"}</span>
                </p>
                <p className="muted">
                  月付 {moneyText(plan.monthlyMinor)} · 年付 {moneyText(plan.yearlyMinor)}
                </p>
                {plan.description ? <p className="muted">{plan.description}</p> : null}
                {plan.features.length ? (
                  <ul className="commercial-features">
                    {plan.features.map((feature) => <li key={feature}>{feature}</li>)}
                  </ul>
                ) : null}
                <div className="commercial-plan-actions">
                  <button
                    type="button"
                    className={`button ${isCurrent ? "button-secondary" : "button-primary"}`}
                    disabled={!plan.fromServer || !selectedTenantId || orderingCode !== null}
                    title={!plan.fromServer ? "套餐接口未返回真实套餐，暂不可下单" : !selectedTenantId ? "请先选择店铺" : `总部代办：${label}`}
                    onClick={() => void placeOrder(plan)}
                  >
                    {orderingCode === plan.code ? "正在创建订单…" : `总部代办：${label}`}
                  </button>
                  <button
                    type="button"
                    className="button button-secondary"
                    disabled={!plan.fromServer}
                    title={plan.fromServer ? "编辑套餐名称、价格与状态" : "套餐接口未返回真实套餐，暂不可编辑"}
                    onClick={() => setDialog({ kind: "plan", plan })}
                  >
                    编辑套餐
                  </button>
                </div>
              </article>
            );
          })}
        </div>
        {lastOrder ? (
          <div className="alert alert-success commercial-order-result">
            <strong>最近创建的订阅订单（总部代办）</strong>
            <p>
              订单号：{pickString(lastOrder, ["orderNo", "id"]) ?? "—"} · 状态：{statusText(pickString(lastOrder, ["status"]), locale)}
              {pickMinor(lastOrder, ["amountMinor", "totalMinor", "priceMinor"], ["amount", "total"]) !== null
                ? ` · 金额：${moneyText(pickMinor(lastOrder, ["amountMinor", "totalMinor", "priceMinor"], ["amount", "total"]))}`
                : ""}
            </p>
            {lastOrderPayUrl ? <p><a href={lastOrderPayUrl} target="_blank" rel="noreferrer">前往支付</a></p> : <p className="muted">接口未返回支付链接，请按平台支付流程完成付款，不要重复下单。</p>}
          </div>
        ) : null}
      </section>

      </>) : null}
      {showFeature("subscriptions") ? (<>
      <section className="card" id="subscriptions">
        <div className="panel-head">
          <h2>{tr("commercial.subscriptions")}</h2>
          <small>共 {allSubscriptions.length} 条订阅</small>
        </div>
        <p className="muted">全部店铺订阅状态与到期时间；冻结 / 恢复为总部操作，订阅生效与宽限以服务端为准。</p>
        {allSubscriptionsError ? <p className="muted">{allSubscriptionsError}</p> : null}
        {allSubscriptions.length ? (
          <DataTable label="订阅列表">
            <thead><tr><th>{tr("commercial.store")}</th><th>{tr("commercial.planCycle")}</th><th>{tr("commercial.subscriptionStatus")}</th><th>{tr("commercial.storeStatus")}</th><th>{tr("commercial.expiresAt")}</th><th>{tr("commercial.autoRenew")}</th><th>{tr("commercial.actions")}</th></tr></thead>
            <tbody>
              {allSubscriptions.slice(0, 200).map((row, index) => {
                const tenant = asRecord(row.tenant);
                const tenantStatus = pickString(tenant, ["status"]);
                return (
                  <tr key={pickString(row, ["id", "tenantId"]) ?? index}>
                    <td><strong>{pickString(tenant, ["name"]) ?? pickString(row, ["tenantId"]) ?? "—"}</strong><small>{pickString(tenant, ["slug"]) ?? ""}</small></td>
                    <td>{pickString(row, ["planCode"]) ?? "—"} · {pickString(row, ["cycle"]) === "YEARLY" ? tr("commercial.yearly") : tr("commercial.monthly")}{pickString(row, ["pendingPlanCode"]) ? <small>待生效：{pickString(row, ["pendingPlanCode"])}</small> : null}</td>
                    <td><span className="status">{statusText(pickString(row, ["status"]), locale)}</span></td>
                    <td><span className="status">{statusText(tenantStatus, locale)}</span></td>
                    <td>{pickString(row, ["currentPeriodEnd"]) ? formatDateTime(pickString(row, ["currentPeriodEnd"]) as string) : "—"}</td>
                    <td>{row.autoRenew === true ? "已开启" : "未开启"}</td>
                    <td>
                      {tenantStatus === "SUSPENDED" ? (
                        <button type="button" className="button button-secondary button-small" disabled={dialogBusy} onClick={() => toggleTenantFrozen(row, false)}>{tr("commercial.restoreStore")}</button>
                      ) : (
                        <button type="button" className="button button-danger button-small" disabled={dialogBusy} onClick={() => toggleTenantFrozen(row, true)}>{tr("commercial.freezeStore")}</button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </DataTable>
        ) : !allSubscriptionsError && !loading ? <p className="muted">暂无订阅数据。</p> : null}
      </section>

      </>) : null}
      {showFeature("subscriptions") ? (<>
      <section className="card" id="subscription-orders">
        <div className="panel-head">
          <h2>{tr("commercial.subscriptionOrders")}</h2>
          <small>共 {subscriptionOrders.length} 条</small>
        </div>
        <p className="muted">待付款订单可确认收款（人工确认，不虚构支付渠道）；已付款订单可登记退款。</p>
        {subscriptionOrdersError ? <p className="muted">{subscriptionOrdersError}</p> : null}
        {subscriptionOrders.length ? (
          <DataTable label="订阅订单列表">
            <thead><tr><th>{tr("commercial.orderNo")}</th><th>{tr("common.type")}</th><th>{tr("commercial.planCycle")}</th><th>{tr("commercial.amount")}</th><th>{tr("common.status")}</th><th>{tr("commercial.createdAt")}</th><th>{tr("commercial.actions")}</th></tr></thead>
            <tbody>
              {subscriptionOrders.slice(0, 200).map((order, index) => {
                const status = pickString(order, ["status"]);
                return (
                  <tr key={pickString(order, ["id"]) ?? index}>
                    <td><strong>{pickString(order, ["orderNo", "id"]) ?? "—"}</strong>{pickMinor(order, ["refundMinor"], []) ? <small>已登记退款 {moneyText(pickMinor(order, ["refundMinor"], []))}</small> : null}</td>
                    <td>{statusText(pickString(order, ["type"]), locale)}</td>
                    <td>{pickString(order, ["planCode"]) ?? "—"} · {pickString(order, ["cycle"]) === "YEARLY" ? tr("commercial.yearly") : tr("commercial.monthly")}</td>
                    <td>{moneyText(pickMinor(order, ["amountMinor"], []))}</td>
                    <td><span className="status">{statusText(status, locale)}</span></td>
                    <td>{pickString(order, ["createdAt"]) ? formatDateTime(pickString(order, ["createdAt"]) as string) : "—"}</td>
                    <td>
                      <div className="inline-actions">
                        {status === "PENDING" ? <button type="button" onClick={() => setDialog({ kind: "confirm", order })}>{tr("commercial.confirmPayment")}</button> : null}
                        {status === "PAID" || status === "PARTIALLY_REFUNDED" ? <button type="button" onClick={() => setDialog({ kind: "refund", order })}>{tr("commercial.registerRefund")}</button> : null}
                        {status !== "PENDING" && status !== "PAID" && status !== "PARTIALLY_REFUNDED" ? <span className="muted">—</span> : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </DataTable>
        ) : !subscriptionOrdersError && !loading ? <p className="muted">暂无订阅订单。</p> : null}
      </section>

      </>) : null}
      {showFeature("descendants") ? (<>
      <div className="grid">
        <section className="card" id="descendants">
          <h2>{tr("commercial.subtreeStats")}{selectedStore ? `：${selectedStore.name}` : ""}</h2>
          <p className="muted">仅展示接口返回的下级店铺与统计，不在此处修改下级店铺。</p>
          {descendantsError ? <p className="muted">{descendantsError}</p> : null}
          <div className="stats-grid">
            <div><small>下级分站</small><strong>{descendantTotals.count}</strong></div>
            <div><small>下级订单</small><strong>{descendantTotals.orders ?? "—"}</strong></div>
            <div><small>下级销售额</small><strong>{moneyText(descendantTotals.revenue)}</strong></div>
          </div>
          {descendants.length ? (
            <ul className="list">
              {descendants.slice(0, 50).map((item, index) => {
                const name = pickString(item, ["name", "storeName", "tenantName"]) ?? pickString(asRecord(item.tenant), ["name"]) ?? `下级店铺 ${index + 1}`;
                const slug = pickString(item, ["slug", "subdomain"]) ?? pickString(asRecord(item.tenant), ["slug"]);
                const level = pickNumber(item, ["level", "depth"]);
                const orders = pickNumber(item, ["orderCount", "orders", "paidOrderCount"]);
                const revenue = pickMinor(item, ["revenueMinor", "totalRevenueMinor"], ["revenue"]);
                const commission = pickMinor(item, ["commissionMinor", "totalCommissionMinor"], ["commission"]);
                return (
                  <li key={pickString(item, ["id", "tenantId"]) ?? index}>
                    <div>
                      <strong>{name}</strong>
                      <small>
                        {slug ? `${slug}.example.com` : "—"}
                        {level !== null ? ` · 第 ${level} 级` : ""}
                        {orders !== null ? ` · 订单 ${orders}` : ""}
                        {revenue !== null ? ` · 销售额 ${moneyText(revenue)}` : ""}
                        {commission !== null ? ` · 佣金 ${moneyText(commission)}` : ""}
                      </small>
                    </div>
                    <span className="status">{statusText(pickString(item, ["status"]) ?? pickString(asRecord(item.tenant), ["status"]), locale)}</span>
                  </li>
                );
              })}
            </ul>
          ) : !descendantsError && !detailLoading ? (
            <p className="muted">暂无下级分站。下级通过邀请码开通分站并确认收款开通后会显示在这里。</p>
          ) : null}
        </section>

        <section className="card">
          <h2>{tr("commercial.overviewRelations")}</h2>
          <p className="muted">平台收入、订阅、冻结与上下级关系总览，仅总部权限可见真实数据。</p>
          {overviewError ? <p className="muted">{overviewError}</p> : null}
          {overviewStats.length ? (
            <div className="stats-grid">
              {overviewStats.map((stat) => (
                <div key={stat.label}><small>{stat.label}</small><strong>{stat.value}</strong></div>
              ))}
            </div>
          ) : overview && !overviewError ? (
            <p className="muted">接口已响应，但暂无可展示的收入 / 订阅 / 冻结 / 关系指标。</p>
          ) : null}
          {overviewRelations.length ? (
            <>
              <h3>上下级关系（最近 {Math.min(overviewRelations.length, 20)} 条）</h3>
              <ul className="list">
                {overviewRelations.slice(0, 20).map((relation, index) => {
                  const parent = pickString(relation, ["parentName", "parentTenantName", "parentStoreName"]) ?? pickString(asRecord(relation.parent), ["name"]) ?? "上级店铺";
                  const child = pickString(relation, ["childName", "childTenantName", "childStoreName", "name"]) ?? pickString(asRecord(relation.child), ["name"]) ?? "下级店铺";
                  const level = pickNumber(relation, ["level", "depth"]);
                  const createdAt = pickString(relation, ["createdAt"]);
                  return (
                    <li key={pickString(relation, ["id"]) ?? index}>
                      <div>
                        <strong>{parent} → {child}</strong>
                        <small>{level !== null ? `第 ${level} 级` : "上下级关系"}{createdAt ? ` · ${formatDateTime(createdAt)}` : ""}</small>
                      </div>
                      <span className="status">{statusText(pickString(relation, ["status"]), locale)}</span>
                    </li>
                  );
                })}
              </ul>
            </>
          ) : null}
        </section>
      </div>

      </>) : null}
      {dialog?.kind === "confirm" ? (
        <AdminDialog
          title={tr("commercial.confirmPayment")}
          description={`订单 ${pickString(dialog.order, ["orderNo", "id"]) ?? ""} · ${moneyText(pickMinor(dialog.order, ["amountMinor"], []))}。确认后服务端开通店铺或使订阅生效；请先核对实际到账。`}
          onClose={() => setDialog(null)}
        >
          <form onSubmit={(event) => submitConfirmPayment(event, dialog.order)}>
            <label>{tr("commercial.provider")}<input name="provider" placeholder="如：银行转账 / 支付宝 / 微信" /></label>
            <label>{tr("commercial.providerTradeId")}<input name="providerTradeId" placeholder="便于对账" /></label>
            <label>备注（可选）<textarea name="note" rows={3} /></label>
            <div className="dialog-actions">
              <button type="button" className="button button-secondary" onClick={() => setDialog(null)}>{tr("common.cancel")}</button>
              <button type="submit" className="button button-primary" disabled={dialogBusy}>{dialogBusy ? tr("commercial.confirming") : tr("commercial.confirmReceived")}</button>
            </div>
          </form>
        </AdminDialog>
      ) : null}

      {dialog?.kind === "refund" ? (
        <AdminDialog
          title={tr("commercial.registerRefund")}
          description={`订单 ${pickString(dialog.order, ["orderNo", "id"]) ?? ""} · 已付 ${moneyText(pickMinor(dialog.order, ["amountMinor"], []))}。仅人工登记，不调用支付渠道，实际到账以原渠道为准。`}
          onClose={() => setDialog(null)}
        >
          <form onSubmit={(event) => submitRefund(event, dialog.order)}>
            <label>退款金额（元）<input name="refundYuan" type="number" min="0.01" step="0.01" required /></label>
            <label>退款原因（可选）<textarea name="reason" rows={3} /></label>
            <div className="dialog-actions">
              <button type="button" className="button button-secondary" onClick={() => setDialog(null)}>{tr("common.cancel")}</button>
              <button type="submit" className="button button-primary" disabled={dialogBusy}>{dialogBusy ? tr("commercial.registering") : tr("commercial.registerRefund")}</button>
            </div>
          </form>
        </AdminDialog>
      ) : null}

      {dialog?.kind === "plan" ? (
        <AdminDialog
          title={`编辑套餐：${dialog.plan.name}`}
          description="修改名称、价格与状态；已生效订阅的价格以服务端规则为准。"
          onClose={() => setDialog(null)}
        >
          <form onSubmit={(event) => submitPlanEdit(event, dialog.plan)}>
            <label>套餐名称<input name="name" defaultValue={dialog.plan.name} required maxLength={80} /></label>
            <label>套餐介绍<textarea name="description" defaultValue={dialog.plan.description ?? ""} rows={3} maxLength={500} /></label>
            <div className="commercial-form-row">
              <label>月付价格（元）<input name="monthlyYuan" type="number" min="0" step="0.01" required defaultValue={dialog.plan.monthlyMinor !== null ? (dialog.plan.monthlyMinor / 100).toFixed(2) : ""} /></label>
              <label>年付价格（元）<input name="yearlyYuan" type="number" min="0" step="0.01" required defaultValue={dialog.plan.yearlyMinor !== null ? (dialog.plan.yearlyMinor / 100).toFixed(2) : ""} /></label>
            </div>
            <label>价格状态
              <select name="priceStatus" defaultValue="PENDING_CONFIRMATION">
                <option value="PENDING_CONFIRMATION">建议价，待总部确认</option>
                <option value="CONFIRMED">总部已确认价格</option>
              </select>
            </label>
            <label><input name="active" type="checkbox" defaultChecked /> 启用此套餐</label>
            <div className="dialog-actions">
              <button type="button" className="button button-secondary" onClick={() => setDialog(null)}>{tr("common.cancel")}</button>
              <button type="submit" className="button button-primary" disabled={dialogBusy}>{dialogBusy ? tr("commercial.saving") : tr("commercial.savePlan")}</button>
            </div>
          </form>
        </AdminDialog>
      ) : null}
    </div>
  );
}
