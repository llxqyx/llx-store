"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { api, formatPrice } from "../lib/api";
import { ImageStrip } from "../components/image-strip";
import { StatusBadge } from "../components/ui";
import { registerPasskey } from "../lib/passkey";
import MyStoresSection from "./my-stores-section";

interface Me {
  user: { email: string; displayName: string | null; avatarUrl: string | null; emailVerified: boolean; mfaEnabled: boolean };
  tenantCustomer: { id: string; status: string } | null;
}

interface Address {
  id: string;
  recipientName: string;
  phone: string;
  province: string;
  city: string;
  district: string | null;
  addressLine: string;
  isDefault: boolean;
}

interface Order {
  id: string;
  orderNo: string;
  status: string;
  totalMinor: number;
  currency: string;
  createdAt: string;
  items: Array<{ id: string; productName: string; variantName: string | null; quantity: number }>;
}

interface Membership {
  id: string;
  status: string;
  effectiveStatus: string;
  startsAt: string;
  expiresAt: string;
  plan: { code: string; name: string; level: number; durationDays: number };
}

interface Entitlement {
  id: string;
  key: string;
  value: unknown;
  expiresAt: string;
}

type AccountTab = "merchant" | "my-stores" | "orders" | "interactive" | "engagement" | "support" | "membership" | "addresses" | "security";

const accountTabs: Array<{ id: AccountTab; label: string; shortLabel: string; description: string; group: string }> = [
  { id: "orders", label: "我的订单", shortLabel: "我的订单", description: "订单与交付状态", group: "订单" },
  { id: "interactive", label: "拼团砍价抽奖", shortLabel: "拼团抽奖", description: "优惠活动参与记录", group: "订单" },
  { id: "engagement", label: "收藏评价积分", shortLabel: "收藏积分", description: "收藏、评价与积分明细", group: "资产" },
  { id: "membership", label: "会员中心", shortLabel: "会员中心", description: "会员等级与当前权益", group: "资产" },
  { id: "merchant", label: "商家工作台", shortLabel: "商家工作台", description: "入驻、商品、订单与结算提现", group: "经营" },
  { id: "my-stores", label: "我的分站", shortLabel: "我的分站", description: "独立域名、套餐与分站后台", group: "经营" },
  { id: "support", label: "客服与售后", shortLabel: "客服售后", description: "工单与售后申请", group: "服务" },
  { id: "addresses", label: "收货地址", shortLabel: "收货地址", description: "常用收货地址管理", group: "账号" },
  { id: "security", label: "账号安全", shortLabel: "账号安全", description: "Passkey、设备与两步验证", group: "账号" },
];

/** 客户中心入口图标：统一线条风格，描边 1.7，圆角端点。 */
const accountTabIconPaths: Record<AccountTab, string[]> = {
  orders: ["M6 3.5h12V20l-2-1.4-2 1.4-2-1.4-2 1.4-2-1.4L6 20z", "M9 8h6", "M9 12h6"],
  interactive: ["M9 11a3.2 3.2 0 1 0 0-6.4A3.2 3.2 0 0 0 9 11z", "M3.5 19.5c.6-2.8 2.8-4.2 5.5-4.2s4.9 1.4 5.5 4.2", "M15.5 5.2a3.2 3.2 0 0 1 0 5.9", "M17.8 15.6c1.5.7 2.4 2 2.8 3.9"],
  engagement: ["M12 4l2.2 4.6 5 .7-3.6 3.5.9 5-4.5-2.4-4.5 2.4.9-5L4.8 9.3l5-.7z"],
  membership: ["M4 7.5A1.5 1.5 0 0 1 5.5 6h13A1.5 1.5 0 0 1 20 7.5v9A1.5 1.5 0 0 1 18.5 18h-13A1.5 1.5 0 0 1 4 16.5z", "M4 10.5h16", "M7.5 15h4"],
  merchant: ["M4.5 9.5 5.8 4.5h12.4l1.3 5", "M4.5 9.5a2.6 2.6 0 0 0 5.2 0 2.6 2.6 0 0 0 5.2 0 2.6 2.6 0 0 0 4.6 0", "M5.8 12.5V20h12.4v-7.5", "M9.8 20v-4.5h4.4V20"],
  "my-stores": ["M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17z", "M3.5 12h17", "M12 3.5c2.3 2.3 3.4 5.2 3.4 8.5s-1.1 6.2-3.4 8.5c-2.3-2.3-3.4-5.2-3.4-8.5s1.1-6.2 3.4-8.5z"],
  support: ["M5 12.5v-1a7 7 0 0 1 14 0v1", "M5 12.5h2.2v5H5z", "M16.8 12.5H19v5h-2.2z", "M19 17.5c0 1.7-1.3 2.7-3.4 2.7H13"],
  addresses: ["M12 20.5s6.5-5.4 6.5-10.4a6.5 6.5 0 1 0-13 0C5.5 15.1 12 20.5 12 20.5z", "M12 12.8a2.6 2.6 0 1 0 0-5.2 2.6 2.6 0 0 0 0 5.2z"],
  security: ["M12 3.8 5.5 6v5.2c0 4.3 2.8 7.4 6.5 9 3.7-1.6 6.5-4.7 6.5-9V6z", "m9.3 11.8 2 2 3.6-3.8"],
};

