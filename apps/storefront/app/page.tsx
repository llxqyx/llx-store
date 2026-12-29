// QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
import type { Metadata } from "next";
import { cache } from "react";
import HomeClient from "./home-client";
import {
  cleanDescription,
  hostSeoContext,
  internalApiBase,
  jsonLdScript,
  requestHost,
  shareImageUrl,
  siteOrigin,
} from "./lib/seo";

// 首页服务端外壳：分类落地页（/?category=分类）生成分类级标题、描述与
// canonical，搜索结果页不收录；商品列表以 ItemList 结构化数据输出，
// 帮助搜索引擎理解本店在售商品与内链。交互部分由客户端组件负责。

interface SeoCategory {
  slug: string;
  name: string;
  description: string | null;
  productCount: number;
}

interface SeoListProduct {
  slug: string;
  name: string;
  priceMinor: number;
  currency: string;
  images: Array<{ url: string }>;
}

async function apiGet<T>(path: string): Promise<T | null> {
  try {
    const host = await requestHost();
    if (!host) return null;
    const res = await fetch(`${internalApiBase()}${path}`, {
      headers: { "x-forwarded-host": host },
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

const fetchCategories = cache(async (): Promise<SeoCategory[]> => {
  const data = await apiGet<{ items?: SeoCategory[] }>("/v1/categories");
  return data?.items ?? [];
});

type PageProps = { searchParams: Promise<{ q?: string; category?: string }> };

export async function generateMetadata({ searchParams }: PageProps): Promise<Metadata> {
  const { q, category } = await searchParams;
  const keyword = q?.trim();
  if (keyword) {
    // 搜索结果页不收录，避免大量搜索词页面稀释站点权重。
    const context = await hostSeoContext();
    const shopName = context?.shopName?.trim() || "商城";
    return {
      title: `“${keyword}”搜索结果 - ${shopName}`,
      robots: { index: false, follow: true },
      alternates: { canonical: null },
    };
  }
  const categorySlug = category?.trim();
  if (!categorySlug) return {};
  const [context, categories] = await Promise.all([hostSeoContext(), fetchCategories()]);
  const matched = categories.find((item) => item.slug === categorySlug);
  if (!matched) {
    return { title: "分类不存在", robots: { index: false, follow: true }, alternates: { canonical: null } };
  }
  const origin = await siteOrigin(context);
  const shopName = context?.shopName?.trim() || "商城";
  const canonical = origin ? `${origin}/?category=${encodeURIComponent(matched.slug)}` : undefined;
  const description = cleanDescription(
    matched.description ||
      `${shopName}${matched.name}分类，在售商品 ${matched.productCount} 件，价格、库存与交付方式以商品详情页为准，欢迎选购。`,
  );
  const image = shareImageUrl(context, origin);
  return {
    title: `${matched.name} - ${shopName}`,
    description,
    keywords: [matched.name, `${matched.name}购买`, `${matched.name}价格`, shopName, `${shopName}官方店铺`].join(","),
    alternates: canonical ? { canonical } : undefined,
    openGraph: {
      type: "website",
      siteName: shopName,
      locale: "zh_CN",
      title: `${matched.name} - ${shopName}`,
      description,
      url: canonical,
      images: [{ url: image, width: 1200, height: 630, alt: matched.name }],
    },
    twitter: {
      card: "summary_large_image",
      title: `${matched.name} - ${shopName}`,
      description,
      images: [image],
    },
  };
}

export default async function HomePage({ searchParams }: PageProps) {
  const { category } = await searchParams;
  const categorySlug = category?.trim();
  const context = await hostSeoContext();
  const origin = await siteOrigin(context);
  let structuredData: unknown = null;
  if (origin && context && context.kind !== "unbound" && context.kind !== "frozen") {
    const query = categorySlug ? `&category=${encodeURIComponent(categorySlug)}` : "";
    const data = await apiGet<{ items?: SeoListProduct[] }>(
      `/v1/products?page=1&pageSize=24&sort=newest${query}`,
    );
    const items = data?.items ?? [];
    if (items.length) {
      const shopName = context.shopName?.trim() || "商城";
      structuredData = {
        "@context": "https://schema.org",
        "@type": "ItemList",
        name: categorySlug ? `${shopName}分类商品` : `${shopName}在售商品`,
        numberOfItems: items.length,
        itemListElement: items.map((product, index) => ({
          "@type": "ListItem",
          position: index + 1,
          name: product.name,
          url: `${origin}/product/${encodeURIComponent(product.slug)}`,
        })),
      };
    }
  }
  return (
    <>
      {structuredData ? (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: jsonLdScript(structuredData) }}
        />
      ) : null}
      <HomeClient />
    </>
  );
}
