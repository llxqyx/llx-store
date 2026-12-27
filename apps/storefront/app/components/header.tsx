"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { api, type Cart } from "../lib/api";

export function Header() {
  const [cartCount, setCartCount] = useState(0);
  const [userEmail, setUserEmail] = useState<string | null>(null);
  const [brandName, setBrandName] = useState("林惜集团");
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [locale, setLocale] = useState("zh-CN");
  const [currency, setCurrency] = useState("CNY");

  useEffect(() => {
    setLocale(localStorage.getItem("llx-locale") ?? "zh-CN");
    setCurrency(localStorage.getItem("llx-currency") ?? "CNY");
    void api<Cart>("/v1/cart")
      .then((cart) => setCartCount(cart.items.reduce((sum, item) => sum + item.quantity, 0)))
      .catch(() => setCartCount(0));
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

  return (
    <header className="site-header">
      <Link className="brand" href="/">
        {logoUrl ? <img className="brand-logo" src={logoUrl} alt={brandName} /> : <span>{brandName.slice(0, 1).toUpperCase()}</span>}
        <strong>{brandName}</strong>
      </Link>
      <nav className="site-nav" aria-label="主导航">
        <select aria-label="Language" value={locale} onChange={(event) => { localStorage.setItem("llx-locale", event.target.value); setLocale(event.target.value); window.location.reload(); }}>
          <option value="zh-CN">中文</option><option value="en-US">English</option><option value="ja-JP">日本語</option><option value="ko-KR">한국어</option>
        </select>
        <select aria-label="Currency" value={currency} onChange={(event) => { localStorage.setItem("llx-currency", event.target.value); setCurrency(event.target.value); window.location.reload(); }}>
          <option value="CNY">CNY ¥</option><option value="USD">USD $</option><option value="EUR">EUR €</option><option value="JPY">JPY ¥</option><option value="HKD">HKD $</option>
        </select>
        <Link href="/">{locale === "en-US" ? "Products" : locale === "ja-JP" ? "商品" : locale === "ko-KR" ? "상품" : "全部商品"}</Link>
        <Link href="/cart">{locale === "en-US" ? "Cart" : locale === "ja-JP" ? "カート" : locale === "ko-KR" ? "장바구니" : "购物车"}{cartCount ? `（${cartCount}）` : ""}</Link>
        {userEmail ? (
          <><Link href="/merchant-admin">商家后台</Link><Link className="account-link" href="/account" title={userEmail}>客户中心</Link></>
        ) : (
          <>
            <Link href="/login">登录</Link>
            <Link className="nav-cta" href="/register">注册</Link>
          </>
        )}
      </nav>
    </header>
  );
}
