"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { api, formatPrice, isRetryableApiError, type Cart } from "../lib/api";
import { statusLabel } from "../lib/format";
import {
  PaymentMethodList,
  defaultProviderCode,
  isLlxPay,
  type PaymentMethod,
} from "../components/payment-methods";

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

const IDEMPOTENCY_STORAGE_KEY = "llx-checkout-idempotency";

function newIdempotencyKey(): string {
  // crypto.randomUUID 只在安全上下文可用；非 HTTPS 或旧浏览器需回落，
  // 否则点击结算会直接抛错，看起来像结算无响应。
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  return `checkout-${Date.now().toString(36)}-${Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")}`;
}

/**
 * 同一购物车内容复用同一个幂等键：网关 502/超时时订单可能已创建，
 * 复用键重试只会取回原订单，不会重复下单；购物车内容变化则换新键。
 */
function idempotencyKeyFor(cart: Cart): string {
  const signature = JSON.stringify([
    cart.id,
    cart.coupon?.code ?? null,
    cart.items.map((item) => [item.productId, item.variantId, item.quantity]),
  ]);
  try {
    const saved = JSON.parse(sessionStorage.getItem(IDEMPOTENCY_STORAGE_KEY) ?? "null") as {
      signature?: string;
      key?: string;
    } | null;
    if (saved?.signature === signature && saved.key) return saved.key;
    const key = newIdempotencyKey();
    sessionStorage.setItem(IDEMPOTENCY_STORAGE_KEY, JSON.stringify({ signature, key }));
    return key;
  } catch {
    return newIdempotencyKey();
  }
}

function clearIdempotencyKey() {
  try {
    sessionStorage.removeItem(IDEMPOTENCY_STORAGE_KEY);
  } catch {
    // sessionStorage 不可用时忽略，服务端幂等仍按本次键生效。
  }
}

