// QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { AdminScrollRestoration } from "./components/scroll-restoration";
import "./globals.css";

export const metadata: Metadata = {
  title: "商城管理后台",
  description: "商城管理后台",
  icons: {
    icon: "/favicon.ico?v=20261228c",
    apple: "/icon-192.png?v=20261228c",
  },
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body>
        <AdminScrollRestoration />
        {children}
      </body>
    </html>
  );
}
