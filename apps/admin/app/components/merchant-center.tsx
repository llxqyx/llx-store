"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { formatDateTime, formatMoney } from "../lib/format";
import type { SupportedLocale } from "../lib/i18n";

/**
 * 商家管理（平台内商家）：入驻申请审核、商家列表（冻结/恢复、佣金率）、
 * 结算与提现审核、经营统计。商家与分站严格分离，本页不涉及分站开通、
 * 域名与套餐。
 *
 * 接口约定（/v1/admin/merchants/*）：
 * - GET   /v1/admin/merchants/stats
 *         -> { totalMerchants, activeMerchants, frozenMerchants, pendingApplications,
 *              totalSalesMinor, totalCommissionMinor, pendingWithdrawals,
 *              pendingWithdrawalMinor, currency }
 * - GET   /v1/admin/merchants/applications?status=&q=&page=&pageSize= -> { items, total }
 * - POST  /v1/admin/merchants/applications/:id/review
 *         { decision: "APPROVED"|"REJECTED", reviewNote?, commissionRateBps? }
 * - GET   /v1/admin/merchants?status=&q=&page=&pageSize= -> { items, total }
 * - POST  /v1/admin/merchants/:id/freeze    { reason? }
 * - POST  /v1/admin/merchants/:id/unfreeze  { reason? }
 * - PATCH /v1/admin/merchants/:id/commission { commissionRateBps }
 * - GET   /v1/admin/merchants/settlements?status=&page=&pageSize= -> { items, total }
 * - GET   /v1/admin/merchants/withdrawals?status=&page=&pageSize= -> { items, total }
 * - POST  /v1/admin/merchants/withdrawals/:id/review { decision: "APPROVED"|"REJECTED", reviewNote? }
 * - POST  /v1/admin/merchants/withdrawals/:id/paid   { note? }（审核通过后标记已打款）
 * 金额以分（Minor）为单位，佣金率以基点 commissionRateBps 表示（1000 = 10%）。
 *
 * 新接口未开通时，申请审核与商家冻结/恢复回落到已上线接口：
 * GET /v1/admin/business-center（merchantApplications）与
 * PATCH /v1/admin/business-center/merchant-applications/:id { status, reviewNote }；
 * 佣金率、结算与提现审核无旧接口对应，页面会明确提示接口未开通。
 */

export type MerchantCenterRequest = <T>(path: string, init?: RequestInit) => Promise<T>;

const PAGE_SIZE = 20;

interface MerchantApplication {
  id: string;
  name: string;
  contactName: string;
  contactEmail: string;
  contactPhone?: string | null;
  businessScope?: string | null;
  qualificationUrl?: string | null;
  status: string;
  reviewNote?: string | null;
  commissionRateBps?: number | null;
  domainPrefix?: string | null;
  domainSuffix?: string | null;
  hostname?: string | null;
  reviewMode?: string | null;
  matchedForbiddenWords?: Array<{ word: string; field: string }> | null;
  createdAt: string;
  updatedAt?: string | null;
}

interface Merchant {
  id: string;
  name: string;
  contactName?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  businessScope?: string | null;
  status: string;
  commissionRateBps?: number | null;
  productCount?: number | null;
  onSaleProductCount?: number | null;
  orderCount?: number | null;
  totalSalesMinor?: number | null;
  availableBalanceMinor?: number | null;
  currency?: string | null;
  reviewNote?: string | null;
  approvedAt?: string | null;
  createdAt?: string | null;
  hostname?: string | null;
  domainSuffix?: string | null;
  shopTenantId?: string | null;
  backendUrl?: string | null;
  announcement?: string | null;
  defaultCarrier?: string | null;
  frozenReason?: string | null;
  frozenAt?: string | null;
  payoutMethod?: string | null;
  payoutAccountName?: string | null;
  payoutAccountMasked?: string | null;
  totalCommissionMinor?: number | null;
  updatedAt?: string | null;
}

interface SettlementRecord {
  id: string;
  merchantName?: string | null;
  merchant?: { id: string; name: string } | null;
  orderNo?: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
  grossMinor?: number | null;
  commissionMinor?: number | null;
  netMinor?: number | null;
  amountMinor?: number | null;
  currency?: string | null;
  status: string;
  createdAt: string;
  settledAt?: string | null;
  reviewNote?: string | null;
}

