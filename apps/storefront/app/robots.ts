// QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
import type { MetadataRoute } from "next";
import { hostSeoContext, siteOrigin } from "./lib/seo";

// robots 按访问域名生成：每个店铺域名只声明自己的 sitemap；
// 后台、账户、购物车、结算、订单与接口路径不收录。
export const dynamic = "force-dynamic";

const PRIVATE_PATHS = [
  "/admin",
  "/merchant-admin",
  "/account",
  "/cart",
  "/checkout",
  "/orders",
  "/login",
  "/register",
  "/forgot-password",
  "/reset-password",
  "/verify-email",
  "/domain-not-found",
  "/v1/",
];

export default async function robots(): Promise<MetadataRoute.Robots> {
  const context = await hostSeoContext();
  const origin = await siteOrigin(context);
  const indexable =
    Boolean(origin) &&
    Boolean(context?.seo?.indexable) &&
    context?.kind !== "unbound" &&
    context?.kind !== "frozen";
  if (!indexable) {
    // 未绑定/停用/未开通域名整站不收录，也不声明 sitemap。
    return { rules: [{ userAgent: "*", disallow: "/" }] };
  }
  // 明确放行主流搜索引擎爬虫（百度/Google/Bing/搜狗/360/神马/字节），
  // 与通配规则一致，避免个别爬虫对通配规则解析差异导致误拦。
  const searchBots = [
    "Baiduspider",
    "Googlebot",
    "bingbot",
    "Sogou web spider",
    "360Spider",
    "YisouSpider",
    "Bytespider",
    "Applebot",
    "DuckDuckBot",
  ];
  return {
    rules: [
      { userAgent: "*", allow: "/", disallow: PRIVATE_PATHS },
      ...searchBots.map((userAgent) => ({ userAgent, allow: "/", disallow: PRIVATE_PATHS })),
    ],
    sitemap: `${origin}/sitemap.xml`,
    host: origin ?? undefined,
  };
}
