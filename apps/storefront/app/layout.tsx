import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { Header } from "./components/header";
import { Footer } from "./components/footer";
import "./globals.css";

export const metadata: Metadata = {
  title: "林惜集团",
  description: "林惜集团官方商城",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body>
        <Header />
        <div className="mall-frame">{children}</div>
        <Footer />
      </body>
    </html>
  );
}