interface WithdrawalRecord {
  id: string;
  merchantName?: string | null;
  merchant?: { id: string; name: string } | null;
  amountMinor: number;
  currency?: string | null;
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

interface MerchantStats {
  totalMerchants: number;
  activeMerchants: number;
  frozenMerchants: number;
  merchantsWithDomain: number;
  pendingApplications: number;
  productCount: number;
  onSaleProductCount: number;
  orderCount: number;
  totalSalesMinor: number;
  sales30dMinor: number;
  totalCommissionMinor: number;
  totalNetMinor: number;
  pendingSettlements: number;
  pendingSettlementNetMinor: number;
  pendingWithdrawals: number;
  pendingWithdrawalMinor: number;
  paidWithdrawals: number;
  paidWithdrawalMinor: number;
  currency: string;
}

type MerchantTab = "applications" | "merchants" | "settlements" | "forbidden-words";

const applicationStatusLabel: Record<string, string> = {
  PENDING: "待审核",
  APPROVED: "已通过",
  REJECTED: "已拒绝",
  FROZEN: "已冻结",
};

const merchantStatusLabel: Record<string, string> = {
  ACTIVE: "经营中",
  APPROVED: "经营中",
  FROZEN: "已冻结",
  SUSPENDED: "已停用",
  DISABLED: "已停用",
  REJECTED: "已拒绝",
  PENDING: "待审核",
};

const settlementStatusLabel: Record<string, string> = {
  PENDING: "待审核",
  APPROVED: "已通过",
  REJECTED: "已拒绝",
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
  if (bps === null || bps === undefined) return "未设置";
  return `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && error.message.includes("404");
}

function errorText(error: unknown, fallback: string): string {
  if (isNotFound(error)) return "商家管理接口尚未开通，请确认后端已上线 /v1/admin/merchants 接口后再试。";
  return error instanceof Error ? error.message : fallback;
}

export function MerchantCenter({ request, locale }: { request: MerchantCenterRequest; locale: SupportedLocale }) {
  const [tab, setTab] = useState<MerchantTab>("applications");
  const [stats, setStats] = useState<MerchantStats | null>(null);
  const [legacy, setLegacy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [forbiddenVisible, setForbiddenVisible] = useState(false);

  useEffect(() => {
    // 违禁词仅总部可管理：无平台权限时接口 403，本页不显示该入口。
    request("/v1/platform/forbidden-words")
      .then(() => setForbiddenVisible(true))
      .catch(() => setForbiddenVisible(false));
  }, [request]);

  const loadStats = useCallback(async () => {
    try {
      const result = await request<Record<string, unknown>>("/v1/admin/merchants/stats");
      const raw = (result.stats ?? result) as Record<string, unknown>;
      setStats({
        totalMerchants: num(raw.totalMerchants),
        activeMerchants: num(raw.activeMerchants),
        frozenMerchants: num(raw.frozenMerchants),
        merchantsWithDomain: num(raw.merchantsWithDomain),
        pendingApplications: num(raw.pendingApplications),
        productCount: num(raw.productCount),
        onSaleProductCount: num(raw.onSaleProductCount),
        orderCount: num(raw.orderCount),
        totalSalesMinor: num(raw.totalSalesMinor),
        sales30dMinor: num(raw.sales30dMinor),
        totalCommissionMinor: num(raw.totalCommissionMinor),
        totalNetMinor: num(raw.totalNetMinor),
        pendingSettlements: num(raw.pendingSettlements),
        pendingSettlementNetMinor: num(raw.pendingSettlementNetMinor),
        pendingWithdrawals: num(raw.pendingWithdrawals),
        pendingWithdrawalMinor: num(raw.pendingWithdrawalMinor),
        paidWithdrawals: num(raw.paidWithdrawals),
        paidWithdrawalMinor: num(raw.paidWithdrawalMinor),
        currency: typeof raw.currency === "string" ? raw.currency : "CNY",
      });
    } catch (statsError) {
      if (!isNotFound(statsError)) {
        setError(errorText(statsError, "商家统计加载失败"));
        return;
      }
      // 新接口未开通：用已上线的商家申请数据统计入驻情况，其余指标暂不展示。
      try {
        const result = await request<{ merchantApplications: MerchantApplication[] }>("/v1/admin/business-center");
        const applications = result.merchantApplications ?? [];
        setLegacy(true);
        setStats({
          totalMerchants: applications.filter((item) => item.status === "APPROVED" || item.status === "FROZEN").length,
          activeMerchants: applications.filter((item) => item.status === "APPROVED").length,
          frozenMerchants: applications.filter((item) => item.status === "FROZEN").length,
          merchantsWithDomain: 0,
          pendingApplications: applications.filter((item) => item.status === "PENDING").length,
          productCount: 0, onSaleProductCount: 0, orderCount: 0,
          totalSalesMinor: 0, sales30dMinor: 0,
          totalCommissionMinor: 0, totalNetMinor: 0,
          pendingSettlements: 0, pendingSettlementNetMinor: 0,
          pendingWithdrawals: 0,
          pendingWithdrawalMinor: 0,
          paidWithdrawals: 0, paidWithdrawalMinor: 0,
          currency: "CNY",
        });
      } catch {
        setStats(null);
      }
    }
  }, [request]);

  useEffect(() => { void loadStats(); }, [loadStats]);

  const tabs: Array<{ id: MerchantTab; label: string }> = [
    { id: "applications", label: "入驻申请审核" },
    { id: "merchants", label: "商家列表" },
    { id: "settlements", label: "结算与提现审核" },
    ...(forbiddenVisible ? [{ id: "forbidden-words" as const, label: "违禁词（总部）" }] : []),
  ];

  return (
    <section className="card merchant-center" aria-label="商家管理">
      <div className="panel-head">
        <div>
          <h2>商家管理</h2>
          <p className="muted">商家申请未命中违禁词时自动通过，自动生成商家域名（默认 .llxqy.online）与独立后台（无套餐）；命中违禁词转人工审核。分站（.llxqy.icu + 套餐）请到分站管理处理。</p>
        </div>
        <button type="button" className="button button-secondary" onClick={() => void loadStats()}>刷新统计</button>
      </div>

      {legacy ? (
        <p className="alert" role="status">
          商家管理新接口尚未开通，当前使用已上线的入驻申请接口：可审核申请、冻结与恢复商家；
          佣金率设置、结算与提现审核需新接口上线后使用。
        </p>
      ) : null}
      {error ? <p className="alert alert-error" role="alert">{error}</p> : null}
      {message ? <p className="alert alert-success" role="status">{message}</p> : null}

      {stats ? (
        <div className="stats-grid merchant-stats">
          <div><small>商家总数</small><strong>{stats.totalMerchants}</strong></div>
          <div><small>经营中</small><strong>{stats.activeMerchants}</strong></div>
          <div><small>已冻结</small><strong>{stats.frozenMerchants}</strong></div>
          <div><small>待审核申请</small><strong>{stats.pendingApplications}</strong></div>
          {!legacy ? (
            <>
              <div><small>已开通域名/独立后台</small><strong>{stats.merchantsWithDomain}</strong></div>
              <div><small>商家商品（在售）</small><strong>{stats.productCount}（{stats.onSaleProductCount}）</strong></div>
              <div><small>商家订单</small><strong>{stats.orderCount} 单</strong></div>
              <div><small>商家累计销售额</small><strong>{formatMoney(stats.totalSalesMinor, stats.currency, locale)}</strong></div>
              <div><small>近30天销售额</small><strong>{formatMoney(stats.sales30dMinor, stats.currency, locale)}</strong></div>
              <div><small>累计平台佣金</small><strong>{formatMoney(stats.totalCommissionMinor, stats.currency, locale)}</strong></div>
              <div><small>商家累计应得</small><strong>{formatMoney(stats.totalNetMinor, stats.currency, locale)}</strong></div>
              <div><small>待审核结算</small><strong>{stats.pendingSettlements} 笔 · {formatMoney(stats.pendingSettlementNetMinor, stats.currency, locale)}</strong></div>
              <div><small>待审核提现</small><strong>{stats.pendingWithdrawals} 笔 · {formatMoney(stats.pendingWithdrawalMinor, stats.currency, locale)}</strong></div>
              <div><small>已打款提现</small><strong>{stats.paidWithdrawals} 笔 · {formatMoney(stats.paidWithdrawalMinor, stats.currency, locale)}</strong></div>
            </>
          ) : null}
        </div>
      ) : null}

      <nav className="merchant-tabs" aria-label="商家管理菜单">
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

      {tab === "applications" ? (
        <ApplicationsTab
          request={request}
          locale={locale}
          legacy={legacy}
          onError={setError}
          onMessage={setMessage}
          onChanged={loadStats}
        />
      ) : null}
      {tab === "merchants" ? (
        <MerchantsTab
          request={request}
          locale={locale}
          legacy={legacy}
          onError={setError}
          onMessage={setMessage}
          onChanged={loadStats}
        />
      ) : null}
      {tab === "forbidden-words" && forbiddenVisible ? (
        <ForbiddenWordsTab request={request} onError={setError} onMessage={setMessage} />
      ) : null}
      {tab === "settlements" ? (
        <SettlementsTab
          request={request}
          locale={locale}
          onError={setError}
          onMessage={setMessage}
          onChanged={loadStats}
        />
      ) : null}
    </section>
  );
}

interface TabProps {
  request: MerchantCenterRequest;
  locale: SupportedLocale;
  onError: (text: string | null) => void;
  onMessage: (text: string | null) => void;
  onChanged: () => Promise<void>;
}

function Toolbar({
  query,
  setQuery,
  onSearch,
  status,
  setStatus,
  statusOptions,
  placeholder,
}: {
  query: string;
  setQuery: (value: string) => void;
  onSearch: () => void;
  status: string;
  setStatus: (value: string) => void;
  statusOptions: Array<[string, string]>;
  placeholder: string;
}) {
  return (
    <div className="merchant-toolbar">
      <form
        className="merchant-search"
        onSubmit={(event) => { event.preventDefault(); onSearch(); }}
      >
        <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={placeholder} aria-label={placeholder} />
        <button type="submit" className="button button-secondary">搜索</button>
      </form>
      <select value={status} aria-label="按状态筛选" onChange={(event) => setStatus(event.target.value)}>
        <option value="">全部状态</option>
        {statusOptions.map(([value, text]) => (
          <option key={value} value={value}>{text}</option>
        ))}
      </select>
    </div>
  );
}

function Pagination({ page, total, unit, onPage }: { page: number; total: number; unit: string; onPage: (page: number) => void }) {
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (totalPages <= 1) return null;
  return (
    <div className="merchant-pagination">
      <button type="button" className="button button-secondary" disabled={page <= 1} onClick={() => onPage(page - 1)}>上一页</button>
      <span>第 {page} / {totalPages} 页，共 {total} {unit}</span>
      <button type="button" className="button button-secondary" disabled={page >= totalPages} onClick={() => onPage(page + 1)}>下一页</button>
    </div>
  );
}

function ApplicationsTab({ request, locale, legacy, onError, onMessage, onChanged }: TabProps & { legacy: boolean }) {
  const [items, setItems] = useState<MerchantApplication[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("PENDING");
  const [query, setQuery] = useState("");
  const [keyword, setKeyword] = useState("");
  const [loading, setLoading] = useState(true);
  const [reviewing, setReviewing] = useState<MerchantApplication | null>(null);
  const [decision, setDecision] = useState<"APPROVED" | "REJECTED">("APPROVED");
  const [submitting, setSubmitting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      if (legacy) {
        const result = await request<{ merchantApplications: MerchantApplication[] }>("/v1/admin/business-center");
        const all = (result.merchantApplications ?? []).filter((item) => {
          if (status && item.status !== status) return false;
          if (keyword && !`${item.name} ${item.contactName} ${item.contactEmail}`.includes(keyword)) return false;
          return true;
        });
        setTotal(all.length);
        setItems(all.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE));
      } else {
        const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
        if (status) params.set("status", status);
        if (keyword) params.set("q", keyword);
        const result = await request<{ items: MerchantApplication[]; total?: number }>(
          `/v1/admin/merchants/applications?${params}`,
        );
        setItems(result.items ?? []);
        setTotal(num(result.total) || (result.items ?? []).length);
      }
    } catch (loadError) {
      onError(errorText(loadError, "商家申请加载失败"));
    } finally {
      setLoading(false);
    }
  }, [request, legacy, page, status, keyword, onError]);

  useEffect(() => { void load(); }, [load]);

  async function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!reviewing) return;
    const form = new FormData(event.currentTarget);
    const reviewNote = String(form.get("reviewNote") ?? "").trim() || undefined;
    const commission = String(form.get("commissionRate") ?? "").trim();
    const commissionRateBps = decision === "APPROVED" && commission !== ""
      ? Math.round(Number(commission) * 100)
      : undefined;
    if (commissionRateBps !== undefined && (!Number.isFinite(commissionRateBps) || commissionRateBps < 0 || commissionRateBps > 10000)) {
      onError("佣金率请填写 0 到 100 之间的百分比。");
      return;
    }
    setSubmitting(true);
    onError(null);
    onMessage(null);
    try {
      if (legacy) {
        await request(`/v1/admin/business-center/merchant-applications/${reviewing.id}`, {
          method: "PATCH",
          body: JSON.stringify({ status: decision, reviewNote }),
        });
      } else {
        await request(`/v1/admin/merchants/applications/${reviewing.id}/review`, {
          method: "POST",
          body: JSON.stringify({ decision, reviewNote, commissionRateBps }),
        });
      }
      onMessage(decision === "APPROVED"
        ? `已通过「${reviewing.name}」的商家入驻申请${legacy && commissionRateBps !== undefined ? "（佣金率需新接口上线后设置）" : ""}。`
        : `已拒绝「${reviewing.name}」的商家入驻申请。`);
      setReviewing(null);
      await load();
      await onChanged();
    } catch (reviewError) {
      onError(errorText(reviewError, "审核处理失败"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div>
      <Toolbar
        query={query}
        setQuery={setQuery}
        onSearch={() => { setPage(1); setKeyword(query.trim()); }}
        status={status}
        setStatus={(value) => { setPage(1); setStatus(value); }}
        statusOptions={[["PENDING", "待审核"], ["APPROVED", "已通过"], ["REJECTED", "已拒绝"], ["FROZEN", "已冻结"]]}
        placeholder="搜索商家名称、联系人或邮箱"
      />
      {loading ? <p className="muted">正在加载商家申请…</p> : null}
      {!loading && items.length === 0 ? <p className="empty-note">暂无符合条件的商家入驻申请。</p> : null}
      {!loading && items.length > 0 ? (
        <ul className="list merchant-list">
          {items.map((item) => (
            <li key={item.id}>
              <div className="merchant-record-main">
                <strong>{item.name}</strong>
                <small>
                  {item.contactName} · {item.contactEmail}
                  {item.contactPhone ? ` · ${item.contactPhone}` : ""}
                  {item.businessScope ? ` · 经营范围：${item.businessScope}` : ""}
                </small>
                <small>
                  {item.hostname ? `商家域名：${item.hostname} · ` : ""}
                  {item.reviewMode === "AUTO" ? "自动审核通过 · " : item.status === "PENDING" && item.matchedForbiddenWords?.length ? `命中违禁词转人工：${item.matchedForbiddenWords.map((hit) => hit.word).join("、")} · ` : ""}
                  提交于 {formatDateTime(item.createdAt, locale)}
                  {item.reviewNote ? ` · 审核备注：${item.reviewNote}` : ""}
                  {item.qualificationUrl ? (
                    <> · <a href={item.qualificationUrl} target="_blank" rel="noreferrer">查看资质材料</a></>
                  ) : null}
                </small>
                {item.status === "PENDING" ? (
                  <div className="inline-actions">
                    <button type="button" onClick={() => { setReviewing(item); setDecision("APPROVED"); }}>通过审核</button>
                    <button type="button" onClick={() => { setReviewing(item); setDecision("REJECTED"); }}>拒绝申请</button>
                  </div>
                ) : null}
              </div>
              <span className="status">{label(applicationStatusLabel, item.status)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <Pagination page={page} total={total} unit="条申请" onPage={setPage} />

      {reviewing ? (
        <form className="merchant-form-panel" onSubmit={review}>
          <h3>{decision === "APPROVED" ? "通过" : "拒绝"}商家入驻申请：{reviewing.name}</h3>
          <p className="muted">
            {reviewing.contactName} · {reviewing.contactEmail}
            {reviewing.businessScope ? ` · ${reviewing.businessScope}` : ""}
          </p>
          <div className="merchant-form-grid">
            {decision === "APPROVED" ? (
              <label>
                平台佣金率（%，可选）
                <input name="commissionRate" type="number" min="0" max="100" step="0.01" inputMode="decimal" placeholder="例如：10" />
              </label>
            ) : null}
            <label className="merchant-form-wide">
              审核备注（{decision === "REJECTED" ? "建议填写拒绝原因，商家可见" : "可选，商家可见"}）
              <textarea name="reviewNote" maxLength={500} rows={3} />
            </label>
          </div>
          <div className="inline-actions">
            <button type="submit" className="button button-primary" disabled={submitting}>
              {submitting ? "正在处理…" : decision === "APPROVED" ? "确认通过" : "确认拒绝"}
            </button>
            <button type="button" className="button button-secondary" disabled={submitting} onClick={() => setReviewing(null)}>取消</button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

function MerchantsTab({ request, locale, legacy, onError, onMessage, onChanged }: TabProps & { legacy: boolean }) {
  const [items, setItems] = useState<Merchant[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("");
  const [query, setQuery] = useState("");
  const [keyword, setKeyword] = useState("");
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingCommission, setEditingCommission] = useState<Merchant | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      if (legacy) {
        const result = await request<{ merchantApplications: MerchantApplication[] }>("/v1/admin/business-center");
        const all = (result.merchantApplications ?? [])
          .filter((item) => item.status === "APPROVED" || item.status === "FROZEN")
          .filter((item) => {
            if (status === "ACTIVE" && item.status !== "APPROVED") return false;
            if (status === "FROZEN" && item.status !== "FROZEN") return false;
            if (keyword && !`${item.name} ${item.contactName} ${item.contactEmail}`.includes(keyword)) return false;
            return true;
          })
          .map((item): Merchant => ({ ...item }));
        setTotal(all.length);
        setItems(all.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE));
      } else {
        const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
        if (status) params.set("status", status);
        if (keyword) params.set("q", keyword);
        const result = await request<{ items: Merchant[]; total?: number }>(`/v1/admin/merchants?${params}`);
        setItems(result.items ?? []);
        setTotal(num(result.total) || (result.items ?? []).length);
      }
    } catch (loadError) {
      onError(errorText(loadError, "商家列表加载失败"));
    } finally {
      setLoading(false);
    }
  }, [request, legacy, page, status, keyword, onError]);

  useEffect(() => { void load(); }, [load]);

  async function toggleFreeze(merchant: Merchant) {
    const frozen = merchant.status === "FROZEN";
    const actionText = frozen ? "恢复" : "冻结";
    if (!window.confirm(
      frozen
        ? `确认恢复商家「${merchant.name}」吗？恢复后可继续上架商品、发货和提现。`
        : `确认冻结商家「${merchant.name}」吗？冻结后其商品将停止销售，提现申请将被暂停。`,
    )) return;
    setBusyId(merchant.id);
    onError(null);
    onMessage(null);
    try {
      if (legacy) {
        await request(`/v1/admin/business-center/merchant-applications/${merchant.id}`, {
          method: "PATCH",
          body: JSON.stringify({ status: frozen ? "APPROVED" : "FROZEN" }),
        });
      } else {
        await request(`/v1/admin/merchants/${merchant.id}/${frozen ? "unfreeze" : "freeze"}`, {
          method: "POST",
          body: JSON.stringify({}),
        });
      }
      onMessage(`商家「${merchant.name}」已${actionText}。`);
      await load();
      await onChanged();
    } catch (toggleError) {
      onError(errorText(toggleError, `${actionText}商家失败`));
    } finally {
      setBusyId(null);
    }
  }

  async function deleteMerchant(merchant: Merchant) {
    if (!window.confirm(`确认删除商家「${merchant.name}」吗？仅无商品、订单、结算、提现的空商家可删除，其域名与独立后台会一并删除，不可恢复。有经营数据的商家请改用冻结。`)) return;
    setBusyId(merchant.id);
    onError(null); onMessage(null);
    try {
      await request(`/v1/admin/merchants/${merchant.id}`, { method: "DELETE" });
      onMessage(`商家「${merchant.name}」已删除。`);
      if (detailId === merchant.id) setDetailId(null);
      await load(); await onChanged();
    } catch (e) { onError(errorText(e, "删除商家失败")); }
    finally { setBusyId(null); }
  }

  async function saveCommission(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingCommission) return;
    const form = new FormData(event.currentTarget);
    const rate = Number(form.get("commissionRate"));
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
      onError("佣金率请填写 0 到 100 之间的百分比。");
      return;
    }
    setSubmitting(true);
    onError(null);
    onMessage(null);
    try {
      await request(`/v1/admin/merchants/${editingCommission.id}/commission`, {
        method: "PATCH",
        body: JSON.stringify({ commissionRateBps: Math.round(rate * 100) }),
      });
      onMessage(`商家「${editingCommission.name}」的佣金率已更新为 ${rate}%，新订单按新佣金率结算。`);
      setEditingCommission(null);
      await load();
    } catch (saveError) {
      onError(errorText(saveError, "佣金率保存失败"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div>
      <Toolbar
        query={query}
        setQuery={setQuery}
        onSearch={() => { setPage(1); setKeyword(query.trim()); }}
        status={status}
        setStatus={(value) => { setPage(1); setStatus(value); }}
        statusOptions={[["ACTIVE", "经营中"], ["FROZEN", "已冻结"]]}
        placeholder="搜索商家名称、联系人或邮箱"
      />
      {loading ? <p className="muted">正在加载商家列表…</p> : null}
      {!loading && items.length === 0 ? <p className="empty-note">暂无商家，入驻申请审核通过后会显示在这里。</p> : null}
      {!loading && items.length > 0 ? (
        <ul className="list merchant-list">
          {items.map((merchant) => {
            const frozen = merchant.status === "FROZEN";
            const currency = merchant.currency ?? "CNY";
            return (
              <li key={merchant.id}>
                <div className="merchant-record-main">
                  <strong>{merchant.name}</strong>
                  <small>
                    {merchant.contactName ?? "—"}
                    {merchant.contactEmail ? ` · ${merchant.contactEmail}` : ""}
                    {merchant.contactPhone ? ` · ${merchant.contactPhone}` : ""}
                    {merchant.businessScope ? ` · ${merchant.businessScope}` : ""}
                  </small>
                  <small>
                    佣金率 {commissionText(merchant.commissionRateBps)}
                    {merchant.productCount !== null && merchant.productCount !== undefined
                      ? ` · 商品 ${merchant.productCount} 个（在售 ${merchant.onSaleProductCount ?? 0}）` : ""}
                    {merchant.orderCount !== null && merchant.orderCount !== undefined
                      ? ` · 订单 ${merchant.orderCount} 单` : ""}
                    {merchant.totalSalesMinor !== null && merchant.totalSalesMinor !== undefined
                      ? ` · 累计销售额 ${formatMoney(merchant.totalSalesMinor, currency, locale)}` : ""}
                    {merchant.availableBalanceMinor !== null && merchant.availableBalanceMinor !== undefined
                      ? ` · 可提现 ${formatMoney(merchant.availableBalanceMinor, currency, locale)}` : ""}
                  </small>
                  <small>
                    入驻时间 {formatDateTime(merchant.approvedAt ?? merchant.createdAt, locale)}
                    {merchant.hostname ? <> · 商家域名 <a href={`https://${merchant.hostname}/`} target="_blank" rel="noreferrer">{merchant.hostname}</a></> : " · 未生成域名/独立后台"}
                    {merchant.frozenReason ? ` · 冻结原因：${merchant.frozenReason}` : ""}
                  </small>
                  <div className="inline-actions">
                    <button type="button" onClick={() => setDetailId(detailId === merchant.id ? null : merchant.id)}>
                      {detailId === merchant.id ? "收起详情" : "查看详情"}
                    </button>
                    <button
                      type="button"
                      disabled={busyId === merchant.id}
                      onClick={() => setEditingCommission(merchant)}
                    >
                      设置佣金率
                    </button>
                    <button
                      type="button"
                      disabled={busyId === merchant.id}
                      onClick={() => void toggleFreeze(merchant)}
                    >
                      {frozen ? "恢复经营" : "冻结商家"}
                    </button>
                    {merchant.hostname ? (
                      <a className="button button-secondary" href={`https://${merchant.hostname}/admin`} target="_blank" rel="noreferrer">商家独立后台</a>
                    ) : null}
                    <button type="button" disabled={busyId === merchant.id} onClick={() => void deleteMerchant(merchant)}>
                      删除商家
                    </button>
                  </div>
                </div>
                <span className="status">{label(merchantStatusLabel, merchant.status)}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
      <Pagination page={page} total={total} unit="个商家" onPage={setPage} />
      {detailId ? (
        <MerchantDetail
          key={detailId}
          merchantId={detailId}
          request={request}
          locale={locale}
          onError={onError}
          onMessage={onMessage}
          onChanged={async () => { await load(); await onChanged(); }}
          onClose={() => setDetailId(null)}
        />
      ) : null}

      {editingCommission ? (
        <form className="merchant-form-panel" onSubmit={saveCommission}>
          <h3>设置佣金率：{editingCommission.name}</h3>
          <p className="muted">当前佣金率 {commissionText(editingCommission.commissionRateBps)}，修改后新订单按新佣金率结算，已结算订单不受影响。</p>
          <div className="merchant-form-grid">
            <label>
              平台佣金率（%）
              <input
                name="commissionRate"
                type="number"
                min="0"
                max="100"
                step="0.01"
                required
                inputMode="decimal"
                defaultValue={editingCommission.commissionRateBps ? editingCommission.commissionRateBps / 100 : ""}
                placeholder="例如：10"
              />
            </label>
          </div>
          <div className="inline-actions">
            <button type="submit" className="button button-primary" disabled={submitting}>
              {submitting ? "正在保存…" : "保存佣金率"}
            </button>
            <button type="button" className="button button-secondary" disabled={submitting} onClick={() => setEditingCommission(null)}>取消</button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

function SettlementsTab({ request, locale, onError, onMessage, onChanged }: TabProps) {
  const [view, setView] = useState<"withdrawals" | "settlements">("withdrawals");
  const [withdrawals, setWithdrawals] = useState<WithdrawalRecord[]>([]);
  const [withdrawalTotal, setWithdrawalTotal] = useState(0);
  const [withdrawalPage, setWithdrawalPage] = useState(1);
  const [withdrawalStatus, setWithdrawalStatus] = useState("PENDING");
  const [settlements, setSettlements] = useState<SettlementRecord[]>([]);
  const [settlementTotal, setSettlementTotal] = useState(0);
  const [settlementPage, setSettlementPage] = useState(1);
  const [settlementStatus, setSettlementStatus] = useState("");
  const [query, setQuery] = useState("");
  const [keyword, setKeyword] = useState("");
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<WithdrawalRecord | null>(null);
  const [decision, setDecision] = useState<"APPROVED" | "REJECTED">("APPROVED");
  const [submitting, setSubmitting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      if (view === "withdrawals") {
        const params = new URLSearchParams({ page: String(withdrawalPage), pageSize: String(PAGE_SIZE) });
        if (withdrawalStatus) params.set("status", withdrawalStatus);
        if (keyword) params.set("q", keyword);
        const result = await request<{ items: WithdrawalRecord[]; total?: number }>(
          `/v1/admin/merchants/withdrawals?${params}`,
        );
        setWithdrawals(result.items ?? []);
        setWithdrawalTotal(num(result.total) || (result.items ?? []).length);
      } else {
        const params = new URLSearchParams({ page: String(settlementPage), pageSize: String(PAGE_SIZE) });
        if (settlementStatus) params.set("status", settlementStatus);
        if (keyword) params.set("q", keyword);
        const result = await request<{ items: SettlementRecord[]; total?: number }>(
          `/v1/admin/merchants/settlements?${params}`,
        );
        setSettlements(result.items ?? []);
        setSettlementTotal(num(result.total) || (result.items ?? []).length);
      }
    } catch (loadError) {
      onError(errorText(loadError, view === "withdrawals" ? "提现申请加载失败" : "结算记录加载失败"));
    } finally {
      setLoading(false);
    }
  }, [request, view, withdrawalPage, withdrawalStatus, settlementPage, settlementStatus, keyword, onError]);

  useEffect(() => { void load(); }, [load]);

  async function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!reviewing) return;
    const form = new FormData(event.currentTarget);
    const reviewNote = String(form.get("reviewNote") ?? "").trim() || undefined;
    setSubmitting(true);
    onError(null);
    onMessage(null);
    try {
      await request(`/v1/admin/merchants/withdrawals/${reviewing.id}/review`, {
        method: "POST",
        body: JSON.stringify({ decision, reviewNote }),
      });
      onMessage(decision === "APPROVED"
        ? "提现申请已通过，请按收款账号打款后回来标记已打款。"
        : "提现申请已拒绝，金额已退回商家可提现余额。");
      setReviewing(null);
      await load();
      await onChanged();
    } catch (reviewError) {
      onError(errorText(reviewError, "提现审核处理失败"));
    } finally {
      setSubmitting(false);
    }
  }

