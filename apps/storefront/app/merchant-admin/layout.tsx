import type { Metadata } from "next";
import type { ReactNode } from "react";
import { MerchantShell } from "./merchant-shell";
import "./merchant.css";

export const metadata: Metadata = {
  title: "商家后台",
  description: "商家后台：概览、商品、订单、结算、提现与设置",
  robots: { index: false, follow: false },
  alternates: { canonical: null },
};

export default function MerchantAdminLayout({ children }: { children: ReactNode }) {
  return <MerchantShell>{children}</MerchantShell>;
}
