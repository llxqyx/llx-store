"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { formatDateTime } from "../lib/format";
import { AdminDialog, DataTable } from "./ui";

/**
 * 易支付（聚合支付）总部分区：概览统计、商户管理、通道管理、支付订单、
 * 结算管理、回调日志与接口文档。每个功能是独立路由
 * （/epay、/epay/merchants、/epay/channels、/epay/orders、
 * /epay/settlements、/epay/callbacks、/epay/docs）。
 *
 * 接口约定（前缀 /v1/admin/epay，金额以分 Minor 为单位，费率以基点
 * feeRateBps 表示，100 = 1%）：
 * - GET   /v1/admin/epay/stats?days=7|30|90
 *         -> { todayAmountMinor, todayOrders, totalAmountMinor, totalOrders,
 *              paidOrders, successRate, totalFeeMinor, merchantCount,
 *              activeMerchants, frozenMerchants, enabledChannels,
 *              pendingSettlements, pendingSettlementMinor,
 *              trend: [{ date, amountMinor, orders }],
 *              channelStats: [{ type, amountMinor, orders }] }
 * - GET   /v1/admin/epay/merchants?q=&status=&page=&pageSize= -> { items, total }
 * - POST  /v1/admin/epay/merchants
 *         { name, contactName?, contactEmail?, contactPhone?, feeRateBps,
 *           notifyUrl?, returnUrl?, remark? }
 *         -> { merchant, pid, key }（key 明文只在创建/重置时返回一次）
 * - PATCH /v1/admin/epay/merchants/:id  { name?, contactName?, contactEmail?,
 *           contactPhone?, feeRateBps?, notifyUrl?, returnUrl?, remark? }
 * - POST  /v1/admin/epay/merchants/:id/freeze   { reason? }
 * - POST  /v1/admin/epay/merchants/:id/unfreeze { reason? }
 * - POST  /v1/admin/epay/merchants/:id/reset-key -> { pid, key }（只显示一次）
 * - GET   /v1/admin/epay/channels -> { items }（type: alipay|wxpay|qqpay|bank）
 * - PATCH /v1/admin/epay/channels/:idOrType
 *         { name?, enabled, feeRateBps, account?, appId?, secret?,
 *           gatewayUrl?, remark? }（secret 只写不回显，留空表示不修改）
 * - GET   /v1/admin/epay/orders?q=&status=&type=&merchantId=&from=&to=&page=&pageSize=
 *         -> { items, total }
 * - GET   /v1/admin/epay/orders/:id -> 订单详情
 * - GET   /v1/admin/epay/settlements?q=&status=&page=&pageSize= -> { items, total }
 * - POST  /v1/admin/epay/settlements/:id/review { decision: "APPROVED"|"REJECTED", reviewNote? }
 * - POST  /v1/admin/epay/settlements/:id/paid   { note? }（审核通过后标记已打款）
 * - GET   /v1/admin/epay/callback-logs?q=&status=&page=&pageSize= -> { items, total }
 *
 * 响应字段做容错读取（items/list/rows/data、amountMinor/amount、
 * feeRateBps/feeRate 等别名均可），请求字段只发上面的约定名。
 * 接口未开通或无权限时页面直接显示服务端错误，不伪造数据。
 */

export type EpayCenterRequest = <T>(path: string, init?: RequestInit) => Promise<T>;

const BASE = "/v1/admin/epay";
const PAGE_SIZE = 20;

type Rec = Record<string, unknown>;

function rec(value: unknown): Rec {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {};
}
function pick(obj: Rec, keys: string[]): unknown {
  for (const key of keys) {
    const value = obj[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}
function str(value: unknown): string {
  return value === undefined || value === null ? "" : String(value);
}
function num(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}
function itemsOf(resp: unknown): Rec[] {
  if (Array.isArray(resp)) return resp.map(rec);
  const root = rec(resp);
  for (const key of ["items", "list", "rows", "records"]) {
    if (Array.isArray(root[key])) return (root[key] as unknown[]).map(rec);
  }
  const data = root.data;
  if (Array.isArray(data)) return data.map(rec);
  if (data && typeof data === "object") return itemsOf(data);
  return [];
}
function totalOf(resp: unknown, fallback: number): number {
  const root = rec(resp);
  return num(pick(root, ["total", "count", "totalCount"])) ?? num(rec(root.data).total) ?? fallback;
}
/** 金额容错：优先 *Minor（分），其次元为单位的 amount/money。 */
function moneyMinor(obj: Rec, minorKeys: string[], yuanKeys: string[] = []): number | undefined {
  const minor = num(pick(obj, minorKeys));
  if (minor !== undefined) return minor;
  const yuan = num(pick(obj, yuanKeys));
  return yuan === undefined ? undefined : Math.round(yuan * 100);
}
function fmtMoney(minor: number | undefined): string {
  return minor === undefined ? "—" : `¥${(minor / 100).toFixed(2)}`;
}
/** 费率容错：feeRateBps/rateBps 为基点；*Percent 为百分比；feeRate/rate 大于 1 按百分比、否则按小数。 */
function rateBps(obj: Rec): number | undefined {
  const bps = num(pick(obj, ["feeRateBps", "rateBps", "commissionRateBps"]));
  if (bps !== undefined) return bps;
  const percent = num(pick(obj, ["feeRatePercent", "ratePercent"]));
  if (percent !== undefined) return Math.round(percent * 100);
  const rate = num(pick(obj, ["feeRate", "rate"]));
  if (rate === undefined) return undefined;
  return Math.round(rate > 1 ? rate * 100 : rate * 10000);
}
function fmtRate(bps: number | undefined): string {
  return bps === undefined ? "—" : `${(bps / 100).toFixed(2)}%`;
}
function percentToBps(value: string): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 100) : undefined;
}
function dateText(value: unknown): string {
  const raw = str(value);
  return raw ? formatDateTime(raw) : "—";
}
function idOf(obj: Rec): string {
  return str(pick(obj, ["id", "pid", "tradeNo", "outTradeNo"]));
}

const CHANNEL_TYPES = [
  { type: "alipay", label: "支付宝" },
  { type: "wxpay", label: "微信支付" },
  { type: "qqpay", label: "QQ 钱包" },
  { type: "bank", label: "银行卡" },
] as const;

function normalizeChannelType(value: unknown): string {
  const raw = str(value).toLowerCase();
  if (["alipay", "ali", "支付宝"].includes(raw)) return "alipay";
  if (["wxpay", "wechat", "wechat_pay", "weixin", "微信", "微信支付"].includes(raw)) return "wxpay";
  if (["qqpay", "qq", "qq钱包"].includes(raw)) return "qqpay";
  if (["bank", "unionpay", "银行卡", "银联"].includes(raw)) return "bank";
  return raw;
}
function channelLabel(value: unknown): string {
  const type = normalizeChannelType(value);
  return CHANNEL_TYPES.find((item) => item.type === type)?.label ?? (str(value) || "—");
}

const STATUS_LABELS: Record<string, string> = {
  ACTIVE: "正常",
  NORMAL: "正常",
  ENABLED: "已启用",
  FROZEN: "已冻结",
  DISABLED: "已停用",
  SUSPENDED: "已停用",
  PENDING: "待处理",
  PENDING_REVIEW: "待审核",
  UNPAID: "待支付",
  WAITING: "待支付",
  PAID: "已支付",
  SUCCESS: "成功",
  TRADE_SUCCESS: "已支付",
  FAILED: "失败",
  CLOSED: "已关闭",
  CANCELLED: "已取消",
  REFUNDED: "已退款",
  PARTIALLY_REFUNDED: "部分退款",
  APPROVED: "已通过",
  REJECTED: "已驳回",
  SETTLED: "已结算",
  COMPLETED: "已完成",
};
function statusText(value: unknown): string {
  const raw = str(value);
  if (!raw) return "—";
  return STATUS_LABELS[raw.toUpperCase()] ?? raw;
}
function isFrozenMerchant(merchant: Rec): boolean {
  const status = str(merchant.status).toUpperCase();
  return merchant.frozen === true || ["FROZEN", "DISABLED", "SUSPENDED"].includes(status);
}

