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
  pendingApplications: number;
  totalSalesMinor: number;
  totalCommissionMinor: number;
  pendingWithdrawals: number;
  pendingWithdrawalMinor: number;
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
        pendingApplications: num(raw.pendingApplications),
        totalSalesMinor: num(raw.totalSalesMinor),
        totalCommissionMinor: num(raw.totalCommissionMinor),
        pendingWithdrawals: num(raw.pendingWithdrawals),
        pendingWithdrawalMinor: num(raw.pendingWithdrawalMinor),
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
          pendingApplications: applications.filter((item) => item.status === "PENDING").length,
          totalSalesMinor: 0,
          totalCommissionMinor: 0,
          pendingWithdrawals: 0,
          pendingWithdrawalMinor: 0,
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
              <div><small>商家累计销售额</small><strong>{formatMoney(stats.totalSalesMinor, stats.currency, locale)}</strong></div>
              <div><small>累计平台佣金</small><strong>{formatMoney(stats.totalCommissionMinor, stats.currency, locale)}</strong></div>
              <div><small>待审核提现</small><strong>{stats.pendingWithdrawals} 笔</strong></div>
              <div><small>待审核提现金额</small><strong>{formatMoney(stats.pendingWithdrawalMinor, stats.currency, locale)}</strong></div>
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
                  <small>入驻时间 {formatDateTime(merchant.approvedAt ?? merchant.createdAt, locale)}</small>
                  <div className="inline-actions">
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
                  </div>
                </div>
                <span className="status">{label(merchantStatusLabel, merchant.status)}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
      <Pagination page={page} total={total} unit="个商家" onPage={setPage} />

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
            statusOptions={[["PENDING", "待结算"], ["SETTLED", "已结算"], ["AVAILABLE", "可提现"], ["FROZEN", "已冻结"], ["REVERSED", "已冲正"]]}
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
                      </small>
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
  createdAt?: string | null;
}

/** 违禁词总部 CRUD：命中启用词的商家申请不自动通过、转人工审核。 */
function ForbiddenWordsTab({ request, onError, onMessage }: {
  request: MerchantCenterRequest;
  onError: (text: string | null) => void;
  onMessage: (text: string | null) => void;
}) {
  const [items, setItems] = useState<ForbiddenWord[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<ForbiddenWord | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : "";
      const result = await request<{ items: ForbiddenWord[] }>(`/v1/platform/forbidden-words${params}`);
      setItems(result.items ?? []);
    } catch (loadError) {
      onError(loadError instanceof Error ? loadError.message : "违禁词加载失败");
    } finally {
      setLoading(false);
    }
  }, [request, query, onError]);

  useEffect(() => { void load(); }, [load]);

  async function run(key: string, action: () => Promise<unknown>, success: string) {
    setBusy(key);
    onError(null);
    onMessage(null);
    try {
      await action();
      onMessage(success);
      setEditing(null);
      await load();
    } catch (actionError) {
      onError(actionError instanceof Error ? actionError.message : "违禁词操作失败");
    } finally {
      setBusy(null);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const payload = {
      word: String(form.get("word") ?? "").trim(),
      category: String(form.get("category") ?? "").trim() || null,
      note: String(form.get("note") ?? "").trim() || null,
      enabled: form.get("enabled") === "on",
    };
    if (!payload.word) return;
    if (editing) {
      await run(`edit:${editing.id}`, () => request(`/v1/platform/forbidden-words/${editing.id}`, {
        method: "PATCH", body: JSON.stringify(payload),
      }), `违禁词「${payload.word}」已保存`);
    } else {
      await run("create", () => request("/v1/platform/forbidden-words", {
        method: "POST", body: JSON.stringify(payload),
      }), `违禁词「${payload.word}」已添加，命中申请将转人工审核`);
      event.currentTarget.reset();
    }
  }

  return (
    <div>
      <p className="muted">
        商家名称、联系人、经营范围或域名前缀命中任一启用违禁词时，申请不自动通过、转人工审核；
        未命中则提交即自动通过并生成商家域名与独立后台。停用或删除只影响之后的申请。
      </p>
      <form className="merchant-form-panel" onSubmit={submit} key={editing?.id ?? "new"}>
        <h3>{editing ? `编辑违禁词：${editing.word}` : "添加违禁词"}</h3>
        <div className="merchant-form-grid">
          <label>违禁词<input name="word" required maxLength={64} defaultValue={editing?.word ?? ""} /></label>
          <label>分类（可选）<input name="category" maxLength={60} defaultValue={editing?.category ?? ""} placeholder="例如：违禁经营" /></label>
          <label className="merchant-form-wide">备注（可选）<input name="note" maxLength={500} defaultValue={editing?.note ?? ""} /></label>
          <label>
            <input name="enabled" type="checkbox" defaultChecked={editing?.enabled ?? true} /> 启用（命中转人工）
          </label>
        </div>
        <div className="inline-actions">
          <button type="submit" className="button button-primary" disabled={busy !== null}>
            {busy ? "正在保存…" : editing ? "保存修改" : "添加违禁词"}
          </button>
          {editing ? (
            <button type="button" className="button button-secondary" onClick={() => setEditing(null)}>取消编辑</button>
          ) : null}
        </div>
      </form>
      <div className="inline-actions">
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索违禁词"
          aria-label="搜索违禁词"
        />
        <button type="button" className="button button-secondary" onClick={() => void load()}>搜索</button>
      </div>
      {loading ? <p className="muted">正在加载违禁词…</p> : null}
      {!loading && items.length === 0 ? <p className="empty-note">暂无违禁词，商家申请将全部自动通过。</p> : null}
      {!loading && items.length > 0 ? (
        <ul className="list merchant-list">
          {items.map((item) => (
            <li key={item.id}>
              <div className="merchant-record-main">
                <strong>{item.word}</strong>
                <small>
                  {item.category ? `分类：${item.category} · ` : ""}
                  {item.note ? `${item.note} · ` : ""}
                  {item.enabled ? "启用中，命中转人工" : "已停用"}
                </small>
                <div className="inline-actions">
                  <button type="button" disabled={busy !== null} onClick={() => setEditing(item)}>编辑</button>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void run(`toggle:${item.id}`, () => request(`/v1/platform/forbidden-words/${item.id}`, {
                      method: "PATCH", body: JSON.stringify({ enabled: !item.enabled }),
                    }), item.enabled ? `违禁词「${item.word}」已停用` : `违禁词「${item.word}」已启用`)}
                  >
                    {item.enabled ? "停用" : "启用"}
                  </button>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => {
                      if (!window.confirm(`确认删除违禁词「${item.word}」吗？之后的申请命中该词将不再转人工。`)) return;
                      void run(`delete:${item.id}`, () => request(`/v1/platform/forbidden-words/${item.id}`, {
                        method: "DELETE",
                      }), `违禁词「${item.word}」已删除`);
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
    </div>
  );
}
