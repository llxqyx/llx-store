// QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
import type { MetadataRoute } from "next";
import { hostSeoContext, internalApiBase, requestHost, siteOrigin } from "./lib/seo";

// 站点地图按访问域名生成：主站只收自营商品，分站收本店商品，
// 商家域名只收该商家商品；未绑定/停用/未开通域名返回空地图。
export const dynamic = "force-dynamic";

interface SitemapProduct {
  slug: string;
  merchantId: string | null;
  updatedAt?: string;
  images?: Array<{ url: string }>;
}

interface SitemapCategory {
  slug: string;
  productCount: number;
}

interface SitemapMerchant {
  id: string;
  hostname: string | null;
  updatedAt?: string;
}

async function apiGet<T>(host: string, path: string): Promise<T | null> {
  try {
    const res = await fetch(`${internalApiBase()}${path}`, {
      headers: { "x-forwarded-host": host },
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function fetchProducts(host: string): Promise<SitemapProduct[]> {
  const products: SitemapProduct[] = [];
  // 单文件上限 5 万条；分页拉取最多 50 页（每页 100），大店后续再拆分索引。
  for (let page = 1; page <= 50; page += 1) {
    try {
      const res = await fetch(
        `${internalApiBase()}/v1/products?page=${page}&pageSize=100&sort=newest`,
        {
          headers: { "x-forwarded-host": host },
          cache: "no-store",
          signal: AbortSignal.timeout(5000),
        },
      );
      if (!res.ok) break;
      const data = (await res.json()) as {
        items?: SitemapProduct[];
        pagination?: { totalPages?: number };
      };
      const items = data.items ?? [];
      products.push(...items);
      if (!items.length || page >= (data.pagination?.totalPages ?? page)) break;
    } catch {
      break;
    }
  }
  return products;
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const context = await hostSeoContext();
  const origin = await siteOrigin(context);
  if (!origin || !context?.seo?.indexable || context.kind === "unbound" || context.kind === "frozen") {
    return [];
  }
  const host = context.hostname || (await requestHost());
  const now = new Date();
  const entries: MetadataRoute.Sitemap = [
    { url: `${origin}/`, lastModified: now, changeFrequency: "daily", priority: 1 },
    { url: `${origin}/privacy`, changeFrequency: "monthly", priority: 0.3 },
    { url: `${origin}/terms`, changeFrequency: "monthly", priority: 0.3 },
    { url: `${origin}/agreement`, changeFrequency: "monthly", priority: 0.3 },
  ];
  if (!host) return entries;
  const [products, categoryData, merchantData] = await Promise.all([
    fetchProducts(host),
    apiGet<{ items?: SitemapCategory[] }>(host, "/v1/categories"),
    apiGet<{ items?: SitemapMerchant[] }>(host, "/v1/merchants"),
  ]);
  // 分类落地页：与首页分类内链地址一致。
  for (const category of categoryData?.items ?? []) {
    if (!category.slug || category.productCount <= 0) continue;
    entries.push({
      url: `${origin}/?category=${encodeURIComponent(category.slug)}`,
      lastModified: now,
      changeFrequency: "daily",
      priority: 0.7,
    });
  }
  // 商家店铺页：主站/分站收录入驻商家页；商家域名只回自己且 canonical
  // 是域名首页，不再重复提交 /merchant/ 地址。
  if (context.kind !== "merchant") {
    for (const merchant of merchantData?.items ?? []) {
      entries.push({
        url: `${origin}/merchant/${encodeURIComponent(merchant.id)}`,
        lastModified: merchant.updatedAt ? new Date(merchant.updatedAt) : now,
        changeFrequency: "weekly",
        priority: 0.6,
      });
    }
  }
  for (const product of products) {
    if (!product.slug) continue;
    // 商家域名下商品链接不带 merchantId（域名即上下文），与站内链接保持一致；
    // 主站/分站的自营商品同样不带。商家商品不会出现在主站商品接口里。
    entries.push({
      url: `${origin}/product/${encodeURIComponent(product.slug)}`,
      lastModified: product.updatedAt ? new Date(product.updatedAt) : now,
      changeFrequency: "weekly",
      priority: 0.8,
      images: product.images?.length ? product.images.slice(0, 5).map((image) => image.url) : undefined,
    });
  }
  return entries;
}