async function getFirst(request: EpayCenterRequest, paths: string[]): Promise<unknown> {
  let lastError: unknown = null;
  for (const path of paths) {
    try {
      return await request(path);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("请求失败");
}

function Pagination({
  page,
  total,
  onPage,
}: {
  page: number;
  total: number;
  onPage: (page: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (total <= PAGE_SIZE) return null;
  return (
    <div className="merchant-pagination">
      <button type="button" className="button button-secondary button-small" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        上一页
      </button>
      <span>
        第 {page} / {pages} 页 · 共 {total} 条
      </span>
      <button type="button" className="button button-secondary button-small" disabled={page >= pages} onClick={() => onPage(page + 1)}>
        下一页
      </button>
    </div>
  );
}

function CopyButton({ value, label = "复制" }: { value: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="button button-secondary button-small"
      onClick={() => {
        void navigator.clipboard
          .writeText(value)
          .then(() => {
            setDone(true);
            window.setTimeout(() => setDone(false), 1600);
          })
          .catch(() => setDone(false));
      }}
    >
      {done ? "已复制" : label}
    </button>
  );
}

interface SecretOnce {
  title: string;
  pid: string;
  key: string;
  name: string;
}

function SecretOnceDialog({ secret, onClose }: { secret: SecretOnce; onClose: () => void }) {
  return (
    <AdminDialog
      title={secret.title}
      description="密钥只显示这一次，关闭后无法再次查看，请立即保存到安全位置并交给商户。"
      onClose={onClose}
    >
      <div className="epay-secret">
        {secret.name ? (
          <p>
            商户：<strong>{secret.name}</strong>
          </p>
        ) : null}
        <p>
          商户 ID（pid）：<code>{secret.pid || "—"}</code>{" "}
          {secret.pid ? <CopyButton value={secret.pid} label="复制 pid" /> : null}
        </p>
        <p>
          商户密钥（key）：<code>{secret.key || "接口未返回密钥"}</code>{" "}
          {secret.key ? <CopyButton value={secret.key} label="复制 key" /> : null}
        </p>
        {!secret.key ? (
          <p className="muted">接口未返回明文密钥，如商户无法接入请使用「重置密钥」重新生成。</p>
        ) : null}
      </div>
      <div className="dialog-actions">
        <button type="button" className="button button-primary" onClick={onClose}>
          已保存，关闭
        </button>
      </div>
    </AdminDialog>
  );
}

function extractSecret(resp: unknown, fallbackName: string): SecretOnce {
  const root = rec(resp);
  const merchant = rec(pick(root, ["merchant", "item", "data"]) ?? root);
  const pid = str(pick(root, ["pid", "merchantId"]) ?? pick(merchant, ["pid", "id", "merchantId"]));
  const key = str(
    pick(root, ["key", "secretKey", "apiKey", "merchantKey", "secret"]) ??
      pick(merchant, ["key", "secretKey", "apiKey", "merchantKey", "secret"]),
  );
  const name = str(pick(merchant, ["name"]) ?? fallbackName);
  return { title: "商户密钥（只显示一次）", pid, key, name };
}

export function EpayCenter({
  request,
  feature,
}: {
  request: EpayCenterRequest;
  feature?: string;
}) {
  const titles: Record<string, { title: string; description: string }> = {
    overview: { title: "易支付概览", description: "聚合支付交易、商户、通道与待结算情况。" },
    merchants: { title: "易支付商户管理", description: "开通商户并生成 pid/key，设置费率，冻结或恢复商户。" },
    channels: { title: "易支付通道管理", description: "支付宝、微信支付、QQ 钱包与银行卡通道的账号、费率与启用状态。" },
    orders: { title: "易支付支付订单", description: "按状态、通道、商户与时间筛选支付订单并查看详情。" },
    settlements: { title: "易支付结算管理", description: "审核商户结算申请，审核通过后标记打款。" },
    callbacks: { title: "易支付回调日志", description: "异步通知与同步跳转的发送结果、响应与失败原因。" },
    docs: { title: "易支付接口文档", description: "submit 页面跳转支付、mapi 接口下单、异步通知与 MD5 签名说明。" },
  };
  const head = titles[feature ?? "overview"] ?? titles.overview;
  return (
    <div className="epay-center">
      <div className="page-head section-head">
        <div>
          <h1>{head.title}</h1>
          <p className="muted">{head.description}</p>
        </div>
      </div>
      {feature === "merchants" ? (
        <EpayMerchants request={request} />
      ) : feature === "channels" ? (
        <EpayChannels request={request} />
      ) : feature === "orders" ? (
        <EpayOrders request={request} />
      ) : feature === "settlements" ? (
        <EpaySettlements request={request} />
      ) : feature === "callbacks" ? (
        <EpayCallbacks request={request} />
      ) : feature === "docs" ? (
        <EpayDocs />
      ) : (
        <EpayOverview request={request} />
      )}
    </div>
  );
}

/* ---------------- 概览统计 ---------------- */

function EpayOverview({ request }: { request: EpayCenterRequest }) {
  const [days, setDays] = useState(30);
  const [stats, setStats] = useState<Rec | null>(null);
  const [recentOrders, setRecentOrders] = useState<Rec[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const resp = await getFirst(request, [`${BASE}/stats?days=${days}`, `${BASE}/overview?days=${days}`]);
      const root = rec(resp);
      setStats(rec(pick(root, ["stats", "summary", "data"]) ?? root));
    } catch (loadError) {
      setStats(null);
      setError(loadError instanceof Error ? loadError.message : "易支付统计加载失败");
    } finally {
      setLoading(false);
    }
    try {
      const resp = await request(`${BASE}/orders?page=1&pageSize=5`);
      setRecentOrders(itemsOf(resp));
    } catch {
      setRecentOrders([]);
    }
  }, [request, days]);

  useEffect(() => {
    void load();
  }, [load]);

  const trend = Array.isArray(stats?.trend) ? (stats.trend as unknown[]).map(rec) : [];
  const trendMax = Math.max(...trend.map((item) => moneyMinor(item, ["amountMinor", "totalMinor"], ["amount", "money"]) ?? 0), 1);
  const channelStats = Array.isArray(stats?.channelStats)
    ? (stats.channelStats as unknown[]).map(rec)
    : Array.isArray(stats?.channels)
      ? (stats.channels as unknown[]).map(rec)
      : [];
  const successRate = num(pick(stats ?? {}, ["successRate", "paySuccessRate", "conversionRate"]));
  const kpis: Array<{ label: string; value: string; note: string }> = stats
    ? [
        {
          label: "今日交易额",
          value: fmtMoney(moneyMinor(stats, ["todayAmountMinor", "todayTotalMinor"], ["todayAmount"])),
          note: `今日订单 ${num(pick(stats, ["todayOrders", "todayOrderCount"])) ?? "—"} 单`,
        },
        {
          label: `近 ${days} 天交易额`,
          value: fmtMoney(moneyMinor(stats, ["totalAmountMinor", "amountMinor", "revenueMinor"], ["totalAmount", "amount"])),
          note: `订单 ${num(pick(stats, ["totalOrders", "orderCount", "orders"])) ?? "—"} 单 · 已支付 ${num(pick(stats, ["paidOrders", "paidOrderCount"])) ?? "—"} 单`,
        },
        {
          label: "支付成功率",
          value: successRate === undefined ? "—" : `${(successRate <= 1 ? successRate * 100 : successRate).toFixed(1)}%`,
          note: `累计手续费 ${fmtMoney(moneyMinor(stats, ["totalFeeMinor", "feeMinor"], ["totalFee", "fee"]))}`,
        },
        {
          label: "商户",
          value: String(num(pick(stats, ["merchantCount", "totalMerchants", "merchants"])) ?? "—"),
          note: `正常 ${num(pick(stats, ["activeMerchants"])) ?? "—"} · 冻结 ${num(pick(stats, ["frozenMerchants"])) ?? "—"}`,
        },
        {
          label: "启用通道",
          value: String(num(pick(stats, ["enabledChannels", "channelCount", "channelsEnabled"])) ?? "—"),
          note: "支付宝 / 微信 / QQ / 银行卡",
        },
        {
          label: "待结算",
          value: fmtMoney(moneyMinor(stats, ["pendingSettlementMinor", "pendingAmountMinor"], ["pendingSettlementAmount"])),
          note: `待审核结算 ${num(pick(stats, ["pendingSettlements", "pendingSettlementCount"])) ?? "—"} 笔`,
        },
      ]
    : [];

  return (
    <>
      {error ? (
        <div className="alert alert-error" role="alert">
          易支付统计加载失败：{error}
          <button type="button" className="button button-secondary button-small" style={{ marginLeft: 12 }} onClick={() => void load()}>
            重试
          </button>
        </div>
      ) : null}
      <section className="card">
        <div className="panel-head">
          <h2>交易概览</h2>
          <span className="epay-head-actions">
            <label>
              统计周期
              <select value={days} onChange={(event) => setDays(Number(event.target.value))}>
                <option value={7}>近 7 天</option>
                <option value={30}>近 30 天</option>
                <option value={90}>近 90 天</option>
              </select>
            </label>
            <button type="button" className="button button-secondary" onClick={() => void load()}>
              刷新
            </button>
          </span>
        </div>
        {loading && !stats ? <p className="empty-note">加载中…</p> : null}
        {!loading && !stats && !error ? <p className="empty-note">暂无统计数据。</p> : null}
        {stats ? (
          <div className="stats-grid epay-stats">
            {kpis.map((kpi) => (
              <div key={kpi.label}>
                <small>{kpi.label}</small>
                <strong>{kpi.value}</strong>
                <small>{kpi.note}</small>
              </div>
            ))}
          </div>
        ) : null}
        <div className="inline-actions">
          <Link className="button button-secondary" href="/epay/merchants">商户管理</Link>
          <Link className="button button-secondary" href="/epay/channels">通道管理</Link>
          <Link className="button button-secondary" href="/epay/orders">支付订单</Link>
          <Link className="button button-secondary" href="/epay/settlements">结算管理</Link>
          <Link className="button button-secondary" href="/epay/callbacks">回调日志</Link>
          <Link className="button button-secondary" href="/epay/docs">接口文档</Link>
        </div>
      </section>

      {trend.length ? (
        <section className="card">
          <div className="panel-head">
            <h2>交易趋势</h2>
            <small>近 {trend.length} 天 · 已支付金额</small>
          </div>
          <ul className="epay-trend">
            {trend.slice(-14).map((item, index) => {
              const amount = moneyMinor(item, ["amountMinor", "totalMinor"], ["amount", "money"]) ?? 0;
              return (
                <li key={`${str(item.date)}-${index}`}>
                  <span className="epay-trend-date">{str(item.date).slice(5) || "—"}</span>
                  <span className="epay-trend-bar">
                    <span style={{ width: `${Math.max(2, (amount / trendMax) * 100)}%` }} />
                  </span>
                  <span className="epay-trend-value">
                    {fmtMoney(amount)} · {num(pick(item, ["orders", "orderCount", "count"])) ?? 0} 单
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {channelStats.length ? (
        <section className="card">
          <h2>通道交易分布</h2>
          <DataTable label="通道交易分布">
            <thead>
              <tr><th>通道</th><th>交易额</th><th>订单数</th><th>手续费</th></tr>
            </thead>
            <tbody>
              {channelStats.map((item, index) => (
                <tr key={`${str(pick(item, ["type", "channel", "code"]))}-${index}`}>
                  <td><strong>{channelLabel(pick(item, ["type", "channel", "code", "name"]))}</strong></td>
                  <td>{fmtMoney(moneyMinor(item, ["amountMinor", "totalMinor"], ["amount", "money"]))}</td>
                  <td>{num(pick(item, ["orders", "orderCount", "count"])) ?? "—"}</td>
                  <td>{fmtMoney(moneyMinor(item, ["feeMinor"], ["fee"]))}</td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        </section>
      ) : null}

      <section className="card">
        <div className="panel-head">
          <h2>最近支付订单</h2>
          <Link className="panel-link" href="/epay/orders">全部订单</Link>
        </div>
        {recentOrders.length ? (
          <DataTable label="最近支付订单">
            <thead>
              <tr><th>订单号</th><th>商户</th><th>通道</th><th>金额</th><th>状态</th><th>时间</th></tr>
            </thead>
            <tbody>
              {recentOrders.map((order, index) => (
                <tr key={idOf(order) || index}>
                  <td><strong>{str(pick(order, ["outTradeNo", "tradeNo", "orderNo", "id"])) || "—"}</strong></td>
                  <td>{str(pick(order, ["merchantName", "pid", "merchantId"])) || "—"}</td>
                  <td>{channelLabel(pick(order, ["type", "channel"]))}</td>
                  <td>{fmtMoney(moneyMinor(order, ["amountMinor", "totalMinor"], ["amount", "money"]))}</td>
                  <td><span className="status">{statusText(order.status)}</span></td>
                  <td>{dateText(pick(order, ["createdAt", "paidAt"]))}</td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        ) : (
          <p className="empty-note">暂无支付订单。</p>
        )}
      </section>
    </>
  );
}

/* ---------------- 商户管理 ---------------- */

interface MerchantDraft {
  name: string;
  contactName: string;
  contactEmail: string;
  contactPhone: string;
  feeRatePercent: string;
  notifyUrl: string;
  returnUrl: string;
  remark: string;
}
const emptyMerchantDraft: MerchantDraft = {
  name: "",
  contactName: "",
  contactEmail: "",
  contactPhone: "",
  feeRatePercent: "0.60",
  notifyUrl: "",
  returnUrl: "",
  remark: "",
};

function merchantBody(draft: MerchantDraft): Rec {
  const body: Rec = { name: draft.name.trim() };
  if (draft.contactName.trim()) body.contactName = draft.contactName.trim();
  if (draft.contactEmail.trim()) body.contactEmail = draft.contactEmail.trim();
  if (draft.contactPhone.trim()) body.contactPhone = draft.contactPhone.trim();
  const bps = percentToBps(draft.feeRatePercent);
  if (bps !== undefined) body.feeRateBps = bps;
  if (draft.notifyUrl.trim()) body.notifyUrl = draft.notifyUrl.trim();
  if (draft.returnUrl.trim()) body.returnUrl = draft.returnUrl.trim();
  if (draft.remark.trim()) body.remark = draft.remark.trim();
  return body;
}

function MerchantFields({
  draft,
  onChange,
}: {
  draft: MerchantDraft;
  onChange: (draft: MerchantDraft) => void;
}) {
  const set = (key: keyof MerchantDraft) => (event: { target: { value: string } }) =>
    onChange({ ...draft, [key]: event.target.value });
  return (
    <>
      <label>商户名称<input value={draft.name} onChange={set("name")} required placeholder="商户/店铺名称" /></label>
      <label>费率（%）<input value={draft.feeRatePercent} onChange={set("feeRatePercent")} required inputMode="decimal" placeholder="0.60" /></label>
      <label>联系人<input value={draft.contactName} onChange={set("contactName")} /></label>
      <label>联系邮箱<input value={draft.contactEmail} onChange={set("contactEmail")} type="email" /></label>
      <label>联系电话<input value={draft.contactPhone} onChange={set("contactPhone")} /></label>
      <label>备注<input value={draft.remark} onChange={set("remark")} /></label>
      <label>异步通知地址 notify_url（可选）<input value={draft.notifyUrl} onChange={set("notifyUrl")} placeholder="https://" /></label>
      <label>同步跳转地址 return_url（可选）<input value={draft.returnUrl} onChange={set("returnUrl")} placeholder="https://" /></label>
    </>
  );
}

function EpayMerchants({ request }: { request: EpayCenterRequest }) {
  const [items, setItems] = useState<Rec[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [createDraft, setCreateDraft] = useState<MerchantDraft>(emptyMerchantDraft);
  const [showCreate, setShowCreate] = useState(false);
  const [editing, setEditing] = useState<Rec | null>(null);
  const [editDraft, setEditDraft] = useState<MerchantDraft>(emptyMerchantDraft);
  const [secret, setSecret] = useState<SecretOnce | null>(null);

  const load = useCallback(
    async (nextPage = page, nextQuery = query, nextStatus = status) => {
      setLoading(true);
      try {
        const params = new URLSearchParams({ page: String(nextPage), pageSize: String(PAGE_SIZE) });
        if (nextQuery.trim()) params.set("q", nextQuery.trim());
        if (nextStatus) params.set("status", nextStatus);
        const resp = await request(`${BASE}/merchants?${params.toString()}`);
        const list = itemsOf(resp);
        setItems(list);
        setTotal(totalOf(resp, list.length));
        setError(null);
      } catch (loadError) {
        setItems([]);
        setTotal(0);
        setError(loadError instanceof Error ? loadError.message : "商户列表加载失败");
      } finally {
        setLoading(false);
      }
    },
    [request, page, query, status],
  );

  useEffect(() => {
    void load(1, "", "");
    // 首次加载；筛选由表单显式触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  async function createMerchant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (percentToBps(createDraft.feeRatePercent) === undefined) {
      setError("费率填写不正确，请填写百分比数字，如 0.60");
      return;
    }
    setBusy("create");
    setMessage(null);
    setError(null);
    try {
      const resp = await request(`${BASE}/merchants`, {
        method: "POST",
        body: JSON.stringify(merchantBody(createDraft)),
      });
      setSecret(extractSecret(resp, createDraft.name.trim()));
      setCreateDraft(emptyMerchantDraft);
      setShowCreate(false);
      setPage(1);
      await load(1);
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : "新增商户失败");
    } finally {
      setBusy(null);
    }
  }

  function startEdit(merchant: Rec) {
    const bps = rateBps(merchant);
    setEditing(merchant);
    setEditDraft({
      name: str(merchant.name),
      contactName: str(merchant.contactName),
      contactEmail: str(merchant.contactEmail),
      contactPhone: str(merchant.contactPhone),
      feeRatePercent: bps === undefined ? "" : (bps / 100).toFixed(2),
      notifyUrl: str(merchant.notifyUrl),
      returnUrl: str(merchant.returnUrl),
      remark: str(merchant.remark),
    });
  }

  async function saveMerchant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing) return;
    if (percentToBps(editDraft.feeRatePercent) === undefined) {
      setError("费率填写不正确，请填写百分比数字，如 0.60");
      return;
    }
    setBusy("edit");
    setMessage(null);
    setError(null);
    try {
      await request(`${BASE}/merchants/${encodeURIComponent(idOf(editing))}`, {
        method: "PATCH",
        body: JSON.stringify(merchantBody(editDraft)),
      });
      setMessage(`商户「${editDraft.name.trim()}」已保存`);
      setEditing(null);
      await load();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "保存商户失败");
    } finally {
      setBusy(null);
    }
  }

  async function toggleFreeze(merchant: Rec) {
    const frozen = isFrozenMerchant(merchant);
    const name = str(merchant.name) || idOf(merchant);
    let reason = "";
    if (!frozen) {
      const input = window.prompt(`冻结商户「${name}」后该商户将无法下单收款。冻结原因（可选）：`, "");
      if (input === null) return;
      reason = input.trim();
    } else if (!window.confirm(`恢复商户「${name}」的收款权限？`)) {
      return;
    }
    setBusy(`freeze:${idOf(merchant)}`);
    setMessage(null);
    setError(null);
    try {
      await request(`${BASE}/merchants/${encodeURIComponent(idOf(merchant))}/${frozen ? "unfreeze" : "freeze"}`, {
        method: "POST",
        body: JSON.stringify(reason ? { reason } : {}),
      });
      setMessage(frozen ? `商户「${name}」已恢复` : `商户「${name}」已冻结`);
      await load();
    } catch (toggleError) {
      setError(toggleError instanceof Error ? toggleError.message : "操作失败");
    } finally {
      setBusy(null);
    }
  }

  async function resetKey(merchant: Rec) {
    const name = str(merchant.name) || idOf(merchant);
    if (!window.confirm(`重置商户「${name}」的密钥？旧密钥将立即失效，商户需同步更换。`)) return;
    setBusy(`reset:${idOf(merchant)}`);
    setMessage(null);
    setError(null);
    try {
      const resp = await request(`${BASE}/merchants/${encodeURIComponent(idOf(merchant))}/reset-key`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      setSecret({ ...extractSecret(resp, name), title: "新商户密钥（只显示一次）" });
    } catch (resetError) {
      setError(resetError instanceof Error ? resetError.message : "重置密钥失败");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card">
      <div className="panel-head">
        <h2>商户列表</h2>
        <span className="epay-head-actions">
          <button type="button" className="button button-secondary" onClick={() => void load()}>刷新</button>
          <button type="button" className="button button-primary" onClick={() => setShowCreate((value) => !value)}>
            {showCreate ? "收起" : "新增商户"}
          </button>
        </span>
      </div>
      {message ? <div className="alert alert-success" role="status">{message}</div> : null}
      {error ? <div className="alert alert-error" role="alert">{error}</div> : null}

      {showCreate ? (
        <form className="epay-form-panel" onSubmit={createMerchant}>
          <h3>新增商户</h3>
          <p className="muted">创建后系统生成商户 ID（pid）与密钥（key），密钥只显示一次。</p>
          <div className="merchant-form-grid">
            <MerchantFields draft={createDraft} onChange={setCreateDraft} />
          </div>
          <button type="submit" className="button button-primary" disabled={busy !== null}>
            {busy === "create" ? "创建中…" : "创建商户并生成密钥"}
          </button>
        </form>
      ) : null}

      <form
        className="filter-bar"
        onSubmit={(event) => {
          event.preventDefault();
          setPage(1);
          void load(1);
        }}
      >
        <label>
          搜索
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="商户名称 / pid / 联系人 / 邮箱" />
        </label>
        <label>
          状态
          <select value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">全部状态</option>
            <option value="ACTIVE">正常</option>
            <option value="FROZEN">已冻结</option>
            <option value="DISABLED">已停用</option>
          </select>
        </label>
        <span className="epay-filter-actions">
          <button type="submit" className="button button-primary">筛选</button>
          <button
            type="button"
            className="button button-secondary"
            onClick={() => {
              setQuery("");
              setStatus("");
              setPage(1);
              void load(1, "", "");
            }}
          >
            重置
          </button>
        </span>
      </form>

      {loading ? <p className="empty-note">加载中…</p> : null}
      {!loading && !items.length ? <p className="empty-note">暂无商户，点击「新增商户」开通第一个商户。</p> : null}
      {items.length ? (
        <DataTable label="易支付商户列表">
          <thead>
            <tr><th>商户</th><th>pid</th><th>费率</th><th>余额</th><th>状态</th><th>创建时间</th><th>操作</th></tr>
          </thead>
          <tbody>
            {items.map((merchant, index) => {
              const frozen = isFrozenMerchant(merchant);
              return (
                <tr key={idOf(merchant) || index}>
                  <td>
                    <strong>{str(merchant.name) || "—"}</strong>
                    <small>
                      {[str(merchant.contactName), str(merchant.contactEmail), str(merchant.contactPhone)].filter(Boolean).join(" · ") || "未填联系方式"}
                    </small>
                    {str(merchant.frozenReason) ? <small>冻结原因：{str(merchant.frozenReason)}</small> : null}
                  </td>
                  <td><code>{str(pick(merchant, ["pid", "id"])) || "—"}</code></td>
                  <td>{fmtRate(rateBps(merchant))}</td>
                  <td>{fmtMoney(moneyMinor(merchant, ["balanceMinor", "availableMinor", "availableBalanceMinor"], ["balance"]))}</td>
                  <td><span className="status">{frozen ? "已冻结" : statusText(merchant.status ?? "ACTIVE")}</span></td>
                  <td>{dateText(merchant.createdAt)}</td>
                  <td>
                    <span className="epay-row-actions">
                      <button type="button" className="button button-secondary button-small" disabled={busy !== null} onClick={() => startEdit(merchant)}>编辑</button>
                      <button
                        type="button"
                        className={`button button-small ${frozen ? "button-secondary" : "button-danger"}`}
                        disabled={busy !== null}
                        onClick={() => void toggleFreeze(merchant)}
                      >
                        {frozen ? "解冻" : "冻结"}
                      </button>
                      <button type="button" className="button button-secondary button-small" disabled={busy !== null} onClick={() => void resetKey(merchant)}>
                        重置密钥
                      </button>
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </DataTable>
      ) : null}
      <Pagination
        page={page}
        total={total}
        onPage={(next) => {
          setPage(next);
          void load(next);
        }}
      />

      {editing ? (
        <AdminDialog title={`编辑商户：${str(editing.name) || idOf(editing)}`} onClose={() => setEditing(null)}>
          <form onSubmit={saveMerchant}>
            <MerchantFields draft={editDraft} onChange={setEditDraft} />
            <div className="dialog-actions">
              <button type="button" className="button button-secondary" onClick={() => setEditing(null)}>取消</button>
              <button type="submit" className="button button-primary" disabled={busy !== null}>
                {busy === "edit" ? "保存中…" : "保存"}
              </button>
            </div>
          </form>
        </AdminDialog>
      ) : null}
      {secret ? <SecretOnceDialog secret={secret} onClose={() => setSecret(null)} /> : null}
    </section>
  );
}

/* ---------------- 通道管理 ---------------- */

interface ChannelDraft {
  name: string;
  enabled: boolean;
  feeRatePercent: string;
  account: string;
  appId: string;
  secret: string;
  gatewayUrl: string;
  remark: string;
}

function EpayChannels({ request }: { request: EpayCenterRequest }) {
  const [channels, setChannels] = useState<Record<string, Rec>>({});
  const [drafts, setDrafts] = useState<Record<string, ChannelDraft>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await request(`${BASE}/channels`);
      const byType: Record<string, Rec> = {};
      for (const item of itemsOf(resp)) {
        const type = normalizeChannelType(pick(item, ["type", "channel", "code"]));
        if (type) byType[type] = item;
      }
      setChannels(byType);
      const nextDrafts: Record<string, ChannelDraft> = {};
      for (const { type, label } of CHANNEL_TYPES) {
        const item = byType[type] ?? {};
        const config = rec(item.config);
        const bps = rateBps(item) ?? rateBps(config);
        nextDrafts[type] = {
          name: str(pick(item, ["name"]) ?? label),
          enabled: item.enabled === true || str(item.status).toUpperCase() === "ENABLED" || str(item.status).toUpperCase() === "ACTIVE",
          feeRatePercent: bps === undefined ? "" : (bps / 100).toFixed(2),
          account: str(pick(item, ["account", "merchantId", "mchId"]) ?? pick(config, ["account", "merchantId", "mchId"])),
          appId: str(pick(item, ["appId", "appid"]) ?? pick(config, ["appId", "appid"])),
          secret: "",
          gatewayUrl: str(pick(item, ["gatewayUrl", "apiUrl", "gateway"]) ?? pick(config, ["gatewayUrl", "apiUrl", "gateway"])),
          remark: str(item.remark),
        };
      }
      setDrafts(nextDrafts);
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "通道列表加载失败");
    } finally {
      setLoading(false);
    }
  }, [request]);

  useEffect(() => {
    void load();
  }, [load]);

  async function saveChannel(type: string, label: string, enabledOverride?: boolean) {
    const draft = drafts[type];
    if (!draft) return;
    const bps = draft.feeRatePercent.trim() === "" ? undefined : percentToBps(draft.feeRatePercent);
    if (draft.feeRatePercent.trim() !== "" && bps === undefined) {
      setError(`${label}费率填写不正确，请填写百分比数字，如 0.60`);
      return;
    }
    const existing = channels[type];
    const target = existing && str(existing.id) ? str(existing.id) : type;
    const body: Rec = { enabled: enabledOverride ?? draft.enabled };
    if (!existing) body.type = type;
    if (enabledOverride === undefined) {
      if (draft.name.trim()) body.name = draft.name.trim();
      if (bps !== undefined) body.feeRateBps = bps;
      if (draft.account.trim()) body.account = draft.account.trim();
      if (draft.appId.trim()) body.appId = draft.appId.trim();
      if (draft.secret.trim()) body.secret = draft.secret.trim();
      if (draft.gatewayUrl.trim()) body.gatewayUrl = draft.gatewayUrl.trim();
      if (draft.remark.trim()) body.remark = draft.remark.trim();
    }
    setBusy(type);
    setMessage(null);
    setError(null);
    try {
      await request(`${BASE}/channels/${encodeURIComponent(target)}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      });
      setMessage(
        enabledOverride === undefined
          ? `${label}通道配置已保存`
          : `${label}通道已${enabledOverride ? "启用" : "停用"}`,
      );
      await load();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : `${label}通道保存失败`);
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card">
      <div className="panel-head">
        <h2>支付通道</h2>
        <button type="button" className="button button-secondary" onClick={() => void load()}>刷新</button>
      </div>
      <p className="muted">
        通道账号与密钥为平台收款配置，密钥只写不回显，留空表示不修改；费率为平台向商户收取的通道费率，
        商户实际费率以商户管理中的设置为准。
      </p>
      {message ? <div className="alert alert-success" role="status">{message}</div> : null}
      {error ? <div className="alert alert-error" role="alert">{error}</div> : null}
      {loading ? <p className="empty-note">加载中…</p> : null}
      <div className="epay-channel-grid">
        {CHANNEL_TYPES.map(({ type, label }) => {
          const draft = drafts[type];
          const existing = channels[type];
          if (!draft) return null;
          const hasSecret = existing?.hasSecret === true || existing?.hasKey === true;
          const set = (key: keyof ChannelDraft) => (event: { target: { value: string } }) =>
            setDrafts((current) => ({ ...current, [type]: { ...current[type], [key]: event.target.value } }));
          return (
            <form
              key={type}
              className="epay-channel-card"
              onSubmit={(event) => {
                event.preventDefault();
                void saveChannel(type, label);
              }}
            >
              <div className="panel-head">
                <h3>
                  {label} <small>type={type}</small>
                </h3>
                <span className="status">{existing ? (draft.enabled ? "已启用" : "已停用") : "未配置"}</span>
              </div>
              <label>通道名称<input value={draft.name} onChange={set("name")} /></label>
              <label>费率（%）<input value={draft.feeRatePercent} onChange={set("feeRatePercent")} inputMode="decimal" placeholder="0.60" /></label>
              <label>收款账号 / 商户号<input value={draft.account} onChange={set("account")} placeholder={type === "bank" ? "银行卡号" : "商户号 / 账号"} /></label>
              <label>AppID（可选）<input value={draft.appId} onChange={set("appId")} /></label>
              <label>
                密钥 / 私钥（只写）
                <input
                  value={draft.secret}
                  onChange={set("secret")}
                  type="password"
                  autoComplete="new-password"
                  placeholder={hasSecret ? "已配置，留空不修改" : "未配置"}
                />
              </label>
              <label>网关地址（可选）<input value={draft.gatewayUrl} onChange={set("gatewayUrl")} placeholder="https://" /></label>
              <label>备注<input value={draft.remark} onChange={set("remark")} /></label>
              <label className="epay-check">
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(event) =>
                    setDrafts((current) => ({ ...current, [type]: { ...current[type], enabled: event.target.checked } }))
                  }
                />
                启用该通道
              </label>
              <div className="inline-actions">
                <button type="submit" className="button button-primary" disabled={busy !== null}>
                  {busy === type ? "保存中…" : "保存配置"}
                </button>
                {existing ? (
                  <button
                    type="button"
                    className={`button ${draft.enabled ? "button-danger" : "button-secondary"}`}
                    disabled={busy !== null}
                    onClick={() => void saveChannel(type, label, !draft.enabled)}
                  >
                    {draft.enabled ? "立即停用" : "立即启用"}
                  </button>
                ) : null}
              </div>
            </form>
          );
        })}
      </div>
    </section>
  );
}

/* ---------------- 支付订单 ---------------- */

function orderDetailRows(order: Rec): Array<[string, string]> {
  const merchant = rec(order.merchant);
  const rows: Array<[string, string]> = [
    ["平台订单号 trade_no", str(pick(order, ["tradeNo", "id"]))],
    ["商户订单号 out_trade_no", str(pick(order, ["outTradeNo", "orderNo"]))],
    ["商户", [str(pick(order, ["merchantName"]) ?? merchant.name), str(pick(order, ["pid", "merchantId"]) ?? merchant.pid)].filter(Boolean).join(" · ")],
    ["支付通道", channelLabel(pick(order, ["type", "channel"]))],
    ["商品名称", str(pick(order, ["name", "subject", "productName", "title"]))],
    ["订单金额", fmtMoney(moneyMinor(order, ["amountMinor", "totalMinor"], ["amount", "money"]))],
    ["手续费", fmtMoney(moneyMinor(order, ["feeMinor"], ["fee"]))],
    ["到账金额", fmtMoney(moneyMinor(order, ["netMinor", "settlementMinor", "realAmountMinor"], ["netAmount", "realAmount"]))],
    ["状态", statusText(order.status)],
    ["创建时间", dateText(order.createdAt)],
    ["支付时间", dateText(pick(order, ["paidAt", "payTime", "successAt"]))],
    ["异步通知地址", str(order.notifyUrl)],
    ["同步跳转地址", str(order.returnUrl)],
    ["买家账号", str(pick(order, ["buyer", "buyerAccount", "payer"]))],
    ["客户端 IP", str(pick(order, ["clientIp", "ip"]))],
    ["业务参数 param", str(order.param)],
    ["退款金额", fmtMoney(moneyMinor(order, ["refundedMinor", "refundMinor"], ["refundedAmount"]))],
    ["失败原因", str(pick(order, ["failReason", "errorMessage", "remark"]))],
  ];
  return rows.filter(([, value]) => value !== "" && value !== "—");
}

function EpayOrders({ request }: { request: EpayCenterRequest }) {
  const [items, setItems] = useState<Rec[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [type, setType] = useState("");
  const [merchantId, setMerchantId] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<Rec | null>(null);
  const [detailNote, setDetailNote] = useState<string | null>(null);

  const load = useCallback(
    async (
      nextPage = page,
      filters?: { q: string; status: string; type: string; merchantId: string; from: string; to: string },
    ) => {
      const current = filters ?? { q: query, status, type, merchantId, from, to };
      setLoading(true);
      try {
        const params = new URLSearchParams({ page: String(nextPage), pageSize: String(PAGE_SIZE) });
        if (current.q.trim()) params.set("q", current.q.trim());
        if (current.status) params.set("status", current.status);
        if (current.type) params.set("type", current.type);
        if (current.merchantId.trim()) params.set("merchantId", current.merchantId.trim());
        if (current.from) params.set("from", current.from);
        if (current.to) params.set("to", current.to);
        const resp = await request(`${BASE}/orders?${params.toString()}`);
        const list = itemsOf(resp);
        setItems(list);
        setTotal(totalOf(resp, list.length));
        setError(null);
      } catch (loadError) {
        setItems([]);
        setTotal(0);
        setError(loadError instanceof Error ? loadError.message : "支付订单加载失败");
      } finally {
        setLoading(false);
      }
    },
    [request, page, query, status, type, merchantId, from, to],
  );

  useEffect(() => {
    void load(1);
    // 首次加载；筛选由表单显式触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  async function openDetail(order: Rec) {
    setDetail(order);
    setDetailNote(null);
    const id = str(pick(order, ["id", "tradeNo", "outTradeNo"]));
    if (!id) return;
    try {
      const resp = await request(`${BASE}/orders/${encodeURIComponent(id)}`);
      const root = rec(resp);
      setDetail(rec(pick(root, ["order", "item", "data"]) ?? root));
    } catch (detailError) {
      setDetailNote(
        `详情接口未返回（${detailError instanceof Error ? detailError.message : "请求失败"}），以下为列表数据。`,
      );
    }
  }

  return (
    <section className="card">
      <div className="panel-head">
        <h2>支付订单列表</h2>
        <button type="button" className="button button-secondary" onClick={() => void load()}>刷新</button>
      </div>
      {error ? <div className="alert alert-error" role="alert">{error}</div> : null}
      <form
        className="filter-bar"
        onSubmit={(event) => {
          event.preventDefault();
          setPage(1);
          void load(1);
        }}
      >
        <label>
          搜索
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="订单号 / 商户订单号 / 商品名" />
        </label>
        <label>
          状态
          <select value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">全部状态</option>
            <option value="PENDING">待支付</option>
            <option value="PAID">已支付</option>
            <option value="FAILED">支付失败</option>
            <option value="CLOSED">已关闭</option>
            <option value="REFUNDED">已退款</option>
          </select>
        </label>
        <label>
          通道
          <select value={type} onChange={(event) => setType(event.target.value)}>
            <option value="">全部通道</option>
            {CHANNEL_TYPES.map((channel) => (
              <option key={channel.type} value={channel.type}>{channel.label}</option>
            ))}
          </select>
        </label>
        <label>
          商户 pid
          <input value={merchantId} onChange={(event) => setMerchantId(event.target.value)} placeholder="商户 ID" />
        </label>
        <label>开始日期<input type="date" value={from} onChange={(event) => setFrom(event.target.value)} /></label>
        <label>结束日期<input type="date" value={to} onChange={(event) => setTo(event.target.value)} /></label>
        <span className="epay-filter-actions">
          <button type="submit" className="button button-primary">筛选</button>
          <button
            type="button"
            className="button button-secondary"
            onClick={() => {
              setQuery("");
              setStatus("");
              setType("");
              setMerchantId("");
              setFrom("");
              setTo("");
              setPage(1);
              void load(1, { q: "", status: "", type: "", merchantId: "", from: "", to: "" });
            }}
          >
            重置
          </button>
        </span>
      </form>

      {loading ? <p className="empty-note">加载中…</p> : null}
      {!loading && !items.length ? <p className="empty-note">暂无符合条件的支付订单。</p> : null}
      {items.length ? (
        <DataTable label="易支付支付订单">
          <thead>
            <tr><th>订单号</th><th>商户</th><th>通道</th><th>金额</th><th>手续费</th><th>状态</th><th>时间</th><th>操作</th></tr>
          </thead>
          <tbody>
            {items.map((order, index) => (
              <tr key={idOf(order) || index}>
                <td>
                  <strong>{str(pick(order, ["outTradeNo", "orderNo", "tradeNo", "id"])) || "—"}</strong>
                  <small>
                    {[str(order.tradeNo) ? `平台单号 ${str(order.tradeNo)}` : "", str(pick(order, ["name", "subject", "productName"]))].filter(Boolean).join(" · ")}
                  </small>
                </td>
                <td>{str(pick(order, ["merchantName", "pid", "merchantId"])) || "—"}</td>
                <td>{channelLabel(pick(order, ["type", "channel"]))}</td>
                <td>{fmtMoney(moneyMinor(order, ["amountMinor", "totalMinor"], ["amount", "money"]))}</td>
                <td>{fmtMoney(moneyMinor(order, ["feeMinor"], ["fee"]))}</td>
                <td><span className="status">{statusText(order.status)}</span></td>
                <td>
                  {dateText(order.createdAt)}
                  {order.paidAt ? <small>支付 {dateText(order.paidAt)}</small> : null}
                </td>
                <td>
                  <button type="button" className="button button-secondary button-small" onClick={() => void openDetail(order)}>
                    详情
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      ) : null}
      <Pagination
        page={page}
        total={total}
        onPage={(next) => {
          setPage(next);
          void load(next);
        }}
      />

      {detail ? (
        <AdminDialog
          title={`支付订单详情：${str(pick(detail, ["outTradeNo", "tradeNo", "id"])) || ""}`}
          onClose={() => setDetail(null)}
        >
          {detailNote ? <p className="muted">{detailNote}</p> : null}
          <dl className="domain-meta epay-detail-grid">
            {orderDetailRows(detail).map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <details className="epay-raw">
            <summary>原始数据</summary>
            <pre className="epay-code">{JSON.stringify(detail, null, 2)}</pre>
          </details>
          <div className="dialog-actions">
            <button type="button" className="button button-primary" onClick={() => setDetail(null)}>关闭</button>
          </div>
        </AdminDialog>
      ) : null}
    </section>
  );
}

/* ---------------- 结算管理 ---------------- */

function EpaySettlements({ request }: { request: EpayCenterRequest }) {
  const [items, setItems] = useState<Rec[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (nextPage = page, nextQuery = query, nextStatus = status) => {
      setLoading(true);
      try {
        const params = new URLSearchParams({ page: String(nextPage), pageSize: String(PAGE_SIZE) });
        if (nextQuery.trim()) params.set("q", nextQuery.trim());
        if (nextStatus) params.set("status", nextStatus);
        const resp = await request(`${BASE}/settlements?${params.toString()}`);
        const list = itemsOf(resp);
        setItems(list);
        setTotal(totalOf(resp, list.length));
        setError(null);
      } catch (loadError) {
        setItems([]);
        setTotal(0);
        setError(loadError instanceof Error ? loadError.message : "结算列表加载失败");
      } finally {
        setLoading(false);
      }
    },
    [request, page, query, status],
  );

  useEffect(() => {
    void load(1, "", "");
    // 首次加载；筛选由表单显式触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  async function review(settlement: Rec, decision: "APPROVED" | "REJECTED") {
    const amount = fmtMoney(moneyMinor(settlement, ["netMinor", "amountMinor"], ["netAmount", "amount", "money"]));
    const note = window.prompt(
      decision === "APPROVED"
        ? `审核通过该结算（${amount}）？通过后还需打款并标记已打款。审核备注（可选）：`
        : `驳回该结算（${amount}）？驳回原因：`,
      "",
    );
    if (note === null) return;
    if (decision === "REJECTED" && !note.trim()) {
      setError("驳回结算需填写原因");
      return;
    }
    setBusy(`review:${idOf(settlement)}`);
    setMessage(null);
    setError(null);
    try {
      await request(`${BASE}/settlements/${encodeURIComponent(idOf(settlement))}/review`, {
        method: "POST",
        body: JSON.stringify(note.trim() ? { decision, reviewNote: note.trim() } : { decision }),
      });
      setMessage(decision === "APPROVED" ? "结算已审核通过，请打款后标记已打款" : "结算已驳回");
      await load();
    } catch (reviewError) {
      setError(reviewError instanceof Error ? reviewError.message : "结算审核失败");
    } finally {
      setBusy(null);
    }
  }

  async function markPaid(settlement: Rec) {
    const amount = fmtMoney(moneyMinor(settlement, ["netMinor", "amountMinor"], ["netAmount", "amount", "money"]));
    const note = window.prompt(`确认已向商户打款 ${amount}？打款备注（可选，如流水号）：`, "");
    if (note === null) return;
    setBusy(`paid:${idOf(settlement)}`);
    setMessage(null);
    setError(null);
    try {
      await request(`${BASE}/settlements/${encodeURIComponent(idOf(settlement))}/paid`, {
        method: "POST",
        body: JSON.stringify(note.trim() ? { note: note.trim() } : {}),
      });
      setMessage("结算已标记为已打款");
      await load();
    } catch (paidError) {
      setError(paidError instanceof Error ? paidError.message : "标记打款失败");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card">
      <div className="panel-head">
        <h2>结算申请</h2>
        <button type="button" className="button button-secondary" onClick={() => void load()}>刷新</button>
      </div>
      {message ? <div className="alert alert-success" role="status">{message}</div> : null}
      {error ? <div className="alert alert-error" role="alert">{error}</div> : null}
      <form
        className="filter-bar"
        onSubmit={(event) => {
          event.preventDefault();
          setPage(1);
          void load(1);
        }}
      >
        <label>
          搜索
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="结算单号 / 商户名称 / pid" />
        </label>
        <label>
          状态
          <select value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">全部状态</option>
            <option value="PENDING">待审核</option>
            <option value="APPROVED">已通过待打款</option>
            <option value="PAID">已打款</option>
            <option value="REJECTED">已驳回</option>
          </select>
        </label>
        <span className="epay-filter-actions">
          <button type="submit" className="button button-primary">筛选</button>
          <button
            type="button"
            className="button button-secondary"
            onClick={() => {
              setQuery("");
              setStatus("");
              setPage(1);
              void load(1, "", "");
            }}
          >
            重置
          </button>
        </span>
      </form>

      {loading ? <p className="empty-note">加载中…</p> : null}
      {!loading && !items.length ? <p className="empty-note">暂无结算申请。</p> : null}
      {items.length ? (
        <DataTable label="易支付结算列表">
          <thead>
            <tr><th>结算单</th><th>商户</th><th>结算金额</th><th>收款账户</th><th>状态</th><th>申请时间</th><th>操作</th></tr>
          </thead>
          <tbody>
            {items.map((settlement, index) => {
              const merchant = rec(settlement.merchant);
              const state = str(settlement.status).toUpperCase();
              const period = [str(settlement.periodStart).slice(0, 10), str(settlement.periodEnd).slice(0, 10)]
                .filter(Boolean)
                .join(" 至 ");
              return (
                <tr key={idOf(settlement) || index}>
                  <td>
                    <strong>{str(pick(settlement, ["settlementNo", "no", "id"])) || "—"}</strong>
                    {period ? <small>周期 {period}</small> : null}
                    {str(settlement.reviewNote) ? <small>备注：{str(settlement.reviewNote)}</small> : null}
                  </td>
                  <td>
                    {str(pick(settlement, ["merchantName"]) ?? merchant.name) || "—"}
                    <small>{str(pick(settlement, ["pid", "merchantId"]) ?? merchant.pid)}</small>
                  </td>
                  <td>
                    <strong>{fmtMoney(moneyMinor(settlement, ["netMinor", "amountMinor"], ["netAmount", "amount", "money"]))}</strong>
                    <small>
                      交易额 {fmtMoney(moneyMinor(settlement, ["grossMinor", "totalMinor"], ["grossAmount"]))} · 手续费{" "}
                      {fmtMoney(moneyMinor(settlement, ["feeMinor"], ["fee"]))}
                    </small>
                  </td>
                  <td>
                    {str(pick(settlement, ["method", "payoutMethod", "accountType"])) || "—"}
                    <small>
                      {[
                        str(pick(settlement, ["accountName", "payoutAccountName"])),
                        str(pick(settlement, ["accountNoMasked", "payoutAccountMasked", "accountNo"])),
                        str(settlement.bankName),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </small>
                  </td>
                  <td><span className="status">{statusText(settlement.status)}</span></td>
                  <td>
                    {dateText(settlement.createdAt)}
                    {settlement.paidAt || settlement.settledAt ? (
                      <small>打款 {dateText(pick(settlement, ["paidAt", "settledAt"]))}</small>
                    ) : null}
                  </td>
                  <td>
                    <span className="epay-row-actions">
                      {state === "PENDING" || state === "PENDING_REVIEW" ? (
                        <>
                          <button type="button" className="button button-primary button-small" disabled={busy !== null} onClick={() => void review(settlement, "APPROVED")}>
                            通过
                          </button>
                          <button type="button" className="button button-danger button-small" disabled={busy !== null} onClick={() => void review(settlement, "REJECTED")}>
                            驳回
                          </button>
                        </>
                      ) : null}
                      {state === "APPROVED" ? (
                        <button type="button" className="button button-primary button-small" disabled={busy !== null} onClick={() => void markPaid(settlement)}>
                          标记已打款
                        </button>
                      ) : null}
                      {state !== "PENDING" && state !== "PENDING_REVIEW" && state !== "APPROVED" ? <small>已处理</small> : null}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </DataTable>
      ) : null}
      <Pagination
        page={page}
        total={total}
        onPage={(next) => {
          setPage(next);
          void load(next);
        }}
      />
    </section>
  );
}

/* ---------------- 回调日志 ---------------- */

function callbackResult(log: Rec): { ok: boolean | null; label: string } {
  if (typeof log.success === "boolean") return { ok: log.success, label: log.success ? "成功" : "失败" };
  const raw = str(pick(log, ["result", "outcome", "status"])).toUpperCase();
  if (["SUCCESS", "SUCCEEDED", "OK", "DELIVERED"].includes(raw)) return { ok: true, label: "成功" };
  if (["FAILED", "FAILURE", "ERROR", "TIMEOUT"].includes(raw)) return { ok: false, label: "失败" };
  if (raw) return { ok: null, label: statusText(raw) };
  return { ok: null, label: "—" };
}

function EpayCallbacks({ request }: { request: EpayCenterRequest }) {
  const [items, setItems] = useState<Rec[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<Rec | null>(null);

  const load = useCallback(
    async (nextPage = page, nextQuery = query, nextStatus = status) => {
      setLoading(true);
      try {
        const params = new URLSearchParams({ page: String(nextPage), pageSize: String(PAGE_SIZE) });
        if (nextQuery.trim()) params.set("q", nextQuery.trim());
        if (nextStatus) params.set("status", nextStatus);
        const resp = await getFirst(request, [
          `${BASE}/callback-logs?${params.toString()}`,
          `${BASE}/callbacks?${params.toString()}`,
        ]);
        const list = itemsOf(resp);
        setItems(list);
        setTotal(totalOf(resp, list.length));
        setError(null);
      } catch (loadError) {
        setItems([]);
        setTotal(0);
        setError(loadError instanceof Error ? loadError.message : "回调日志加载失败");
      } finally {
        setLoading(false);
      }
    },
    [request, page, query, status],
  );

  useEffect(() => {
    void load(1, "", "");
    // 首次加载；筛选由表单显式触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  return (
    <section className="card">
      <div className="panel-head">
        <h2>回调日志</h2>
        <button type="button" className="button button-secondary" onClick={() => void load()}>刷新</button>
      </div>
      <p className="muted">平台向商户 notify_url 发送异步通知的结果；失败记录可查看响应内容，排查商户接收地址与验签问题。</p>
      {error ? <div className="alert alert-error" role="alert">{error}</div> : null}
      <form
        className="filter-bar"
        onSubmit={(event) => {
          event.preventDefault();
          setPage(1);
          void load(1);
        }}
      >
        <label>
          搜索
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="订单号 / 商户 pid / 通知地址" />
        </label>
        <label>
          结果
          <select value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">全部结果</option>
            <option value="SUCCESS">成功</option>
            <option value="FAILED">失败</option>
          </select>
        </label>
        <span className="epay-filter-actions">
          <button type="submit" className="button button-primary">筛选</button>
          <button
            type="button"
            className="button button-secondary"
            onClick={() => {
              setQuery("");
              setStatus("");
              setPage(1);
              void load(1, "", "");
            }}
          >
            重置
          </button>
        </span>
      </form>

      {loading ? <p className="empty-note">加载中…</p> : null}
      {!loading && !items.length ? <p className="empty-note">暂无回调日志。</p> : null}
      {items.length ? (
        <DataTable label="易支付回调日志">
          <thead>
            <tr><th>时间</th><th>订单</th><th>类型</th><th>结果</th><th>通知地址</th><th>响应 / 错误</th><th>操作</th></tr>
          </thead>
          <tbody>
            {items.map((log, index) => {
              const result = callbackResult(log);
              const kind = str(pick(log, ["kind", "direction", "eventType", "type"])).toLowerCase();
              return (
                <tr key={idOf(log) || index}>
                  <td>{dateText(pick(log, ["createdAt", "sentAt", "time"]))}</td>
                  <td>
                    <strong>{str(pick(log, ["outTradeNo", "tradeNo", "orderNo"])) || "—"}</strong>
                    <small>{str(pick(log, ["pid", "merchantId", "merchantName"]))}</small>
                  </td>
                  <td>{kind.includes("return") ? "同步跳转" : kind.includes("notify") || !kind ? "异步通知" : kind}</td>
                  <td>
                    <span className="status">{result.label}</span>
                    <small>
                      {[
                        num(pick(log, ["httpStatus", "statusCode"])) !== undefined
                          ? `HTTP ${num(pick(log, ["httpStatus", "statusCode"]))}`
                          : "",
                        num(pick(log, ["attempt", "attempts", "retryCount"])) !== undefined
                          ? `第 ${num(pick(log, ["attempt", "attempts", "retryCount"]))} 次`
                          : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </small>
                  </td>
                  <td className="epay-break">{str(pick(log, ["notifyUrl", "url", "targetUrl"])) || "—"}</td>
                  <td className="epay-break">
                    {str(pick(log, ["errorMessage", "error", "responseBody", "response", "message"])).slice(0, 120) || "—"}
                  </td>
                  <td>
                    <button type="button" className="button button-secondary button-small" onClick={() => setDetail(log)}>
                      详情
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </DataTable>
      ) : null}
      <Pagination
        page={page}
        total={total}
        onPage={(next) => {
          setPage(next);
          void load(next);
        }}
      />

      {detail ? (
        <AdminDialog title="回调日志详情" onClose={() => setDetail(null)}>
          <dl className="domain-meta epay-detail-grid">
            {[
              ["时间", dateText(pick(detail, ["createdAt", "sentAt", "time"]))],
              ["订单号", str(pick(detail, ["outTradeNo", "tradeNo", "orderNo"]))],
              ["商户 pid", str(pick(detail, ["pid", "merchantId"]))],
              ["结果", callbackResult(detail).label],
              ["HTTP 状态", str(pick(detail, ["httpStatus", "statusCode"]))],
              ["通知地址", str(pick(detail, ["notifyUrl", "url", "targetUrl"]))],
              ["响应内容", str(pick(detail, ["responseBody", "response", "message"]))],
              ["错误信息", str(pick(detail, ["errorMessage", "error"]))],
            ]
              .filter(([, value]) => value !== "" && value !== "—")
              .map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
          </dl>
          <details className="epay-raw" open>
            <summary>原始数据（含通知参数）</summary>
            <pre className="epay-code">{JSON.stringify(detail, null, 2)}</pre>
          </details>
          <div className="dialog-actions">
            <button type="button" className="button button-primary" onClick={() => setDetail(null)}>关闭</button>
          </div>
        </AdminDialog>
      ) : null}
    </section>
  );
}

/* ---------------- 接口文档 ---------------- */

function ParamTable({ rows }: { rows: Array<[string, string, string]> }) {
  return (
    <DataTable label="接口参数">
      <thead>
        <tr><th>参数</th><th>必填</th><th>说明</th></tr>
      </thead>
      <tbody>
        {rows.map(([name, required, description]) => (
          <tr key={name}>
            <td><code>{name}</code></td>
            <td>{required}</td>
            <td>{description}</td>
          </tr>
        ))}
      </tbody>
    </DataTable>
  );
}

function CodeBlock({ code }: { code: string }) {
  return (
    <div className="epay-code-wrap">
      <pre className="epay-code">{code}</pre>
      <CopyButton value={code} label="复制" />
    </div>
  );
}

function EpayDocs() {
  const submitParams: Array<[string, string, string]> = [
    ["pid", "是", "商户 ID，商户开通时分配"],
    ["type", "是", "支付方式：alipay 支付宝 / wxpay 微信支付 / qqpay QQ 钱包 / bank 银行卡"],
    ["out_trade_no", "是", "商户订单号，商户系统内唯一，建议字母数字组合，最长 64 位"],
    ["notify_url", "是", "异步通知地址，支付成功后平台以 GET 方式通知，商户须返回纯文本 success"],
    ["return_url", "是", "同步跳转地址，支付完成后买家浏览器跳回的页面，仅作展示，勿据此发货"],
    ["name", "是", "商品名称，最长 128 字"],
    ["money", "是", "订单金额，单位元，保留两位小数，如 10.00"],
    ["param", "否", "业务扩展参数，通知时原样返回，最长 255 字"],
    ["sign", "是", "签名，见下方签名算法"],
    ["sign_type", "是", "签名类型，固定 MD5"],
  ];
  const mapiParams: Array<[string, string, string]> = [
    ["pid", "是", "商户 ID"],
    ["type", "是", "支付方式：alipay / wxpay / qqpay / bank"],
    ["out_trade_no", "是", "商户订单号，商户系统内唯一"],
    ["notify_url", "是", "异步通知地址"],
    ["return_url", "否", "同步跳转地址（H5 支付时建议传）"],
    ["name", "是", "商品名称"],
    ["money", "是", "订单金额，单位元，两位小数"],
    ["clientip", "是", "买家真实 IP"],
    ["device", "否", "设备类型：pc / mobile / qq / wechat / alipay，不传默认 pc"],
    ["param", "否", "业务扩展参数，通知时原样返回"],
    ["sign", "是", "签名，见下方签名算法"],
    ["sign_type", "是", "签名类型，固定 MD5"],
  ];
  const notifyParams: Array<[string, string, string]> = [
    ["pid", "—", "商户 ID"],
    ["trade_no", "—", "平台订单号"],
    ["out_trade_no", "—", "商户订单号"],
    ["type", "—", "支付方式"],
    ["name", "—", "商品名称"],
    ["money", "—", "订单金额，单位元"],
    ["trade_status", "—", "交易状态，支付成功为 TRADE_SUCCESS"],
    ["param", "—", "下单时传入的业务扩展参数，未传则不返回"],
    ["sign", "—", "签名，商户须用商户密钥验签"],
    ["sign_type", "—", "签名类型，固定 MD5"],
  ];

  return (
    <div className="epay-docs">
      <section className="card">
        <h2>接入说明</h2>
        <p>
          商户开通后获得商户 ID（<code>pid</code>）与商户密钥（<code>key</code>），密钥只在开通或重置时显示一次，
          请妥善保存，切勿写入前端代码或公开仓库。以下接口地址中的「网关地址」以商户开通通知为准，
          支付方式 <code>type</code> 取值：<code>alipay</code> 支付宝、<code>wxpay</code> 微信支付、
          <code>qqpay</code> QQ 钱包、<code>bank</code> 银行卡（通道未启用时下单将返回错误）。
        </p>
        <ul className="epay-doc-list">
          <li>金额 <code>money</code> 单位为元，保留两位小数；<code>out_trade_no</code> 在同一商户下不可重复，重复下单将返回已有订单或错误。</li>
          <li>发货/开通服务必须以异步通知 <code>notify_url</code> 验签成功为准，同步跳转 <code>return_url</code> 只用于页面展示。</li>
          <li>异步通知处理成功后须返回纯文本 <code>success</code>，否则平台将间隔重试通知，商户处理须做幂等。</li>
        </ul>
      </section>

      <section className="card">
        <h2>页面跳转支付 submit</h2>
        <p>
          买家浏览器跳转到收银台完成支付，适合网站订单支付。请求方式 GET 或 POST（表单），
          地址：<code>{"{网关地址}/submit"}</code>。
        </p>
        <ParamTable rows={submitParams} />
        <h3>请求示例</h3>
        <CodeBlock
          code={[
            "{网关地址}/submit?pid=1001&type=alipay&out_trade_no=202612270001",
            "&notify_url=https://merchant.example.com/notify",
            "&return_url=https://merchant.example.com/return",
            "&name=测试商品&money=10.00&sign=签名结果&sign_type=MD5",
          ].join("\n")}
        />
      </section>

      <section className="card">
        <h2>API 下单 mapi</h2>
        <p>
          商户服务端调用下单，返回支付链接或二维码，适合 App、小程序与自建收银台。
          请求方式 POST（表单编码），地址：<code>{"{网关地址}/mapi"}</code>，响应为 JSON。
        </p>
        <ParamTable rows={mapiParams} />
        <h3>响应示例</h3>
        <CodeBlock
          code={[
            "{",
            '  "code": 1,',
            '  "msg": "success",',
            '  "trade_no": "20261227153000123456",',
            '  "payurl": "https://…（跳转支付链接）",',
            '  "qrcode": "https://…（扫码支付二维码内容）"',
            "}",
          ].join("\n")}
        />
        <p className="muted">
          <code>code</code> 为 1 表示下单成功，<code>payurl</code> 与 <code>qrcode</code> 按支付方式与设备返回其一或同时返回；
          <code>code</code> 为 0 时 <code>msg</code> 为失败原因（如通道未启用、商户已冻结、签名错误）。
        </p>
      </section>

      <section className="card">
        <h2>异步通知 notify</h2>
        <p>
          支付成功后平台以 GET 方式请求商户 <code>notify_url</code>，参数如下。商户验签通过且
          <code>trade_status=TRADE_SUCCESS</code> 后处理订单，并返回纯文本 <code>success</code>；
          未收到 <code>success</code> 时平台将多次重试，重复通知须幂等处理。
        </p>
        <ParamTable rows={notifyParams} />
        <h3>通知示例</h3>
        <CodeBlock
          code={[
            "https://merchant.example.com/notify?pid=1001",
            "&trade_no=20261227153000123456&out_trade_no=202612270001",
            "&type=alipay&name=测试商品&money=10.00",
            "&trade_status=TRADE_SUCCESS&sign=签名结果&sign_type=MD5",
          ].join("\n")}
        />
      </section>

      <section className="card">
        <h2>签名算法（MD5）</h2>
        <ol className="epay-doc-list">
          <li>将所有请求参数（不含 <code>sign</code>、<code>sign_type</code>，且值为空的参数不参与）按参数名 ASCII 码从小到大排序。</li>
          <li>按 <code>参数名=参数值</code> 拼接，参数之间用 <code>&amp;</code> 连接，参数值不做 URL 编码。</li>
          <li>在拼接字符串末尾直接追加商户密钥 <code>key</code>（不加分隔符）。</li>
          <li>对结果做 MD5，取 32 位小写十六进制字符串作为 <code>sign</code>。</li>
        </ol>
        <h3>签名示例</h3>
        <CodeBlock
          code={[
            "// 待签名参数（pid=1001，key=商户密钥）",
            "money=10.00&name=测试商品&notify_url=https://merchant.example.com/notify",
            "&out_trade_no=202612270001&pid=1001",
            "&return_url=https://merchant.example.com/return&type=alipay",
            "",
            "// 末尾追加 key 后 MD5（小写）",
            "sign = md5(上面的拼接字符串 + key)",
          ].join("\n")}
        />
        <h3>验签说明</h3>
        <p>
          收到异步通知或同步跳转时，用同样算法对收到的参数（除 <code>sign</code>、<code>sign_type</code> 外）
          重新计算签名，与参数中的 <code>sign</code> 比对一致后，再校验 <code>pid</code>、
          <code>out_trade_no</code> 与 <code>money</code> 与商户订单一致，方可处理订单。
        </p>
      </section>

      <section className="card">
        <h2>订单查询</h2>
        <p>
          商户可主动查询订单状态，地址：<code>{"{网关地址}/api.php?act=order"}</code>，GET 请求，
          参数 <code>pid</code>、<code>key</code>（商户密钥）、<code>out_trade_no</code>（或平台订单号 <code>trade_no</code>）。
          响应 JSON 中 <code>code=1</code> 表示查询成功，<code>status=1</code> 表示已支付、<code>status=0</code> 表示未支付；
          该接口含密钥，仅限商户服务端调用。
        </p>
        <CodeBlock
          code="{网关地址}/api.php?act=order&pid=1001&key=商户密钥&out_trade_no=202612270001"
        />
      </section>
    </div>
  );
}