  async function reviewSettlement(item: SettlementRecord, status: "APPROVED" | "REJECTED") {
    const reviewNote = status === "REJECTED" ? window.prompt("拒绝原因（商家可见）") ?? undefined : undefined;
    setBusyId(item.id); onError(null); onMessage(null);
    try {
      await request(`/v1/admin/merchant-settlements/${item.id}`, {
        method: "PATCH", body: JSON.stringify({ status, reviewNote }),
      });
      onMessage(status === "APPROVED" ? "结算已通过，计入商家可提现余额。" : "结算已拒绝。");
      await load(); await onChanged();
    } catch (e) { onError(errorText(e, "结算审核失败")); }
    finally { setBusyId(null); }
  }

  async function markPaid(item: WithdrawalRecord) {
    if (!window.confirm(`确认已向商家「${item.merchantName ?? item.merchant?.name ?? ""}」打款 ${formatMoney(item.amountMinor, item.currency ?? "CNY", locale)} 吗？`)) return;
    setBusyId(item.id);
    onError(null);
    onMessage(null);
    try {
      await request(`/v1/admin/merchants/withdrawals/${item.id}/paid`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      onMessage("已标记为已打款。");
      await load();
      await onChanged();
    } catch (paidError) {
      onError(errorText(paidError, "标记已打款失败"));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div>
      <div className="merchant-subtabs" role="tablist" aria-label="结算与提现">
        <button type="button" role="tab" aria-selected={view === "withdrawals"}
          className={view === "withdrawals" ? "active" : ""} onClick={() => setView("withdrawals")}>
          提现审核
        </button>
        <button type="button" role="tab" aria-selected={view === "settlements"}
          className={view === "settlements" ? "active" : ""} onClick={() => setView("settlements")}>
          结算记录
        </button>
      </div>

      {view === "withdrawals" ? (
        <>
          <Toolbar
            query={query}
            setQuery={setQuery}
            onSearch={() => { setWithdrawalPage(1); setKeyword(query.trim()); }}
            status={withdrawalStatus}
            setStatus={(value) => { setWithdrawalPage(1); setWithdrawalStatus(value); }}
            statusOptions={[["PENDING", "待审核"], ["APPROVED", "已通过待打款"], ["PAID", "已打款"], ["REJECTED", "已拒绝"]]}
            placeholder="搜索商家名称"
          />
          {loading ? <p className="muted">正在加载提现申请…</p> : null}
          {!loading && withdrawals.length === 0 ? <p className="empty-note">暂无符合条件的提现申请。</p> : null}
          {!loading && withdrawals.length > 0 ? (
            <ul className="list merchant-list">
              {withdrawals.map((item) => (
                <li key={item.id}>
                  <div className="merchant-record-main">
                    <strong>
                      {item.merchantName ?? item.merchant?.name ?? "商家"} · {formatMoney(item.amountMinor, item.currency ?? "CNY", locale)}
                    </strong>
                    <small>
                      {label(withdrawMethodLabel, item.method ?? "")}
                      {item.accountName ? ` · 收款人 ${item.accountName}` : ""}
                      {item.accountNoMasked || item.accountNo ? ` · 账号 ${item.accountNoMasked ?? item.accountNo}` : ""}
                      {item.bankName ? ` · ${item.bankName}` : ""}
                    </small>
                    <small>
                      申请于 {formatDateTime(item.createdAt, locale)}
                      {item.reviewedAt ? ` · 审核于 ${formatDateTime(item.reviewedAt, locale)}` : ""}
                      {item.paidAt ? ` · 打款于 ${formatDateTime(item.paidAt, locale)}` : ""}
                      {item.reviewNote ? ` · 审核备注：${item.reviewNote}` : ""}
                    </small>
                    {item.status === "PENDING" ? (
                      <div className="inline-actions">
                        <button type="button" onClick={() => { setReviewing(item); setDecision("APPROVED"); }}>通过审核</button>
                        <button type="button" onClick={() => { setReviewing(item); setDecision("REJECTED"); }}>拒绝提现</button>
                      </div>
                    ) : null}
                    {item.status === "APPROVED" ? (
                      <div className="inline-actions">
                        <button type="button" disabled={busyId === item.id} onClick={() => void markPaid(item)}>
                          {busyId === item.id ? "正在处理…" : "已打款，标记完成"}
                        </button>
                      </div>
                    ) : null}
                  </div>
                  <span className="status">{label(withdrawalStatusLabel, item.status)}</span>
                </li>
              ))}
            </ul>
          ) : null}
          <Pagination page={withdrawalPage} total={withdrawalTotal} unit="笔提现" onPage={setWithdrawalPage} />

          {reviewing ? (
            <form className="merchant-form-panel" onSubmit={review}>
              <h3>
                {decision === "APPROVED" ? "通过" : "拒绝"}提现申请：
                {reviewing.merchantName ?? reviewing.merchant?.name ?? "商家"} {formatMoney(reviewing.amountMinor, reviewing.currency ?? "CNY", locale)}
              </h3>
              <p className="muted">
                收款方式 {label(withdrawMethodLabel, reviewing.method ?? "")}
                {reviewing.accountName ? ` · 收款人 ${reviewing.accountName}` : ""}
                {reviewing.accountNoMasked || reviewing.accountNo ? ` · 账号 ${reviewing.accountNoMasked ?? reviewing.accountNo}` : ""}
                {reviewing.bankName ? ` · ${reviewing.bankName}` : ""}
              </p>
              <div className="merchant-form-grid">
                <label className="merchant-form-wide">
                  审核备注（{decision === "REJECTED" ? "建议填写拒绝原因，商家可见" : "可选，商家可见"}）
                  <textarea name="reviewNote" maxLength={500} rows={3} />
                </label>
              </div>
              <div className="inline-actions">
                <button type="submit" className="button button-primary" disabled={submitting}>
                  {submitting ? "正在处理…" : decision === "APPROVED" ? "确认通过" : "确认拒绝"}
                </button>
                <button type="button" className="button button-secondary" disabled={submitting} onClick={() => setReviewing(null)}>取消</button>
              </div>
            </form>
          ) : null}
        </>
      ) : (
        <>
          <Toolbar
            query={query}
            setQuery={setQuery}
            onSearch={() => { setSettlementPage(1); setKeyword(query.trim()); }}
            status={settlementStatus}
            setStatus={(value) => { setSettlementPage(1); setSettlementStatus(value); }}
            statusOptions={[["PENDING", "待审核"], ["APPROVED", "已通过"], ["REJECTED", "已拒绝"]]}
            placeholder="搜索商家名称或订单号"
          />
          {loading ? <p className="muted">正在加载结算记录…</p> : null}
          {!loading && settlements.length === 0 ? <p className="empty-note">暂无结算记录。</p> : null}
          {!loading && settlements.length > 0 ? (
            <ul className="list merchant-list">
              {settlements.map((item) => {
                const currency = item.currency ?? "CNY";
                return (
                  <li key={item.id}>
                    <div className="merchant-record-main">
                      <strong>
                        {item.merchantName ?? item.merchant?.name ?? "商家"}
                        {item.orderNo ? ` · 订单 ${item.orderNo}` : ""}
                      </strong>
                      <small>
                        {item.grossMinor !== null && item.grossMinor !== undefined ? `销售金额 ${formatMoney(item.grossMinor, currency, locale)} · ` : ""}
                        {item.commissionMinor !== null && item.commissionMinor !== undefined ? `平台佣金 ${formatMoney(item.commissionMinor, currency, locale)} · ` : ""}
                        商家应得 {formatMoney(item.netMinor ?? item.amountMinor ?? 0, currency, locale)}
                      </small>
                      <small>
                        {item.periodStart || item.periodEnd
                          ? `结算周期 ${formatDateTime(item.periodStart, locale)} 至 ${formatDateTime(item.periodEnd, locale)} · `
                          : ""}
                        生成于 {formatDateTime(item.createdAt, locale)}
                        {item.settledAt ? ` · 结算于 ${formatDateTime(item.settledAt, locale)}` : ""}
                        {item.reviewNote ? ` · 审核备注：${item.reviewNote}` : ""}
                      </small>
                      {item.status === "PENDING" ? (
                        <div className="inline-actions">
                          <button type="button" disabled={busyId === item.id} onClick={() => void reviewSettlement(item, "APPROVED")}>通过结算</button>
                          <button type="button" disabled={busyId === item.id} onClick={() => void reviewSettlement(item, "REJECTED")}>拒绝结算</button>
                        </div>
                      ) : null}
                    </div>
                    <span className="status">{label(settlementStatusLabel, item.status)}</span>
                  </li>
                );
              })}
            </ul>
          ) : null}
          <Pagination page={settlementPage} total={settlementTotal} unit="条结算记录" onPage={setSettlementPage} />
        </>
      )}
    </div>
  );
}

interface ForbiddenWord {
  id: string;
  word: string;
  category?: string | null;
  enabled: boolean;
  note?: string | null;
  riskLevel?: string | null;
  action?: string | null;
  createdAt?: string | null;
}

interface ForbiddenStats {
  created: number;
  duplicateSkipped: number;
  invalid: number;
  failed: number;
}

const riskLabel: Record<string, string> = {
  LOW: "低", MEDIUM: "中", HIGH: "高", CRITICAL: "严重",
};
const actionLabel: Record<string, string> = {
  BLOCK: "直接拦截",
  MANUAL_REVIEW: "转人工审核",
  FLAG_ALLOW: "标记风险允许提交",
  REQUIRE_QUALIFICATION: "要求补充经营资质",
};

function statsText(stats: ForbiddenStats): string {
  return `成功新增 ${stats.created} 条，重复跳过 ${stats.duplicateSkipped} 条，无效内容 ${stats.invalid} 条，失败 ${stats.failed} 条`;
}

/**
 * 违禁词总部管理：单个/批量添加（后端按逗号、顿号、分号、换行拆分，
 * 每词一条独立记录）、TXT/CSV 导入、批量启停删除、分类/状态/风险
 * 筛选、分页与命中记录。命中处理方式由规则决定，不一律封禁。
 */
function ForbiddenWordsTab({ request, onError, onMessage }: {
  request: MerchantCenterRequest;
  onError: (text: string | null) => void;
  onMessage: (text: string | null) => void;
}) {
  const [items, setItems] = useState<ForbiddenWord[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [categories, setCategories] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [keyword, setKeyword] = useState("");
  const [category, setCategory] = useState("");
  const [enabledFilter, setEnabledFilter] = useState("");
  const [riskFilter, setRiskFilter] = useState("");
  const [editing, setEditing] = useState<ForbiddenWord | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [hitsFor, setHitsFor] = useState<{ word: string; hits: Array<Record<string, unknown>> } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
      if (keyword) params.set("q", keyword);
      if (category) params.set("category", category);
      if (enabledFilter) params.set("enabled", enabledFilter);
      if (riskFilter) params.set("riskLevel", riskFilter);
      const result = await request<{ items: ForbiddenWord[]; total: number; categories?: string[] }>(
        `/v1/platform/forbidden-words?${params.toString()}`,
      );
      setItems(result.items ?? []);
      setTotal(result.total ?? 0);
      if (result.categories) setCategories(result.categories);
    } catch (loadError) {
      onError(loadError instanceof Error ? loadError.message : "违禁词加载失败");
    } finally {
      setLoading(false);
    }
  }, [request, page, keyword, category, enabledFilter, riskFilter, onError]);

