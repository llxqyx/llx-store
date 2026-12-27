"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, formatPrice } from "../lib/api";
import { formatDateTime } from "../lib/format";
import { useMerchant } from "./merchant-shell";
import { asArray, asNumber, asText, errorText, label, Notice, orderStatusLabel } from "./ui";

interface Overview {
  summary: {
    todaySalesMinor: number; todayOrders: number;
    monthSalesMinor: number; monthOrders: number;
    totalSalesMinor: number; totalOrders: number;
    pendingShipOrders: number; productCount: number;
    onSaleProductCount: number; currency: string;
  };
  balance: {
    availableMinor: number; frozenMinor: number;
    pendingMinor: number; withdrawnMinor: number; currency: string;
  };
  trend: Array<{ date: string; orders: number; salesMinor: number }>;
  topProducts: Array<{ productId: string; name: string; quantity: number; salesMinor: number }>;
  lowStockProducts: Array<{ id: string; name: string; stock: number }>;
  orderStatusCounts: Record<string, number>;
  pendingWithdrawals: number;
  recentOrders: Array<{
    id: string; orderNo: string; status: string; totalMinor: number;
    currency: string; createdAt: string;
    items: Array<{ productName: string; quantity: number }>;
  }>;
}

export default function MerchantOverviewPage() {
  const { merchant, frozen } = useMerchant();
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(normalizeOverview(await api<Overview>("/v1/merchant/overview")));
      setError(null);
    } catch (loadError) {
      setError(errorText(loadError, "经营概览加载失败"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  if (loading) return <div className="mc-card mc-empty">正在加载经营概览…</div>;
  if (!data) return <><Notice error={error} message={null} /><div className="mc-card mc-empty">暂无经营数据。</div></>;

  const { summary, balance } = data;
  const currency = summary.currency;
  const maxTrend = Math.max(1, ...data.trend.map((day) => day.salesMinor));
  const cards = [
    { label: "今日销售额", value: formatPrice(summary.todaySalesMinor, currency), hint: `今日订单 ${summary.todayOrders} 单`, href: "/merchant-admin/orders" },
    { label: "本月销售额", value: formatPrice(summary.monthSalesMinor, currency), hint: `本月订单 ${summary.monthOrders} 单`, href: "/merchant-admin/orders" },
    { label: "累计销售额", value: formatPrice(summary.totalSalesMinor, currency), hint: `累计订单 ${summary.totalOrders} 单`, href: "/merchant-admin/settlements" },
    { label: "待发货订单", value: String(summary.pendingShipOrders), hint: "已支付待处理", href: "/merchant-admin/orders?status=PAID" },
    { label: "在售商品", value: String(summary.onSaleProductCount), hint: `商品总数 ${summary.productCount}`, href: "/merchant-admin/products" },
    { label: "可提现余额", value: formatPrice(balance.availableMinor, balance.currency), hint: `待结算 ${formatPrice(balance.pendingMinor, balance.currency)}`, href: "/merchant-admin/withdrawals" },
  ];

  return (
    <div className="mc-page">
      <Notice error={error} message={null} />
      <section className="mc-stat-grid" aria-label="经营数据">
        {cards.map((card) => (
          <Link key={card.label} href={card.href} className="mc-stat-card">
            <span>{card.label}</span>
            <strong>{card.value}</strong>
            <small>{card.hint}</small>
          </Link>
        ))}
      </section>

      <div className="mc-actions">
        <Link className="mc-btn mc-btn-primary" href="/merchant-admin/products?new=1"
          aria-disabled={frozen} onClick={(event) => frozen && event.preventDefault()}>
          发布商品
        </Link>
        <Link className="mc-btn" href="/merchant-admin/orders">处理订单</Link>
        <Link className="mc-btn" href="/merchant-admin/withdrawals">申请提现</Link>
        <button type="button" className="mc-btn" onClick={() => void load()}>刷新数据</button>
      </div>

      <div className="mc-two-col">
        <section className="mc-card">
          <div className="mc-card-head"><h2>近 7 日销售</h2><small>{merchant.name}</small></div>
          <div className="mc-trend" role="img" aria-label="近七日销售额柱状图">
            {data.trend.map((day) => (
              <div key={day.date} className="mc-trend-day" title={`${day.date} · ${formatPrice(day.salesMinor, currency)} · ${day.orders} 单`}>
                <span className="mc-trend-value">{day.salesMinor ? formatPrice(day.salesMinor, currency) : ""}</span>
                <span className="mc-trend-bar" style={{ height: `${Math.max(4, (day.salesMinor / maxTrend) * 100)}%` }} />
                <small>{day.date ? day.date.slice(5) : ""}</small>
              </div>
            ))}
          </div>
          <div className="mc-kv-grid">
            <div><span>订单状态</span><strong>
              {Object.entries(data.orderStatusCounts).length
                ? Object.entries(data.orderStatusCounts)
                    .map(([status, count]) => `${label(orderStatusLabel, status)} ${count}`)
                    .join(" · ")
                : "暂无订单"}
            </strong></div>
            <div><span>待审核提现</span><strong>{data.pendingWithdrawals} 笔</strong></div>
            <div><span>提现处理中</span><strong>{formatPrice(balance.frozenMinor, balance.currency)}</strong></div>
            <div><span>累计已提现</span><strong>{formatPrice(balance.withdrawnMinor, balance.currency)}</strong></div>
          </div>
        </section>

        <section className="mc-card">
          <div className="mc-card-head"><h2>热销商品</h2><Link href="/merchant-admin/products">全部商品</Link></div>
          {data.topProducts.length ? (
            <ol className="mc-rank-list">
              {data.topProducts.map((item, index) => (
                <li key={item.productId}>
                  <span className="mc-rank">{index + 1}</span>
                  <span className="mc-rank-name">{item.name}<small>已售 {item.quantity} 件</small></span>
                  <strong>{formatPrice(item.salesMinor, currency)}</strong>
                </li>
              ))}
            </ol>
          ) : <p className="mc-muted">暂无销售数据，商品售出后会显示在这里。</p>}
          <div className="mc-card-head"><h2>库存提醒</h2></div>
          {data.lowStockProducts.length ? (
            <ul className="mc-plain-list">
              {data.lowStockProducts.map((item) => (
                <li key={item.id}>
                  <span>{item.name}</span>
                  <strong className="mc-danger">库存 {item.stock}</strong>
                </li>
              ))}
            </ul>
          ) : <p className="mc-muted">在售商品库存充足。</p>}
        </section>
      </div>

      <section className="mc-card">
        <div className="mc-card-head"><h2>最近订单</h2><Link href="/merchant-admin/orders">全部订单</Link></div>
        {data.recentOrders.length ? (
          <div className="mc-table-wrap">
            <table className="mc-table">
              <thead><tr><th>订单号</th><th>商品</th><th>下单时间</th><th>我的金额</th><th>状态</th></tr></thead>
              <tbody>
                {data.recentOrders.map((order) => (
                  <tr key={order.id}>
                    <td>{order.orderNo}</td>
                    <td>{order.items.map((item) => `${item.productName} × ${item.quantity}`).join("、") || "—"}</td>
                    <td>{formatDateTime(order.createdAt)}</td>
                    <td>{formatPrice(order.totalMinor, order.currency)}</td>
                    <td><span className="mc-badge">{label(orderStatusLabel, order.status)}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="mc-muted">暂无订单，商品上架并售出后会显示在这里。</p>}
      </section>
    </div>
  );
}

/** 概览字段缺失或类型不符时按 0 / 空列表处理，页面照常打开。 */
function normalizeOverview(value: Overview | null | undefined): Overview {
  const summary = (value?.summary ?? {}) as Overview["summary"];
  const balance = (value?.balance ?? {}) as Overview["balance"];
  return {
    summary: {
      todaySalesMinor: asNumber(summary.todaySalesMinor),
      todayOrders: asNumber(summary.todayOrders),
      monthSalesMinor: asNumber(summary.monthSalesMinor),
      monthOrders: asNumber(summary.monthOrders),
      totalSalesMinor: asNumber(summary.totalSalesMinor),
      totalOrders: asNumber(summary.totalOrders),
      pendingShipOrders: asNumber(summary.pendingShipOrders),
      productCount: asNumber(summary.productCount),
      onSaleProductCount: asNumber(summary.onSaleProductCount),
      currency: asText(summary.currency, "CNY"),
    },
    balance: {
      availableMinor: asNumber(balance.availableMinor),
      frozenMinor: asNumber(balance.frozenMinor),
      pendingMinor: asNumber(balance.pendingMinor),
      withdrawnMinor: asNumber(balance.withdrawnMinor),
      currency: asText(balance.currency, "CNY"),
    },
    trend: asArray<Overview["trend"][number]>(value?.trend).map((day) => ({
      date: asText(day?.date),
      orders: asNumber(day?.orders),
      salesMinor: asNumber(day?.salesMinor),
    })),
    topProducts: asArray<Overview["topProducts"][number]>(value?.topProducts),
    lowStockProducts: asArray<Overview["lowStockProducts"][number]>(value?.lowStockProducts),
    orderStatusCounts:
      value?.orderStatusCounts && typeof value.orderStatusCounts === "object"
        ? value.orderStatusCounts
        : {},
    pendingWithdrawals: asNumber(value?.pendingWithdrawals),
    recentOrders: asArray<Overview["recentOrders"][number]>(value?.recentOrders).map(
      (order) => ({ ...order, items: asArray(order?.items) }),
    ),
  };
}
