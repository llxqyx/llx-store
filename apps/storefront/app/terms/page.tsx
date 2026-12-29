// QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
import type { Metadata } from "next";
import { LegalPage } from "../components/legal-page";
import { termsText } from "../lib/legal-content";
import { hostSeoContext, siteOrigin } from "../lib/seo";

// 法律文本页 canonical 指向本域名自己的地址，不与首页重复。
export async function generateMetadata(): Promise<Metadata> {
  const context = await hostSeoContext();
  const origin = await siteOrigin(context);
  const shopName = context?.shopName?.trim() || "商城";
  return {
    title: "服务条款",
    description: `${shopName}服务条款：使用本店服务前请阅读本条款，包括下单、支付、交付与售后规则。`,
    alternates: origin ? { canonical: `${origin}/terms` } : undefined,
    openGraph: {
      type: "article",
      siteName: shopName,
      locale: "zh_CN",
      title: `服务条款 - ${shopName}`,
      description: `${shopName}服务条款：使用本店服务前请阅读本条款，包括下单、支付、交付与售后规则。`,
      url: origin ? `${origin}/terms` : undefined,
    },
  };
}

export default function TermsPage() {
  return <LegalPage title="服务条款" text={termsText} />;
}
