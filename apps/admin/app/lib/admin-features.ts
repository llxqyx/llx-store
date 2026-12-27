// 后台各功能独立路由：左侧菜单每一项对应一个 /<section>/<feature> 页面，
// 只渲染该功能，不再把多个功能堆在同一长页里用锚点跳转。
// section 根路径（如 /platform）为该模块的功能索引页；
// 单功能模块（客服、系统任务、企业经营、域名、个人设置）直接用根路径。
export const ADMIN_FEATURES = {
  products: ["product-list", "categories", "product-import", "coupons"],
  orders: ["order-list", "qr-payments", "payment-gateways", "qr-listener-devices"],
  fulfillment: ["fulfillment-queue", "inventory", "suppliers"],
  customers: ["registered-users", "members", "engagement"],
  marketing: ["campaigns", "interactive"],
  finance: ["settlement", "commerce-rules"],
  plugins: ["membership", "plugins", "localization"],
  settings: ["general", "brand", "catalog", "storage"],
  platform: [
    "central-queue",
    "tenants",
    "hq-analytics",
    "procurement",
    "after-sales",
    "fund-accounts",
    "crm",
    "organization",
    "brands",
    "warehouse-stock",
    "developer",
    "plugin-market",
    "finance-approvals",
    "referrals",
    "merchant-review",
    "content-ads",
    "finance-ledger",
    "warehouses",
    "open-platform",
    "messages",
  ],
  commercial: ["applications", "subscriptions", "descendants"],
} as const;

export type AdminFeatureSection = keyof typeof ADMIN_FEATURES;

export function isAdminFeature(section: string, feature: string): boolean {
  const features = (ADMIN_FEATURES as Record<string, readonly string[]>)[section];
  return Boolean(features?.includes(feature));
}

export function adminFeatureParams(section: AdminFeatureSection): Array<{ feature: string }> {
  return ADMIN_FEATURES[section].map((feature) => ({ feature }));
}
