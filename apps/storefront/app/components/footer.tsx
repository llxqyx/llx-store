"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { api } from "../lib/api";

export function Footer() {
  const [brandName, setBrandName] = useState("商城");
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    void api<{
      brand: {
        brandName?: string;
        footerTitle?: string | null;
        footerText?: string | null;
        footerNotice?: string | null;
      } | null;
    }>("/v1/store/brand")
      .then((result) => {
        if (result.brand?.brandName) setBrandName(result.brand.brandName);
        setTitle(result.brand?.footerTitle?.trim() ?? "");
        setText(result.brand?.footerText?.trim() ?? "");
        setNotice(result.brand?.footerNotice?.trim() ?? "");
      })
      .catch(() => undefined);
  }, []);

  return (
    <footer className="site-footer mall-footer">
      <div className="mall-footer-inner">
        <div className="mall-footer-brand">
          <strong>{title || brandName}</strong>
          <p>{text || "商品价格、库存与交付方式以商品详情和订单页面为准。"}</p>
        </div>
        <nav className="mall-footer-links" aria-label="页脚导航">
          <Link href="/">全部商品</Link>
          <Link href="/cart">购物车</Link>
          <Link href="/account">客户中心</Link>
          <Link href="/login">登录</Link>
          <Link href="/privacy">隐私政策</Link>
          <Link href="/terms">服务条款</Link>
          <Link href="/agreement">用户协议</Link>
        </nav>
      </div>
      <div className="mall-footer-bottom">
        <span>© {new Date().getFullYear()} {brandName}</span>
        <span>{notice || "下单前请确认商品规格、收货信息与应付金额。"}</span>
      </div>
    </footer>
  );
}
