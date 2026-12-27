"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { api, formatPrice, kindLabels } from "../lib/api";
import { formatDateTime } from "../lib/format";

/**
 * 商家工作台（客户中心内）：入驻状态、经营概览、商品管理、订单处理、结算提现。
 * 商家只在当前平台店铺内经营，与分站严格分离：没有独立域名、套餐和独立后台。
 *
 * 接口约定（/v1/merchant/*，登录态 + x-tenant-slug 与其它客户接口一致）：
 * - GET    /v1/merchant/profile        -> { merchant: MerchantProfile|null, application: MerchantApplication|null }
 * - GET    /v1/merchant/overview       -> { summary: {...}, recentOrders: MerchantOrder[] }（也兼容字段平铺）
 * - GET    /v1/merchant/products?status=&q=&page=&pageSize= -> { items, total, page, pageSize }
 * - POST   /v1/merchant/products       -> MerchantProduct
 * - PATCH  /v1/merchant/products/:id   -> MerchantProduct
 * - DELETE /v1/merchant/products/:id
 * - POST   /v1/merchant/products/:id/submit   提交审核（草稿/被驳回 -> 待审核）
 * - POST   /v1/merchant/products/:id/offline  下架
 * - GET    /v1/merchant/orders?status=&q=&page=&pageSize=   -> { items, total, page, pageSize }
 * - POST   /v1/merchant/orders/:id/ship      { carrier?, trackingNo? }
 * - GET    /v1/merchant/settlements?page=&pageSize= -> { summary: { availableMinor, frozenMinor,
 *          pendingMinor, withdrawnMinor, currency }, items: SettlementRecord[], total }
 * - GET    /v1/merchant/withdrawals?page=&pageSize= -> { items: WithdrawalRecord[], total }
 * - POST   /v1/merchant/withdrawals    { amountMinor, method, accountName, accountNo, bankName?, note? }
 * 金额一律以分（Minor）为单位；佣金率以基点 commissionRateBps 表示（1000 = 10%）。
 * 入驻申请提交沿用已上线接口 POST /v1/merchant-applications，
 * 入驻状态在 profile 接口不可用时回落到 GET /v1/merchant-applications/mine。
 */

interface MerchantApplication {
  id: string;
  name: string;
  contactName: string;
  contactEmail: string;
  contactPhone?: string | null;
  businessScope: string | null;
  status: string;
  reviewNote: string | null;
  createdAt: string;
}

interface MerchantProfile {
  id: string;
  name: string;
  contactName?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  businessScope?: string | null;
  status: string;
  commissionRateBps?: number | null;
  reviewNote?: string | null;
  approvedAt?: string | null;
  createdAt?: string | null;
}

