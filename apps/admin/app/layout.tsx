import type { Metadata } from "next";
import type { ReactNode } from "react";
import { AdminScrollRestoration } from "./components/scroll-restoration";
import "./globals.css";

export const metadata: Metadata = {
  title: "示例商城管理后台",
  description: "示例商城管理后台",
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