  useEffect(() => { void load(); }, [load]);

  async function run(key: string, action: () => Promise<string>) {
    setBusy(key);
    onError(null);
    onMessage(null);
    try {
      const success = await action();
      onMessage(success);
      setEditing(null);
      setSelected(new Set());
      await load();
    } catch (actionError) {
      onError(actionError instanceof Error ? actionError.message : "违禁词操作失败");
    } finally {
      setBusy(null);
    }
  }

  function rulePayload(form: FormData) {
    return {
      category: String(form.get("category") ?? "").trim() || null,
      note: String(form.get("note") ?? "").trim() || null,
      enabled: form.get("enabled") === "on",
      riskLevel: String(form.get("riskLevel") ?? "MEDIUM"),
      action: String(form.get("action") ?? "MANUAL_REVIEW"),
    };
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const text = String(form.get("word") ?? "").trim();
    if (!text) return;
    if (editing) {
      await run(`edit:${editing.id}`, async () => {
        await request(`/v1/platform/forbidden-words/${editing.id}`, {
          method: "PATCH",
          body: JSON.stringify({ word: text, ...rulePayload(form) }),
        });
        return `违禁词「${text}」已保存`;
      });
    } else {
      await run("create", async () => {
        const result = await request<{ stats: ForbiddenStats }>("/v1/platform/forbidden-words", {
          method: "POST",
          body: JSON.stringify({
            text,
            splitBySpace: form.get("splitBySpace") === "on",
            ...rulePayload(form),
          }),
        });
        formElement.reset();
        return `违禁词添加完成：${statsText(result.stats)}`;
      });
    }
  }

