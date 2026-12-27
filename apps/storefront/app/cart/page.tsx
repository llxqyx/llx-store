"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { api, formatPrice, type Cart } from "../lib/api";

function notifyCartChanged() {
  window.dispatchEvent(new Event("llx-cart-changed"));
}

export default function CartPage() {
  const [cart, setCart] = useState<Cart | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const [couponBusy, setCouponBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      setCart(await api<Cart>("/v1/cart"));
    } catch (loadFailure) {
      setLoadError(loadFailure instanceof Error ? loadFailure.message : "购物车加载失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function updateQuantity(itemId: string, quantity: number) {
    if (quantity < 1 || busyItemId) return;
    setError(null);
    setBusyItemId(itemId);
    try {
      setCart(await api<Cart>(`/v1/cart/items/${itemId}`, {
        method: "PATCH",
        body: JSON.stringify({ quantity }),
      }));
      notifyCartChanged();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "更新购物车失败");
    } finally {
      setBusyItemId(null);
    }
  }

  async function removeItem(itemId: string) {
    if (busyItemId) return;
    setError(null);
    setBusyItemId(itemId);
    try {
      setCart(await api<Cart>(`/v1/cart/items/${itemId}`, { method: "DELETE" }));
      notifyCartChanged();
    } catch (removeError) {
      setError(removeError instanceof Error ? removeError.message : "移除商品失败");
    } finally {
      setBusyItemId(null);
    }
  }

  async function applyCoupon(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const code = String(new FormData(formElement).get("code") ?? "").trim();
    if (!code || couponBusy) return;
    setError(null);
    setMessage(null);
    setCouponBusy(true);
    try {
      setCart(await api<Cart>("/v1/cart/coupon", {
        method: "POST",
        body: JSON.stringify({ code }),
      }));
      setMessage("优惠券已应用。");
      formElement.reset();
    } catch (couponError) {
      setError(couponError instanceof Error ? couponError.message : "优惠券应用失败");
    } finally {
      setCouponBusy(false);
    }
  }

  async function removeCoupon() {
    if (couponBusy) return;
    setError(null);
    setCouponBusy(true);
    try {
      setCart(await api<Cart>("/v1/cart/coupon", { method: "DELETE" }));
    } catch (couponError) {
      setError(couponError instanceof Error ? couponError.message : "移除优惠券失败");
    } finally {
      setCouponBusy(false);
    }
  }

  if (loading && !cart) {
    return (
      <main className="page-shell flow-shell">
        <div className="flow-state" aria-live="polite">正在加载购物车…</div>
      </main>
    );
  }

  if (!cart) {
    return (
      <main className="page-shell flow-shell">
        <div className="flow-state flow-state-error" role="alert">
          <strong>购物车暂时无法加载</strong>
          <span>{loadError ?? "请稍后重试。"}</span>
          <button className="button button-primary" type="button" onClick={() => void load()}>
            重新加载
          </button>
        </div>
      </main>
    );
  }

  const itemCount = cart.items.reduce((sum, item) => sum + item.quantity, 0);

  return (
    <main className="page-shell flow-shell">
      <div className="flow-head">
        <div>
          <p className="eyebrow">CART</p>
          <h1>购物车</h1>
          <p className="flow-head-note">
            {itemCount > 0 ? `共 ${itemCount} 件商品，确认规格与数量后进入结算。` : "挑选商品加入购物车后，可在这里统一结算。"}
          </p>
        </div>
        <ol className="flow-steps" aria-label="购买步骤">
          <li className="active"><span>1</span>购物车</li>
          <li><span>2</span>结算</li>
          <li><span>3</span>支付</li>
        </ol>
      </div>

      {error ? <div className="alert alert-error" role="alert">{error}</div> : null}
      {message ? <div className="alert alert-success" role="status">{message}</div> : null}

      {cart.items.length === 0 ? (
        <div className="flow-state">
          <strong>购物车为空</strong>
          <span>还没有加入任何商品。</span>
          <Link className="button button-primary" href="/">去浏览商品</Link>
        </div>
      ) : (
        <>
          <div className="flow-grid">
            <section className="flow-card flow-items" aria-label="购物车商品">
              <div className="flow-card-head">
                <h2>商品清单</h2>
                <Link href="/">继续选购</Link>
              </div>
              {cart.items.map((item) => {
                const busy = busyItemId === item.id;
                const stockNote =
                  item.availableStock !== null && item.availableStock <= 5
                    ? `仅剩 ${item.availableStock} 件`
                    : null;
                return (
                  <article className="flow-line" key={item.id}>
                    <Link className="flow-thumb" href={`/product/${item.product.slug}`}>
                      {item.product.image ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={item.product.image.url} alt={item.product.image.altText ?? item.product.name} />
                      ) : (
                        <span>{item.product.name.slice(0, 1)}</span>
                      )}
                    </Link>
                    <div className="flow-line-main">
                      <h3><Link href={`/product/${item.product.slug}`}>{item.product.name}</Link></h3>
                      <p className="flow-line-meta">
                        {item.variant?.name ?? item.product.sku}
                        {stockNote ? <span className="flow-stock-note">{stockNote}</span> : null}
                      </p>
                      <p className="flow-line-unit">单价 {formatPrice(item.unitPriceMinor, cart.currency)}</p>
                      <div className="flow-line-actions">
                        <div className="quantity-control flow-qty" aria-label={`${item.product.name}数量`}>
                          <button
                            type="button"
                            aria-label="减少数量"
                            disabled={busy || item.quantity <= 1}
                            onClick={() => void updateQuantity(item.id, item.quantity - 1)}
                          >
                            −
                          </button>
                          <span aria-live="polite">{item.quantity}</span>
                          <button
                            type="button"
                            aria-label="增加数量"
                            disabled={busy || (item.availableStock !== null && item.quantity >= item.availableStock)}
                            onClick={() => void updateQuantity(item.id, item.quantity + 1)}
                          >
                            +
                          </button>
                        </div>
                        <button
                          className="text-button flow-remove"
                          type="button"
                          disabled={busy}
                          onClick={() => void removeItem(item.id)}
                        >
                          {busy ? "处理中…" : "移除"}
                        </button>
                      </div>
                    </div>
                    <strong className="flow-line-total">{formatPrice(item.lineTotalMinor, cart.currency)}</strong>
                  </article>
                );
              })}
            </section>

            <aside className="flow-card flow-summary" aria-label="订单摘要">
              <h2>订单摘要</h2>
              {cart.coupon ? (
                <div className="coupon-applied">
                  <span>{cart.coupon.code} · {cart.coupon.name}</span>
                  <button className="text-button" type="button" disabled={couponBusy} onClick={() => void removeCoupon()}>
                    移除
                  </button>
                </div>
              ) : (
                <form className="coupon-form" onSubmit={applyCoupon}>
                  <input name="code" placeholder="优惠券代码" aria-label="优惠券代码" autoComplete="off" required />
                  <button className="button button-secondary" type="submit" disabled={couponBusy}>
                    {couponBusy ? "应用中…" : "应用"}
                  </button>
                </form>
              )}
              <dl className="flow-amounts">
                <div><dt>商品小计</dt><dd>{formatPrice(cart.pricing.subtotalMinor, cart.currency)}</dd></div>
                <div>
                  <dt>优惠</dt>
                  <dd>{cart.pricing.discountMinor > 0 ? `-${formatPrice(cart.pricing.discountMinor, cart.currency)}` : formatPrice(0, cart.currency)}</dd>
                </div>
                <div><dt>运费 / 税费</dt><dd className="flow-amount-note">结算时计算</dd></div>
                <div className="summary-total">
                  <dt>合计</dt>
                  <dd>{formatPrice(cart.pricing.totalMinor, cart.currency)}</dd>
                </div>
              </dl>
              <Link className="button button-primary button-wide flow-submit" href="/checkout">
                去结算
              </Link>
              <p className="flow-summary-note">提交订单后库存预留 30 分钟，请在时限内完成支付。</p>
            </aside>
          </div>

          <div className="flow-mobile-bar">
            <div>
              <span>合计</span>
              <strong>{formatPrice(cart.pricing.totalMinor, cart.currency)}</strong>
            </div>
            <Link className="button button-primary" href="/checkout">去结算</Link>
          </div>
        </>
      )}
    </main>
  );
}