export default function CheckoutPage() {
  const [cart, setCart] = useState<Cart | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [loggedIn, setLoggedIn] = useState(false);
  const [currency, setCurrency] = useState("CNY");
  const [result, setResult] = useState<CheckoutResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [referralCode, setReferralCode] = useState("");
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [providerCode, setProviderCode] = useState("");
  const [payRedirectError, setPayRedirectError] = useState<string | null>(null);
  const submittingRef = useRef(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const loadedCart = await api<Cart>("/v1/cart");
      setCart(loadedCart);
      // 结算币种默认跟随购物车币种。直接用浏览器里保存的展示币种会
      // 在店铺未配置汇率时必然失败，客户却看不懂原因。
      setCurrency(loadedCart.currency || "CNY");
    } catch (loadFailure) {
      setLoadError(loadFailure instanceof Error ? loadFailure.message : "购物车加载失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    void api<{ user: { email: string } }>("/v1/auth/me")
      .then((me) => {
        setEmail(me.user.email);
        setLoggedIn(true);
      })
      .catch(() => setLoggedIn(false));
    // 推广链接 ?ref=推广码 进入结算时自动带入，仍可手动修改/清空。
    const ref = new URLSearchParams(window.location.search).get("ref");
    if (ref) setReferralCode(ref.trim().toUpperCase());
    // 支付方式预选：LLX Pay 扫码支付（PROD）默认推荐，码支付并行备选；
    // 加载失败不阻断下单，订单页仍可选择支付方式。
    void api<{ items: PaymentMethod[] }>("/v1/payment-methods")
      .then((result) => {
        setMethods(result.items ?? []);
        setProviderCode((current) =>
          result.items?.some((method) => method.code === current)
            ? current
            : defaultProviderCode(result.items ?? []),
        );
      })
      .catch(() => setMethods([]));
  }, [load]);

  async function checkout(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!cart || submittingRef.current) return;
    const form = new FormData(event.currentTarget);
    const hasPhysical = cart.items.some((item) => item.product.kind === "PHYSICAL");
    const invoiceTitle = String(form.get("invoiceTitle") ?? "").trim();
    const invoiceTaxId = String(form.get("invoiceTaxId") ?? "").trim();
    const invoiceType = String(form.get("invoiceType") ?? "PERSONAL");
    if (!invoiceTitle && invoiceTaxId) {
      setError("已填写纳税人识别号，请同时填写发票抬头；不需要发票可清空识别号。");
      return;
    }
    if (invoiceTitle && invoiceType === "COMPANY" && invoiceTaxId.length < 5) {
      setError("企业发票必须填写正确的纳税人识别号。");
      return;
    }

    const payload = {
      email: String(form.get("email") ?? "").trim(),
      address: hasPhysical
        ? {
            recipientName: String(form.get("recipientName") ?? "").trim(),
            phone: String(form.get("phone") ?? "").trim(),
            country: "CN",
            province: String(form.get("province") ?? "").trim(),
            city: String(form.get("city") ?? "").trim(),
            district: String(form.get("district") ?? "").trim() || undefined,
            addressLine: String(form.get("addressLine") ?? "").trim(),
            postalCode: String(form.get("postalCode") ?? "").trim() || undefined,
          }
        : undefined,
      usePoints: loggedIn ? Math.max(0, Math.floor(Number(form.get("usePoints") || 0))) : 0,
      referralCode: referralCode.trim() || undefined,
      currency,
      locale: localStorage.getItem("llx-locale") ?? "zh-CN",
      invoice: invoiceTitle
        ? {
            type: invoiceType,
            title: invoiceTitle,
            taxId: invoiceTaxId || undefined,
            email: String(form.get("email") ?? "").trim(),
          }
        : undefined,
    };
    const idempotencyKey = idempotencyKeyFor(cart);

    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      let order: CheckoutResult;
      try {
        order = await api<CheckoutResult>("/v1/checkout", {
          method: "POST",
          headers: { "idempotency-key": idempotencyKey },
          body: JSON.stringify(payload),
        });
      } catch (firstError) {
        // 502/503/504 或网络中断时订单可能已经创建。用同一幂等键
        // 自动重试一次：已创建则取回原订单，未创建则正常创建，
        // 不会生成重复订单。
        if (!isRetryableApiError(firstError)) throw firstError;
        setNotice("服务暂时不可用，正在自动重试，请勿重复点击…");
        await new Promise((resolve) => setTimeout(resolve, 1200));
        order = await api<CheckoutResult>("/v1/checkout", {
          method: "POST",
          headers: { "idempotency-key": idempotencyKey },
          body: JSON.stringify(payload),
        });
      }
      clearIdempotencyKey();
      setNotice(null);
      window.dispatchEvent(new Event("llx-cart-changed"));
      // 预选 LLX Pay 时下单后直接创建支付单并跳转 LLX Pay 支付页；
      // 跳转失败不影响订单本身，留在订单结果页可改用其他方式付款。
      // 码支付等其他方式沿用原流程，到订单页扫码/提交凭证。
      const selected = methods.find((method) => method.code === providerCode);
      if (isLlxPay(selected)) {
        try {
          setNotice("订单已创建，正在跳转 LLX Pay 支付页…");
          const payment = await api<{ checkoutUrl: string | null }>(
            `/v1/orders/${encodeURIComponent(order.orderNo)}/payments`,
            {
              method: "POST",
              headers: {
                "idempotency-key":
                  globalThis.crypto?.randomUUID?.() ??
                  `${Date.now()}-${Math.random().toString(16).slice(2)}`,
              },
              body: JSON.stringify({ providerCode: selected!.code, accessToken: order.accessToken }),
            },
          );
          if (payment.checkoutUrl) {
            window.location.href = payment.checkoutUrl;
            return;
          }
          setPayRedirectError("LLX Pay 未返回支付页地址，订单已创建，可在订单页重新选择支付方式。");
        } catch (payError) {
          setPayRedirectError(
            `LLX Pay 支付单创建失败：${payError instanceof Error ? payError.message : "请稍后重试"}。订单已创建，可在订单页重新选择支付方式。`,
          );
        }
        setNotice(null);
      }
      setResult(order);
    } catch (checkoutError) {
      setNotice(null);
      setError(
        isRetryableApiError(checkoutError)
          ? `${checkoutError instanceof Error ? checkoutError.message : "服务暂时不可用"}。购物车内容已保留，可直接再次点击提交，不会重复下单。`
          : checkoutError instanceof Error
            ? checkoutError.message
            : "结算失败",
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  if (result) {
    return (
      <main className="page-shell flow-shell flow-shell-narrow">
        <section className="flow-card flow-success">
          <span className="flow-success-mark" aria-hidden="true">✓</span>
          <p className="eyebrow">ORDER CREATED</p>
          <h1>订单已创建</h1>
          <dl className="flow-success-grid">
            <div><dt>订单号</dt><dd>{result.orderNo}</dd></div>
            <div><dt>状态</dt><dd>{statusLabel(result.status)}</dd></div>
            <div><dt>运费</dt><dd>{formatPrice(result.shippingMinor ?? 0, result.currency)}</dd></div>
            <div><dt>税费</dt><dd>{formatPrice(result.taxMinor ?? 0, result.currency)}</dd></div>
            <div className="flow-success-total">
              <dt>应付金额</dt>
              <dd>{formatPrice(result.totalMinor, result.currency)}</dd>
            </div>
          </dl>
          <p className="muted">
            请选择支付方式完成付款。库存已预留至{" "}
            {new Date(result.expiresAt).toLocaleString("zh-CN")}，超时未支付订单将自动取消。
          </p>
          {payRedirectError ? <div className="alert alert-error" role="alert">{payRedirectError}</div> : null}
          <div className="flow-success-actions">
            <Link
              className="button button-primary"
              href={`/orders/${result.orderNo}?${new URLSearchParams({
                ...(result.accessToken ? { accessToken: result.accessToken } : {}),
                ...(providerCode ? { provider: providerCode } : {}),
              }).toString()}`}
            >
              查看订单并支付
            </Link>
            <Link className="button button-secondary" href="/">继续选购</Link>
          </div>
        </section>
      </main>
    );
  }

  if (loading && !cart) {
    return (
      <main className="page-shell flow-shell">
        <div className="flow-state" aria-live="polite">正在加载结算信息…</div>
      </main>
    );
  }

  if (!cart) {
    return (
      <main className="page-shell flow-shell">
        <div className="flow-state flow-state-error" role="alert">
          <strong>结算信息暂时无法加载</strong>
          <span>{loadError ?? "请稍后重试。"}</span>
          <button className="button button-primary" type="button" onClick={() => void load()}>
            重新加载
          </button>
          <Link href="/cart">返回购物车</Link>
        </div>
      </main>
    );
  }

  if (cart.items.length === 0) {
    return (
      <main className="page-shell flow-shell">
        <div className="flow-state">
          <strong>购物车为空</strong>
          <span>加入商品后即可在这里结算。</span>
          <Link className="button button-primary" href="/">去浏览商品</Link>
        </div>
      </main>
    );
  }

  const hasPhysical = cart.items.some((item) => item.product.kind === "PHYSICAL");
  const itemCount = cart.items.reduce((sum, item) => sum + item.quantity, 0);

  return (
    <main className="page-shell flow-shell">
      <div className="flow-head">
        <div>
          <p className="eyebrow">CHECKOUT</p>
          <h1>结算</h1>
          <p className="flow-head-note">共 {itemCount} 件商品。填写联系信息并选择支付方式，创建待支付订单后完成付款。</p>
        </div>
        <ol className="flow-steps" aria-label="购买步骤">
          <li className="done"><span>✓</span>购物车</li>
          <li className="active"><span>2</span>结算</li>
          <li><span>3</span>支付</li>
        </ol>
      </div>

      {error ? <div className="alert alert-error" role="alert">{error}</div> : null}
      {notice ? <div className="alert alert-success" role="status">{notice}</div> : null}

      <div className="flow-grid">
        <form id="checkout-form" className="flow-card flow-form" onSubmit={checkout}>
          <section className="flow-section">
            <h2><span>1</span>联系信息</h2>
            <div className="flow-fields">
              <label className="flow-field-wide">
                邮箱
                <input
                  name="email"
                  type="email"
                  required
                  autoComplete="email"
                  placeholder="用于接收订单与交付通知"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </label>
            </div>
            <p className="flow-hint">
              {loggedIn ? "已登录，订单将归入当前账号。" : "游客也可下单，订单通知与交付信息将发送到该邮箱。"}
            </p>
          </section>

          <section className="flow-section">
            <h2><span>2</span>{hasPhysical ? "收货地址" : "交付方式"}</h2>
            {hasPhysical ? (
              <div className="flow-fields">
                <label>收件人<input name="recipientName" required autoComplete="name" /></label>
                <label>手机号<input name="phone" required autoComplete="tel" inputMode="tel" /></label>
                <label>省份<input name="province" required autoComplete="address-level1" /></label>
                <label>城市<input name="city" required autoComplete="address-level2" /></label>
                <label>区县<input name="district" autoComplete="address-level3" /></label>
                <label>邮政编码<input name="postalCode" autoComplete="postal-code" inputMode="numeric" /></label>
                <label className="flow-field-wide">
                  详细地址
                  <input name="addressLine" required autoComplete="street-address" placeholder="街道、门牌号等" />
                </label>
              </div>
            ) : (
              <p className="flow-hint flow-hint-box">
                购物车中没有实物商品，无需填写收货地址。支付成功后按商品交付方式发放到订单与邮箱。
              </p>
            )}
          </section>

          <section className="flow-section">
            <h2><span>3</span>币种、积分与推广码</h2>
            <div className="flow-fields">
              <label>
                结算币种
                <select name="currency" value={currency} onChange={(event) => setCurrency(event.target.value)}>
                  <option value="CNY">CNY 人民币</option>
                  <option value="USD">USD 美元</option>
                  <option value="EUR">EUR 欧元</option>
                  <option value="JPY">JPY 日元</option>
                  <option value="HKD">HKD 港币</option>
                </select>
              </label>
              {loggedIn ? (
                <label>
                  使用积分
                  <input name="usePoints" type="number" min="0" step="1" defaultValue="0" inputMode="numeric" />
                  <small>100 积分抵 1 元，最多抵商品金额 20%</small>
                </label>
              ) : null}
              <label className={loggedIn ? undefined : "flow-field-wide"}>
                推广码（可选）
                <input
                  name="referralCode"
                  value={referralCode}
                  onChange={(event) => setReferralCode(event.target.value.toUpperCase())}
                  placeholder="朋友推荐时填写，没有可留空"
                  autoComplete="off"
                />
              </label>
            </div>
            {currency !== cart.currency ? (
              <p className="flow-hint">已选择与购物车不同的币种，将按店铺配置汇率换算；无可用汇率时无法提交。</p>
            ) : null}
          </section>

          <section className="flow-section">
            <h2><span>4</span>支付方式</h2>
            <PaymentMethodList
              methods={methods}
              value={providerCode}
              onChange={setProviderCode}
              name="checkoutPaymentMethod"
            />
            <p className="flow-hint">
              {isLlxPay(methods.find((method) => method.code === providerCode))
                ? "创建订单后将跳转到 LLX Pay 收银台扫码付款；核验到账后自动发货，返回订单页可查看状态。"
                : "创建订单后在订单页扫码付款并提交凭证。"}
            </p>
          </section>

          <details className="flow-details">
            <summary>发票（可选）</summary>
            <div className="flow-fields">
              <label>
                发票类型
                <select name="invoiceType" defaultValue="PERSONAL">
                  <option value="PERSONAL">个人</option>
                  <option value="COMPANY">企业</option>
                </select>
              </label>
              <label>发票抬头<input name="invoiceTitle" placeholder="不填则不申请发票" /></label>
              <label className="flow-field-wide">
                纳税人识别号
                <input name="invoiceTaxId" placeholder="企业发票必填" autoComplete="off" />
              </label>
            </div>
          </details>

          <button className="button button-primary button-wide flow-submit" type="submit" disabled={submitting}>
            {submitting ? "正在创建订单…" : isLlxPay(methods.find((method) => method.code === providerCode)) ? "创建订单并前往 LLX Pay 扫码支付" : "创建待支付订单"}
          </button>
          <p className="flow-hint flow-submit-note">
            创建订单不等于已付款，库存预留 30 分钟。
            {methods.find((method) => method.code === providerCode)?.llxPayMode === "TEST"
              ? "当前 LLX Pay 为测试模式，不产生真实扣款。"
              : ""}
          </p>
        </form>

        <aside className="flow-card flow-summary" aria-label="订单摘要">
          <div className="flow-card-head">
            <h2>订单摘要</h2>
            <Link href="/cart">修改购物车</Link>
          </div>
          <div className="flow-summary-items">
            {cart.items.map((item) => (
              <div className="flow-summary-item" key={item.id}>
                <span className="flow-thumb flow-thumb-small">
                  {item.product.image ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={item.product.image.url} alt={item.product.image.altText ?? item.product.name} />
                  ) : (
                    <span>{item.product.name.slice(0, 1)}</span>
                  )}
                </span>
                <span className="flow-summary-item-main">
                  <strong>{item.product.name}</strong>
                  <small>{item.variant ? `${item.variant.name} · ` : ""}× {item.quantity}</small>
                </span>
                <strong>{formatPrice(item.lineTotalMinor, cart.currency)}</strong>
              </div>
            ))}
          </div>
          {cart.coupon ? (
            <p className="flow-coupon-note">已使用优惠券 {cart.coupon.code} · {cart.coupon.name}</p>
          ) : null}
          <dl className="flow-amounts">
            <div><dt>商品小计</dt><dd>{formatPrice(cart.pricing.subtotalMinor, cart.currency)}</dd></div>
            <div>
              <dt>优惠</dt>
              <dd>{cart.pricing.discountMinor > 0 ? `-${formatPrice(cart.pricing.discountMinor, cart.currency)}` : formatPrice(0, cart.currency)}</dd>
            </div>
            <div><dt>运费 / 税费</dt><dd className="flow-amount-note">提交时计算</dd></div>
            <div className="summary-total">
              <dt>合计</dt>
              <dd>{formatPrice(cart.pricing.totalMinor, cart.currency)}</dd>
            </div>
          </dl>
          <p className="flow-summary-note">最终应付以订单创建结果为准，含运费、税费与积分抵扣。</p>
        </aside>
      </div>

      <div className="flow-mobile-bar">
        <div>
          <span>合计</span>
          <strong>{formatPrice(cart.pricing.totalMinor, cart.currency)}</strong>
        </div>
        <button className="button button-primary" type="submit" form="checkout-form" disabled={submitting}>
          {submitting ? "创建中…" : "创建订单"}
        </button>
      </div>
    </main>
  );
}
