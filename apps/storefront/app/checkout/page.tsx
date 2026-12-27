"use client";

import Link from "next/link";
import { FormEvent, useEffect, useState } from "react";
import { api, formatPrice, type Cart } from "../lib/api";
import { statusLabel } from "../lib/format";

interface CheckoutResult {
  orderNo: string;
  status: string;
  shippingMinor?: number;
  taxMinor?: number;
  totalMinor: number;
  currency: string;
  expiresAt: string;
  accessToken?: string;
}

export default function CheckoutPage() {
  const [cart, setCart] = useState<Cart | null>(null);
  const [email, setEmail] = useState("");
  const [result, setResult] = useState<CheckoutResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    void api<Cart>("/v1/cart").then(setCart).catch((loadError) =>
      setError(loadError instanceof Error ? loadError.message : "购物车加载失败"),
    );
    void api<{ user: { email: string } }>("/v1/auth/me")
      .then((me) => setEmail(me.user.email))
      .catch(() => undefined);
  }, []);

  async function checkout(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const hasPhysical = cart?.items.some((item) => item.product.kind === "PHYSICAL");
    setSubmitting(true);
    setError(null);
    try {
      const order = await api<CheckoutResult>("/v1/checkout", {
        method: "POST",
        headers: { "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify({
          email: form.get("email"),
          address: hasPhysical
            ? {
                recipientName: form.get("recipientName"),
                phone: form.get("phone"),
                country: "CN",
                province: form.get("province"),
                city: form.get("city"),
                district: form.get("district") || undefined,
                addressLine: form.get("addressLine"),
                postalCode: form.get("postalCode") || undefined,
              }
            : undefined,
          usePoints: Number(form.get("usePoints") || 0),
          currency: form.get("currency") || undefined,
          locale: localStorage.getItem("llx-locale") ?? "zh-CN",
          invoice: form.get("invoiceTitle")
            ? {
                type: form.get("invoiceType"),
                title: form.get("invoiceTitle"),
                taxId: form.get("invoiceTaxId") || undefined,
                email: form.get("email"),
              }
            : undefined,
        }),
      });
      setResult(order);
    } catch (checkoutError) {
      setError(checkoutError instanceof Error ? checkoutError.message : "结算失败");
    } finally {
      setSubmitting(false);
    }
  }

  if (result) {
    return (
      <main className="page-shell narrow">
        <section className="panel success-panel">
          <p className="eyebrow">ORDER CREATED</p>
          <h1>订单已创建</h1>
          <p>订单号：<strong>{result.orderNo}</strong></p>
          <p>状态：{statusLabel(result.status)}</p>
          <p>运费：{formatPrice(result.shippingMinor ?? 0, result.currency)} · 税费：{formatPrice(result.taxMinor ?? 0, result.currency)}</p>
          <p>应付金额：<strong>{formatPrice(result.totalMinor, result.currency)}</strong></p>
          <p className="muted">请选择支付方式完成付款；当前订单为待支付状态，库存已预留至 {new Date(result.expiresAt).toLocaleString("zh-CN")}。</p>
          <Link
            className="button button-primary"
            href={`/orders/${result.orderNo}${result.accessToken ? `?accessToken=${encodeURIComponent(result.accessToken)}` : ""}`}
          >
            查看订单并支付
          </Link>
        </section>
      </main>
    );
  }

  if (!cart) return <main className="page-shell"><div className="empty-state">正在加载结算信息…</div></main>;
  if (cart.items.length === 0) {
    return <main className="page-shell"><div className="empty-state">购物车为空。<Link href="/">去浏览商品</Link></div></main>;
  }

  const hasPhysical = cart.items.some((item) => item.product.kind === "PHYSICAL");

  return (
    <main className="page-shell">
      <p className="eyebrow">CHECKOUT</p>
      <h1>结算</h1>
      {error ? <div className="alert alert-error">{error}</div> : null}
      <div className="checkout-grid">
        <form className="panel form-panel" onSubmit={checkout}>
          <h2>联系信息</h2>
          <label>邮箱<input name="email" type="email" required value={email} onChange={(event) => setEmail(event.target.value)} /></label>
          {hasPhysical ? (
            <>
              <h2>收货地址</h2>
              <label>收件人<input name="recipientName" required /></label>
              <label>手机号<input name="phone" required /></label>
              <label>省份<input name="province" required /></label>
              <label>城市<input name="city" required /></label>
              <label>区县<input name="district" /></label>
              <label>详细地址<input name="addressLine" required /></label>
              <label>邮政编码<input name="postalCode" /></label>
            </>
          ) : (
            <p className="muted">购物车中没有实物商品，无需填写收货地址。</p>
          )}
          <h2>币种与积分</h2>
          <label>结算币种
            <select name="currency" defaultValue={typeof window !== "undefined" ? localStorage.getItem("llx-currency") ?? "CNY" : "CNY"}>
              <option value="CNY">CNY 人民币</option><option value="USD">USD 美元</option><option value="EUR">EUR 欧元</option><option value="JPY">JPY 日元</option><option value="HKD">HKD 港币</option>
            </select>
          </label>
          <label>使用积分（100 积分抵 1 元，最多抵商品金额 20%）<input name="usePoints" type="number" min="0" step="1" defaultValue="0" /></label>
          <h2>发票（可选）</h2>
          <label>发票类型
            <select name="invoiceType" defaultValue="PERSONAL">
              <option value="PERSONAL">个人</option>
              <option value="COMPANY">企业</option>
            </select>
          </label>
          <label>发票抬头<input name="invoiceTitle" placeholder="不填则不申请发票" /></label>
          <label>纳税人识别号（企业必填）<input name="invoiceTaxId" /></label>
          <button className="button button-primary button-wide" type="submit" disabled={submitting}>
            {submitting ? "正在创建订单…" : "创建待支付订单"}
          </button>
        </form>
        <aside className="panel summary">
          <h2>订单摘要</h2>
          {cart.items.map((item) => (
            <div className="summary-item" key={item.id}>
              <span>{item.product.name}{item.variant ? ` · ${item.variant.name}` : ""} × {item.quantity}</span>
              <strong>{formatPrice(item.lineTotalMinor, cart.currency)}</strong>
            </div>
          ))}
          <dl>
            <div><dt>小计</dt><dd>{formatPrice(cart.pricing.subtotalMinor, cart.currency)}</dd></div>
            <div><dt>优惠</dt><dd>-{formatPrice(cart.pricing.discountMinor, cart.currency)}</dd></div>
            <div><dt>运费 / 税费</dt><dd>提交订单时按地址和店铺规则计算</dd></div>
            <div className="summary-total"><dt>合计</dt><dd>{formatPrice(cart.pricing.totalMinor, cart.currency)}</dd></div>
          </dl>
        </aside>
      </div>
    </main>
  );
}