  async function importFile(file: File, form: HTMLFormElement) {
    const format = file.name.toLowerCase().endsWith(".csv") ? "csv" : "txt";
    const content = await file.text();
    const data = new FormData(form);
    await run("import", async () => {
      const result = await request<{ stats: ForbiddenStats }>("/v1/platform/forbidden-words/import", {
        method: "POST",
        body: JSON.stringify({
          content,
          format,
          splitBySpace: data.get("splitBySpace") === "on",
          ...rulePayload(data),
        }),
      });
      return `文件导入完成：${statsText(result.stats)}`;
    });
  }

  async function batch(operation: "delete" | "enable" | "disable") {
    const ids = [...selected];
    if (ids.length === 0) return;
    const labelText = operation === "delete" ? "删除" : operation === "enable" ? "启用" : "停用";
    if (!window.confirm(`确认批量${labelText}选中的 ${ids.length} 条违禁词吗？`)) return;
    await run(`batch:${operation}`, async () => {
      const result = await request<{ affected: number }>("/v1/platform/forbidden-words/batch", {
        method: "POST",
        body: JSON.stringify({ ids, operation }),
      });
      return `已批量${labelText} ${result.affected} 条违禁词`;
    });
  }

  async function showHits(item: ForbiddenWord) {
    setBusy(`hits:${item.id}`);
    onError(null);
    try {
      const result = await request<{ hits: Array<Record<string, unknown>> }>(
        `/v1/platform/forbidden-words/${item.id}/hits`,
      );
      setHitsFor({ word: item.word, hits: result.hits ?? [] });
    } catch (hitsError) {
      onError(hitsError instanceof Error ? hitsError.message : "命中记录加载失败");
    } finally {
      setBusy(null);
    }
  }

  const allSelected = items.length > 0 && items.every((item) => selected.has(item.id));

