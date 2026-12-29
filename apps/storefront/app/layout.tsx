// QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { Header } from "./components/header";
import { Footer } from "./components/footer";
import { Marquee } from "./components/marquee";
import {
  absoluteUrl,
  cleanDescription,
  hostSeoContext,
  jsonLdScript,
  shareImageUrl,
  siteOrigin,
} from "./lib/seo";
import "./globals.css";

// 按访问域名读取该域名在总部后台配置的 SEO（标题/描述/关键词/favicon），
// 每个分站、商家域名只用自己的配置；读取失败时回落默认标题，不阻断购物。
export async function generateMetadata(): Promise<Metadata> {
  const context = await hostSeoContext();
  const seo = context?.seo ?? null;
  const origin = await siteOrigin(context);
  const shopName = context?.shopName?.trim() || "商城";
  const title = seo?.title?.trim() || `${shopName}官方店铺`;
  const description =
    cleanDescription(seo?.description, 300) ||
    `${shopName}官方店铺，商品、价格与服务以店铺页面为准，欢迎进店选购。`;
  const shareImage = shareImageUrl(context, origin);
  // API 读取失败（context 为 null）时不写 robots，避免一次抖动让全站被判 noindex；
  // 明确未绑定/停用/未开通的域名才 noindex。
  const indexable = context
    ? Boolean(seo?.indexable) && context.kind !== "unbound" && context.kind !== "frozen"
    : null;
  return {
    metadataBase: origin ? new URL(origin) : undefined,
    title: {
      default: title,
      // 子页（商品/法律文本等）自动带上本店名，避免全站同标题。
      template: `%s - ${shopName}`,
    },
    description,
    keywords: seo?.keywords?.trim() || `${shopName},${shopName}官方店铺,官方店铺,在线商城`,
    applicationName: shopName,
    authors: [{ name: shopName }],
    creator: shopName,
    publisher: shopName,
    category: "shopping",
    alternates: origin ? { canonical: `${origin}/`, languages: { "zh-CN": `${origin}/` } } : undefined,
    robots:
      indexable === null
        ? undefined
        : indexable
          ? {
              index: true,
              follow: true,
              googleBot: {
                index: true,
                follow: true,
                "max-image-preview": "large",
                "max-snippet": -1,
                "max-video-preview": -1,
              },
            }
          : { index: false, follow: false },
    icons: {
      icon: seo?.faviconUrl?.trim()
        ? seo.faviconUrl.trim() + (seo.faviconUrl.includes("?") ? "&v=20261228c" : "?v=20261228c")
        : "/favicon.ico?v=20261228c",
      apple: "/icon-192.png?v=20261228c",
    },
    openGraph: {
      type: "website",
      siteName: shopName,
      locale: "zh_CN",
      title,
      description,
      url: origin ? `${origin}/` : undefined,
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
    other: {
      // 国内搜索引擎与移动端收录提示；不写验证令牌，站长验证走后台配置。
      "mobile-web-app-capable": "yes",
      "apple-mobile-web-app-capable": "yes",
      "apple-mobile-web-app-title": shopName,
      "format-detection": "telephone=no",
    },
  };
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

export default async function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  const context = await hostSeoContext();
  const origin = await siteOrigin(context);
  const shopName = context?.shopName?.trim() || null;
  // 结构化数据只用本域名自己的店铺资料；未绑定/停用域名不输出，避免冒充。
  const structuredData =
    origin && shopName && context && context.kind !== "unbound" && context.kind !== "frozen"
      ? {
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "OnlineStore",
              "@id": `${origin}/#store`,
              name: shopName,
              url: `${origin}/`,
              description: cleanDescription(context.seo?.description, 300) || undefined,
              logo: absoluteUrl(
                origin,
                context.merchant?.logoUrl?.trim() || context.seo?.faviconUrl?.trim() || "/icon-192.png",
              ),
              image: shareImageUrl(context, origin),
            },
            {
              "@type": "WebSite",
              "@id": `${origin}/#website`,
              name: shopName,
              url: `${origin}/`,
              inLanguage: "zh-CN",
              publisher: { "@id": `${origin}/#store` },
              potentialAction: {
                "@type": "SearchAction",
                target: { "@type": "EntryPoint", urlTemplate: `${origin}/?q={search_term_string}` },
                "query-input": "required name=search_term_string",
              },
            },
          ],
        }
      : null;
  return (
    <html lang="zh-CN">
      <body>
        {structuredData ? (
          <script
            type="application/ld+json"
            dangerouslySetInnerHTML={{ __html: jsonLdScript(structuredData) }}
          />
        ) : null}
        <Header />
        <Marquee />
        <div className="mall-frame">{children}</div>
        <Footer />
      </body>
    </html>
  );
}
