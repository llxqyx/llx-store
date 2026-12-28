"use client";

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, formatPrice } from "../lib/api";
import { formatDateTime } from "../lib/format";
import { useRegistrationNotice } from "../components/registration-notice";

type BillingCycle = "MONTHLY" | "YEARLY";

interface StorePlan {
  id?: string;
  code: string;
  name: string;
  description: string | null;
  monthlyPriceMinor: number;
  yearlyPriceMinor: number;
  currency: string;
  priceStatus: string;
  priceNote?: string;
  features: Record<string, number | boolean>;
  active?: boolean;
}

interface SubscriptionOrder {
  id: string;
  orderNo: string;
  type: string;
  planCode: string;
  cycle: BillingCycle;
  amountMinor: number;
  currency: string;
  status: string;
  paidAt: string | null;
  refundMinor: number;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface StoreApplication {
  id: string;
  storeName: string;
  prefix: string;
  hostname: string;
  intro: string | null;
  avatarUrl: string | null;
  planCode: string;
  billingCycle: BillingCycle;
  status: string;
  expiresAt: string;
  createdTenantId: string | null;
  reviewNote: string | null;
  createdAt: string;
  updatedAt: string;
  latestOrder: SubscriptionOrder | null;
}

interface MyStore {
  tenantId: string;
  name: string;
  slug: string;
  description: string | null;
  avatarUrl: string | null;
  status: string;
  parentTenantId: string | null;
  depth: number;
  role: string | null;
  inviteCode: string | null;
  primaryHostname: string | null;
  primarySslStatus?: string | null;
  subscription: {
    planCode: string;
    cycle: BillingCycle;
    status: string;
    currentPeriodEnd: string;
    graceEndsAt: string | null;
    pendingPlanCode: string | null;
    pendingCycle: BillingCycle | null;
    effectiveAt: string | null;
    autoRenew: boolean;
  } | null;
}

interface DomainSuffixOption {
  id: string | null;
  suffix: string;
  enabled: boolean;
  isDefault: boolean;
  sortOrder: number;
}

interface ApplicationResult {
  application: Omit<StoreApplication, "latestOrder">;
  order: SubscriptionOrder | null;
  paymentNote?: string;
  replayed?: boolean;
}

const applicationStatusLabels: Record<string, string> = {
  PENDING_PAYMENT: "待付款",
  APPROVED: "已开通",
  REJECTED: "已拒绝",
  EXPIRED: "已过期",
  CANCELLED: "已取消",
};

const orderStatusLabels: Record<string, string> = {
  PENDING: "待付款",
  PAID: "已付款",
  CANCELLED: "已取消",
  EXPIRED: "已过期",
  REFUNDED: "已退款",
  PARTIALLY_REFUNDED: "部分退款",
};

const subscriptionStatusLabels: Record<string, string> = {
  ACTIVE: "正常使用",
  GRACE: "宽限期内",
  SUSPENDED: "已暂停",
  CANCELLED: "已取消",
};

const storeStatusLabels: Record<string, string> = {
  ACTIVE: "正常",
  SUSPENDED: "已暂停",
  ARCHIVED: "已归档",
};

const roleLabels: Record<string, string> = {
  OWNER: "店主",
  ADMIN: "管理员",
  MANAGER: "运营人员",
  STAFF: "店员",
  MEMBER: "成员",
};

const featureLabels: Record<string, string> = {
  maxProducts: "商品数量",
  maxMembers: "成员数量",
  maxChildStores: "下级分站数量",
  customDomain: "自定义域名",
  subStores: "开通下级分站",
  subtreeStats: "下级经营统计",
  removeBranding: "去除平台标识",
  apiAccess: "开放接口",
  prioritySupport: "优先支持",
  marketing: "营销活动",
  merchants: "平台内商家",
  warehouse: "仓库库存",
  procurement: "采购供应商",
  crm: "客户关系",
  contentAds: "内容与广告",
  plugins: "插件集成",
  localization: "多语言多币种",
  enterpriseCenter: "企业经营中心",
  financeLedger: "财务流水",
};

function cycleLabel(cycle: BillingCycle | string | null | undefined) {
  return cycle === "YEARLY" ? "年付" : cycle === "MONTHLY" ? "月付" : "—";
}

function statusText(labels: Record<string, string>, status: string | null | undefined) {
  return status ? labels[status] ?? status : "—";
}

function displayHostname(application: StoreApplication) {
  const releasedSuffix = `.released.${application.id}`;
  return application.hostname.endsWith(releasedSuffix)
    ? application.hostname.slice(0, -releasedSuffix.length)
    : application.hostname;
}

function featureText(value: number | boolean) {
  if (typeof value === "boolean") return value ? "支持" : "不支持";
  return value < 0 ? "不限" : String(value);
}

const adminBaseUrl = (process.env.NEXT_PUBLIC_ADMIN_URL ?? "/admin").replace(/\/$/, "");

function makeIdempotencyKey() {
  const random = typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `storefront-${random}`;
}


/** 本地直传地址同源相对化，避免跨源导致 Failed to fetch。 */
function relativeUploadUrl(uploadUrl: string): string {
  try {
    const parsed = new URL(uploadUrl, window.location.origin);
    if (parsed.pathname.startsWith("/v1/storage/mock-upload/")) return `${parsed.pathname}${parsed.search}`;
  } catch { /* 保持原地址 */ }
  return uploadUrl;
}

export default function MyStoresSection() {
  const { confirmThen, dialog } = useRegistrationNotice();
  const [plans, setPlans] = useState<StorePlan[]>([]);
  const [suffixOptions, setSuffixOptions] = useState<DomainSuffixOption[]>([]);
  const [suffixLoadFailed, setSuffixLoadFailed] = useState(false);
  const [cnameTarget, setCnameTarget] = useState<string | null>(null);
  const [allocationNote, setAllocationNote] = useState("");
  const [domainSuffix, setDomainSuffix] = useState("");
  const [applications, setApplications] = useState<StoreApplication[]>([]);
  const [stores, setStores] = useState<MyStore[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [paymentNote, setPaymentNote] = useState<string | null>(null);
  const [selectedPaymentId, setSelectedPaymentId] = useState<string | null>(null);
  const [prefixCheck, setPrefixCheck] = useState<{ state: "idle" | "checking" | "available" | "unavailable"; message: string }>({ state: "idle", message: "" });
  const [renewingId, setRenewingId] = useState<string | null>(null);
  const [renewOrder, setRenewOrder] = useState<{ storeName: string; order: SubscriptionOrder } | null>(null);

  const [storeName, setStoreName] = useState("");
  const [prefix, setPrefix] = useState("");
  const [intro, setIntro] = useState("");
  const [avatarAssetId, setAvatarAssetId] = useState("");
  const [avatarPreviewUrl, setAvatarPreviewUrl] = useState("");
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [planCode, setPlanCode] = useState("");
  const [billingCycle, setBillingCycle] = useState<BillingCycle>("MONTHLY");
  const [inviteCode, setInviteCode] = useState("");
  const [seoTitle, setSeoTitle] = useState("");
  const [seoDescription, setSeoDescription] = useState("");
  const [seoKeywords, setSeoKeywords] = useState("");
  const [adminEmail, setAdminEmail] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const submissionKey = useRef<{ fingerprint: string; key: string } | null>(null);

  const load = useCallback(async (showRefreshing = false) => {
    if (showRefreshing) setRefreshing(true);
    const [planResult, suffixResult, applicationResult, storeResult] = await Promise.allSettled([
      api<{ plans: StorePlan[] }>("/v1/commercial/plans"),
      api<{ suffixes: DomainSuffixOption[]; cnameTarget: string | null; allocationNote: string }>("/v1/commercial/domain-suffixes"),
      api<{ applications: StoreApplication[] }>("/v1/commercial/my/applications"),
      api<{ stores: MyStore[] }>("/v1/commercial/my/stores"),
    ]);

    const failures: string[] = [];
    if (planResult.status === "fulfilled") {
      const activePlans = planResult.value.plans.filter((plan) => plan.active !== false);
      setPlans(activePlans);
      setPlanCode((current) => current && activePlans.some((plan) => plan.code === current)
        ? current
        : activePlans[0]?.code ?? "");
    } else {
      failures.push(planResult.reason instanceof Error ? planResult.reason.message : "套餐加载失败");
    }
    if (suffixResult.status === "fulfilled") {
      // 分站申请只用分站池 suffixes，绝不使用商家池 merchantSuffixes。
      const enabled = suffixResult.value.suffixes.filter((item) => item.enabled);
      setSuffixLoadFailed(enabled.length === 0);
      setSuffixOptions(enabled);
      setCnameTarget(suffixResult.value.cnameTarget);
      setAllocationNote(suffixResult.value.allocationNote);
      setDomainSuffix((current) =>
        current && enabled.some((item) => item.suffix === current)
          ? current
          : enabled.find((item) => item.isDefault)?.suffix ?? enabled[0]?.suffix ?? "");
    } else {
      setSuffixLoadFailed(true);
      setSuffixOptions([]);
      setDomainSuffix("");
      failures.push(suffixResult.reason instanceof Error ? suffixResult.reason.message : "分站域名后缀加载失败");
    }
    if (applicationResult.status === "fulfilled") {
      setApplications(applicationResult.value.applications);
    } else {
      failures.push(applicationResult.reason instanceof Error ? applicationResult.reason.message : "分站申请加载失败");
    }
    if (storeResult.status === "fulfilled") {
      setStores(storeResult.value.stores);
    } else {
      failures.push(storeResult.reason instanceof Error ? storeResult.reason.message : "我的分站加载失败");
    }
    if (failures.length > 0) setError(failures.join("；"));
    setLoading(false);
    setRefreshing(false);
  }, []);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    const value = prefix.trim().toLowerCase();
    if (!value) { setPrefixCheck({ state: "idle", message: "" }); return; }
    if (!/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(value) || value.includes("--")) {
      setPrefixCheck({ state: "unavailable", message: "前缀需为 3–32 位小写字母、数字或连字符，以字母开头、字母或数字结尾，且不能包含连续连字符" });
      return;
    }
    setPrefixCheck({ state: "checking", message: "正在检查域名是否可用…" });
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api<{ hostname: string | null; available: boolean; reason: string | null }>(
        `/v1/commercial/prefix-availability?purpose=BRANCH&prefix=${encodeURIComponent(value)}${domainSuffix ? `&suffix=${encodeURIComponent(domainSuffix)}` : ""}`,
      ).then((result) => {
        if (cancelled) return;
        setPrefixCheck(result.available
          ? { state: "available", message: `${result.hostname} 可以使用` }
          : { state: "unavailable", message: result.reason ?? "该前缀不可用，请换一个" });
      }).catch(() => {
        if (!cancelled) setPrefixCheck({ state: "idle", message: "暂时无法检查可用性，提交时系统会再次校验" });
      });
    }, 450);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [prefix, domainSuffix]);

  const selectedPlan = useMemo(
    () => plans.find((plan) => plan.code === planCode) ?? plans[0] ?? null,
    [planCode, plans],
  );
  const selectedAmountMinor = selectedPlan
    ? billingCycle === "YEARLY" ? selectedPlan.yearlyPriceMinor : selectedPlan.monthlyPriceMinor
    : 0;
  const yearlySavingMinor = selectedPlan
    ? Math.max(selectedPlan.monthlyPriceMinor * 12 - selectedPlan.yearlyPriceMinor, 0)
    : 0;
  const normalizedPrefix = prefix.trim().toLowerCase();
  const domainPreview = normalizedPrefix && domainSuffix
    ? `${normalizedPrefix}.${domainSuffix}`
    : normalizedPrefix
      ? "分站域名后缀加载完成后显示完整域名"
      : domainSuffix
        ? `填写前缀后生成完整域名（后缀 .${domainSuffix}）`
        : "填写前缀并选择分站后缀后显示完整域名";

  const planName = useCallback((code: string | null | undefined) => {
    if (!code) return "—";
    return plans.find((plan) => plan.code === code)?.name ?? code;
  }, [plans]);

  const applicationByTenantId = useMemo(() => {
    const map = new Map<string, StoreApplication>();
    for (const application of applications) {
      if (application.createdTenantId) map.set(application.createdTenantId, application);
    }
    return map;
  }, [applications]);

  const storeByTenantId = useMemo(
    () => new Map(stores.map((store) => [store.tenantId, store])),
    [stores],
  );

  const selectedPaymentApplication = applications.find((application) => application.id === selectedPaymentId)
    ?? applications.find((application) => application.status === "PENDING_PAYMENT" && application.latestOrder?.status === "PENDING")
    ?? null;

  async function uploadAvatar(file: File) {
    if (avatarUploading) return;
    if (!file.type.startsWith("image/")) {
      setError("头像请选择图片文件（JPEG、PNG、WebP、GIF 或 AVIF）");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setError("头像不能超过 5 MB，请换一张图片");
      return;
    }
    setAvatarUploading(true);
    setError(null);
    try {
      const created = await api<{ asset: { id: string }; uploadUrl: string }>(
        "/v1/commercial/my/store-avatar/uploads",
        {
          method: "POST",
          body: JSON.stringify({
            filename: file.name,
            contentType: file.type,
            sizeBytes: file.size,
          }),
        },
      );
      const upload = await fetch(relativeUploadUrl(created.uploadUrl), {
        method: "PUT",
        headers: { "content-type": file.type },
        body: file,
      });
      if (!upload.ok) throw new Error(`头像上传失败（${upload.status}），请换一张图片重试`);
      const completed = await api<{ assetId: string; publicUrl: string }>(
        "/v1/commercial/my/store-avatar/complete",
        { method: "POST", body: JSON.stringify({ assetId: created.asset.id }) },
      );
      setAvatarAssetId(completed.assetId);
      setAvatarPreviewUrl(completed.publicUrl);
      setMessage("分站头像已上传，提交申请时将使用这张图片。");
    } catch (uploadError) {
      setAvatarAssetId("");
      setAvatarPreviewUrl("");
      setError(uploadError instanceof Error ? uploadError.message : "头像上传失败，请重试");
    } finally {
      setAvatarUploading(false);
    }
  }

  async function submitApplication(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setMessage(null);

    if (!selectedPlan) {
      setError("套餐尚未加载完成，请稍后重试");
      return;
    }
    if (!/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(normalizedPrefix) || normalizedPrefix.includes("--")) {
      setError("域名前缀需为 3–32 位小写字母、数字或连字符，以字母开头、字母或数字结尾，且不能包含连续连字符");
      return;
    }
    if (prefixCheck.state === "unavailable") {
      setError(prefixCheck.message || "域名前缀不可用，请换一个");
      return;
    }
    if (!domainSuffix) {
      setError("分站域名后缀尚未加载成功，已阻止提交，以免域名分配到错误后缀，请刷新页面重试");
      return;
    }
    if (avatarUploading) {
      setError("头像正在上传，请等上传完成后再提交");
      return;
    }
    const trimmedInviteCode = inviteCode.trim().toUpperCase();
    if (trimmedInviteCode && (trimmedInviteCode.length < 4 || trimmedInviteCode.length > 32)) {
      setError("邀请码需为 4–32 个字符");
      return;
    }

    if ((adminEmail.trim() && adminPassword.length < 10) || (!adminEmail.trim() && adminPassword)) {
      setError("分站后台管理员邮箱与密码需成对填写，密码至少 10 位；或都不填，用当前账号登录分站后台");
      return;
    }
    const payload = {
      storeName: storeName.trim(),
      seoTitle: seoTitle.trim() || undefined,
      seoDescription: seoDescription.trim() || undefined,
      seoKeywords: seoKeywords.trim() || undefined,
      adminEmail: adminEmail.trim() || undefined,
      adminPassword: adminPassword || undefined,
      prefix: normalizedPrefix,
      domainSuffix,
      intro: intro.trim() || undefined,
      avatarAssetId: avatarAssetId || undefined,
      planCode: selectedPlan.code,
      billingCycle,
      inviteCode: trimmedInviteCode || undefined,
    };
    const fingerprint = JSON.stringify(payload);
    if (!submissionKey.current || submissionKey.current.fingerprint !== fingerprint) {
      submissionKey.current = { fingerprint, key: makeIdempotencyKey() };
    }

    const idempotencyKey = submissionKey.current.key;
    await confirmThen(() => { void doSubmitApplication(payload, idempotencyKey); });
  }

  async function doSubmitApplication(payload: Record<string, unknown>, idempotencyKey: string) {
    setSubmitting(true);
    try {
      const result = await api<ApplicationResult>("/v1/commercial/applications", {
        method: "POST",
        body: JSON.stringify({ ...payload, idempotencyKey }),
      });
      submissionKey.current = null;
      setPaymentNote(result.paymentNote ?? null);
      setSelectedPaymentId(result.application.id);
      setMessage(result.replayed
        ? "该申请已经提交，已为你显示原申请和付款订单，请勿重复付款。"
        : "分站申请已提交，付款订单已生成。完成付款并经总部确认后，分站将自动开通。");
      setStoreName("");
      setPrefix("");
      setIntro("");
      setAvatarAssetId("");
      setAvatarPreviewUrl("");
      setInviteCode("");
      setSeoTitle(""); setSeoDescription(""); setSeoKeywords("");
      setAdminEmail(""); setAdminPassword("");
      await load();
      window.setTimeout(() => {
        document.getElementById("my-store-payment")?.scrollIntoView({ behavior: "smooth", block: "start" });
      }, 50);
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "提交分站申请失败");
    } finally {
      setSubmitting(false);
    }
  }

  async function cancelApplication(application: StoreApplication) {
    const confirmed = window.confirm(
      `确认取消分站「${application.storeName}」的申请吗？取消后，域名 ${displayHostname(application)} 的预留将被释放，待付款订单也会取消。`,
    );
    if (!confirmed) return;
    setError(null);
    setMessage(null);
    setCancellingId(application.id);
    try {
      await api(`/v1/commercial/my/applications/${encodeURIComponent(application.id)}/cancel`, {
        method: "POST",
        body: "{}",
      });
      if (selectedPaymentId === application.id) setSelectedPaymentId(null);
      setMessage(`已取消分站「${application.storeName}」的申请。`);
      await load();
    } catch (cancelError) {
      setError(cancelError instanceof Error ? cancelError.message : "取消申请失败");
    } finally {
      setCancellingId(null);
    }
  }

  function showPayment(application: StoreApplication) {
    setSelectedPaymentId(application.id);
    window.setTimeout(() => {
      document.getElementById("my-store-payment")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 50);
  }

  async function renewStore(store: MyStore) {
    if (!store.subscription) return;
    const confirmed = window.confirm(
      `为分站「${store.name}」按当前套餐${cycleLabel(store.subscription.cycle)}续费吗？将生成续费付款订单，总部确认收款后延长到期时间。`,
    );
    if (!confirmed) return;
    setError(null);
    setMessage(null);
    setRenewingId(store.tenantId);
    try {
      const result = await api<{ order: SubscriptionOrder; replayed?: boolean }>("/v1/commercial/subscription-orders", {
        method: "POST",
        body: JSON.stringify({
          type: "RENEW",
          tenantId: store.tenantId,
          planCode: store.subscription.planCode,
          billingCycle: store.subscription.cycle,
          idempotencyKey: makeIdempotencyKey(),
        }),
      });
      setRenewOrder({ storeName: store.name, order: result.order });
      setMessage(`续费订单已生成：${result.order.orderNo}，请按总部公布的收款方式付款并备注订单号。`);
      await load();
    } catch (renewError) {
      setError(renewError instanceof Error ? renewError.message : "生成续费订单失败");
    } finally {
      setRenewingId(null);
    }
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      setMessage(`${label}已复制：${text}`);
    } catch {
      setError(`复制失败，请手动复制${label}：${text}`);
    }
  }

  return (
    <section className="panel my-stores-panel">
      {dialog}
      <div className="my-stores-heading">
        <div>
          <h2>我的分站</h2>
          <p className="muted">分站是独立站点：有自己的域名、套餐和分站管理后台。普通账号登录后即可申请，提交后生成付款订单，总部确认收款后开通并分配域名。只想在本平台店铺内经营、不需要独立域名与后台的，请到「商家入驻」申请，两者互不替代。</p>
        </div>
        <button
          className="button button-secondary"
          type="button"
          disabled={loading || refreshing}
          onClick={() => void load(true)}
        >
          {refreshing ? "刷新中…" : "刷新状态"}
        </button>
      </div>

      {error ? <div className="alert alert-error" role="alert">{error}</div> : null}
      {message ? <div className="alert alert-success" role="status">{message}</div> : null}
      {loading ? <div className="empty-state">正在加载套餐、申请记录和我的分站…</div> : null}

      {!loading ? (
        <>
          <div className="my-stores-summary" aria-label="分站概览">
            <div><span>已开通分站</span><strong>{stores.length}</strong></div>
            <div><span>待付款申请</span><strong>{applications.filter((item) => item.status === "PENDING_PAYMENT").length}</strong></div>
            <div><span>申请记录</span><strong>{applications.length}</strong></div>
          </div>

          <form className="my-store-form" onSubmit={submitApplication}>
            <h3>申请开通分站</h3>
            <div className="my-store-form-grid">
              <label>
                分站名称
                <input
                  value={storeName}
                  onChange={(event) => setStoreName(event.target.value)}
                  required
                  maxLength={80}
                  placeholder="例如：示例优选"
                  autoComplete="organization"
                />
              </label>
              <label>
                分站域名
                <span className="my-store-domain-row">
                <input
                  value={prefix}
                  onChange={(event) => setPrefix(event.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))}
                  required
                  minLength={3}
                  maxLength={32}
                  pattern="[a-z][a-z0-9-]{1,30}[a-z0-9]"
                  placeholder="例如：linxi-shop"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-label="域名前缀"
                />
                <select
                  value={domainSuffix}
                  onChange={(event) => setDomainSuffix(event.target.value)}
                  aria-label="选择域名后缀"
                  required
                >
                  {suffixOptions.length === 0 ? <option value="">{suffixLoadFailed ? "分站后缀加载失败" : "分站后缀加载中…"}</option> : null}
                  {suffixOptions.map((option) => (
                    <option key={option.suffix} value={option.suffix}>
                      .{option.suffix}{option.isDefault ? "（默认）" : ""}
                    </option>
                  ))}
                </select>
                </span>
                <small>完整域名：{domainPreview}（以提交成功后返回的域名为准）</small>
                {suffixLoadFailed ? (
                  <small className="my-store-field-error" role="alert">
                    分站域名后缀加载失败，为避免域名分配到错误后缀，当前不能提交申请，请刷新页面重试。
                  </small>
                ) : null}
                {prefixCheck.message ? (
                  <small className={prefixCheck.state === "available" ? "my-store-check-ok" : prefixCheck.state === "unavailable" ? "my-store-field-error" : undefined} role="status">
                    {prefixCheck.message}
                  </small>
                ) : null}
              </label>
              <label className="my-store-field-wide">
                分站介绍
                <textarea
                  value={intro}
                  onChange={(event) => setIntro(event.target.value)}
                  maxLength={1000}
                  rows={4}
                  placeholder="介绍分站经营的商品或服务（可选）"
                />
                <small>{intro.length}/1000</small>
              </label>
              <div className="my-store-upload">
                <label htmlFor="my-store-avatar-file">分站头像（直接上传，可选）</label>
                <div className="my-store-upload-row">
                  <input
                    id="my-store-avatar-file"
                    type="file"
                    accept="image/jpeg,image/png,image/webp,image/gif,image/avif"
                    disabled={avatarUploading}
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file) void uploadAvatar(file);
                      event.target.value = "";
                    }}
                  />
                  {avatarUploading ? <span role="status">正在上传…</span> : null}
                  {avatarAssetId && !avatarUploading ? (
                    <button
                      className="button button-secondary"
                      type="button"
                      onClick={() => { setAvatarAssetId(""); setAvatarPreviewUrl(""); }}
                    >
                      移除头像
                    </button>
                  ) : null}
                </div>
                <small>支持 JPEG、PNG、WebP、GIF、AVIF，单张不超过 5 MB。</small>
              </div>
              <label>
                SEO 标题（可选）
                <input value={seoTitle} onChange={(event) => setSeoTitle(event.target.value)} maxLength={120} placeholder="不填则用分站名称" />
              </label>
              <label>
                SEO 关键词（可选）
                <input value={seoKeywords} onChange={(event) => setSeoKeywords(event.target.value)} maxLength={300} placeholder="多个关键词用逗号分隔" />
              </label>
              <label className="my-store-field-wide">
                SEO 描述（可选）
                <textarea value={seoDescription} onChange={(event) => setSeoDescription(event.target.value)} maxLength={300} rows={2} placeholder="搜索结果中显示的分站简介，不填则用分站介绍" />
              </label>
              <label>
                分站后台管理员邮箱（可选）
                <input value={adminEmail} onChange={(event) => setAdminEmail(event.target.value)} type="email" autoComplete="off" placeholder="不填则用当前账号登录分站后台" />
              </label>
              <label>
                分站后台管理员密码（可选）
                <input value={adminPassword} onChange={(event) => setAdminPassword(event.target.value)} type="password" autoComplete="new-password" minLength={10} placeholder="至少 10 位，开通后用此账号密码登录" />
              </label>
              <label>
                邀请码
                <input
                  value={inviteCode}
                  onChange={(event) => setInviteCode(event.target.value.toUpperCase())}
                  minLength={4}
                  maxLength={32}
                  placeholder="有上级分站邀请码时填写（可选）"
                  autoCapitalize="characters"
                  autoCorrect="off"
                  spellCheck={false}
                />
              </label>
            </div>

            {avatarPreviewUrl ? (
              <div className="my-store-avatar-preview">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={avatarPreviewUrl} alt="分站头像预览" />
                <span>{storeName.trim() || "分站头像预览"}</span>
              </div>
            ) : null}

            <fieldset className="my-store-fieldset">
              <legend>付款周期</legend>
              <div className="my-store-cycle-switch" role="group" aria-label="选择月付或年付">
                <button
                  type="button"
                  className={billingCycle === "MONTHLY" ? "active" : ""}
                  aria-pressed={billingCycle === "MONTHLY"}
                  onClick={() => setBillingCycle("MONTHLY")}
                >
                  按月付款
                </button>
                <button
                  type="button"
                  className={billingCycle === "YEARLY" ? "active" : ""}
                  aria-pressed={billingCycle === "YEARLY"}
                  onClick={() => setBillingCycle("YEARLY")}
                >
                  按年付款
                </button>
              </div>
            </fieldset>

            <fieldset className="my-store-fieldset">
              <legend>选择套餐</legend>
              {plans.length === 0 ? (
                <div className="empty-state">暂无可申请套餐，请稍后刷新。</div>
              ) : (
                <div className="my-store-plan-grid">
                  {plans.map((plan) => {
                    const amount = billingCycle === "YEARLY" ? plan.yearlyPriceMinor : plan.monthlyPriceMinor;
                    const selected = selectedPlan?.code === plan.code;
                    return (
                      <label key={plan.code} className={`my-store-plan-card${selected ? " selected" : ""}`}>
                        <input
                          type="radio"
                          name="store-plan"
                          value={plan.code}
                          checked={selected}
                          onChange={() => setPlanCode(plan.code)}
                        />
                        <span className="my-store-plan-name">{plan.name}</span>
                        {plan.description ? <span className="muted">{plan.description}</span> : null}
                        <strong>{formatPrice(amount, plan.currency)}<small> / {billingCycle === "YEARLY" ? "年" : "月"}</small></strong>
                        <span className="muted">
                          月付 {formatPrice(plan.monthlyPriceMinor, plan.currency)} · 年付 {formatPrice(plan.yearlyPriceMinor, plan.currency)}
                        </span>
                        <span className="my-store-plan-features">
                          {Object.entries(plan.features)
                            .filter(([key]) => key in featureLabels)
                            .map(([key, value]) => (
                              <span key={key}>{featureLabels[key]}：{featureText(value)}</span>
                            ))}
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
            </fieldset>

            <div className="my-store-fee-box" aria-label="费用明细">
              <h4>费用明细</h4>
              {selectedPlan ? (
                <>
                  <div className="summary-item"><span>分站名称</span><strong>{storeName.trim() || "待填写"}</strong></div>
                  <div className="summary-item"><span>系统域名</span><strong>{domainPreview}</strong></div>
                  <div className="summary-item"><span>套餐</span><strong>{selectedPlan.name}</strong></div>
                  <div className="summary-item"><span>付款周期</span><strong>{cycleLabel(billingCycle)}（{billingCycle === "YEARLY" ? "1 年" : "1 个月"}）</strong></div>
                  <div className="summary-item"><span>套餐费用</span><strong>{formatPrice(selectedAmountMinor, selectedPlan.currency)}</strong></div>
                  {billingCycle === "YEARLY" && yearlySavingMinor > 0 ? (
                    <div className="summary-item">
                      <span>年付优惠</span>
                      <strong>比连续月付节省 {formatPrice(yearlySavingMinor, selectedPlan.currency)}</strong>
                    </div>
                  ) : null}
                  <div className="summary-item"><span>其他费用</span><strong>{formatPrice(0, selectedPlan.currency)}</strong></div>
                  <div className="summary-item my-store-fee-total">
                    <span>应付总额</span>
                    <strong>{formatPrice(selectedAmountMinor, selectedPlan.currency)}</strong>
                  </div>
                  <p className="muted">
                    {selectedPlan.priceNote ?? (selectedPlan.priceStatus === "CONFIRMED" ? "总部已确认价格" : "建议价，待总部确认")}。
                    提交后以付款订单金额为准；付款确认前不会开通分站。
                  </p>
                  <div className="my-store-domain-config" aria-label="自动生成的域名配置">
                    <h4>自动生成的域名配置</h4>
                    <div className="summary-item"><span>分站域名</span><strong>{domainPreview}</strong></div>
                    <div className="summary-item"><span>解析方式</span><strong>{domainSuffix ? `泛解析 *.${domainSuffix}` : "分站后缀加载后显示"}</strong></div>
                    <div className="summary-item"><span>接入指向</span><strong>{cnameTarget ?? "待总部配置（BLOCKED）"}</strong></div>
                    <div className="summary-item"><span>开通时机</span><strong>先付款，总部确认后开通并分配域名</strong></div>
                    {allocationNote ? <p className="muted">{allocationNote}</p> : null}
                  </div>
                </>
              ) : (
                <p className="muted">套餐加载后显示费用明细。</p>
              )}
            </div>

            <button className="button button-primary button-wide" type="submit" disabled={submitting || avatarUploading || !domainSuffix || !selectedPlan || prefixCheck.state === "checking" || prefixCheck.state === "unavailable"}>
              {submitting ? "正在提交申请…" : prefixCheck.state === "checking" ? "正在检查域名…" : "提交申请并生成付款订单"}
            </button>
            <p className="muted my-store-submit-note">
              提交后请在下方付款信息中核对订单号和金额。域名会为本次申请预留，超过付款期限未付款将自动释放。
            </p>
          </form>

          {selectedPaymentApplication?.latestOrder ? (
            <section className="my-store-payment-box" id="my-store-payment" aria-label="分站付款信息">
              <div className="my-stores-heading">
                <div>
                  <h3>付款信息</h3>
                  <p className="muted">分站「{selectedPaymentApplication.storeName}」· {displayHostname(selectedPaymentApplication)}</p>
                </div>
                <span className="status">{statusText(orderStatusLabels, selectedPaymentApplication.latestOrder.status)}</span>
              </div>
              <div className="my-store-detail-grid">
                <div><span>付款订单号</span><strong>{selectedPaymentApplication.latestOrder.orderNo}</strong></div>
                <div><span>申请编号</span><strong>{selectedPaymentApplication.id}</strong></div>
                <div><span>应付金额</span><strong>{formatPrice(selectedPaymentApplication.latestOrder.amountMinor, selectedPaymentApplication.latestOrder.currency)}</strong></div>
                <div><span>套餐</span><strong>{planName(selectedPaymentApplication.planCode)} · {cycleLabel(selectedPaymentApplication.billingCycle)}</strong></div>
                <div><span>付款截止</span><strong>{formatDateTime(selectedPaymentApplication.latestOrder.expiresAt ?? selectedPaymentApplication.expiresAt)}</strong></div>
                <div><span>付款时间</span><strong>{selectedPaymentApplication.latestOrder.paidAt ? formatDateTime(selectedPaymentApplication.latestOrder.paidAt) : "尚未付款"}</strong></div>
              </div>
              <p>
                {paymentNote ?? "请按总部公布的收款方式付款，付款备注填写付款订单号，并联系总部确认。总部确认收款后将开通分站。"}
              </p>
              <div className="actions">
                <button
                  className="button button-secondary"
                  type="button"
                  onClick={() => void copyText(selectedPaymentApplication.latestOrder!.orderNo, "付款订单号")}
                >
                  复制付款订单号
                </button>
                {selectedPaymentApplication.status === "PENDING_PAYMENT" ? (
                  <button
                    className="button"
                    type="button"
                    disabled={cancellingId === selectedPaymentApplication.id}
                    onClick={() => void cancelApplication(selectedPaymentApplication)}
                  >
                    {cancellingId === selectedPaymentApplication.id ? "取消中…" : "取消本次申请"}
                  </button>
                ) : null}
              </div>
            </section>
          ) : null}

          {renewOrder ? (
            <section className="my-store-payment-box" aria-label="续费付款信息">
              <h3>续费付款信息</h3>
              <p className="muted">分站「{renewOrder.storeName}」· {planName(renewOrder.order.planCode)} · {cycleLabel(renewOrder.order.cycle)}</p>
              <div className="my-store-detail-grid">
                <div><span>付款订单号</span><strong>{renewOrder.order.orderNo}</strong></div>
                <div><span>应付金额</span><strong>{formatPrice(renewOrder.order.amountMinor, renewOrder.order.currency)}</strong></div>
                <div><span>付款状态</span><strong>{statusText(orderStatusLabels, renewOrder.order.status)}</strong></div>
                <div><span>付款截止</span><strong>{renewOrder.order.expiresAt ? formatDateTime(renewOrder.order.expiresAt) : "—"}</strong></div>
              </div>
              <p>请按总部公布的收款方式付款，付款备注填写付款订单号，并联系总部确认。总部确认收款后延长套餐到期时间。</p>
              <div className="actions">
                <button className="button button-secondary" type="button" onClick={() => void copyText(renewOrder.order.orderNo, "付款订单号")}>
                  复制付款订单号
                </button>
              </div>
            </section>
          ) : null}

          <h3 className="my-stores-section-title">我的分站申请记录</h3>
          {applications.length === 0 ? (
            <div className="empty-state">暂无分站申请。填写上方表单即可申请开通第一个分站。</div>
          ) : (
            <div className="my-store-record-list">
              {applications.map((application) => {
                const linkedStore = application.createdTenantId
                  ? storeByTenantId.get(application.createdTenantId)
                  : undefined;
                const openedAt = application.status === "APPROVED"
                  ? application.latestOrder?.paidAt ?? application.updatedAt
                  : null;
                const expiresAt = application.status === "APPROVED"
                  ? linkedStore?.subscription?.currentPeriodEnd ?? null
                  : application.expiresAt;
                return (
                  <article className="my-store-record" key={application.id}>
                    <div className="my-store-record-heading">
                      <div className="my-store-identity">
                        {application.avatarUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={application.avatarUrl} alt="" loading="lazy" />
                        ) : (
                          <span aria-hidden="true">{application.storeName.slice(0, 1)}</span>
                        )}
                        <div>
                          <strong>{application.storeName}</strong>
                          <p className="muted">{displayHostname(application)}</p>
                        </div>
                      </div>
                      <span className="status">{statusText(applicationStatusLabels, application.status)}</span>
                    </div>
                    {application.intro ? <p>{application.intro}</p> : null}
                    <div className="my-store-detail-grid">
                      <div><span>申请编号</span><strong>{application.id}</strong></div>
                      <div><span>申请时间</span><strong>{formatDateTime(application.createdAt)}</strong></div>
                      <div><span>申请状态</span><strong>{statusText(applicationStatusLabels, application.status)}</strong></div>
                      <div><span>套餐</span><strong>{planName(application.planCode)} · {cycleLabel(application.billingCycle)}</strong></div>
                      <div><span>域名</span><strong>{displayHostname(application)}</strong></div>
                      <div>
                        <span>付款状态</span>
                        <strong>{application.latestOrder ? statusText(orderStatusLabels, application.latestOrder.status) : "未生成订单"}</strong>
                      </div>
                      <div><span>付款订单号</span><strong>{application.latestOrder?.orderNo ?? "—"}</strong></div>
                      <div>
                        <span>付款金额</span>
                        <strong>{application.latestOrder ? formatPrice(application.latestOrder.amountMinor, application.latestOrder.currency) : "—"}</strong>
                      </div>
                      <div>
                        <span>付款时间</span>
                        <strong>{application.latestOrder?.paidAt ? formatDateTime(application.latestOrder.paidAt) : "尚未付款"}</strong>
                      </div>
                      <div><span>开通时间</span><strong>{openedAt ? formatDateTime(openedAt) : "尚未开通"}</strong></div>
                      <div>
                        <span>{application.status === "APPROVED" ? "套餐到期时间" : "申请/付款到期时间"}</span>
                        <strong>{expiresAt ? formatDateTime(expiresAt) : "—"}</strong>
                      </div>
                      <div><span>最近更新</span><strong>{formatDateTime(application.updatedAt)}</strong></div>
                    </div>
                    {application.latestOrder && application.latestOrder.refundMinor > 0 ? (
                      <p className="muted">已退款：{formatPrice(application.latestOrder.refundMinor, application.latestOrder.currency)}</p>
                    ) : null}
                    {application.reviewNote ? <p className="muted">处理说明：{application.reviewNote}</p> : null}
                    <div className="actions">
                      {application.latestOrder ? (
                        <button className="button button-secondary" type="button" onClick={() => showPayment(application)}>
                          查看付款信息
                        </button>
                      ) : null}
                      {application.status === "PENDING_PAYMENT" ? (
                        <button
                          className="button"
                          type="button"
                          disabled={cancellingId === application.id}
                          onClick={() => void cancelApplication(application)}
                        >
                          {cancellingId === application.id ? "取消中…" : "取消申请"}
                        </button>
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          <h3 className="my-stores-section-title">已开通分站</h3>
          {stores.length === 0 ? (
            <div className="empty-state">暂无已开通分站。申请付款并确认后，分站会显示在这里。</div>
          ) : (
            <div className="my-store-record-list">
              {stores.map((store) => {
                const application = applicationByTenantId.get(store.tenantId);
                const openedAt = application?.latestOrder?.paidAt
                  ?? (application?.status === "APPROVED" ? application.updatedAt : null);
                return (
                  <article className="my-store-record" key={store.tenantId}>
                    <div className="my-store-record-heading">
                      <div className="my-store-identity">
                        {store.avatarUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={store.avatarUrl} alt="" loading="lazy" />
                        ) : (
                          <span aria-hidden="true">{store.name.slice(0, 1)}</span>
                        )}
                        <div>
                          <strong>{store.name}</strong>
                          <p className="muted">{store.primaryHostname ?? store.slug}</p>
                        </div>
                      </div>
                      <span className="status">{statusText(storeStatusLabels, store.status)}</span>
                    </div>
                    {store.description ? <p>{store.description}</p> : null}
                    <div className="my-store-detail-grid">
                      <div><span>分站标识</span><strong>{store.slug}</strong></div>
                      <div><span>域名</span><strong>{store.primaryHostname ?? "尚未分配主域名"}</strong></div>
                      <div><span>我的身份</span><strong>{store.role ? roleLabels[store.role] ?? store.role : "—"}</strong></div>
                      <div><span>分站层级</span><strong>{store.parentTenantId ? `下级分站（第 ${store.depth + 1} 层）` : "独立分站"}</strong></div>
                      <div>
                        <span>当前套餐</span>
                        <strong>{store.subscription ? `${planName(store.subscription.planCode)} · ${cycleLabel(store.subscription.cycle)}` : "暂无订阅信息"}</strong>
                      </div>
                      <div>
                        <span>订阅状态</span>
                        <strong>{store.subscription ? statusText(subscriptionStatusLabels, store.subscription.status) : "—"}</strong>
                      </div>
                      <div><span>开通时间</span><strong>{openedAt ? formatDateTime(openedAt) : "—"}</strong></div>
                      <div>
                        <span>套餐到期时间</span>
                        <strong>{store.subscription ? formatDateTime(store.subscription.currentPeriodEnd) : "—"}</strong>
                      </div>
                      {store.subscription?.graceEndsAt ? (
                        <div><span>宽限期至</span><strong>{formatDateTime(store.subscription.graceEndsAt)}</strong></div>
                      ) : null}
                      {store.subscription?.pendingPlanCode ? (
                        <div>
                          <span>待生效套餐</span>
                          <strong>
                            {planName(store.subscription.pendingPlanCode)} · {cycleLabel(store.subscription.pendingCycle)}
                            {store.subscription.effectiveAt ? `（${formatDateTime(store.subscription.effectiveAt)} 生效）` : ""}
                          </strong>
                        </div>
                      ) : null}
                      <div><span>自动续费</span><strong>{store.subscription?.autoRenew ? "已开启" : "未开启"}</strong></div>
                      {store.inviteCode ? (
                        <div><span>下级邀请码</span><strong>{store.inviteCode}</strong></div>
                      ) : null}
                    </div>
                    <div className="actions">
                      <a
                        className="button button-primary"
                        href={`${adminBaseUrl}/?tenant=${encodeURIComponent(store.slug)}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        进入分站后台
                      </a>
                      {store.primaryHostname ? (
                        <a
                          className="button button-primary"
                          href={`${store.primarySslStatus === "VALID" ? "https" : "http"}://${store.primaryHostname}`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          访问分站{store.primarySslStatus === "VALID" ? "" : "（证书配置中）"}
                        </a>
                      ) : null}
                      {store.subscription && (store.role === "OWNER" || store.role === "ADMIN") ? (
                        <button
                          className="button button-secondary"
                          type="button"
                          disabled={renewingId === store.tenantId}
                          onClick={() => void renewStore(store)}
                        >
                          {renewingId === store.tenantId ? "生成中…" : "续费"}
                        </button>
                      ) : null}
                      {store.inviteCode ? (
                        <button
                          className="button button-secondary"
                          type="button"
                          onClick={() => void copyText(store.inviteCode!, "邀请码")}
                        >
                          复制邀请码
                        </button>
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}
