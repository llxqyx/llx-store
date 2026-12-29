// QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
import type { Metadata } from "next";
import type { ReactNode } from "react";

// 账户与交易页面不参与收录，避免登录/订单等页面进入搜索结果。
export const metadata: Metadata = {
  title: "重置密码",
  robots: { index: false, follow: false },
  alternates: { canonical: null },
};

export default function Layout({ children }: { children: ReactNode }) {
  return children;
}
