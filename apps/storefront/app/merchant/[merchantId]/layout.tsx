// QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
import type { Metadata } from "next";
import type { ReactNode } from "react";
import {
  absoluteUrl,
  cleanDescription,
  hostSeoContext,
  internalApiBase,
  requestHost,
  shareImageUrl,
  siteOrigin,
} from "../../lib/seo";

// 商家店铺页元数据：标题/描述只用该商家自己的名称与经营范围。
// 在商家自己的域名下 canonical 指向域名首页，避免与首页重复收录。

interface MerchantInfo {
  id: string;
  name: string;
  businessScope: string | null;
  logoUrl: string | null;
  productCount: number;
}

async function fetchMerchant(merchantId: string): Promise<MerchantInfo | null> {
  try {
    const host = await requestHost();
    if (!host) return null;
    const res = await fetch(`${internalApiBase()}/v1/merchants/${encodeURIComponent(merchantId)}`, {
      headers: { "x-forwarded-host": host },
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    return (await res.json()) as MerchantInfo;
  } catch {
    return null;
  }
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ merchantId: string }>;
}): Promise<Metadata> {
  const { merchantId } = await params;
  const [context, merchant] = await Promise.all([hostSeoContext(), fetchMerchant(merchantId)]);
  if (!merchant) {
    return { title: "商家店铺不存在", robots: { index: false, follow: false }, alternates: { canonical: null } };
  }
  const origin = await siteOrigin(context);
  const ownDomain = context?.kind === "merchant" && context.merchant?.id === merchant.id;
  const canonical = origin
    ? ownDomain
      ? `${origin}/`
      : `${origin}/merchant/${encodeURIComponent(merchant.id)}`
    : undefined;
  const scope = merchant.businessScope?.trim();
  const description = cleanDescription(
    scope
      ? `${merchant.name}官方店铺，主营${scope}。在售商品 ${merchant.productCount} 件，价格、库存与交付方式以店铺页面为准，欢迎进店选购。`
      : `${merchant.name}官方店铺，在售商品 ${merchant.productCount} 件，价格、库存与交付方式以店铺页面为准，欢迎进店选购。`,
  );
  const image = merchant.logoUrl?.trim() ? absoluteUrl(origin, merchant.logoUrl.trim()) : shareImageUrl(context, origin);
  return {
    title: { absolute: `${merchant.name}官方店铺` },
    description,
    keywords: [merchant.name, scope, "官方店铺", "在线商城"].filter(Boolean).join(","),
    alternates: canonical ? { canonical } : undefined,
    openGraph: {
      type: "website",
      siteName: merchant.name,
      locale: "zh_CN",
      title: `${merchant.name}官方店铺`,
      description,
      url: canonical,
      images: [{ url: image, width: 1200, height: 630, alt: merchant.name }],
    },
    twitter: {
      card: "summary_large_image",
      title: `${merchant.name}官方店铺`,
      description,
      images: [image],
    },
  };
}

export default function MerchantShopLayout({ children }: { children: ReactNode }) {
  return children;
}
