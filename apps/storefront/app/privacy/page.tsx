// QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
import type { Metadata } from "next";
import { LegalPage } from "../components/legal-page";
import { privacyText } from "../lib/legal-content";
import { hostSeoContext, siteOrigin } from "../lib/seo";

// 法律文本页 canonical 指向本域名自己的地址，不与首页重复。
export async function generateMetadata(): Promise<Metadata> {
  const context = await hostSeoContext();
  const origin = await siteOrigin(context);
  const shopName = context?.shopName?.trim() || "商城";
  return {
    title: "隐私政策",
    description: `${shopName}隐私政策：本店如何收集、使用与保护您的个人信息，以及您享有的相关权利。`,
    alternates: origin ? { canonical: `${origin}/privacy` } : undefined,
    openGraph: {
      type: "article",
      siteName: shopName,
      locale: "zh_CN",
      title: `隐私政策 - ${shopName}`,
      description: `${shopName}隐私政策：本店如何收集、使用与保护您的个人信息，以及您享有的相关权利。`,
      url: origin ? `${origin}/privacy` : undefined,
    },
  };
}

export default function PrivacyPage() {
  return <LegalPage title="隐私政策" text={privacyText} />;
}
