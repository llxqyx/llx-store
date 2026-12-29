// 后台路由清单（菜单精简后）：只保留合并后的页面，重复功能已并入同一页，
// 旧子路由不再单独存在：
// - 商品管理含批量导入与商品库选品；支付管理含网关与监听设备；
// - 营销活动含拼团/砍价/抽奖；结算含运费税费发票；
// - 系统设置含品牌域名、文件存储、语言币种；
// - 采购与供应商含供应商列表；客服工单与售后为唯一售后入口；
// - 财务流水与审批含资金账户与审批导出；仓库库存含仓库管理；
// - 开放平台含开发者应用；插件含安装与配置；
// - 商业中心根页含开通申请、套餐订阅与下级统计；
// - 经营数据（/analytics）含企业经营与总部分析。
export const ADMIN_FEATURES = {
  products: ["product-list", "categories", "coupons"],
  orders: ["order-list", "qr-payments"],
  fulfillment: ["fulfillment-queue", "inventory"],
  customers: ["registered-users", "members", "engagement"],
  marketing: ["campaigns"],
  finance: ["settlement"],
  plugins: ["membership"],
  settings: ["general"],
  platform: [
    "central-queue",
    "tenants",
    "procurement",
    "crm",
    "brands",
    "warehouse-stock",
    "plugin-market",
    "referrals",
    "merchant-review",
    "content-ads",
    "marquee",
    "finance-ledger",
    "open-platform",
    "messages",
  ],
  commercial: [],
  // 易支付分区：根路径 /epay 为概览统计，其余功能各自独立路由。
  epay: ["merchants", "channels", "orders", "settlements", "callbacks", "docs"],
} as const;

export type AdminFeatureSection = keyof typeof ADMIN_FEATURES;

export function isAdminFeature(section: string, feature: string): boolean {
  const features = (ADMIN_FEATURES as Record<string, readonly string[]>)[section];
  return Boolean(features?.includes(feature));
}

export function adminFeatureParams(section: AdminFeatureSection): Array<{ feature: string }> {
  return ADMIN_FEATURES[section].map((feature) => ({ feature }));
}
