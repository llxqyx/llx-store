// QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
import type { Metadata } from "next";
import { LegalPage } from "../components/legal-page";
import { agreementText } from "../lib/legal-content";
import { hostSeoContext, siteOrigin } from "../lib/seo";

// 法律文本页 canonical 指向本域名自己的地址，不与首页重复。
export async function generateMetadata(): Promise<Metadata> {
  const context = await hostSeoContext();
  const origin = await siteOrigin(context);
  const shopName = context?.shopName?.trim() || "商城";
  return {
    title: "用户协议",
    description: `${shopName}用户协议：注册与使用本店账户的协议内容，包括账户安全与使用规范。`,
    alternates: origin ? { canonical: `${origin}/agreement` } : undefined,
    openGraph: {
      type: "article",
      siteName: shopName,
      locale: "zh_CN",
      title: `用户协议 - ${shopName}`,
      description: `${shopName}用户协议：注册与使用本店账户的协议内容，包括账户安全与使用规范。`,
      url: origin ? `${origin}/agreement` : undefined,
    },
  };
}

export default function AgreementPage() {
  return <LegalPage title="用户协议" text={agreementText} />;
}
