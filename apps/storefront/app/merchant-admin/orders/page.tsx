"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { api, formatPrice } from "../../lib/api";
import { formatDateTime } from "../../lib/format";
import { useMerchant } from "../merchant-shell";
import { asArray, asNumber, errorText, label, Notice, orderStatusLabel, PAGE_SIZE, Pagination } from "../ui";

interface MerchantOrder {
  id: string;
  orderNo: string;
  status: string;
  totalMinor: number;
  currency: string;
  buyerEmail: string | null;
  carrier: string | null;
  trackingNo: string | null;
  shippingAddress: Record<string, unknown> | string | null;
  shippingNote: { note: string | null; carrier: string | null; trackingNumber: string | null } | null;
  items: Array<{
    id: string; productName: string; variantName: string | null;
    quantity: number; unitPriceMinor: number; lineTotalMinor: number;
  }>;
  paidAt: string | null;
  createdAt: string;
}

function addressText(address: MerchantOrder["shippingAddress"]): string | null {
  if (!address) return null;
  if (typeof address === "string") return address;
  const parts = ["recipientName", "name", "phone", "province", "city", "district", "addressLine", "detail"]
    .map((key) => address[key])
    .filter((value): value is string => typeof value === "string" && value.trim() !== "");
  return parts.length ? parts.join(" ") : null;
}