function AccountTabIcon({ tab }: { tab: AccountTab }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {accountTabIconPaths[tab].map((d) => <path key={d} d={d} />)}
    </svg>
  );
}

/** 订单状态徽章配色分组：成功 / 进行中 / 待处理 / 已结束。 */
function orderStatusTone(status: string): "success" | "info" | "warning" | "neutral" | "danger" {
  if (["PAID", "COMPLETED", "FULFILLED", "DELIVERED", "CONFIRMED", "SUCCEEDED"].includes(status)) return "success";
  if (["SHIPPED", "PROCESSING", "VERIFYING", "USER_SUBMITTED"].includes(status)) return "info";
  if (["PENDING", "PENDING_PAYMENT", "AWAITING_SUBMISSION", "REVIEW_REQUIRED", "WAITING_MANUAL"].includes(status)) return "warning";
  if (["CANCELLED", "FAILED", "REJECTED", "EXPIRED"].includes(status)) return "danger";
  return "neutral";
}

export default function AccountPage() {
  const [activeTab, setActiveTab] = useState<AccountTab>("orders");
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [addresses, setAddresses] = useState<Address[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [memberships, setMemberships] = useState<Membership[]>([]);
  const [entitlements, setEntitlements] = useState<Entitlement[]>([]);
  const [mfaSetup, setMfaSetup] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [devices, setDevices] = useState<Array<{ id: string; deviceName: string; userAgent: string | null; current: boolean; lastSeenAt: string }>>([]);
  const [passkeys, setPasskeys] = useState<Array<{ id: string; name: string; createdAt: string; lastUsedAt: string | null }>>([]);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [interactive, setInteractive] = useState<{ groups: Array<{ id: string; groupBuy: { id: string; status: string; joinedCount: number; requiredCount: number; groupPriceMinor: number; product: { name: string } } }>; bargains: Array<{ id: string; status: string; currentMinor: number; floorMinor: number; product: { name: string }; helps: unknown[] }>; draws: Array<{ id: string; lottery: { name: string }; prize: { name: string } | null }> } | null>(null);
  const [publicInteractive, setPublicInteractive] = useState<{ groups: Array<{ id: string; joinedCount: number; requiredCount: number; groupPriceMinor: number; product: { name: string } }>; lotteries: Array<{ id: string; name: string; description: string | null; pointsCost: number }>; products: Array<{ id: string; name: string; priceMinor: number; kind: string; variants: Array<{ id: string; name: string; priceMinor: number; stock: number; reservedStock: number }> }> } | null>(null);
  const [engagement, setEngagement] = useState<{ favorites: Array<{ id: string; product: { slug: string; name: string; priceMinor: number; currency: string } }>; reviews: Array<{ id: string; rating: number; body: string; product: { name: string } }>; points: { balance: number; totalEarned: number; totalUsed: number } | null; pointEntries: Array<{ id: string; type: string; points: number; balanceAfter: number; description: string | null }> } | null>(null);
  const [support, setSupport] = useState<{ tickets: Array<{ id: string; subject: string; status: string; priority: string; order: { orderNo: string } | null; messages: Array<{ id: string; senderType: string; body: string }> }>; afterSales: Array<{ id: string; type: string; status: string; reason: string; order: { orderNo: string } }> } | null>(null);
  const [selectedVariants, setSelectedVariants] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [meResult, addressResult, orderResult, membershipResult] = await Promise.all([
        api<Me>("/v1/auth/me"),
        api<{ items: Address[] }>("/v1/customer/addresses"),
        api<{ items: Order[] }>("/v1/customer/orders"),
        api<{ items: Membership[]; entitlements: Entitlement[] }>("/v1/customer/memberships"),
      ]);
      setMe(meResult);
      setAddresses(addressResult.items);
      setOrders(orderResult.items);
      setMemberships(membershipResult.items);
      setEntitlements(membershipResult.entitlements);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "客户中心加载失败");
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const tab = new URLSearchParams(window.location.search).get("tab");
    if (tab === "store") {
      // 旧“申请分店”入口已合并到“我的分站”。
      setActiveTab("my-stores");
    } else if (tab && accountTabs.some((item) => item.id === tab)) {
      setActiveTab(tab as AccountTab);
    }
  }, []);

  function selectAccountTab(tab: AccountTab) {
    setActiveTab(tab);
    const url = new URL(window.location.href);
    url.searchParams.set("tab", tab);
    window.history.replaceState(null, "", url);
  }
  useEffect(() => {
    void Promise.all([
      api<{ items: typeof devices }>("/v1/auth/devices").then((result) => setDevices(result.items)).catch(() => undefined),
      api<{ items: typeof passkeys }>("/v1/auth/passkeys").then((result) => setPasskeys(result.items)).catch(() => undefined),
      api<typeof support>("/v1/support/tickets").then(setSupport).catch(() => undefined),
      api<typeof engagement>("/v1/customer/engagement").then(setEngagement).catch(() => undefined),
      api<typeof interactive>("/v1/customer/interactive").then(setInteractive).catch(() => undefined),
      api<typeof publicInteractive>("/v1/interactive").then(setPublicInteractive).catch(() => undefined),
    ]);
  }, []);



  const [checkoutAddressId, setCheckoutAddressId] = useState("");
  const [checkoutCoupon, setCheckoutCoupon] = useState("");
  const [checkoutPoints, setCheckoutPoints] = useState(0);
  function interactiveCheckoutBody() {
    return {
      addressId: checkoutAddressId || addresses.find((address) => address.isDefault)?.id || addresses[0]?.id,
      couponCode: checkoutCoupon.trim() || undefined,
      usePoints: Math.max(Math.floor(checkoutPoints || 0), 0),
    };
  }
  async function copyShareLink(path: string) {
    const url = `${window.location.origin}/account?tab=interactive&share=${encodeURIComponent(path)}`;
    await navigator.clipboard.writeText(url);
    setMessage(`分享链接已复制：${url}`);
  }

  async function interactiveAction(path: string, body: unknown = {}) {
    try {
      const result = await api<{ prize?: { name: string } | null; order?: { orderNo: string } }>(path, { method: "POST", body: JSON.stringify(body) });
      setMessage(result.order ? `优惠订单已生成：${result.order.orderNo}` : result.prize ? `抽奖结果：${result.prize.name}` : "操作成功");
      await load();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "操作失败");
    }
  }



  async function createTicket(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      await api("/v1/support/tickets", {
        method: "POST",
        body: JSON.stringify({
          subject: form.get("subject"),
          category: form.get("category"),
          priority: form.get("priority"),
          orderNo: form.get("orderNo") || undefined,
          message: form.get("message"),
        }),
      });
      formElement.reset();
      setSupport(await api("/v1/support/tickets"));
    } catch (ticketError) {
      setError(ticketError instanceof Error ? ticketError.message : "创建工单失败");
    }
  }

  async function createAfterSales(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      await api("/v1/support/after-sales", {
        method: "POST",
        body: JSON.stringify({
          orderNo: form.get("orderNo"),
          type: form.get("type"),
          reason: form.get("reason"),
          description: form.get("description") || undefined,
          requestedAmountMinor: form.get("amount") ? Math.round(Number(form.get("amount")) * 100) : undefined,
        }),
      });
      formElement.reset();
      setSupport(await api("/v1/support/tickets"));
    } catch (afterSalesError) {
      setError(afterSalesError instanceof Error ? afterSalesError.message : "提交售后失败");
    }
  }

  async function replyTicket(ticketId: string) {
    const message = window.prompt("请输入回复内容");
    if (!message) return;
    await api(`/v1/support/tickets/${ticketId}/messages`, {
      method: "POST",
      body: JSON.stringify({ message }),
    });
    setSupport(await api("/v1/support/tickets"));
  }

  async function addAddress(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      await api("/v1/customer/addresses", {
        method: "POST",
        body: JSON.stringify({
          recipientName: form.get("recipientName"),
          phone: form.get("phone"),
          country: "CN",
          province: form.get("province"),
          city: form.get("city"),
          district: form.get("district") || undefined,
          addressLine: form.get("addressLine"),
          postalCode: form.get("postalCode") || undefined,
          isDefault: form.get("isDefault") === "on",
        }),
      });
      formElement.reset();
      await load();
    } catch (addError) {
      setError(addError instanceof Error ? addError.message : "保存地址失败");
    }
  }

  async function deleteAddress(addressId: string) {
    await api(`/v1/customer/addresses/${addressId}`, { method: "DELETE" });
    await load();
  }


  async function setupMfa() {
    try {
      const result = await api<{ secret: string; otpauthUrl: string }>("/v1/auth/mfa/setup", {
        method: "POST",
        body: "{}",
      });
      setMfaSetup(result);
    } catch (mfaError) {
      setError(mfaError instanceof Error ? mfaError.message : "MFA 设置失败");
    }
  }

  async function confirmMfa(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const result = await api<{ recoveryCodes: string[] }>("/v1/auth/mfa/confirm", {
        method: "POST",
        body: JSON.stringify({ code: form.get("code") }),
      });
      setRecoveryCodes(result.recoveryCodes);
      setMfaSetup(null);
      await load();
    } catch (mfaError) {
      setError(mfaError instanceof Error ? mfaError.message : "MFA 确认失败");
    }
  }

  async function logout() {
    await api("/v1/auth/logout", { method: "POST", body: "{}" });
    router.push("/");
    router.refresh();
  }

  async function addPasskey() {
    try {
      await registerPasskey("我的 Passkey");
      const result = await api<{ items: typeof passkeys }>("/v1/auth/passkeys");
      setPasskeys(result.items);
    } catch (passkeyError) {
      setError(passkeyError instanceof Error ? passkeyError.message : "添加 Passkey 失败");
    }
  }

  async function revokeDevice(id: string) {
    await api(`/v1/auth/devices/${id}/revoke`, { method: "POST", body: "{}" });
    setDevices((items) => items.filter((item) => item.id !== id));
  }

  async function revokeOtherDevices() {
    await api("/v1/auth/devices/revoke-others", { method: "POST", body: "{}" });
    setDevices((items) => items.filter((item) => item.current));
  }


  if (error && !me) {

    return (
      <main className="page-shell narrow">
        <div className="empty-state"><strong>请先登录</strong><span>{error}。登录后可查看订单、积分、商家入驻和我的分站。</span><Link className="button button-primary" href="/login">去登录</Link></div>
      </main>
    );
  }
  if (!me) return <main className="page-shell"><div className="empty-state">正在加载客户中心…</div></main>;

  const displayName = me.user.displayName ?? me.user.email;
  const overview = [
    { label: "全部订单", value: orders.length, tab: "orders" as AccountTab },
    { label: "积分余额", value: engagement?.points?.balance ?? 0, tab: "engagement" as AccountTab },
    { label: "有效会员", value: memberships.filter((item) => item.effectiveStatus === "ACTIVE").length, tab: "membership" as AccountTab },
    { label: "收货地址", value: addresses.length, tab: "addresses" as AccountTab },
  ];

  return (
    <main className="page-shell account-center">
      <header className="account-heading">
        <div className="account-identity">
          {me.user.avatarUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img className="account-avatar" src={me.user.avatarUrl} alt="" />
          ) : (
            <span className="account-avatar account-avatar-fallback" aria-hidden="true">{displayName.slice(0, 1).toUpperCase()}</span>
          )}
          <div className="account-identity-text">
            <p className="account-eyebrow">客户中心</p>
            <h1>{displayName}</h1>
            <p className="account-identity-meta">
              <span>{me.user.email}</span>
              <span className="account-chip">{me.user.emailVerified ? "邮箱已验证" : "邮箱未验证"}</span>
              <span className="account-chip">{me.user.mfaEnabled ? "两步验证已开启" : "两步验证未开启"}</span>
            </p>
          </div>
        </div>
        <button className="button button-secondary" onClick={() => void logout()}>退出登录</button>
      </header>

      <section className="account-overview" aria-label="账户概览">
        {overview.map((item) => (
          <button key={item.label} type="button" onClick={() => selectAccountTab(item.tab)}>
            <span>{item.label}</span>
            <strong>{item.value}</strong>
          </button>
        ))}
      </section>
      {error ? <div className="alert alert-error">{error}</div> : null}

      <ImageStrip placement="客户中心" heading="为您推荐" />

      <div className="account-layout">
        <nav className="account-menu" aria-label="客户中心菜单">
          {accountTabs.map((tab, index) => (
            <span key={tab.id} className="account-menu-entry">
              {index === 0 || accountTabs[index - 1].group !== tab.group ? (
                <span className="account-menu-group">{tab.group}</span>
              ) : null}
              <button
                type="button"
                className={activeTab === tab.id ? "active" : ""}
                aria-current={activeTab === tab.id ? "page" : undefined}
                onClick={() => selectAccountTab(tab.id)}
              >
                <span className="account-menu-icon" aria-hidden="true"><AccountTabIcon tab={tab.id} /></span>
                <span className="account-menu-text">
                  <span className="account-menu-label">{tab.label}</span>
                  <span className="account-menu-short" aria-hidden="true">{tab.shortLabel}</span>
                  <span className="account-menu-desc">{tab.description}</span>
                </span>
                <svg className="account-menu-chevron" viewBox="0 0 24 24" width="16" height="16" fill="none"
                  stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m9 5 7 7-7 7" />
                </svg>
              </button>
            </span>
          ))}
        </nav>
        <div className="account-content">
        {activeTab === "merchant" ? (
          <section className="panel merchant-workbench" aria-label="商家后台入口">
            <h2>商家后台</h2>
            <p className="muted">
              商家经营已移到独立后台：概览、商品管理（图片直接上传）、订单处理、
              结算中心、提现管理与商家设置都在那里。未入驻商家可在后台页面提交入驻申请，
              审核通过后即可经营。商家在本平台店铺内经营，与「我的分站」的独立域名后台互不替代。
            </p>
            <div className="actions">
              <Link className="button button-primary" href="/merchant-admin">进入商家后台</Link>
              <Link className="button button-secondary" href="/merchant-admin/products">商品管理</Link>
              <Link className="button button-secondary" href="/merchant-admin/orders">订单处理</Link>
              <Link className="button button-secondary" href="/merchant-admin/withdrawals">提现管理</Link>
            </div>
          </section>
        ) : null}
        {activeTab === "my-stores" ? <MyStoresSection /> : null}


        {activeTab === "orders" ? (
        <section className="panel account-orders">
          <h2>我的订单</h2>
          {orders.length === 0 ? (
            <div className="account-empty">
              <p>暂无订单</p>
              <span>下单后，订单与交付状态会显示在这里。</span>
              <Link className="button button-primary" href="/">去选购</Link>
            </div>
          ) : (
            <div className="order-card-list">
              {orders.map((order) => (
                <article className="order-card" key={order.id}>
                  <header className="order-card-head">
                    <Link className="order-card-no" href={`/orders/${order.orderNo}`}>订单号 {order.orderNo}</Link>
                    <span className={`order-status order-status-${orderStatusTone(order.status)}`}>
                      <StatusBadge status={order.status} />
                    </span>
                  </header>
                  <ul className="order-card-items">
                    {order.items.map((item) => (
                      <li key={item.id}>
                        <span className="order-card-item-name">
                          {item.productName}{item.variantName ? <em> · {item.variantName}</em> : null}
                        </span>
                        <span className="order-card-item-qty">× {item.quantity}</span>
                      </li>
                    ))}
                  </ul>
                  <footer className="order-card-foot">
                    <time dateTime={order.createdAt}>{new Date(order.createdAt).toLocaleString("zh-CN")}</time>
                    <span className="order-card-total">
                      <small>实付</small>
                      <strong>{formatPrice(order.totalMinor, order.currency)}</strong>
                    </span>
                    <Link className="order-card-detail" href={`/orders/${order.orderNo}`}>查看详情 ›</Link>
                  </footer>
                </article>
              ))}
            </div>
          )}
        </section>
        ) : null}





        {activeTab === "interactive" ? (
        <section className="panel">
          <h2>拼团、砍价与抽奖</h2>
          {message ? <div className="alert alert-success">{message}</div> : null}
          <h3>优惠订单结算确认</h3>
          <div className="actions">
            <label>收货地址
              <select value={checkoutAddressId} onChange={(event) => setCheckoutAddressId(event.target.value)}>
                <option value="">使用默认地址</option>
                {addresses.map((address) => <option key={address.id} value={address.id}>{address.recipientName} · {address.province}{address.city}{address.addressLine}</option>)}
              </select>
            </label>
            <label>优惠券<input value={checkoutCoupon} onChange={(event) => setCheckoutCoupon(event.target.value)} placeholder="可选" /></label>
            <label>使用积分<input type="number" min="0" value={checkoutPoints} onChange={(event) => setCheckoutPoints(Number(event.target.value))} /></label>
          </div>
          <p className="muted">生成拼团或砍价订单时，将按上方地址、优惠券和积分计算运费与税费。</p>
          <h3>发起拼团或砍价</h3>
          <div className="actions">
            {publicInteractive?.products.slice(0, 8).map((product) => (
              <span key={product.id}>
                {product.variants.length > 0 ? (
                  <select
                    aria-label={`${product.name}规格`}
                    value={selectedVariants[product.id] ?? product.variants[0]?.id}
                    onChange={(event) => setSelectedVariants((current) => ({ ...current, [product.id]: event.target.value }))}
                  >
                    {product.variants.map((variant) => (
                      <option key={variant.id} value={variant.id}>{variant.name} · ¥{(variant.priceMinor / 100).toFixed(2)}</option>
                    ))}
                  </select>
                ) : null}
                <button className="button" type="button" onClick={() => void interactiveAction("/v1/group-buys", { productId: product.id, variantId: selectedVariants[product.id] ?? product.variants[0]?.id, requiredCount: 2, discountPercent: 20 })}>开团：{product.name}</button>
                <button className="button" type="button" onClick={() => void interactiveAction("/v1/bargains", { productId: product.id, variantId: selectedVariants[product.id] ?? product.variants[0]?.id })}>砍价：{product.name}</button>
              </span>
            ))}
          </div>
          <h3>正在拼团</h3>
          {!publicInteractive || publicInteractive.groups.length === 0 ? <p className="muted">暂无拼团。</p> : publicInteractive.groups.map((group) => (
            <article className="order-row" key={group.id}>
              <div><strong>{group.product.name}</strong><small>{group.joinedCount}/{group.requiredCount} 人 · 拼团价 ¥{(group.groupPriceMinor / 100).toFixed(2)}</small></div>
              <span><button className="button" type="button" onClick={() => void copyShareLink(`group:${group.id}`)}>复制分享链接</button><button className="button" type="button" onClick={() => void interactiveAction(`/v1/group-buys/${group.id}/join`)}>参团</button></span>
            </article>
          ))}
          <h3>我的拼团</h3>
          {!interactive || interactive.groups.length === 0 ? <p className="muted">暂无拼团。</p> : interactive.groups.map((item) => (
            <article className="order-row" key={item.id}><div><strong>{item.groupBuy.product.name}</strong><small>{item.groupBuy.joinedCount}/{item.groupBuy.requiredCount} 人</small></div><div><StatusBadge status={item.groupBuy.status} />{item.groupBuy.status === "SUCCEEDED" ? <button className="button button-primary" type="button" onClick={() => void interactiveAction(`/v1/group-buys/${item.groupBuy.id}/order`, interactiveCheckoutBody())}>生成拼团订单</button> : null}</div></article>
          ))}
          <h3>我的砍价</h3>
          {!interactive || interactive.bargains.length === 0 ? <p className="muted">暂无砍价。</p> : interactive.bargains.map((bargain) => (
            <article className="order-row" key={bargain.id}>
              <div><strong>{bargain.product.name}</strong><small>当前 ¥{(bargain.currentMinor / 100).toFixed(2)} · 底价 ¥{(bargain.floorMinor / 100).toFixed(2)} · {bargain.helps.length} 人助力</small></div>
              <div><button className="button" type="button" onClick={() => void copyShareLink(`bargain:${bargain.id}`)}>复制分享链接</button><button className="button" type="button" onClick={() => void interactiveAction(`/v1/bargains/${bargain.id}/help`)}>帮砍一刀</button><button className="button button-primary" type="button" onClick={() => void interactiveAction(`/v1/bargains/${bargain.id}/order`, interactiveCheckoutBody())}>按当前价下单</button></div>
            </article>
          ))}
          <h3>积分抽奖</h3>
          {publicInteractive?.lotteries.map((lottery) => (
            <article className="order-row" key={lottery.id}>
              <div><strong>{lottery.name}</strong><small>{lottery.description} · 每次 {lottery.pointsCost} 积分</small></div>
              <button className="button button-primary" type="button" onClick={() => void interactiveAction(`/v1/lotteries/${lottery.id}/draw`)}>立即抽奖</button>
            </article>
          ))}
          {!interactive || interactive.draws.length === 0 ? null : interactive.draws.slice(0, 10).map((draw) => (
            <article className="order-row" key={draw.id}><span>{draw.lottery.name}</span><strong>{draw.prize?.name ?? "未中奖"}</strong></article>
          ))}
        </section>
        ) : null}

        {activeTab === "engagement" ? (
        <section className="panel">
          <h2>收藏、评价与积分</h2>
          <p><strong>积分余额：{engagement?.points?.balance ?? 0}</strong> · 累计获得 {engagement?.points?.totalEarned ?? 0} · 累计使用 {engagement?.points?.totalUsed ?? 0}</p>
          <p className="muted">消费 1 元得 1 积分；100 积分抵 1 元，结算最多抵商品金额 20%；评价奖励 10 积分。</p>
          <h3>我的收藏</h3>
          {!engagement || engagement.favorites.length === 0 ? <p className="muted">暂无收藏。</p> : engagement.favorites.map((item) => (
            <article className="order-row" key={item.id}>
              <Link href={`/product/${item.product.slug}`}>{item.product.name}</Link>
              <strong>{formatPrice(item.product.priceMinor, item.product.currency)}</strong>
            </article>
          ))}
          <h3>我的评价</h3>
          {!engagement || engagement.reviews.length === 0 ? <p className="muted">暂无评价。</p> : engagement.reviews.map((review) => (
            <article className="order-row" key={review.id}>
              <div><strong>{review.product.name} · {review.rating} 星</strong><p>{review.body}</p></div>
            </article>
          ))}
          <h3>积分记录</h3>
          {!engagement || engagement.pointEntries.length === 0 ? <p className="muted">暂无积分记录。</p> : engagement.pointEntries.slice(0, 20).map((entry) => (
            <article className="order-row" key={entry.id}>
              <div><strong>{entry.description ?? entry.type}</strong><small>余额 {entry.balanceAfter}</small></div>
              <span className="status">{entry.points > 0 ? "+" : ""}{entry.points}</span>
            </article>
          ))}
        </section>
        ) : null}

        {activeTab === "support" ? (
        <section className="panel">
          <h2>客服工单与售后</h2>
          <form className="form-panel" onSubmit={createTicket}>
            <h3>新建客服工单</h3>
            <label>标题<input name="subject" required /></label>
            <label>分类
              <select name="category" defaultValue="GENERAL">
                <option value="GENERAL">一般咨询</option>
                <option value="ORDER">订单问题</option>
                <option value="PAYMENT">支付问题</option>
                <option value="DELIVERY">交付问题</option>
                <option value="AFTER_SALES">售后</option>
              </select>
            </label>
            <label>优先级
              <select name="priority" defaultValue="NORMAL">
                <option value="LOW">低</option><option value="NORMAL">普通</option><option value="HIGH">高</option><option value="URGENT">紧急</option>
              </select>
            </label>
            <label>订单号（可选）<input name="orderNo" /></label>
            <label>问题描述<textarea name="message" required /></label>
            <button className="button button-primary" type="submit">提交工单</button>
          </form>
          <form className="form-panel" onSubmit={createAfterSales}>
            <h3>售后申请</h3>
            <label>订单号<input name="orderNo" required /></label>
            <label>类型
              <select name="type" defaultValue="REFUND_ONLY">
                <option value="REFUND_ONLY">仅退款</option>
                <option value="RETURN_REFUND">退货退款</option>
                <option value="EXCHANGE">换货</option>
                <option value="RESEND">补发</option>
                <option value="REPAIR">维修</option>
                <option value="OTHER">其他</option>
              </select>
            </label>
            <label>原因<input name="reason" required /></label>
            <label>申请金额（元，可选）<input name="amount" type="number" min="0" step="0.01" /></label>
            <label>说明<textarea name="description" /></label>
            <button className="button" type="submit">提交售后申请</button>
          </form>
          <h3>我的工单</h3>
          {!support || support.tickets.length === 0 ? <p className="muted">暂无工单。</p> : support.tickets.map((ticket) => (
            <article className="order-row" key={ticket.id}>
              <div>
                <strong>{ticket.subject}</strong>
                <p className="muted">{ticket.order?.orderNo ?? "无关联订单"} · {ticket.priority === "URGENT" ? "紧急" : ticket.priority === "HIGH" ? "高" : ticket.priority === "LOW" ? "低" : "普通"}</p>
                {ticket.messages.map((message) => <p key={message.id}><small>{message.senderType === "CUSTOMER" ? "我" : "客服"}：</small>{message.body}</p>)}
              </div>
              <div><StatusBadge status={ticket.status} /><button className="button" type="button" onClick={() => void replyTicket(ticket.id)}>回复</button></div>
            </article>
          ))}
          <h3>我的售后</h3>
          {!support || support.afterSales.length === 0 ? <p className="muted">暂无售后申请。</p> : support.afterSales.map((item) => (
            <article className="order-row" key={item.id}>
              <div><strong>{item.reason}</strong><p className="muted">{item.order.orderNo} · {item.type === "REFUND_ONLY" ? "仅退款" : item.type === "RETURN_REFUND" ? "退货退款" : item.type === "EXCHANGE" ? "换货" : item.type === "RESEND" ? "补发" : item.type === "REPAIR" ? "维修" : "其他"}</p></div>
              <StatusBadge status={item.status} />
            </article>
          ))}
        </section>
        ) : null}

        {activeTab === "security" ? (
        <section className="panel">
          <h2>Passkey 与登录设备</h2>
          <h3>Passkey</h3>
          {passkeys.length === 0 ? <p className="muted">尚未添加 Passkey。</p> : (
            <ul>
              {passkeys.map((passkey) => (
                <li key={passkey.id}>{passkey.name} · 添加于 {new Date(passkey.createdAt).toLocaleString()}</li>
              ))}
            </ul>
          )}
          <button className="button button-secondary" onClick={() => void addPasskey()}>添加 Passkey</button>
          <h3>登录设备</h3>
          <ul>
            {devices.map((device) => (
              <li key={device.id}>
                {device.deviceName}{device.current ? "（当前设备）" : ""} · 最近活动 {new Date(device.lastSeenAt).toLocaleString()}
                {!device.current ? <button className="text-button" onClick={() => void revokeDevice(device.id)}>退出此设备</button> : null}
              </li>
            ))}
          </ul>
          <button className="button button-secondary" onClick={() => void revokeOtherDevices()}>退出其他所有设备</button>
        </section>
        ) : null}
        {activeTab === "membership" ? (
        <section className="panel">
          <h2>会员中心</h2>
          {memberships.length === 0 ? <p className="muted">暂无会员。购买会员商品或由管理员赠送后会显示在这里。</p> : memberships.map((membership) => (
            <article className="order-row" key={membership.id}>
              <div>
                <strong>{membership.plan.name}</strong>
                <p className="muted">等级 {membership.plan.level} · 有效期至 {new Date(membership.expiresAt).toLocaleString("zh-CN")}</p>
              </div>
              <StatusBadge status={membership.effectiveStatus} />
            </article>
          ))}
          <h3>当前权益</h3>
          {entitlements.length === 0 ? <p className="muted">暂无有效权益。</p> : entitlements.map((entitlement) => (
            <div className="summary-item" key={entitlement.id}>
              <span>{entitlement.key}</span>
              <strong>{String(entitlement.value)}</strong>
            </div>
          ))}
        </section>
        ) : null}


        {activeTab === "security" ? (
        <section className="panel form-panel">
          <h2>账号安全</h2>
          <p className="muted">两步验证（MFA）：{me.user.mfaEnabled ? "已启用" : "未启用"}</p>
          {!me.user.mfaEnabled && !mfaSetup ? (
            <button className="button button-primary" onClick={() => void setupMfa()}>设置两步验证</button>
          ) : null}
          {mfaSetup ? (
            <form onSubmit={confirmMfa}>
              <p>把下面的密钥添加到 Authenticator 应用，然后输入 6 位代码确认。</p>
              <code>{mfaSetup.secret}</code>
              <p className="muted">{mfaSetup.otpauthUrl}</p>
              <label>6 位验证码<input name="code" inputMode="numeric" required /></label>
              <button className="button button-primary" type="submit">确认启用 MFA</button>
            </form>
          ) : null}
          {recoveryCodes.length ? (
            <div className="alert">
              <strong>请保存恢复码，每个只能使用一次：</strong>
              <ul>{recoveryCodes.map((code) => <li key={code}><code>{code}</code></li>)}</ul>
            </div>
          ) : null}
        </section>
        ) : null}

        {activeTab === "addresses" ? (
        <section className="panel form-panel">
          <h2>收货地址</h2>
          {addresses.map((address) => (
            <article className="address-row" key={address.id}>
              <div>
                <strong>{address.recipientName} · {address.phone}</strong>
                <p>{address.province}{address.city}{address.district ?? ""}{address.addressLine}</p>
                {address.isDefault ? <span className="status">默认地址</span> : null}
              </div>
              <button className="text-button" onClick={() => void deleteAddress(address.id)}>删除</button>
            </article>
          ))}
          <form onSubmit={addAddress}>
            <h3>新增地址</h3>
            <label>收件人<input name="recipientName" required /></label>
            <label>手机号<input name="phone" required /></label>
            <label>省份<input name="province" required /></label>
            <label>城市<input name="city" required /></label>
            <label>区县<input name="district" /></label>
            <label>详细地址<input name="addressLine" required /></label>
            <label>邮政编码<input name="postalCode" /></label>
            <label className="checkbox-field"><input name="isDefault" type="checkbox" /> 设为默认地址</label>
            <button className="button button-primary" type="submit">保存地址</button>
          </form>
        </section>
        ) : null}
        </div>
      </div>
    </main>
  );
}