interface MerchantProduct {
  id: string;
  name: string;
  sku?: string | null;
  slug?: string | null;
  description?: string | null;
  categoryId?: string | null;
  category?: { id: string; name: string } | null;
  kind?: string | null;
  priceMinor: number;
  compareAtPriceMinor?: number | null;
  currency?: string | null;
  stock?: number | null;
  reservedStock?: number | null;
  status: string;
  imageUrl?: string | null;
  images?: Array<{ id?: string; url: string; isPrimary?: boolean }> | null;
  salesCount?: number | null;
  reviewNote?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

interface MerchantOrderItem {
  id?: string;
  productName: string;
  variantName?: string | null;
  quantity: number;
  unitPriceMinor?: number | null;
}

interface MerchantOrder {
  id: string;
  orderNo: string;
  status: string;
  totalMinor: number;
  merchantAmountMinor?: number | null;
  commissionMinor?: number | null;
  currency?: string | null;
  email?: string | null;
  buyerEmail?: string | null;
  items?: MerchantOrderItem[] | null;
  shippingAddress?: Record<string, unknown> | string | null;
  carrier?: string | null;
  trackingNo?: string | null;
  createdAt: string;
  paidAt?: string | null;
  shippedAt?: string | null;
}

interface SettlementRecord {
  id: string;
  orderNo?: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
  grossMinor?: number | null;
  commissionMinor?: number | null;
  netMinor?: number | null;
  amountMinor?: number | null;
  status: string;
  createdAt: string;
  settledAt?: string | null;
}

interface WithdrawalRecord {
  id: string;
  amountMinor: number;
  method?: string | null;
  accountName?: string | null;
  accountNoMasked?: string | null;
  accountNo?: string | null;
  bankName?: string | null;
  status: string;
  reviewNote?: string | null;
  createdAt: string;
  reviewedAt?: string | null;
  paidAt?: string | null;
}

interface BalanceSummary {
  availableMinor: number;
  frozenMinor: number;
  pendingMinor: number;
  withdrawnMinor: number;
  currency: string;
}

interface OverviewSummary {
  todaySalesMinor: number;
  todayOrders: number;
  monthSalesMinor: number;
  monthOrders: number;
  totalSalesMinor: number;
  totalOrders: number;
  pendingShipOrders: number;
  productCount: number;
  onSaleProductCount: number;
  currency: string;
}

type WorkbenchTab = "overview" | "products" | "orders" | "settlements" | "profile";

const PAGE_SIZE = 20;

const applicationStatusLabel: Record<string, string> = {
  PENDING: "待审核",
  APPROVED: "已入驻",
  REJECTED: "已拒绝",
  FROZEN: "已冻结",
};

const merchantStatusLabel: Record<string, string> = {
  ACTIVE: "经营中",
  APPROVED: "经营中",
  PENDING: "待审核",
  REJECTED: "已拒绝",
  FROZEN: "已冻结",
  SUSPENDED: "已停用",
  DISABLED: "已停用",
};

const productStatusLabel: Record<string, string> = {
  DRAFT: "草稿",
  PENDING_REVIEW: "待审核",
  PENDING: "待审核",
  ACTIVE: "已上架",
  ON_SALE: "已上架",
  REJECTED: "审核未通过",
  OFFLINE: "已下架",
  ARCHIVED: "已归档",
};

const orderStatusLabel: Record<string, string> = {
  PENDING_PAYMENT: "待支付",
  PAID: "待发货",
  PROCESSING: "处理中",
  SHIPPED: "已发货",
  FULFILLED: "已完成",
  COMPLETED: "已完成",
  DELIVERED: "已交付",
  CANCELLED: "已取消",
  EXPIRED: "已过期",
  REFUNDED: "已退款",
  PARTIALLY_REFUNDED: "部分退款",
};

const settlementStatusLabel: Record<string, string> = {
  PENDING: "待结算",
  SETTLED: "已结算",
  AVAILABLE: "可提现",
  FROZEN: "已冻结",
  REVERSED: "已冲正",
  CANCELLED: "已取消",
};

const withdrawalStatusLabel: Record<string, string> = {
  PENDING: "待审核",
  APPROVED: "已通过待打款",
  PAID: "已打款",
  REJECTED: "已拒绝",
  CANCELLED: "已取消",
  FAILED: "打款失败",
};

const withdrawMethodLabel: Record<string, string> = {
  BANK: "银行卡",
  ALIPAY: "支付宝",
  WECHAT: "微信",
};

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function label(map: Record<string, string>, status: string | null | undefined): string {
  if (!status) return "未知状态";
  return map[status] ?? status;
}

function commissionText(bps: number | null | undefined): string {
  if (bps === null || bps === undefined) return "以平台结算规则为准";
  return `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
}

function productImage(product: MerchantProduct): string | null {
  if (product.imageUrl) return product.imageUrl;
  const images = product.images ?? [];
  return (images.find((image) => image.isPrimary) ?? images[0])?.url ?? null;
}

function addressText(address: MerchantOrder["shippingAddress"]): string | null {
  if (!address) return null;
  if (typeof address === "string") return address;
  const parts = ["recipientName", "name", "phone", "province", "city", "district", "addressLine", "detail"]
    .map((key) => address[key])
    .filter((value): value is string => typeof value === "string" && value.trim() !== "");
  return parts.length ? parts.join(" ") : null;
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/** 接口尚未开通时给出明确提示，不把 404 显示成笼统的请求失败。 */
function friendlyError(error: unknown, fallback: string): string {
  const message = errorText(error, fallback);
  if (message.includes("404")) return "商家工作台接口尚未开通，请联系店铺管理员确认开通后再试。";
  return message;
}

export default function MerchantSection() {
  const [tab, setTab] = useState<WorkbenchTab>("overview");
  const [profile, setProfile] = useState<MerchantProfile | null>(null);
  const [application, setApplication] = useState<MerchantApplication | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const loadProfile = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api<{ merchant: MerchantProfile | null; application: MerchantApplication | null }>(
        "/v1/merchant/profile",
      );
      setProfile(result.merchant ?? null);
      setApplication(result.application ?? null);
    } catch {
      // profile 接口未开通时，用已上线的入驻申请接口展示入驻状态；
      // 已通过审核的申请即视为已入驻，工作台各页仍按 /v1/merchant/* 调用。
      try {
        const result = await api<{ items: MerchantApplication[] }>("/v1/merchant-applications/mine");
        const latest = result.items[0] ?? null;
        setApplication(latest);
        setProfile(
          latest && (latest.status === "APPROVED" || latest.status === "FROZEN")
            ? {
                id: latest.id,
                name: latest.name,
                contactName: latest.contactName,
                contactEmail: latest.contactEmail,
                contactPhone: latest.contactPhone,
                businessScope: latest.businessScope,
                status: latest.status,
                reviewNote: latest.reviewNote,
                createdAt: latest.createdAt,
              }
            : null,
        );
      } catch (loadError) {
        setError(errorText(loadError, "商家信息加载失败"));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadProfile(); }, [loadProfile]);

  const frozen = profile?.status === "FROZEN" || profile?.status === "SUSPENDED" || profile?.status === "DISABLED";

  if (loading) {
    return (
      <section className="panel merchant-workbench" aria-label="商家工作台">
        <h2>商家工作台</h2>
        <div className="empty-state">正在加载商家信息…</div>
      </section>
    );
  }

  if (!profile) {
    return (
      <section className="panel merchant-workbench" aria-label="商家入驻">
        <h2>商家入驻（平台内开店）</h2>
        <p className="muted">
          商家在本平台店铺内入驻经营，由本店管理员审核；审核通过后即可在这里管理商品、处理订单和申请结算提现。
          入驻不分配独立域名、不开通套餐、也没有独立后台。需要独立域名、套餐和自己的管理后台时，
          请到「我的分站」申请开通分站，两者互不替代。
        </p>
        {error ? <p className="alert alert-error" role="alert">{error}</p> : null}
        {message ? <p className="alert alert-success" role="status">{message}</p> : null}
        {application ? (
          <div className="merchant-status-card">
            <div>
              <strong>{application.name}</strong>
              <small>
                {application.contactName} · {application.contactEmail}
                {application.businessScope ? ` · ${application.businessScope}` : ""}
              </small>
              <small>
                提交于 {formatDateTime(application.createdAt)}
                {application.reviewNote ? ` · 审核备注：${application.reviewNote}` : ""}
              </small>
              {application.status === "PENDING" ? <small>申请正在审核中，审核结果会显示在这里。</small> : null}
              {application.status === "REJECTED" ? <small>申请未通过，可修改资料后重新提交。</small> : null}
            </div>
            <span className="status">{label(applicationStatusLabel, application.status)}</span>
          </div>
        ) : null}
        {!application || application.status === "REJECTED" ? (
          <ApplyForm
            onDone={async () => {
              setMessage("商家入驻申请已提交，等待本店管理员审核。");
              await loadProfile();
            }}
            onError={setError}
          />
        ) : null}
      </section>
    );
  }

  const tabs: Array<{ id: WorkbenchTab; label: string }> = [
    { id: "overview", label: "概览" },
    { id: "products", label: "商品管理" },
    { id: "orders", label: "订单" },
    { id: "settlements", label: "结算提现" },
    { id: "profile", label: "入驻资料" },
  ];

  return (
    <section className="panel merchant-workbench" aria-label="商家工作台">
      <div className="merchant-head">
        <div>
          <h2>商家工作台</h2>
          <p className="muted">
            {profile.name} · {label(merchantStatusLabel, profile.status)}
            {" · "}平台佣金率 {commissionText(profile.commissionRateBps)}
          </p>
        </div>
        <span className="status">{label(merchantStatusLabel, profile.status)}</span>
      </div>
      {frozen ? (
        <p className="alert alert-error" role="alert">
          你的商家账号已被冻结，商品上架、订单发货和提现申请暂时不可用；如有疑问请联系店铺管理员。
          {profile.reviewNote ? `冻结说明：${profile.reviewNote}` : ""}
        </p>
      ) : null}
      {error ? <p className="alert alert-error" role="alert">{error}</p> : null}
      {message ? <p className="alert alert-success" role="status">{message}</p> : null}
      <nav className="merchant-tabs" aria-label="商家工作台菜单">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            className={tab === item.id ? "active" : ""}
            aria-current={tab === item.id ? "page" : undefined}
            onClick={() => { setTab(item.id); setError(null); setMessage(null); }}
          >
            {item.label}
          </button>
        ))}
      </nav>
      {tab === "overview" ? (
        <OverviewTab frozen={frozen} onGoTab={setTab} onError={setError} />
      ) : null}
      {tab === "products" ? (
        <ProductsTab frozen={frozen} onError={setError} onMessage={setMessage} />
      ) : null}
      {tab === "orders" ? (
        <OrdersTab frozen={frozen} onError={setError} onMessage={setMessage} />
      ) : null}
      {tab === "settlements" ? (
        <SettlementsTab frozen={frozen} onError={setError} onMessage={setMessage} />
      ) : null}
      {tab === "profile" ? <ProfileTab profile={profile} application={application} /> : null}
    </section>
  );
}

function ApplyForm({ onDone, onError }: { onDone: () => Promise<void>; onError: (text: string | null) => void }) {
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    setSubmitting(true);
    onError(null);
    try {
      await api("/v1/merchant-applications", {
        method: "POST",
        body: JSON.stringify({
          name: String(form.get("name") ?? "").trim(),
          contactName: String(form.get("contactName") ?? "").trim(),
          contactEmail: String(form.get("contactEmail") ?? "").trim(),
          contactPhone: String(form.get("contactPhone") ?? "").trim() || undefined,
          businessScope: String(form.get("businessScope") ?? "").trim() || undefined,
        }),
      });
      formElement.reset();
      await onDone();
    } catch (submitError) {
      onError(errorText(submitError, "提交商家入驻申请失败"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="merchant-form" onSubmit={submit}>
      <h3>申请成为本店商家</h3>
      <div className="merchant-form-grid">
        <label>商家名称<input name="name" required maxLength={120} autoComplete="organization" /></label>
        <label>联系人<input name="contactName" required maxLength={80} autoComplete="name" /></label>
        <label>联系邮箱<input name="contactEmail" type="email" required autoComplete="email" /></label>
        <label>联系电话（可选）<input name="contactPhone" maxLength={40} autoComplete="tel" /></label>
        <label className="merchant-form-wide">
          经营范围（可选）
          <textarea name="businessScope" maxLength={500} rows={3} placeholder="例如：数码配件、家居用品" />
        </label>
      </div>
      <button type="submit" className="button button-primary" disabled={submitting}>
        {submitting ? "正在提交…" : "提交商家入驻申请"}
      </button>
    </form>
  );
}

function ProfileTab({ profile, application }: { profile: MerchantProfile; application: MerchantApplication | null }) {
  const rows: Array<[string, string]> = [
    ["商家名称", profile.name],
    ["经营状态", label(merchantStatusLabel, profile.status)],
    ["联系人", profile.contactName ?? "—"],
    ["联系邮箱", profile.contactEmail ?? "—"],
    ["联系电话", profile.contactPhone ?? "—"],
    ["经营范围", profile.businessScope ?? "—"],
    ["平台佣金率", commissionText(profile.commissionRateBps)],
    ["入驻时间", formatDateTime(profile.approvedAt ?? profile.createdAt)],
  ];
  if (application) {
    rows.push(["入驻申请状态", label(applicationStatusLabel, application.status)]);
    rows.push(["申请提交时间", formatDateTime(application.createdAt)]);
  }
  if (profile.reviewNote) rows.push(["管理员备注", profile.reviewNote]);
  return (
    <div>
      <h3>入驻资料</h3>
      <dl className="merchant-detail-grid">
        {rows.map(([name, value]) => (
          <div key={name}><dt>{name}</dt><dd>{value}</dd></div>
        ))}
      </dl>
      <p className="muted">商家名称、联系方式和佣金率由店铺管理员维护，如需修改请联系管理员。</p>
    </div>
  );
}

function OverviewTab({
  frozen,
  onGoTab,
  onError,
}: {
  frozen: boolean;
  onGoTab: (tab: WorkbenchTab) => void;
  onError: (text: string | null) => void;
}) {
  const [summary, setSummary] = useState<OverviewSummary | null>(null);
  const [balance, setBalance] = useState<BalanceSummary | null>(null);
  const [recentOrders, setRecentOrders] = useState<MerchantOrder[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const result = await api<Record<string, unknown>>("/v1/merchant/overview");
        if (cancelled) return;
        const raw = (result.summary ?? result) as Record<string, unknown>;
        const rawBalance = (result.balance ?? raw) as Record<string, unknown>;
        setSummary({
          todaySalesMinor: num(raw.todaySalesMinor),
          todayOrders: num(raw.todayOrders),
          monthSalesMinor: num(raw.monthSalesMinor),
          monthOrders: num(raw.monthOrders),
          totalSalesMinor: num(raw.totalSalesMinor),
          totalOrders: num(raw.totalOrders),
          pendingShipOrders: num(raw.pendingShipOrders),
          productCount: num(raw.productCount),
          onSaleProductCount: num(raw.onSaleProductCount),
          currency: typeof raw.currency === "string" ? raw.currency : "CNY",
        });
        setBalance({
          availableMinor: num(rawBalance.availableBalanceMinor ?? rawBalance.availableMinor),
          frozenMinor: num(rawBalance.frozenBalanceMinor ?? rawBalance.frozenMinor),
          pendingMinor: num(rawBalance.pendingSettlementMinor ?? rawBalance.pendingMinor),
          withdrawnMinor: num(rawBalance.withdrawnMinor),
          currency: typeof rawBalance.currency === "string" ? rawBalance.currency : "CNY",
        });
        setRecentOrders(Array.isArray(result.recentOrders) ? (result.recentOrders as MerchantOrder[]) : []);
      } catch (loadError) {
        if (!cancelled) onError(friendlyError(loadError, "经营概览加载失败"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [onError]);

  if (loading) return <div className="empty-state">正在加载经营概览…</div>;
  if (!summary || !balance) return <div className="empty-state">暂无经营数据。</div>;

  const cards: Array<{ label: string; value: string; hint?: string; tab?: WorkbenchTab }> = [
    { label: "今日销售额", value: formatPrice(summary.todaySalesMinor, summary.currency), hint: `今日订单 ${summary.todayOrders} 单` },
    { label: "本月销售额", value: formatPrice(summary.monthSalesMinor, summary.currency), hint: `本月订单 ${summary.monthOrders} 单` },
    { label: "累计销售额", value: formatPrice(summary.totalSalesMinor, summary.currency), hint: `累计订单 ${summary.totalOrders} 单` },
    { label: "待发货订单", value: String(summary.pendingShipOrders), hint: "已支付待处理", tab: "orders" },
    { label: "在售商品", value: String(summary.onSaleProductCount), hint: `商品总数 ${summary.productCount}`, tab: "products" },
    { label: "可提现余额", value: formatPrice(balance.availableMinor, balance.currency), hint: `待结算 ${formatPrice(balance.pendingMinor, balance.currency)}`, tab: "settlements" },
  ];

  return (
    <div>
      <div className="merchant-stat-grid">
        {cards.map((card) => (
          <button
            key={card.label}
            type="button"
            className="merchant-stat-card"
            disabled={!card.tab}
            onClick={() => card.tab && onGoTab(card.tab)}
          >
            <span>{card.label}</span>
            <strong>{card.value}</strong>
            {card.hint ? <small>{card.hint}</small> : null}
          </button>
        ))}
      </div>
      <div className="actions">
        <button type="button" className="button button-primary" disabled={frozen} onClick={() => onGoTab("products")}>发布商品</button>
        <button type="button" className="button button-secondary" onClick={() => onGoTab("orders")}>处理订单</button>
        <button type="button" className="button button-secondary" disabled={frozen} onClick={() => onGoTab("settlements")}>申请提现</button>
      </div>
      <h3>最近订单</h3>
      {recentOrders.length === 0 ? (
        <p className="muted">暂无订单，商品上架并售出后会显示在这里。</p>
      ) : (
        <ul className="merchant-record-list">
          {recentOrders.map((order) => (
            <li key={order.id} className="merchant-record">
              <div className="merchant-record-main">
                <strong>{order.orderNo}</strong>
                <small>
                  {formatDateTime(order.createdAt)}
                  {order.items?.length ? ` · ${order.items.map((item) => `${item.productName} × ${item.quantity}`).join("、")}` : ""}
                </small>
              </div>
              <div className="merchant-record-side">
                <strong>{formatPrice(order.totalMinor, order.currency ?? "CNY")}</strong>
                <span className="status">{label(orderStatusLabel, order.status)}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface CategoryOption { id: string; name: string }

function ProductsTab({
  frozen,
  onError,
  onMessage,
}: {
  frozen: boolean;
  onError: (text: string | null) => void;
  onMessage: (text: string | null) => void;
}) {
  const [items, setItems] = useState<MerchantProduct[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("");
  const [query, setQuery] = useState("");
  const [keyword, setKeyword] = useState("");
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editing, setEditing] = useState<MerchantProduct | "new" | null>(null);
  const [categories, setCategories] = useState<CategoryOption[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
      if (status) params.set("status", status);
      if (keyword) params.set("q", keyword);
      const result = await api<{ items: MerchantProduct[]; total?: number }>(`/v1/merchant/products?${params}`);
      setItems(result.items ?? []);
      setTotal(num(result.total) || (result.items ?? []).length);
    } catch (loadError) {
      onError(friendlyError(loadError, "商品列表加载失败"));
    } finally {
      setLoading(false);
    }
  }, [page, status, keyword, onError]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    api<{ items: CategoryOption[] }>("/v1/categories")
      .then((result) => setCategories(result.items ?? []))
      .catch(() => setCategories([]));
  }, []);

  async function act(product: MerchantProduct, action: "submit" | "offline" | "delete") {
    const confirmText =
      action === "delete" ? `确认删除商品「${product.name}」吗？删除后不可恢复。`
      : action === "offline" ? `确认下架商品「${product.name}」吗？下架后买家将无法购买。`
      : null;
    if (confirmText && !window.confirm(confirmText)) return;
    setBusyId(product.id);
    onError(null);
    onMessage(null);
    try {
      if (action === "delete") {
        await api(`/v1/merchant/products/${product.id}`, { method: "DELETE" });
        onMessage("商品已删除。");
      } else {
        await api(`/v1/merchant/products/${product.id}/${action}`, { method: "POST", body: JSON.stringify({}) });
        onMessage(action === "submit" ? "商品已提交审核，审核通过后上架。" : "商品已下架。");
      }
      await load();
    } catch (actError) {
      onError(friendlyError(actError, "商品操作失败"));
    } finally {
      setBusyId(null);
    }
  }

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div>
      <div className="merchant-toolbar">
        <form
          className="merchant-search"
          onSubmit={(event) => { event.preventDefault(); setPage(1); setKeyword(query.trim()); }}
        >
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索商品名称或货号"
            aria-label="搜索商品"
          />
          <button type="submit" className="button button-secondary">搜索</button>
        </form>
        <select
          value={status}
          aria-label="按状态筛选商品"
          onChange={(event) => { setPage(1); setStatus(event.target.value); }}
        >
          <option value="">全部状态</option>
          <option value="ACTIVE">已上架</option>
          <option value="PENDING_REVIEW">待审核</option>
          <option value="DRAFT">草稿</option>
          <option value="REJECTED">审核未通过</option>
          <option value="OFFLINE">已下架</option>
          <option value="ARCHIVED">已归档</option>
        </select>
        <button
          type="button"
          className="button button-primary"
          disabled={frozen}
          onClick={() => setEditing("new")}
        >
          发布商品
        </button>
      </div>

      {editing ? (
        <ProductForm
          product={editing === "new" ? null : editing}
          categories={categories}
          onCancel={() => setEditing(null)}
          onSaved={async (text) => { setEditing(null); onMessage(text); await load(); }}
          onError={onError}
        />
      ) : null}

      {loading ? <div className="empty-state">正在加载商品…</div> : null}
      {!loading && items.length === 0 ? (
        <div className="empty-state">暂无商品，点击「发布商品」添加你的第一个商品。</div>
      ) : null}
      {!loading && items.length > 0 ? (
        <ul className="merchant-record-list">
          {items.map((product) => {
            const image = productImage(product);
            const busy = busyId === product.id;
            return (
              <li key={product.id} className="merchant-record">
                {image ? (
                  // 商品图为商家填写的图片地址，直接展示。
                  // eslint-disable-next-line @next/next/no-img-element
                  <img className="merchant-thumb" src={image} alt="" loading="lazy" />
                ) : (
                  <span className="merchant-thumb merchant-thumb-empty" aria-hidden="true">图</span>
                )}
                <div className="merchant-record-main">
                  <strong>{product.name}</strong>
                  <small>
                    {formatPrice(product.priceMinor, product.currency ?? "CNY")}
                    {product.compareAtPriceMinor ? ` · 划线价 ${formatPrice(product.compareAtPriceMinor, product.currency ?? "CNY")}` : ""}
                    {` · 库存 ${product.stock === null || product.stock === undefined ? "不限" : product.stock}`}
                    {product.salesCount !== null && product.salesCount !== undefined ? ` · 已售 ${product.salesCount}` : ""}
                  </small>
                  <small>
                    {product.category?.name ?? "未分类"}
                    {product.sku ? ` · 货号 ${product.sku}` : ""}
                    {product.kind ? ` · ${kindLabels[product.kind] ?? product.kind}` : ""}
                    {product.updatedAt ? ` · 更新于 ${formatDateTime(product.updatedAt)}` : ""}
                  </small>
                  {product.status === "REJECTED" && product.reviewNote ? (
                    <small className="merchant-note-danger">审核意见：{product.reviewNote}</small>
                  ) : null}
                  <div className="actions">
                    <button type="button" className="button button-secondary" disabled={frozen || busy} onClick={() => setEditing(product)}>编辑</button>
                    {["DRAFT", "REJECTED", "OFFLINE"].includes(product.status) ? (
                      <button type="button" className="button button-secondary" disabled={frozen || busy} onClick={() => void act(product, "submit")}>提交审核</button>
                    ) : null}
                    {product.status === "ACTIVE" || product.status === "ON_SALE" ? (
                      <button type="button" className="button button-secondary" disabled={busy} onClick={() => void act(product, "offline")}>下架</button>
                    ) : null}
                    <button type="button" className="button button-secondary" disabled={busy} onClick={() => void act(product, "delete")}>删除</button>
                  </div>
                </div>
                <div className="merchant-record-side">
                  <span className="status">{label(productStatusLabel, product.status)}</span>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
      {totalPages > 1 ? (
        <div className="pagination">
          <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</button>
          <span>第 {page} / {totalPages} 页，共 {total} 个商品</span>
          <button type="button" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>下一页</button>
        </div>
      ) : null}
    </div>
  );
}

function ProductForm({
  product,
  categories,
  onCancel,
  onSaved,
  onError,
}: {
  product: MerchantProduct | null;
  categories: CategoryOption[];
  onCancel: () => void;
  onSaved: (message: string) => Promise<void>;
  onError: (text: string | null) => void;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [imageUrl, setImageUrl] = useState(product ? productImage(product) ?? "" : "");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const price = Number(form.get("price"));
    const compareAt = String(form.get("compareAtPrice") ?? "").trim();
    const stock = String(form.get("stock") ?? "").trim();
    if (!Number.isFinite(price) || price <= 0) {
      onError("请填写正确的商品价格。");
      return;
    }
    const body: Record<string, unknown> = {
      name: String(form.get("name") ?? "").trim(),
      sku: String(form.get("sku") ?? "").trim() || undefined,
      categoryId: String(form.get("categoryId") ?? "") || undefined,
      kind: String(form.get("kind") ?? "PHYSICAL"),
      description: String(form.get("description") ?? "").trim() || undefined,
      priceMinor: Math.round(price * 100),
      compareAtPriceMinor: compareAt ? Math.round(Number(compareAt) * 100) : undefined,
      // 库存留空表示不限库存，与店铺后台规则一致。
      stock: stock === "" ? null : Math.max(0, Math.floor(Number(stock))),
      imageUrl: imageUrl.trim() || undefined,
      submitForReview: form.get("submitForReview") === "on",
    };
    setSubmitting(true);
    onError(null);
    try {
      if (product) {
        await api(`/v1/merchant/products/${product.id}`, { method: "PATCH", body: JSON.stringify(body) });
        await onSaved("商品已保存。");
      } else {
        await api("/v1/merchant/products", { method: "POST", body: JSON.stringify(body) });
        await onSaved(body.submitForReview ? "商品已提交审核，审核通过后上架。" : "商品已保存为草稿。");
      }
    } catch (submitError) {
      onError(friendlyError(submitError, "商品保存失败"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="merchant-form merchant-form-panel" onSubmit={submit}>
      <h3>{product ? `编辑商品：${product.name}` : "发布商品"}</h3>
      <div className="merchant-form-grid">
        <label className="merchant-form-wide">
          商品名称
          <input name="name" required maxLength={160} defaultValue={product?.name ?? ""} />
        </label>
        <label>
          商品分类
          <select name="categoryId" defaultValue={product?.categoryId ?? product?.category?.id ?? ""}>
            <option value="">未分类</option>
            {categories.map((category) => (
              <option key={category.id} value={category.id}>{category.name}</option>
            ))}
          </select>
        </label>
        <label>
          商品类型
          <select name="kind" defaultValue={product?.kind ?? "PHYSICAL"}>
            {Object.entries(kindLabels).map(([value, text]) => (
              <option key={value} value={value}>{text}</option>
            ))}
          </select>
        </label>
        <label>
          售价（元）
          <input name="price" type="number" min="0.01" step="0.01" required inputMode="decimal"
            defaultValue={product ? (product.priceMinor / 100).toFixed(2) : ""} />
        </label>
        <label>
          划线价（元，可选）
          <input name="compareAtPrice" type="number" min="0" step="0.01" inputMode="decimal"
            defaultValue={product?.compareAtPriceMinor ? (product.compareAtPriceMinor / 100).toFixed(2) : ""} />
        </label>
        <label>
          库存（留空为不限）
          <input name="stock" type="number" min="0" step="1" inputMode="numeric"
            defaultValue={product?.stock === null || product?.stock === undefined ? "" : product.stock} />
        </label>
        <label>
          货号（可选）
          <input name="sku" maxLength={80} defaultValue={product?.sku ?? ""} />
        </label>
        <label className="merchant-form-wide">
          商品图片地址（可选）
          <input value={imageUrl} onChange={(event) => setImageUrl(event.target.value)} maxLength={1000} placeholder="https://…" inputMode="url" />
        </label>
        {imageUrl.trim() ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img className="merchant-image-preview" src={imageUrl.trim()} alt="商品图片预览" />
        ) : null}
        <label className="merchant-form-wide">
          商品描述（可选）
          <textarea name="description" maxLength={5000} rows={4} defaultValue={product?.description ?? ""} />
        </label>
        <label className="checkbox-field merchant-form-wide">
          <input name="submitForReview" type="checkbox" defaultChecked={!product} />
          保存后立即提交审核（审核通过后上架销售）
        </label>
      </div>
      <div className="actions">
        <button type="submit" className="button button-primary" disabled={submitting}>
          {submitting ? "正在保存…" : "保存商品"}
        </button>
        <button type="button" className="button button-secondary" disabled={submitting} onClick={onCancel}>取消</button>
      </div>
    </form>
  );
}

function OrdersTab({
  frozen,
  onError,
  onMessage,
}: {
  frozen: boolean;
  onError: (text: string | null) => void;
  onMessage: (text: string | null) => void;
}) {
  const [items, setItems] = useState<MerchantOrder[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("");
  const [query, setQuery] = useState("");
  const [keyword, setKeyword] = useState("");
  const [loading, setLoading] = useState(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [shippingId, setShippingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
      if (status) params.set("status", status);
      if (keyword) params.set("q", keyword);
      const result = await api<{ items: MerchantOrder[]; total?: number }>(`/v1/merchant/orders?${params}`);
      setItems(result.items ?? []);
      setTotal(num(result.total) || (result.items ?? []).length);
    } catch (loadError) {
      onError(friendlyError(loadError, "订单列表加载失败"));
    } finally {
      setLoading(false);
    }
  }, [page, status, keyword, onError]);

  useEffect(() => { void load(); }, [load]);

  async function ship(event: FormEvent<HTMLFormElement>, order: MerchantOrder) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setShippingId(order.id);
    onError(null);
    onMessage(null);
    try {
      await api(`/v1/merchant/orders/${order.id}/ship`, {
        method: "POST",
        body: JSON.stringify({
          carrier: String(form.get("carrier") ?? "").trim() || undefined,
          trackingNo: String(form.get("trackingNo") ?? "").trim() || undefined,
        }),
      });
      onMessage(`订单 ${order.orderNo} 已发货。`);
      setExpandedId(null);
      await load();
    } catch (shipError) {
      onError(friendlyError(shipError, "发货失败"));
    } finally {
      setShippingId(null);
    }
  }

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div>
      <div className="merchant-toolbar">
        <form
          className="merchant-search"
          onSubmit={(event) => { event.preventDefault(); setPage(1); setKeyword(query.trim()); }}
        >
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索订单号" aria-label="搜索订单" />
          <button type="submit" className="button button-secondary">搜索</button>
        </form>
        <select value={status} aria-label="按状态筛选订单" onChange={(event) => { setPage(1); setStatus(event.target.value); }}>
          <option value="">全部状态</option>
          <option value="PAID">待发货</option>
          <option value="PROCESSING">处理中</option>
          <option value="SHIPPED">已发货</option>
          <option value="FULFILLED">已完成</option>
          <option value="PENDING_PAYMENT">待支付</option>
          <option value="REFUNDED">已退款</option>
          <option value="CANCELLED">已取消</option>
        </select>
      </div>

      {loading ? <div className="empty-state">正在加载订单…</div> : null}
      {!loading && items.length === 0 ? <div className="empty-state">暂无订单。</div> : null}
      {!loading && items.length > 0 ? (
        <ul className="merchant-record-list">
          {items.map((order) => {
            const expanded = expandedId === order.id;
            const address = addressText(order.shippingAddress);
            const canShip = !frozen && (order.status === "PAID" || order.status === "PROCESSING");
            return (
              <li key={order.id} className="merchant-record merchant-record-block">
                <div className="merchant-record-row">
                  <div className="merchant-record-main">
                    <strong>{order.orderNo}</strong>
                    <small>
                      {formatDateTime(order.createdAt)}
                      {order.items?.length ? ` · ${order.items.map((item) => `${item.productName} × ${item.quantity}`).join("、")}` : ""}
                    </small>
                    <small>
                      订单金额 {formatPrice(order.totalMinor, order.currency ?? "CNY")}
                      {order.merchantAmountMinor !== null && order.merchantAmountMinor !== undefined
                        ? ` · 商家应得 ${formatPrice(order.merchantAmountMinor, order.currency ?? "CNY")}` : ""}
                      {order.commissionMinor !== null && order.commissionMinor !== undefined
                        ? ` · 平台佣金 ${formatPrice(order.commissionMinor, order.currency ?? "CNY")}` : ""}
                    </small>
                  </div>
                  <div className="merchant-record-side">
                    <span className="status">{label(orderStatusLabel, order.status)}</span>
                    <button
                      type="button"
                      className="button button-secondary"
                      aria-expanded={expanded}
                      onClick={() => setExpandedId(expanded ? null : order.id)}
                    >
                      {expanded ? "收起" : canShip ? "发货处理" : "查看详情"}
                    </button>
                  </div>
                </div>
                {expanded ? (
                  <div className="merchant-order-detail">
                    <dl className="merchant-detail-grid">
                      <div><dt>买家</dt><dd>{order.buyerEmail ?? order.email ?? "—"}</dd></div>
                      <div><dt>下单时间</dt><dd>{formatDateTime(order.createdAt)}</dd></div>
                      <div><dt>支付时间</dt><dd>{formatDateTime(order.paidAt)}</dd></div>
                      <div><dt>发货时间</dt><dd>{formatDateTime(order.shippedAt)}</dd></div>
                      {address ? <div><dt>收货信息</dt><dd>{address}</dd></div> : null}
                      {order.carrier || order.trackingNo ? (
                        <div><dt>物流</dt><dd>{[order.carrier, order.trackingNo].filter(Boolean).join(" ")}</dd></div>
                      ) : null}
                    </dl>
                    {order.items?.length ? (
                      <ul className="merchant-order-items">
                        {order.items.map((item, index) => (
                          <li key={item.id ?? index}>
                            <span>{item.productName}{item.variantName ? ` · ${item.variantName}` : ""}</span>
                            <span>
                              × {item.quantity}
                              {item.unitPriceMinor !== null && item.unitPriceMinor !== undefined
                                ? ` · ${formatPrice(item.unitPriceMinor, order.currency ?? "CNY")}` : ""}
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    {canShip ? (
                      <form className="merchant-form" onSubmit={(event) => void ship(event, order)}>
                        <div className="merchant-form-grid">
                          <label>物流公司（可选）<input name="carrier" maxLength={80} placeholder="例如：顺丰速运" /></label>
                          <label>物流单号（可选）<input name="trackingNo" maxLength={80} /></label>
                        </div>
                        <button type="submit" className="button button-primary" disabled={shippingId === order.id}>
                          {shippingId === order.id ? "正在提交…" : "确认发货"}
                        </button>
                      </form>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {totalPages > 1 ? (
        <div className="pagination">
          <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</button>
          <span>第 {page} / {totalPages} 页，共 {total} 个订单</span>
          <button type="button" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>下一页</button>
        </div>
      ) : null}
    </div>
  );
}

function SettlementsTab({
  frozen,
  onError,
  onMessage,
}: {
  frozen: boolean;
  onError: (text: string | null) => void;
  onMessage: (text: string | null) => void;
}) {
  const [balance, setBalance] = useState<BalanceSummary | null>(null);
  const [settlements, setSettlements] = useState<SettlementRecord[]>([]);
  const [settlementTotal, setSettlementTotal] = useState(0);
  const [settlementPage, setSettlementPage] = useState(1);
  const [withdrawals, setWithdrawals] = useState<WithdrawalRecord[]>([]);
  const [withdrawalTotal, setWithdrawalTotal] = useState(0);
  const [withdrawalPage, setWithdrawalPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [method, setMethod] = useState("BANK");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [settlementResult, withdrawalResult] = await Promise.all([
        api<{ summary?: Record<string, unknown>; items: SettlementRecord[]; total?: number }>(
          `/v1/merchant/settlements?page=${settlementPage}&pageSize=${PAGE_SIZE}`,
        ),
        api<{ items: WithdrawalRecord[]; total?: number }>(
          `/v1/merchant/withdrawals?page=${withdrawalPage}&pageSize=${PAGE_SIZE}`,
        ),
      ]);
      const raw = settlementResult.summary ?? {};
      setBalance({
        availableMinor: num(raw.availableMinor ?? raw.availableBalanceMinor),
        frozenMinor: num(raw.frozenMinor ?? raw.frozenBalanceMinor),
        pendingMinor: num(raw.pendingMinor ?? raw.pendingSettlementMinor),
        withdrawnMinor: num(raw.withdrawnMinor),
        currency: typeof raw.currency === "string" ? raw.currency : "CNY",
      });
      setSettlements(settlementResult.items ?? []);
      setSettlementTotal(num(settlementResult.total) || (settlementResult.items ?? []).length);
      setWithdrawals(withdrawalResult.items ?? []);
      setWithdrawalTotal(num(withdrawalResult.total) || (withdrawalResult.items ?? []).length);
    } catch (loadError) {
      onError(friendlyError(loadError, "结算信息加载失败"));
    } finally {
      setLoading(false);
    }
  }, [settlementPage, withdrawalPage, onError]);

  useEffect(() => { void load(); }, [load]);

  async function withdraw(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const amount = Number(form.get("amount"));
    if (!Number.isFinite(amount) || amount <= 0) {
      onError("请填写正确的提现金额。");
      return;
    }
    const amountMinor = Math.round(amount * 100);
    if (balance && amountMinor > balance.availableMinor) {
      onError(`提现金额不能超过可提现余额 ${formatPrice(balance.availableMinor, balance.currency)}。`);
      return;
    }
    setSubmitting(true);
    onError(null);
    onMessage(null);
    try {
      await api("/v1/merchant/withdrawals", {
        method: "POST",
        body: JSON.stringify({
          amountMinor,
          method,
          accountName: String(form.get("accountName") ?? "").trim(),
          accountNo: String(form.get("accountNo") ?? "").trim(),
          bankName: method === "BANK" ? String(form.get("bankName") ?? "").trim() || undefined : undefined,
          note: String(form.get("note") ?? "").trim() || undefined,
        }),
      });
      formElement.reset();
      onMessage("提现申请已提交，等待店铺管理员审核打款。");
      await load();
    } catch (submitError) {
      onError(friendlyError(submitError, "提现申请提交失败"));
    } finally {
      setSubmitting(false);
    }
  }

  if (loading && !balance) return <div className="empty-state">正在加载结算信息…</div>;

  const currency = balance?.currency ?? "CNY";
  const settlementPages = Math.max(1, Math.ceil(settlementTotal / PAGE_SIZE));
  const withdrawalPages = Math.max(1, Math.ceil(withdrawalTotal / PAGE_SIZE));

  return (
    <div>
      <div className="merchant-stat-grid">
        <div className="merchant-stat-card"><span>可提现余额</span><strong>{formatPrice(balance?.availableMinor ?? 0, currency)}</strong></div>
        <div className="merchant-stat-card"><span>待结算金额</span><strong>{formatPrice(balance?.pendingMinor ?? 0, currency)}</strong></div>
        <div className="merchant-stat-card"><span>冻结金额</span><strong>{formatPrice(balance?.frozenMinor ?? 0, currency)}</strong></div>
        <div className="merchant-stat-card"><span>累计已提现</span><strong>{formatPrice(balance?.withdrawnMinor ?? 0, currency)}</strong></div>
      </div>

      <form className="merchant-form merchant-form-panel" onSubmit={withdraw}>
        <h3>申请提现</h3>
        <div className="merchant-form-grid">
          <label>
            提现金额（元）
            <input name="amount" type="number" min="0.01" step="0.01" required inputMode="decimal"
              max={balance ? balance.availableMinor / 100 : undefined} />
          </label>
          <label>
            收款方式
            <select value={method} onChange={(event) => setMethod(event.target.value)}>
              <option value="BANK">银行卡</option>
              <option value="ALIPAY">支付宝</option>
              <option value="WECHAT">微信</option>
            </select>
          </label>
          <label>
            收款人姓名
            <input name="accountName" required maxLength={80} autoComplete="name" />
          </label>
          <label>
            {method === "BANK" ? "银行卡号" : method === "ALIPAY" ? "支付宝账号" : "微信账号"}
            <input name="accountNo" required maxLength={80} autoComplete="off" />
          </label>
          {method === "BANK" ? (
            <label>开户银行<input name="bankName" maxLength={80} placeholder="例如：中国工商银行" /></label>
          ) : null}
          <label>备注（可选）<input name="note" maxLength={200} /></label>
        </div>
        <p className="muted">提现申请提交后由店铺管理员审核并打款，请核对收款账号，填错可能导致打款失败。</p>
        <button type="submit" className="button button-primary" disabled={frozen || submitting || !balance || balance.availableMinor <= 0}>
          {submitting ? "正在提交…" : "提交提现申请"}
        </button>
        {balance && balance.availableMinor <= 0 ? <p className="muted">当前暂无可提现余额，订单完成结算后即可申请提现。</p> : null}
      </form>

      <h3>提现记录</h3>
      {withdrawals.length === 0 ? <p className="muted">暂无提现记录。</p> : (
        <ul className="merchant-record-list">
          {withdrawals.map((item) => (
            <li key={item.id} className="merchant-record">
              <div className="merchant-record-main">
                <strong>{formatPrice(item.amountMinor, currency)}</strong>
                <small>
                  {label(withdrawMethodLabel, item.method ?? "")}
                  {item.accountName ? ` · ${item.accountName}` : ""}
                  {item.accountNoMasked || item.accountNo ? ` · ${item.accountNoMasked ?? item.accountNo}` : ""}
                  {item.bankName ? ` · ${item.bankName}` : ""}
                </small>
                <small>
                  申请于 {formatDateTime(item.createdAt)}
                  {item.paidAt ? ` · 打款于 ${formatDateTime(item.paidAt)}` : ""}
                  {item.reviewNote ? ` · 审核备注：${item.reviewNote}` : ""}
                </small>
              </div>
              <div className="merchant-record-side">
                <span className="status">{label(withdrawalStatusLabel, item.status)}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
      {withdrawalPages > 1 ? (
        <div className="pagination">
          <button type="button" disabled={withdrawalPage <= 1} onClick={() => setWithdrawalPage(withdrawalPage - 1)}>上一页</button>
          <span>第 {withdrawalPage} / {withdrawalPages} 页</span>
          <button type="button" disabled={withdrawalPage >= withdrawalPages} onClick={() => setWithdrawalPage(withdrawalPage + 1)}>下一页</button>
        </div>
      ) : null}

      <h3>结算记录</h3>
      {settlements.length === 0 ? <p className="muted">暂无结算记录，订单完成后按结算周期生成。</p> : (
        <ul className="merchant-record-list">
          {settlements.map((item) => (
            <li key={item.id} className="merchant-record">
              <div className="merchant-record-main">
                <strong>
                  {item.orderNo ? `订单 ${item.orderNo}` : item.periodStart || item.periodEnd
                    ? `${formatDateTime(item.periodStart)} 至 ${formatDateTime(item.periodEnd)}`
                    : "结算单"}
                </strong>
                <small>
                  {item.grossMinor !== null && item.grossMinor !== undefined ? `销售金额 ${formatPrice(item.grossMinor, currency)} · ` : ""}
                  {item.commissionMinor !== null && item.commissionMinor !== undefined ? `平台佣金 ${formatPrice(item.commissionMinor, currency)} · ` : ""}
                  应得 {formatPrice(item.netMinor ?? item.amountMinor ?? 0, currency)}
                </small>
                <small>
                  生成于 {formatDateTime(item.createdAt)}
                  {item.settledAt ? ` · 结算于 ${formatDateTime(item.settledAt)}` : ""}
                </small>
              </div>
              <div className="merchant-record-side">
                <span className="status">{label(settlementStatusLabel, item.status)}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
      {settlementPages > 1 ? (
        <div className="pagination">
          <button type="button" disabled={settlementPage <= 1} onClick={() => setSettlementPage(settlementPage - 1)}>上一页</button>
          <span>第 {settlementPage} / {settlementPages} 页</span>
          <button type="button" disabled={settlementPage >= settlementPages} onClick={() => setSettlementPage(settlementPage + 1)}>下一页</button>
        </div>
      ) : null}
    </div>
  );
}
