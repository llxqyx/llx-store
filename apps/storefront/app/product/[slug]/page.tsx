// QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
import type { Metadata } from "next";
import { cache } from "react";
import {
  absoluteUrl,
  cleanDescription,
  hostSeoContext,
  internalApiBase,
  jsonLdScript,
  requestHost,
  shareImageUrl,
  siteOrigin,
} from "../../lib/seo";
import ProductDetail from "./product-detail";

// 商品页服务端外壳：按当前域名读取本店商品，生成商品级标题、描述、
// 分享卡片与结构化数据；交互部分仍由客户端组件负责。
// 商家商品带 merchantId 时只在对应商家上下文读取，不串店。

interface SeoProduct {
  name: string;
  slug: string;
  sku: string;
  description: string | null;
  priceMinor: number;
  currency: string;
  availableStock: number | null;
  category: { name: string } | null;
  merchant: { id: string; name: string } | null;
  images: Array<{ url: string; altText: string | null }>;
  variants: Array<{ priceMinor: number; availableStock: number | null }>;
}

const fetchProduct = cache(
  async (slug: string, merchantId: string | null): Promise<SeoProduct | null> => {
    try {
      const host = await requestHost();
      if (!host) return null;
      const query = merchantId ? `?merchantId=${encodeURIComponent(merchantId)}` : "";
      const res = await fetch(
        `${internalApiBase()}/v1/products/${encodeURIComponent(slug)}${query}`,
        {
          headers: { "x-forwarded-host": host },
          cache: "no-store",
          signal: AbortSignal.timeout(3000),
        },
      );
      if (!res.ok) return null;
      return (await res.json()) as SeoProduct;
    } catch {
      return null;
    }
  },
);

type PageProps = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ merchantId?: string }>;
};

function productPath(slug: string, merchantId: string | null, onMerchantDomain: boolean): string {
  const base = `/product/${encodeURIComponent(slug)}`;
  // 商家域名下域名即店铺上下文，canonical 不带参数；主站打开商家商品才带。
  return merchantId && !onMerchantDomain ? `${base}?merchantId=${encodeURIComponent(merchantId)}` : base;
}

export async function generateMetadata({ params, searchParams }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const { merchantId: merchantParam } = await searchParams;
  const merchantId = merchantParam?.trim() || null;
  const [context, product] = await Promise.all([
    hostSeoContext(),
    fetchProduct(slug, merchantId),
  ]);
  const origin = await siteOrigin(context);
  if (!product) {
    return {
      title: "商品不存在",
      robots: { index: false, follow: false },
      alternates: { canonical: null },
    };
  }
  const shopName = context?.shopName?.trim() || product.merchant?.name || "商城";
  const price = (product.priceMinor / 100).toFixed(2);
  const rawDescription = cleanDescription(product.description, 120);
  const description = rawDescription
    ? `${product.name} ¥${price}，${shopName}在售。${rawDescription}`
    : `${product.name}，${shopName}在售，价格 ¥${price}，商品详情、库存与交付方式以本页为准。`;
  const path = productPath(slug, merchantId, context?.kind === "merchant");
  const canonical = origin ? `${origin}${path}` : path;
  const image = product.images[0]?.url
    ? absoluteUrl(origin, product.images[0].url)
    : shareImageUrl(context, origin);
  return {
    title: product.name,
    description,
    keywords: [
      product.name,
      `${product.name}价格`,
      `${product.name}购买`,
      product.category?.name,
      product.category ? `${product.category.name}购买` : null,
      shopName,
      `${shopName}官方店铺`,
    ]
      .filter(Boolean)
      .join(","),
    alternates: { canonical },
    openGraph: {
      type: "website",
      siteName: shopName,
      locale: "zh_CN",
      title: `${product.name} - ${shopName}`,
      description,
      url: canonical,
      images: [{ url: image, alt: product.images[0]?.altText || product.name }],
    },
    twitter: {
      card: "summary_large_image",
      title: `${product.name} - ${shopName}`,
      description,
      images: [image],
    },
  };
}

export default async function ProductPage({ params, searchParams }: PageProps) {
  const { slug } = await params;
  const { merchantId: merchantParam } = await searchParams;
  const merchantId = merchantParam?.trim() || null;
  const [context, product] = await Promise.all([
    hostSeoContext(),
    fetchProduct(slug, merchantId),
  ]);
  const origin = await siteOrigin(context);
  const shopName = context?.shopName?.trim() || product?.merchant?.name || "商城";
  let structuredData: unknown = null;
  if (product && origin) {
    const path = productPath(slug, merchantId, context?.kind === "merchant");
    const url = `${origin}${path}`;
    const prices = product.variants.length
      ? product.variants.map((variant) => variant.priceMinor)
      : [product.priceMinor];
    const inStock =
      product.availableStock === null ||
      product.availableStock > 0 ||
      product.variants.some(
        (variant) => variant.availableStock === null || variant.availableStock > 0,
      );
    structuredData = {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "Product",
          "@id": `${url}#product`,
          name: product.name,
          sku: product.sku,
          description: cleanDescription(product.description, 300) || undefined,
          category: product.category?.name || undefined,
          image: product.images.map((image) => absoluteUrl(origin, image.url)),
          brand: { "@type": "Brand", name: shopName },
          offers: {
            "@type": "Offer",
            url,
            priceCurrency: product.currency || "CNY",
            price: (Math.min(...prices) / 100).toFixed(2),
            availability: inStock
              ? "https://schema.org/InStock"
              : "https://schema.org/OutOfStock",
            seller: { "@type": "OnlineStore", name: shopName, url: `${origin}/` },
          },
        },
        {
          "@type": "BreadcrumbList",
          itemListElement: [
            { "@type": "ListItem", position: 1, name: shopName, item: `${origin}/` },
            ...(product.category
              ? [{ "@type": "ListItem", position: 2, name: product.category.name, item: `${origin}/` }]
              : []),
            {
              "@type": "ListItem",
              position: product.category ? 3 : 2,
              name: product.name,
              item: url,
            },
          ],
        },
      ],
    };
  }
  return (
    <>
      {structuredData ? (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: jsonLdScript(structuredData) }}
        />
      ) : null}
      <ProductDetail params={params} />
    </>
  );
}
