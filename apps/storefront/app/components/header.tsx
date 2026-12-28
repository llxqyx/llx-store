"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { api, type Cart } from "../lib/api";

const NAV_LABELS: Record<string, { products: string; cart: string }> = {
  "en-US": { products: "Products", cart: "Cart" },
  "ja-JP": { products: "商品", cart: "カート" },
  "ko-KR": { products: "상품", cart: "장바구니" },
};

export function Header() {
  const pathname = usePathname();
  const [cartCount, setCartCount] = useState(0);
  const [userEmail, setUserEmail] = useState<string | null>(null);
  const [brandName, setBrandName] = useState("商城");
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [locale, setLocale] = useState("zh-CN");
  const [currency, setCurrency] = useState("CNY");

  const refreshCartCount = useCallback(() => {
    void api<Cart>("/v1/cart")
      .then((cart) => setCartCount(cart.items.reduce((sum, item) => sum + item.quantity, 0)))
      .catch(() => setCartCount(0));
  }, []);

  useEffect(() => {
    setLocale(localStorage.getItem("llx-locale") ?? "zh-CN");
    setCurrency(localStorage.getItem("llx-currency") ?? "CNY");
    void api<{ brand: { brandName: string; logoUrl: string | null; primaryColor: string; accentColor: string; backgroundColor: string; template?: string; backgroundImageUrl?: string | null; backgroundOverlay?: number; customCss?: string | null } | null }>("/v1/store/brand")
      .then((result) => {
        if (!result.brand) return;
        setBrandName(result.brand.brandName);
        setLogoUrl(result.brand.logoUrl);
        document.documentElement.style.setProperty("--violet", result.brand.primaryColor);
        document.documentElement.style.setProperty("--cyan", result.brand.accentColor);
        document.documentElement.style.setProperty("--bg", result.brand.backgroundColor);
        document.body.dataset.template = result.brand.template ?? "simple";
        if (result.brand.backgroundImageUrl) {
          const overlay = Math.min(Math.max(result.brand.backgroundOverlay ?? 0, 0), 90) / 100;
          const background = result.brand.backgroundImageUrl.startsWith("linear-gradient(")
            ? result.brand.backgroundImageUrl
            : `url("${result.brand.backgroundImageUrl}")`;
          document.body.style.backgroundImage = `linear-gradient(rgba(255,255,255,${overlay}), rgba(255,255,255,${overlay})), ${background}`;
          document.body.style.backgroundSize = "cover";
          document.body.style.backgroundPosition = "center";
          document.body.style.backgroundAttachment = "fixed";
        } else {
          document.body.style.backgroundImage = "";
        }
        let style = document.getElementById("llx-custom-css") as HTMLStyleElement | null;
        if (result.brand.customCss) {
          if (!style) {
            style = document.createElement("style");
            style.id = "llx-custom-css";
            document.head.appendChild(style);
          }
          style.textContent = result.brand.customCss;
        } else if (style) {
          style.remove();
        }
      })
      .catch(() => undefined);
    void api<{ user: { email: string } }>("/v1/auth/me")
      .then((result) => setUserEmail(result.user.email))
      .catch(() => setUserEmail(null));
  }, []);

  // 路由切换与购物车变更（加购、改数量、结算完成）后同步角标数量。
  useEffect(() => {
    refreshCartCount();
    window.addEventListener("llx-cart-changed", refreshCartCount);
    return () => window.removeEventListener("llx-cart-changed", refreshCartCount);
  }, [pathname, refreshCartCount]);

  const labels = NAV_LABELS[locale] ?? { products: "全部商品", cart: "购物车" };
  const isActive = (href: string) =>
    href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);

  return (
    <header className="site-header mall-header">
      <div className="mall-header-inner">
        <Link className="brand" href="/" aria-label={`${brandName}首页`}>
          {logoUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img className="brand-logo" src={logoUrl} alt={brandName} onError={() => setLogoUrl(null)} />
          ) : (
            <span>{brandName.slice(0, 1).toUpperCase()}</span>
          )}
          <strong>{brandName}</strong>
        </Link>
        <nav className="site-nav mall-nav" aria-label="主导航">
          <Link href="/" className={isActive("/") ? "mall-nav-link active" : "mall-nav-link"}>
            {labels.products}
          </Link>
          <Link href="/cart" className={isActive("/cart") || isActive("/checkout") ? "mall-nav-link active" : "mall-nav-link"}>
            {labels.cart}
            {cartCount > 0 ? <span className="mall-cart-badge">{cartCount > 99 ? "99+" : cartCount}</span> : null}
          </Link>
          {userEmail ? (
            <>
              <Link href="/account" className={isActive("/account") ? "mall-nav-link active" : "mall-nav-link"} title={userEmail}>
                客户中心
              </Link>
              <Link href="/merchant-admin" className="mall-nav-link mall-nav-muted">
                商家后台
              </Link>
            </>
          ) : (
            <>
              <Link href="/login" className={isActive("/login") ? "mall-nav-link active" : "mall-nav-link"}>
                登录
              </Link>
              <Link className="nav-cta" href="/register">
                注册
              </Link>
            </>
          )}
          <span className="mall-nav-selects">
            <select aria-label="Language" value={locale} onChange={(event) => { localStorage.setItem("llx-locale", event.target.value); setLocale(event.target.value); window.location.reload(); }}>
              <option value="zh-CN">中文</option><option value="en-US">English</option><option value="ja-JP">日本語</option><option value="ko-KR">한국어</option>
            </select>
            <select aria-label="Currency" value={currency} onChange={(event) => { localStorage.setItem("llx-currency", event.target.value); setCurrency(event.target.value); window.location.reload(); }}>
              <option value="CNY">CNY ¥</option><option value="USD">USD $</option><option value="EUR">EUR €</option><option value="JPY">JPY ¥</option><option value="HKD">HKD $</option>
            </select>
          </span>
        </nav>
      </div>
    </header>
  );
}
