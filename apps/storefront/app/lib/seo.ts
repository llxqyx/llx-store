// QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
import { headers } from "next/headers";
import { cache } from "react";

// 服务端 SEO 上下文：按访问域名向 API 读取该域名自己的店铺资料
// （主站/分站/商家各自隔离），供 layout、商品页、sitemap、robots 共用。
// 读取失败时返回 null，页面回落默认标题，不阻断购物。

export interface DomainSeo {
  hostname: string;
  title: string;
  description: string | null;
  keywords: string | null;
  faviconUrl: string | null;
  shareImageUrl: string | null;
  canonicalUrl: string;
  indexable: boolean;
}

export interface HostSeoContext {
  kind: "main" | "branch" | "merchant" | "unbound" | "frozen";
  hostname: string | null;
  shopName: string | null;
  merchant: { id: string; name: string; announcement: string | null; logoUrl: string | null; businessScope: string | null } | null;
  seo: DomainSeo | null;
}

export function internalApiBase(): string {
  return (process.env.INTERNAL_API_URL ?? "http://127.0.0.1:4000").replace(/\/$/, "");
}

export async function requestHost(): Promise<string | null> {
  const host = (await headers()).get("host")?.split(":")[0]?.toLowerCase();
  return host || null;
}

// 同一次请求内 layout 与页面都会取 SEO，cache 去重避免重复打 API。
export const hostSeoContext = cache(async (): Promise<HostSeoContext | null> => {
  try {
    const host = await requestHost();
    if (!host) return null;
    const res = await fetch(`${internalApiBase()}/v1/host-context`, {
      headers: { "x-forwarded-host": host },
      cache: "no-store",
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    return (await res.json()) as HostSeoContext;
  } catch {
    return null;
  }
});

/** 本域名站点根地址（https://域名），无 SEO 上下文时按 Host 拼。 */
export async function siteOrigin(context?: HostSeoContext | null): Promise<string | null> {
  const ctx = context === undefined ? await hostSeoContext() : context;
  if (ctx?.seo?.canonicalUrl) {
    try {
      return new URL(ctx.seo.canonicalUrl).origin;
    } catch {
      // 配置异常时继续按 Host 拼，不让 SEO 拖垮页面。
    }
  }
  const host = ctx?.hostname || (await requestHost());
  if (!host) return null;
  const local = host === "localhost" || host === "127.0.0.1" || host === "::1";
  return `${local ? "http" : "https"}://${host}`;
}

export function absoluteUrl(origin: string | null, path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  if (!origin) return path;
  return new URL(path, `${origin}/`).toString();
}

/** 分享图：优先本店配置/店标，缺省用本域名自己的图，跨域图 QQ/微信易抓取失败。 */
export function shareImageUrl(context: HostSeoContext | null, origin: string | null): string {
  const configured = context?.seo?.shareImageUrl?.trim();
  if (configured) return absoluteUrl(origin, configured);
  return absoluteUrl(origin, "/og-store.jpg");
}

/** 描述清洗：去换行与多余空白，截到搜索引擎展示长度。 */
export function cleanDescription(value: string | null | undefined, max = 160): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** JSON-LD 序列化：转义 </script> 等危险序列，避免商品名带标签时破页。 */
export function jsonLdScript(data: unknown): string {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}
