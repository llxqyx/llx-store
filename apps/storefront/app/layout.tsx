// QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { Header } from "./components/header";
import { Footer } from "./components/footer";
import { Marquee } from "./components/marquee";
import "./globals.css";

interface DomainSeo {
  title: string;
  description: string | null;
  keywords: string | null;
  faviconUrl: string | null;
  shareImageUrl: string | null;
  canonicalUrl: string;
  indexable: boolean;
}

// 按访问域名读取该域名在总部后台配置的 SEO（标题/描述/关键词/favicon），
// 每个分站、商家域名只用自己的配置；读取失败时回落默认标题，不阻断购物。
async function domainSeo(): Promise<DomainSeo | null> {
  try {
    const host = (await headers()).get("host")?.split(":")[0]?.toLowerCase();
    if (!host) return null;
    const apiBase = (process.env.INTERNAL_API_URL ?? "http://127.0.0.1:4000").replace(/\/$/, "");
    const res = await fetch(`${apiBase}/v1/host-context`, {
      headers: { "x-forwarded-host": host },
      cache: "no-store",
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { seo?: DomainSeo | null };
    return data.seo ?? null;
  } catch {
    return null;
  }
}

export async function generateMetadata(): Promise<Metadata> {
  const seo = await domainSeo();
  const title = seo?.title?.trim() || "商城";
  const description = seo?.description?.trim() || "官方商城，商品、价格与服务以店铺页面为准，欢迎进店选购。";
  const shareImage =
    seo?.shareImageUrl?.trim() ||
    (seo?.canonicalUrl ? new URL("/og-store.jpg", seo.canonicalUrl).toString() : "/og-store.jpg");
  return {
    title,
    description,
    keywords: seo?.keywords?.trim() || undefined,
    alternates: seo?.canonicalUrl ? { canonical: seo.canonicalUrl } : undefined,
    robots: seo && !seo.indexable ? { index: false, follow: false } : undefined,
    icons: {
      icon: seo?.faviconUrl?.trim()
        ? seo.faviconUrl.trim() + (seo.faviconUrl.includes("?") ? "&v=20261228c" : "?v=20261228c")
        : "/favicon.ico?v=20261228c",
      apple: "/icon-192.png?v=20261228c",
    },
    openGraph: {
      type: "website",
      siteName: title,
      locale: "zh_CN",
      title,
      description,
      url: seo?.canonicalUrl,
      // 分享图兜底用本域名自己的图：跨域图片在 QQ/微信里容易抓取失败，
      // 卡片就只剩链接没有介绍和图片。
      images: [{ url: shareImage, width: 1200, height: 630, alt: title }],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: [shareImage],
    },
  };
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body>
        <Header />
        <Marquee />
        <div className="mall-frame">{children}</div>
        <Footer />
      </body>
    </html>
  );
}