export default function MerchantOrdersPage() {
  const { merchant, frozen } = useMerchant();
  const [items, setItems] = useState<MerchantOrder[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("");
  const [query, setQuery] = useState("");
  const [keyword, setKeyword] = useState("");
  const [loading, setLoading] = useState(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [shippingId, setShippingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    const initial = new URLSearchParams(window.location.search).get("status");
    if (initial) setStatus(initial);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
      if (status) params.set("status", status);
      if (keyword) params.set("q", keyword);
      const result = await api<{ items: MerchantOrder[]; total: number }>(`/v1/merchant/orders?${params}`);
      setItems(asArray<MerchantOrder>(result.items).map((order) => ({
        ...order,
        items: asArray(order?.items),
      })));
      setTotal(asNumber(result.total));
    } catch (loadError) {
      setError(errorText(loadError, "订单列表加载失败"));
    } finally {
      setLoading(false);
    }
  }, [page, status, keyword]);

  useEffect(() => { void load(); }, [load]);

  async function ship(event: FormEvent<HTMLFormElement>, order: MerchantOrder) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setShippingId(order.id);
    setError(null);
    setMessage(null);
    try {
      await api(`/v1/merchant/orders/${order.id}/ship`, {
        method: "POST",
        body: JSON.stringify({
          carrier: String(form.get("carrier") ?? "").trim() || undefined,
          trackingNo: String(form.get("trackingNo") ?? "").trim() || undefined,
          note: String(form.get("note") ?? "").trim() || undefined,
        }),
      });
      setMessage(`订单 ${order.orderNo} 发货信息已登记。`);
      await load();
    } catch (shipError) {
      setError(errorText(shipError, "发货登记失败"));
    } finally {
      setShippingId(null);
    }
  }

  const statusTabs = [
    { value: "", text: "全部" },
    { value: "PAID", text: "待发货" },
    { value: "PROCESSING", text: "处理中" },
    { value: "FULFILLED", text: "已完成" },
    { value: "PENDING_PAYMENT", text: "待支付" },
    { value: "REFUNDED", text: "已退款" },
  ];

  return (
    <div className="mc-page">
      <Notice error={error} message={message} />
      <section className="mc-card">
        <div className="mc-tabs" role="tablist" aria-label="订单状态">
          {statusTabs.map((tab) => (
            <button key={tab.value} type="button" role="tab"
              aria-selected={status === tab.value}
              className={status === tab.value ? "active" : ""}
              onClick={() => { setPage(1); setStatus(tab.value); }}>
              {tab.text}
            </button>
          ))}
        </div>
        <div className="mc-toolbar">
          <form className="mc-search" onSubmit={(event) => { event.preventDefault(); setPage(1); setKeyword(query.trim()); }}>
            <input value={query} onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索订单号或买家邮箱" aria-label="搜索订单" />
            <button type="submit" className="mc-btn">搜索</button>
          </form>
          <button type="button" className="mc-btn" onClick={() => void load()}>刷新</button>
        </div>

        {loading ? <div className="mc-empty">正在加载订单…</div> : null}
        {!loading && items.length === 0 ? <div className="mc-empty">暂无符合条件的订单。</div> : null}
        {!loading && items.length > 0 ? (
          <ul className="mc-record-list">
            {items.map((order) => {
              const expanded = expandedId === order.id;
              const address = addressText(order.shippingAddress);
              const canShip = !frozen && (order.status === "PAID" || order.status === "PROCESSING");
              return (
                <li key={order.id} className="mc-record">
                  <div className="mc-record-row">
                    <div className="mc-record-main">
                      <strong>{order.orderNo}</strong>
                      <small>
                        {formatDateTime(order.createdAt)}
                        {order.items.length ? ` · ${order.items.map((item) => `${item.productName} × ${item.quantity}`).join("、")}` : ""}
                      </small>
                      <small>我的商品金额 {formatPrice(order.totalMinor, order.currency)}
                        {order.carrier || order.trackingNo ? ` · 物流 ${[order.carrier, order.trackingNo].filter(Boolean).join(" ")}` : ""}
                      </small>
                    </div>
                    <div className="mc-record-side">
                      <span className="mc-badge">{label(orderStatusLabel, order.status)}</span>
                      <button type="button" className="mc-btn mc-btn-small" aria-expanded={expanded}
                        onClick={() => setExpandedId(expanded ? null : order.id)}>
                        {expanded ? "收起" : canShip ? "发货处理" : "查看详情"}
                      </button>
                    </div>
                  </div>
                  {expanded ? (
                    <div className="mc-order-detail">
                      <dl className="mc-detail-grid">
                        <div><dt>买家</dt><dd>{order.buyerEmail ?? "—"}</dd></div>
                        <div><dt>下单时间</dt><dd>{formatDateTime(order.createdAt)}</dd></div>
                        <div><dt>支付时间</dt><dd>{formatDateTime(order.paidAt)}</dd></div>
                        <div><dt>我的商品金额</dt><dd>{formatPrice(order.totalMinor, order.currency)}</dd></div>
                        {address ? <div className="mc-wide"><dt>收货信息</dt><dd>{address}</dd></div> : null}
                        {order.shippingNote?.note ? (
                          <div className="mc-wide"><dt>发货备注</dt><dd>{order.shippingNote.note}</dd></div>
                        ) : null}
                      </dl>
                      <ul className="mc-order-items">
                        {order.items.map((item) => (
                          <li key={item.id}>
                            <span>{item.productName}{item.variantName ? ` · ${item.variantName}` : ""}</span>
                            <span>× {item.quantity} · {formatPrice(item.lineTotalMinor, order.currency)}</span>
                          </li>
                        ))}
                      </ul>
                      {canShip ? (
                        <form className="mc-form" onSubmit={(event) => void ship(event, order)}>
                          <div className="mc-form-grid">
                            <label>
                              物流公司
                              <input name="carrier" maxLength={80}
                                defaultValue={order.carrier ?? merchant.defaultCarrier ?? ""}
                                placeholder="例如：顺丰速运" />
                            </label>
                            <label>
                              物流单号
                              <input name="trackingNo" maxLength={80} defaultValue={order.trackingNo ?? ""} />
                            </label>
                            <label className="mc-wide">
                              发货备注（可选）
                              <input name="note" maxLength={1000} defaultValue={order.shippingNote?.note ?? ""} />
                            </label>
                          </div>
                          <div className="mc-actions">
                            <button type="submit" className="mc-btn mc-btn-primary" disabled={shippingId === order.id}>
                              {shippingId === order.id ? "正在提交…" : "登记发货"}
                            </button>
                          </div>
                        </form>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
        <Pagination page={page} total={total} pageSize={PAGE_SIZE} onPage={setPage} />
      </section>
    </div>
  );
}