  return (
    <div>
      <p className="muted">
        商家名称、联系人、经营范围或域名前缀命中启用违禁词时，按该词的处理方式执行：
        直接拦截、转人工审核、标记风险允许提交或要求补充经营资质；未命中则提交即自动通过。
        总部规则对所有分站统一生效，分站不能修改。停用或删除只影响之后的申请。
      </p>
      <form className="merchant-form-panel" onSubmit={submit} key={editing?.id ?? "new"}>
        <h3>{editing ? `编辑违禁词：${editing.word}` : "添加违禁词（单个或批量）"}</h3>
        <div className="merchant-form-grid">
          <label className="merchant-form-wide">
            {editing ? "违禁词" : "关键词（可粘贴多个，用逗号、顿号、分号或换行分隔，每词一条独立记录）"}
            {editing ? (
              <input name="word" required maxLength={64} defaultValue={editing.word} />
            ) : (
              <textarea
                name="word"
                required
                rows={5}
                placeholder={"例如：\n黑产,灰产,黑灰产\n诈骗，洗钱，跑分"}
              />
            )}
          </label>
          <label>分类（可选）<input name="category" maxLength={60} defaultValue={editing?.category ?? ""} placeholder="例如：黑灰产及非法交易" /></label>
          <label>
            风险等级
            <select name="riskLevel" defaultValue={editing?.riskLevel ?? "MEDIUM"}>
              {Object.entries(riskLabel).map(([value, text]) => (
                <option key={value} value={value}>{text}</option>
              ))}
            </select>
          </label>
          <label>
            命中处理方式
            <select name="action" defaultValue={editing?.action ?? "MANUAL_REVIEW"}>
              {Object.entries(actionLabel).map(([value, text]) => (
                <option key={value} value={value}>{text}</option>
              ))}
            </select>
          </label>
          <label className="merchant-form-wide">备注（可选）<input name="note" maxLength={500} defaultValue={editing?.note ?? ""} /></label>
          <label>
            <input name="enabled" type="checkbox" defaultChecked={editing?.enabled ?? true} /> 启用
          </label>
          {!editing ? (
            <label>
              <input name="splitBySpace" type="checkbox" /> 同时按空格分隔（不勾选则保留含空格的词组）
            </label>
          ) : null}
        </div>
        <div className="inline-actions">
          <button type="submit" className="button button-primary" disabled={busy !== null}>
            {busy ? "正在保存…" : editing ? "保存修改" : "添加违禁词"}
          </button>
          {editing ? (
            <button type="button" className="button button-secondary" onClick={() => setEditing(null)}>取消编辑</button>
          ) : (
            <label className="button button-secondary">
              导入 TXT/CSV 文件
              <input
                type="file"
                accept=".txt,.csv,text/plain,text/csv"
                hidden
                disabled={busy !== null}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  const form = event.target.closest("form");
                  event.target.value = "";
                  if (file && form) void importFile(file, form);
                }}
              />
            </label>
          )}
        </div>
      </form>

      <div className="inline-actions">
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索违禁词"
          aria-label="搜索违禁词"
        />
        <button
          type="button"
          className="button button-secondary"
          onClick={() => { setPage(1); setKeyword(query.trim()); }}
        >
          搜索
        </button>
        <select
          value={category}
          aria-label="按分类筛选"
          onChange={(event) => { setPage(1); setCategory(event.target.value); }}
        >
          <option value="">全部分类</option>
          {categories.map((item) => <option key={item} value={item}>{item}</option>)}
        </select>
        <select
          value={enabledFilter}
          aria-label="按启用状态筛选"
          onChange={(event) => { setPage(1); setEnabledFilter(event.target.value); }}
        >
          <option value="">全部状态</option>
          <option value="true">启用中</option>
          <option value="false">已停用</option>
        </select>
        <select
          value={riskFilter}
          aria-label="按风险等级筛选"
          onChange={(event) => { setPage(1); setRiskFilter(event.target.value); }}
        >
          <option value="">全部风险等级</option>
          {Object.entries(riskLabel).map(([value, text]) => (
            <option key={value} value={value}>{text}</option>
          ))}
        </select>
      </div>

      <div className="inline-actions">
        <label>
          <input
            type="checkbox"
            checked={allSelected}
            onChange={(event) => setSelected(event.target.checked ? new Set(items.map((item) => item.id)) : new Set())}
          /> 全选本页
        </label>
        <span className="muted">已选 {selected.size} 条，共 {total} 条</span>
        <button type="button" className="button button-secondary" disabled={busy !== null || selected.size === 0} onClick={() => void batch("enable")}>批量启用</button>
        <button type="button" className="button button-secondary" disabled={busy !== null || selected.size === 0} onClick={() => void batch("disable")}>批量停用</button>
        <button type="button" className="button button-secondary" disabled={busy !== null || selected.size === 0} onClick={() => void batch("delete")}>批量删除</button>
      </div>

      {hitsFor ? (
        <div className="merchant-form-panel">
          <h3>「{hitsFor.word}」命中记录（{hitsFor.hits.length} 条）</h3>
          {hitsFor.hits.length === 0 ? <p className="empty-note">暂无命中记录。</p> : (
            <ul className="list merchant-list">
              {hitsFor.hits.map((hit, index) => (
                <li key={index}>
                  <div className="merchant-record-main">
                    <strong>{String(hit.applicationName ?? "商家申请")}</strong>
                    <small>
                      状态：{String(hit.applicationStatus ?? "-")} · 命中字段：{String(hit.field ?? "-")}
                      {" "}· 处理：{actionLabel[String(hit.action ?? "")] ?? String(hit.action ?? "-")}
                      {" "}· {hit.createdAt ? new Date(String(hit.createdAt)).toLocaleString() : ""}
                    </small>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <button type="button" className="button button-secondary" onClick={() => setHitsFor(null)}>关闭命中记录</button>
        </div>
      ) : null}

      {loading ? <p className="muted">正在加载违禁词…</p> : null}
      {!loading && items.length === 0 ? <p className="empty-note">暂无符合条件的违禁词。</p> : null}
      {!loading && items.length > 0 ? (
        <ul className="list merchant-list">
          {items.map((item) => (
            <li key={item.id}>
              <input
                type="checkbox"
                aria-label={`选择违禁词 ${item.word}`}
                checked={selected.has(item.id)}
                onChange={(event) => {
                  const next = new Set(selected);
                  if (event.target.checked) next.add(item.id); else next.delete(item.id);
                  setSelected(next);
                }}
              />
              <div className="merchant-record-main">
                <strong>{item.word}</strong>
                <small>
                  {item.category ? `分类：${item.category} · ` : ""}
                  风险：{riskLabel[item.riskLevel ?? "MEDIUM"] ?? item.riskLevel} ·{" "}
                  {item.enabled ? `启用中，命中${actionLabel[item.action ?? "MANUAL_REVIEW"] ?? item.action}` : "已停用"}
                  {item.note ? ` · ${item.note}` : ""}
                </small>
                <div className="inline-actions">
                  <button type="button" disabled={busy !== null} onClick={() => setEditing(item)}>编辑</button>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void run(`toggle:${item.id}`, async () => {
                      await request(`/v1/platform/forbidden-words/${item.id}`, {
                        method: "PATCH", body: JSON.stringify({ enabled: !item.enabled }),
                      });
                      return item.enabled ? `违禁词「${item.word}」已停用` : `违禁词「${item.word}」已启用`;
                    })}
                  >
                    {item.enabled ? "停用" : "启用"}
                  </button>
                  <button type="button" disabled={busy !== null} onClick={() => void showHits(item)}>命中记录</button>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => {
                      if (!window.confirm(`确认删除违禁词「${item.word}」吗？之后的申请命中该词将不再处理。`)) return;
                      void run(`delete:${item.id}`, async () => {
                        await request(`/v1/platform/forbidden-words/${item.id}`, { method: "DELETE" });
                        return `违禁词「${item.word}」已删除`;
                      });
                    }}
                  >
                    删除
                  </button>
                </div>
              </div>
              <span className="status">{item.enabled ? "启用" : "停用"}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <Pagination page={page} total={total} unit="条违禁词" onPage={setPage} />
    </div>
  );
}

interface MerchantProduct {
  id: string; name: string; sku: string; status: string; priceMinor: number;
  currency?: string | null; stock: number; kind?: string | null; createdAt: string;
  images?: Array<{ url: string }> | null;
}
interface MerchantOrderView {
  id: string; orderNo: string; status: string; email: string; currency: string;
  merchantSubtotalMinor: number; createdAt: string; paidAt?: string | null;
  items: Array<{ id: string; productName: string; quantity: number; lineTotalMinor: number }>;
  shippingNote?: { note?: string | null; carrier?: string | null; trackingNumber?: string | null } | null;
}
interface MerchantDetailData {
  merchant: Merchant;
  application?: MerchantApplication | null;
  shop?: { id: string; slug: string; name: string; status: string } | null;
  domain?: { hostname: string; domainStatus: string; verificationStatus: string; sslStatus: string; sslExpiresAt?: string | null } | null;
  backendUrl?: string | null;
  shopUrl?: string | null;
  products: MerchantProduct[];
  orders: MerchantOrderView[];
  settlements: SettlementRecord[];
  withdrawals: WithdrawalRecord[];
  balances: Array<{ currency: string; approvedNetMinor: number; pendingSettlementNetMinor: number; withdrawalHeldMinor: number; withdrawalPaidMinor: number; availableMinor: number }>;
  stats: Record<string, number> & { currency?: string };
}

const orderStatusLabel: Record<string, string> = {
  PENDING_PAYMENT: "待付款", PAID: "已付款", PROCESSING: "处理中", FULFILLED: "已完成",
  CANCELLED: "已取消", EXPIRED: "已过期", REFUNDED: "已退款", PARTIALLY_REFUNDED: "部分退款",
};
const productStatusLabel: Record<string, string> = { ACTIVE: "在售", DRAFT: "草稿/下架", ARCHIVED: "已归档" };

/** 商家详情：资料编辑、商品、订单、结算提现、域名与独立后台，一页处理。 */
function MerchantDetail({ merchantId, request, locale, onError, onMessage, onChanged, onClose }: {
  merchantId: string;
  request: MerchantCenterRequest;
  locale: SupportedLocale;
  onError: (t: string | null) => void;
  onMessage: (t: string | null) => void;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const [data, setData] = useState<MerchantDetailData | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [section, setSection] = useState<"overview" | "products" | "orders" | "finance" | "domain">("overview");
  const [shipOrder, setShipOrder] = useState<MerchantOrderView | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await request<MerchantDetailData>(`/v1/admin/merchants/${merchantId}`));
    } catch (e) {
      onError(errorText(e, "商家详情加载失败"));
    } finally { setLoading(false); }
  }, [request, merchantId, onError]);

  useEffect(() => { void load(); }, [load]);

  async function run(key: string, action: () => Promise<unknown>, success: string) {
    setBusy(key); onError(null); onMessage(null);
    try {
      await action();
      onMessage(success);
      await load(); await onChanged();
    } catch (e) { onError(errorText(e, "操作失败")); }
    finally { setBusy(null); }
  }

  if (loading && !data) return <div className="merchant-form-panel"><p className="muted">正在加载商家详情…</p></div>;
  if (!data) return null;
  const m = data.merchant;
  const currency = data.stats.currency ?? "CNY";
  const frozen = m.status === "FROZEN";

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const f = new FormData(event.currentTarget);
    const rate = Number(f.get("commissionRate"));
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) { onError("佣金率请填写 0 到 100 之间的百分比。"); return; }
    await run("profile", () => request(`/v1/admin/merchants/${merchantId}`, {
      method: "PATCH",
      body: JSON.stringify({
        name: String(f.get("name") ?? "").trim(),
        contactName: String(f.get("contactName") ?? "").trim(),
        contactEmail: String(f.get("contactEmail") ?? "").trim(),
        contactPhone: String(f.get("contactPhone") ?? "").trim(),
        businessScope: String(f.get("businessScope") ?? "").trim(),
        announcement: String(f.get("announcement") ?? "").trim(),
        defaultCarrier: String(f.get("defaultCarrier") ?? "").trim(),
        commissionRateBps: Math.round(rate * 100),
      }),
    }), "商家资料已保存");
  }

  return (
    <div className="merchant-detail" aria-label={`商家详情 ${m.name}`}>
      <div className="panel-head">
        <div>
          <h3>{m.name} <span className="status">{label(merchantStatusLabel, m.status)}</span></h3>
          <p className="muted">
            {m.contactName} · {m.contactEmail}{m.contactPhone ? ` · ${m.contactPhone}` : ""}
            {m.hostname ? <> · <a href={`https://${m.hostname}/`} target="_blank" rel="noreferrer">{m.hostname}</a></> : " · 未生成域名"}
            {m.frozenReason ? ` · 冻结原因：${m.frozenReason}` : ""}
          </p>
        </div>
        <div className="inline-actions">
          <button type="button" className="button button-secondary" onClick={() => void load()}>刷新详情</button>
          <button type="button" className="button button-secondary" onClick={onClose}>关闭</button>
        </div>
      </div>

      <div className="stats-grid merchant-stats">
        <div><small>商品（在售）</small><strong>{data.stats.productCount}（{data.stats.onSaleProductCount}）</strong></div>
        <div><small>订单（已付款）</small><strong>{data.stats.orderCount}（{data.stats.paidOrderCount}）</strong></div>
        <div><small>累计销售额</small><strong>{formatMoney(num(data.stats.totalSalesMinor), currency, locale)}</strong></div>
        <div><small>平台佣金 {commissionText(m.commissionRateBps)}</small><strong>{formatMoney(num(data.stats.totalCommissionMinor), currency, locale)}</strong></div>
        <div><small>商家应得</small><strong>{formatMoney(num(data.stats.totalNetMinor), currency, locale)}</strong></div>
        <div><small>可提现余额</small><strong>{formatMoney(num(data.stats.availableBalanceMinor), currency, locale)}</strong></div>
        <div><small>待审核结算</small><strong>{data.stats.pendingSettlementCount} 笔</strong></div>
        <div><small>待审核提现</small><strong>{data.stats.pendingWithdrawalCount} 笔</strong></div>
      </div>

      <nav className="merchant-subtabs" aria-label="商家详情菜单">
        {([["overview", "资料编辑"], ["products", `商品 ${data.products.length}`], ["orders", `订单 ${data.orders.length}`], ["finance", "结算与提现"], ["domain", "域名与独立后台"]] as const).map(([id, text]) => (
          <button key={id} type="button" className={section === id ? "active" : ""} onClick={() => setSection(id)}>{text}</button>
        ))}
      </nav>

      {section === "overview" ? (
        <>
          <form className="merchant-form-panel" onSubmit={saveProfile} key={m.updatedAt ?? m.id}>
            <h3>编辑商家资料</h3>
            <div className="merchant-form-grid">
              <label>商家名称<input name="name" required maxLength={120} defaultValue={m.name} /></label>
              <label>联系人<input name="contactName" required maxLength={80} defaultValue={m.contactName ?? ""} /></label>
              <label>联系邮箱<input name="contactEmail" type="email" required defaultValue={m.contactEmail ?? ""} /></label>
              <label>联系电话<input name="contactPhone" maxLength={40} defaultValue={m.contactPhone ?? ""} /></label>
              <label>平台佣金率（%）<input name="commissionRate" type="number" min="0" max="100" step="0.01" required defaultValue={m.commissionRateBps ? m.commissionRateBps / 100 : 0} /></label>
              <label>默认承运商<input name="defaultCarrier" maxLength={80} defaultValue={m.defaultCarrier ?? ""} /></label>
              <label className="merchant-form-wide">经营范围<input name="businessScope" maxLength={500} defaultValue={m.businessScope ?? ""} /></label>
              <label className="merchant-form-wide">店铺公告<textarea name="announcement" maxLength={1000} rows={2} defaultValue={m.announcement ?? ""} /></label>
            </div>
            <p className="muted">
              入驻申请：{data.application ? `${label(applicationStatusLabel, data.application.status)}${data.application.reviewMode === "AUTO" ? "（自动通过）" : ""} · 提交于 ${formatDateTime(data.application.createdAt, locale)}` : "无申请记录"}
              {m.payoutAccountMasked ? ` · 默认收款 ${label(withdrawMethodLabel, m.payoutMethod ?? "")} ${m.payoutAccountName ?? ""} ${m.payoutAccountMasked}` : " · 未设置默认收款账号"}
            </p>
            <div className="inline-actions">
              <button type="submit" className="button button-primary" disabled={busy !== null}>{busy === "profile" ? "正在保存…" : "保存资料"}</button>
              <button type="button" disabled={busy !== null} onClick={() => {
                const reason = frozen ? undefined : window.prompt("冻结原因（可选，商家可见）") ?? undefined;
                if (!window.confirm(frozen ? `确认恢复商家「${m.name}」吗？` : `确认冻结商家「${m.name}」吗？其商品将下架、独立店铺暂停。`)) return;
                void run("freeze", () => request(`/v1/admin/merchants/${merchantId}/${frozen ? "unfreeze" : "freeze"}`, {
                  method: "POST", body: JSON.stringify({ reason }),
                }), frozen ? "商家已恢复经营" : "商家已冻结");
              }}>{frozen ? "恢复经营" : "冻结商家"}</button>
            </div>
          </form>
        </>
      ) : null}

      {section === "products" ? (
        data.products.length === 0 ? <p className="empty-note">该商家暂无商品。</p> : (
          <ul className="list merchant-list">
            {data.products.map((p) => (
              <li key={p.id}>
                {p.images?.[0]?.url ? <img className="merchant-thumb" src={p.images[0].url} alt="" /> : null}
                <div className="merchant-record-main">
                  <strong>{p.name}</strong>
                  <small>SKU {p.sku} · {formatMoney(p.priceMinor, p.currency ?? currency, locale)} · 库存 {p.stock >= 999999999 ? "不限" : p.stock} · {formatDateTime(p.createdAt, locale)}</small>
                  <div className="inline-actions">
                    {p.status !== "ACTIVE" ? (
                      <button type="button" disabled={busy !== null || frozen} title={frozen ? "商家已冻结，不能上架" : ""} onClick={() => void run(`p:${p.id}`, () => request(`/v1/admin/merchants/${merchantId}/products/${p.id}/status`, { method: "POST", body: JSON.stringify({ status: "ACTIVE" }) }), `商品「${p.name}」已上架`)}>上架</button>
                    ) : (
                      <button type="button" disabled={busy !== null} onClick={() => void run(`p:${p.id}`, () => request(`/v1/admin/merchants/${merchantId}/products/${p.id}/status`, { method: "POST", body: JSON.stringify({ status: "DRAFT" }) }), `商品「${p.name}」已下架`)}>下架</button>
                    )}
                    {p.status !== "ARCHIVED" ? (
                      <button type="button" disabled={busy !== null} onClick={() => {
                        if (!window.confirm(`确认归档商品「${p.name}」吗？归档后不在商家店铺展示，历史订单保留。`)) return;
                        void run(`p:${p.id}`, () => request(`/v1/admin/merchants/${merchantId}/products/${p.id}/status`, { method: "POST", body: JSON.stringify({ status: "ARCHIVED" }) }), `商品「${p.name}」已归档`);
                      }}>归档</button>
                    ) : null}
                  </div>
                </div>
                <span className="status">{label(productStatusLabel, p.status)}</span>
              </li>
            ))}
          </ul>
        )
      ) : null}

      {section === "orders" ? (
        data.orders.length === 0 ? <p className="empty-note">该商家暂无订单。</p> : (
          <>
            <ul className="list merchant-list">
              {data.orders.map((o) => (
                <li key={o.id}>
                  <div className="merchant-record-main">
                    <strong>订单 {o.orderNo} · 商家金额 {formatMoney(o.merchantSubtotalMinor, o.currency, locale)}</strong>
                    <small>{o.email} · {o.items.map((i) => `${i.productName} ×${i.quantity}`).join("、")}</small>
                    <small>
                      {formatDateTime(o.createdAt, locale)}{o.paidAt ? ` · 付款于 ${formatDateTime(o.paidAt, locale)}` : ""}
                      {o.shippingNote?.carrier || o.shippingNote?.trackingNumber ? ` · 发货 ${o.shippingNote.carrier ?? ""} ${o.shippingNote.trackingNumber ?? ""}` : ""}
                      {o.shippingNote?.note ? ` · 备注：${o.shippingNote.note}` : ""}
                    </small>
                    <div className="inline-actions">
                      <button type="button" onClick={() => setShipOrder(o)}>填写发货备注</button>
                      {["PAID", "PROCESSING", "FULFILLED"].includes(o.status) ? (
                        <button type="button" disabled={busy !== null} onClick={() => void run(`gen:${o.id}`, () => request(`/v1/admin/merchants/${merchantId}/settlements/generate`, { method: "POST", body: JSON.stringify({ orderId: o.id }) }), "该订单结算单已生成（已生成过的会跳过）")}>生成结算</button>
                      ) : null}
                    </div>
                  </div>
                  <span className="status">{label(orderStatusLabel, o.status)}</span>
                </li>
              ))}
            </ul>
            {shipOrder ? (
              <form className="merchant-form-panel" onSubmit={(event) => {
                event.preventDefault();
                const f = new FormData(event.currentTarget);
                void run("ship", () => request(`/v1/admin/merchants/${merchantId}/orders/${shipOrder.id}/shipping-note`, {
                  method: "PUT",
                  body: JSON.stringify({
                    carrier: String(f.get("carrier") ?? "").trim() || undefined,
                    trackingNumber: String(f.get("trackingNumber") ?? "").trim() || undefined,
                    note: String(f.get("note") ?? "").trim() || undefined,
                  }),
                }), "发货备注已保存").then(() => setShipOrder(null));
              }}>
                <h3>发货备注：订单 {shipOrder.orderNo}</h3>
                <div className="merchant-form-grid">
                  <label>承运商<input name="carrier" maxLength={80} defaultValue={shipOrder.shippingNote?.carrier ?? m.defaultCarrier ?? ""} /></label>
                  <label>运单号<input name="trackingNumber" maxLength={80} defaultValue={shipOrder.shippingNote?.trackingNumber ?? ""} /></label>
                  <label className="merchant-form-wide">备注<textarea name="note" maxLength={1000} rows={2} defaultValue={shipOrder.shippingNote?.note ?? ""} /></label>
                </div>
                <div className="inline-actions">
                  <button type="submit" className="button button-primary" disabled={busy !== null}>保存发货备注</button>
                  <button type="button" className="button button-secondary" onClick={() => setShipOrder(null)}>取消</button>
                </div>
              </form>
            ) : null}
          </>
        )
      ) : null}

      {section === "finance" ? (
        <>
          <div className="inline-actions">
            <button type="button" className="button button-primary" disabled={busy !== null} onClick={() => void run("gen-all", () => request(`/v1/admin/merchants/${merchantId}/settlements/generate`, { method: "POST", body: JSON.stringify({}) }), "已扫描已付款订单生成结算单（重复订单自动跳过）")}>
              生成全部待结算订单
            </button>
          </div>
          {data.balances.map((b) => (
            <p key={b.currency} className="muted">
              {b.currency}：已审核应得 {formatMoney(b.approvedNetMinor, b.currency, locale)} · 待审核结算 {formatMoney(b.pendingSettlementNetMinor, b.currency, locale)} · 提现占用 {formatMoney(b.withdrawalHeldMinor, b.currency, locale)} · 已打款 {formatMoney(b.withdrawalPaidMinor, b.currency, locale)} · 可提现 {formatMoney(b.availableMinor, b.currency, locale)}
            </p>
          ))}
          <h3>结算记录</h3>
          {data.settlements.length === 0 ? <p className="empty-note">暂无结算记录，订单付款后点上方按钮生成。</p> : (
            <ul className="list merchant-list">
              {data.settlements.map((s) => (
                <li key={s.id}>
                  <div className="merchant-record-main">
                    <strong>订单 {s.orderNo ?? "—"} · 应得 {formatMoney(s.netMinor ?? 0, s.currency ?? currency, locale)}</strong>
                    <small>销售 {formatMoney(s.grossMinor ?? 0, s.currency ?? currency, locale)} · 佣金 {formatMoney(s.commissionMinor ?? 0, s.currency ?? currency, locale)} · {formatDateTime(s.createdAt, locale)}{s.reviewNote ? ` · ${s.reviewNote}` : ""}</small>
                    {s.status === "PENDING" ? (
                      <div className="inline-actions">
                        <button type="button" disabled={busy !== null} onClick={() => void run(`s:${s.id}`, () => request(`/v1/admin/merchant-settlements/${s.id}`, { method: "PATCH", body: JSON.stringify({ status: "APPROVED" }) }), "结算已通过，计入商家可提现余额")}>通过结算</button>
                        <button type="button" disabled={busy !== null} onClick={() => {
                          const note = window.prompt("拒绝原因（商家可见）") ?? undefined;
                          void run(`s:${s.id}`, () => request(`/v1/admin/merchant-settlements/${s.id}`, { method: "PATCH", body: JSON.stringify({ status: "REJECTED", reviewNote: note }) }), "结算已拒绝");
                        }}>拒绝结算</button>
                      </div>
                    ) : null}
                  </div>
                  <span className="status">{label(settlementStatusLabel, s.status)}</span>
                </li>
              ))}
            </ul>
          )}
          <h3>提现记录</h3>
          {data.withdrawals.length === 0 ? <p className="empty-note">暂无提现申请。</p> : (
            <ul className="list merchant-list">
              {data.withdrawals.map((w) => (
                <li key={w.id}>
                  <div className="merchant-record-main">
                    <strong>{formatMoney(w.amountMinor, w.currency ?? currency, locale)} · {label(withdrawMethodLabel, w.method ?? "")}</strong>
                    <small>{w.accountName ?? ""} {w.accountNoMasked ?? ""} · 申请于 {formatDateTime(w.createdAt, locale)}{w.reviewNote ? ` · ${w.reviewNote}` : ""}</small>
                    {w.status === "PENDING" ? (
                      <div className="inline-actions">
                        <button type="button" disabled={busy !== null} onClick={() => void run(`w:${w.id}`, () => request(`/v1/admin/merchants/withdrawals/${w.id}/review`, { method: "POST", body: JSON.stringify({ decision: "APPROVED" }) }), "提现已通过，请线下打款后标记已打款")}>通过提现</button>
                        <button type="button" disabled={busy !== null} onClick={() => {
                          const note = window.prompt("拒绝原因（商家可见）") ?? undefined;
                          void run(`w:${w.id}`, () => request(`/v1/admin/merchants/withdrawals/${w.id}/review`, { method: "POST", body: JSON.stringify({ decision: "REJECTED", reviewNote: note }) }), "提现已拒绝，金额退回可提现余额");
                        }}>拒绝提现</button>
                      </div>
                    ) : null}
                    {w.status === "APPROVED" ? (
                      <div className="inline-actions">
                        <button type="button" disabled={busy !== null} onClick={() => {
                          if (!window.confirm(`确认已线下打款 ${formatMoney(w.amountMinor, w.currency ?? currency, locale)} 吗？`)) return;
                          void run(`w:${w.id}`, () => request(`/v1/admin/merchants/withdrawals/${w.id}/paid`, { method: "POST", body: JSON.stringify({}) }), "已标记已打款");
                        }}>已打款，标记完成</button>
                      </div>
                    ) : null}
                  </div>
                  <span className="status">{label(withdrawalStatusLabel, w.status)}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}

      {section === "domain" ? (
        <div className="merchant-form-panel">
          <h3>商家域名与独立后台</h3>
          {m.hostname ? (
            <>
              <p className="muted">
                商家店铺：<a href={data.shopUrl ?? `https://${m.hostname}/`} target="_blank" rel="noreferrer">{m.hostname}</a>
                {" · "}独立后台：<a href={data.backendUrl ?? `https://${m.hostname}/admin`} target="_blank" rel="noreferrer">{m.hostname}/admin</a>
              </p>
              <p className="muted">
                店铺状态 {data.shop?.status ?? "—"}（标识 {data.shop?.slug ?? "—"}）· 域名状态 {data.domain?.domainStatus ?? "—"} · 验证 {data.domain?.verificationStatus ?? "—"} · SSL {data.domain?.sslStatus ?? "—"}
                {data.domain?.sslExpiresAt ? `（到期 ${formatDateTime(data.domain.sslExpiresAt, locale)}）` : "（通配证书未就绪时 HTTPS 以实际签发为准）"}
              </p>
              <form onSubmit={(event) => {
                event.preventDefault();
                const prefix = String(new FormData(event.currentTarget).get("prefix") ?? "").trim();
                if (!window.confirm(`确认把商家域名改为 ${prefix}.${m.domainSuffix ?? "llxqy.online"} 吗？旧域名将失效。`)) return;
                void run("domain", () => request(`/v1/admin/merchants/${merchantId}/domain`, { method: "PATCH", body: JSON.stringify({ prefix }) }), "商家域名已修改");
              }}>
                <div className="merchant-form-grid">
                  <label>域名前缀（后缀 {m.domainSuffix ?? "llxqy.online"} 不变）
                    <input name="prefix" required pattern="[a-z0-9][a-z0-9-]{1,30}" defaultValue={m.hostname.split(".")[0]} />
                  </label>
                </div>
                <button type="submit" className="button button-primary" disabled={busy !== null}>修改域名前缀</button>
              </form>
            </>
          ) : (
            <>
              <p className="muted">该商家尚未生成商家域名（.llxqy.online）与独立后台，补生成后商家可用自己的域名经营并登录独立后台。</p>
              <button type="button" className="button button-primary" disabled={busy !== null} onClick={() => void run("provision", () => request(`/v1/admin/merchants/${merchantId}/domain/provision`, { method: "POST", body: JSON.stringify({}) }), "商家域名与独立后台已生成")}>
                补生成域名与独立后台
              </button>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
