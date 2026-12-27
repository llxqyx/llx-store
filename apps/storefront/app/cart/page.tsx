"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { api, formatPrice, type Cart } from "../lib/api";

export default function CartPage() {
  const [cart, setCart] = useState<Cart | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setCart(await api<Cart>("/v1/cart"));
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "购物车加载失败");
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function updateQuantity(itemId: string, quantity: number) {
    setError(null);
    try {
      setCart(await api<Cart>(`/v1/cart/items/${itemId}`, {
        method: "PATCH",
        body: JSON.stringify({ quantity }),
      }));
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "更新购物车失败");
    }
  }

  async function removeItem(itemId: string) {
    setCart(await api<Cart>(`/v1/cart/items/${itemId}`, { method: "DELETE" }));
  }

  async function applyCoupon(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setError(null);
    setMessage(null);
    try {
      setCart(await api<Cart>("/v1/cart/coupon", {
        method: "POST",
        body: JSON.stringify({ code: form.get("code") }),
      }));
      setMessage("优惠券已应用。");
    } catch (couponError) {
      setError(couponError instanceof Error ? couponError.message : "优惠券应用失败");
    }
  }

  async function removeCoupon() {
    setCart(await api<Cart>("/v1/cart/coupon", { method: "DELETE" }));
  }

  if (!cart) return <main className="page-shell"><div className="empty-state">正在加载购物车…</div></main>;

  return (
    <main className="page-shell">
      <p className="eyebrow">CART</p>
      <h1>购物车</h1>
      {error ? <div className="alert alert-error">{error}</div> : null}
      {message ? <div className="alert alert-success">{message}</div> : null}
      {cart.items.length === 0 ? (
        <div className="empty-state">购物车为空。<Link href="/">去浏览商品</Link></div>
      ) : (
        <div className="checkout-grid">
          <section className="panel">
            {cart.items.map((item) => (
              <article className="cart-item" key={item.id}>
                <div className="cart-thumb">
                  {item.product.image ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={item.product.image.url} alt={item.product.image.altText ?? item.product.name} />
                  ) : <span>{item.product.name.slice(0, 1)}</span>}
                </div>
                <div>
                  <h3><Link href={`/product/${item.product.slug}`}>{item.product.name}</Link></h3>
                  <p className="muted">{item.variant?.name ?? item.product.sku}</p>
                  <strong>{formatPrice(item.unitPriceMinor, cart.currency)}</strong>
                </div>
                <div className="quantity-control">
                  <button onClick={() => void updateQuantity(item.id, item.quantity - 1)}>−</button>
                  <span>{item.quantity}</span>
                  <button onClick={() => void updateQuantity(item.id, item.quantity + 1)}>+</button>
                </div>
                <div className="cart-line-total">
                  <strong>{formatPrice(item.lineTotalMinor, cart.currency)}</strong>
                  <button className="text-button" onClick={() => void removeItem(item.id)}>移除</button>
                </div>
              </article>
            ))}
          </section>
          <aside className="panel summary">
            <h2>订单摘要</h2>
            {cart.coupon ? (
              <div className="coupon-applied">
                <span>{cart.coupon.code} · {cart.coupon.name}</span>
                <button className="text-button" onClick={() => void removeCoupon()}>移除</button>
              </div>
            ) : (
              <form className="coupon-form" onSubmit={applyCoupon}>
                <input name="code" placeholder="优惠券代码，如 WELCOME10" required />
                <button className="button button-secondary" type="submit">应用</button>
              </form>
            )}
            <dl>
              <div><dt>小计</dt><dd>{formatPrice(cart.pricing.subtotalMinor, cart.currency)}</dd></div>
              <div><dt>优惠</dt><dd>-{formatPrice(cart.pricing.discountMinor, cart.currency)}</dd></div>
              <div><dt>运费</dt><dd>{formatPrice(cart.pricing.shippingMinor, cart.currency)}</dd></div>
              <div className="summary-total"><dt>合计</dt><dd>{formatPrice(cart.pricing.totalMinor, cart.currency)}</dd></div>
            </dl>
            <Link className="button button-primary button-wide" href="/checkout">去结算</Link>
          </aside>
        </div>
      )}
    </main>
  );
}
