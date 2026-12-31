"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { CommercialCenter } from "./commercial-center";
import { DomainCenter } from "./domain-center";
import { EnterpriseCenter } from "./enterprise-center";
import { EpayCenter } from "./epay-center";
import { MerchantCenter } from "./merchant-center";
import { LlxPayPanel } from "./llx-pay-panel";
import { PlatformUsers } from "./platform-users";
import { PlatformOps } from "./platform-ops";
import { ProfileSettings, type AdminProfile } from "./profile-settings";
import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AdminDialog, StatusBadge } from "./ui";
import { formatDateTime, formatMoney, statusLabel } from "../lib/format";
import {
  LOCALE_OPTIONS,
  normalizeLocale,
  normalizeTimeZone,
  readStoredPreferences,
  storePreferences,
  t,
  type SupportedLocale,
} from "../lib/i18n";

const configuredApiUrl = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000").replace(/\/$/, "");
// 后台与 API 同域部署时用相对路径（同源，无 CORS 预检）；构建期误填
// localhost 而页面在正式域名时同样回落同源，避免保存时 Failed to fetch。
function apiBase(): string {
  if (typeof window === "undefined") return configuredApiUrl;
  try {
    const configured = new URL(configuredApiUrl, window.location.origin);
    if (configured.origin === window.location.origin) return "";
    if ((configured.hostname === "localhost" || configured.hostname === "127.0.0.1")
      && window.location.hostname !== "localhost" && window.location.hostname !== "127.0.0.1") return "";
  } catch { return ""; }
  return configuredApiUrl;
}
const tenantSlug = process.env.NEXT_PUBLIC_TENANT_SLUG ?? "demo";

// 插件市场目录代码 → 已安装插件配置表单代码。两者历史命名不一致
// （mail-smtp→smtp、login-google→google 等），直接用目录代码拼锚点
// 会找不到表单；点「在本页配置」必须先按此映射定位。
const PLUGIN_CONFIG_CODES: Record<string, string> = {
  "mail-smtp": "smtp",
  "login-google": "google",
  "login-qq": "qq",
  "login-llx-id": "llx-id",
};
function pluginConfigCode(catalogCode: string): string {
  return PLUGIN_CONFIG_CODES[catalogCode] ?? catalogCode;
}

const wallpaperPresets = [
  { name: "无背景（极简）", url: "" },
  { name: "浅蓝纯色", url: "linear-gradient(135deg,#e8f0fe,#ffffff)" },
  { name: "浅绿纯色", url: "linear-gradient(135deg,#e6f4ea,#ffffff)" },
  { name: "暖灰纯色", url: "linear-gradient(135deg,#f1f3f4,#ffffff)" },
  { name: "浅紫纯色", url: "linear-gradient(135deg,#f3e8fd,#ffffff)" },
];

interface AdminMe {
  user: {
    email: string;
    displayName: string | null;
    avatarUrl: string | null;
    locale?: string;
    timezone?: string;
  };
  // 总部管理员无店铺上下文时为 null（个人设置/平台管理可用）。
  tenant: { slug: string; name: string; mode: string; status: string } | null;
  // 切换目标为待开通/已停用店铺时服务端返回的只读提示（无经营权限）。
  unavailableStore?: {
    slug: string; name: string; mode: string; status: string; memberRole: string | null;
    access: { switchable: boolean; mode: string; reasonCode: string; message: string; headquartersManageable: boolean };
  } | null;
  tenantMember: { role: string; permissions: string[] } | null;
  platformAdmin: { role: string; permissions: string[] } | null;
  // 主/分店后台分离：platform=总部后台，branch=分站后台（菜单按套餐）。
  consoleType?: "platform" | "branch";
  subscription?: {
    planCode: string; planName: string; status: string;
    currentPeriodEnd: string; features: Record<string, number | boolean>;
  } | null;
  security?: { passkeyCount: number; adminMfaRequired: boolean; adminMfaSatisfied: boolean };
}

interface Member {
  id: string;
  email: string;
  role: string;
  status: string;
}

interface Product {
  id: string;
  sku: string;
  slug: string;
  name: string;
  description: string | null;
  categoryId: string | null;
  kind: string;
  fulfillmentMode: string;
  status: string;
  images?: Array<{ id: string; url: string; altText: string | null; isPrimary: boolean }>;
  priceMinor: number;
  currency: string;
  stock: number;
  reservedStock: number;
  sortOrder?: number;
}

interface Category {
  id: string;
  slug: string;
  name: string;
  active: boolean;
}

interface Coupon {
  id: string;
  code: string;
  name: string;
  type: string;
  value: number;
  active: boolean;
  usedCount: number;
}

// 订单项快照：当前 GET /v1/admin/orders 只返回 productName/variantName/quantity，
// 金额与商家归属字段为可选，后端补齐后前端自动展示（见核验弹窗缺字段提示）。
interface AdminOrderItem {
  productName: string;
  variantName: string | null;
  quantity: number;
  unitPriceMinor?: number;
  lineTotalMinor?: number;
  merchantId?: string | null;
  merchantName?: string | null;
  commissionRateBps?: number | null;
  merchant?: { id?: string; name?: string | null; commissionRateBps?: number | null } | null;
}

interface AdminOrder {
  id: string;
  orderNo: string;
  email: string;
  status: string;
  totalMinor: number;
  currency: string;
  // 以下金额拆分当前订单接口未返回，后端补齐后自动展示。
  subtotalMinor?: number;
  shippingMinor?: number;
  discountMinor?: number;
  taxMinor?: number;
  couponCode?: string | null;
  createdAt?: string;
  expiresAt?: string | null;
  paidAt?: string | null;
  items?: AdminOrderItem[];
  payments: Array<{
    id: string; provider: string; status: string; amountMinor: number; refundedMinor: number;
    qrState?: string | null; providerConfigId?: string | null;
  }>;
}

// 码支付记录（GET /v1/admin/qr-payments）：order 当前只含
// orderNo/email/status/totalMinor/currency，金额拆分与商家字段为可选预留。
interface QrPayment {
  id: string;
  orderId?: string;
  providerConfigId?: string | null;
  status: string;
  qrState: string;
  categoryLabel: string;
  amountMinor: number;
  currency: string;
  qrReference: string | null;
  providerTradeId: string | null;
  hasLegacyProofUrl: boolean;
  hasProof: boolean;
  duplicateCallbackCount: number;
  allowedActions: string[];
  qrSubmittedAt?: string | null;
  createdAt?: string;
  latestCallback: { outcome: string; providerTradeId: string | null; receivedAt: string } | null;
  qrProofAsset: { id: string; status: string } | null;
  providerConfig?: {
    id: string; code: string; name: string; type: string;
    config?: Record<string, unknown> | null;
  } | null;
  order: {
    id?: string; orderNo: string; email: string; status: string;
    totalMinor?: number; currency?: string;
    subtotalMinor?: number; shippingMinor?: number; discountMinor?: number; taxMinor?: number;
    items?: AdminOrderItem[];
  };
}

// 已提交凭证、等待总部核验的码支付状态（与后端 review 允许状态一致）。
const QR_PENDING_STATES = ["USER_SUBMITTED", "VERIFYING", "REVIEW_REQUIRED"];
function isQrPendingVerify(state: string | null | undefined): boolean {
  return Boolean(state && QR_PENDING_STATES.includes(state));
}
function qrPendingLabel(state: string): string {
  if (state === "USER_SUBMITTED") return "待核验";
  if (state === "VERIFYING") return "核验中";
  if (state === "REVIEW_REQUIRED") return "待人工复核";
  return statusLabel(state);
}

interface PaymentProvider {
  id: string;
  code: string;
  name: string;
  type: string;
  enabled: boolean;
  merchantId: string | null;
  hasSecret: boolean;
  config?: Record<string, unknown> | null;
  integration?: {
    mode: string;
    realIntegration: string;
    simulated: boolean;
    blockedReason?: string;
    environment?: string;
    product?: string;
    configComplete?: boolean;
    missingConfig?: string[];
  };
}

interface FulfillmentTask {
  id: string;
  mode: string;
  status: string;
  attempts: number;
  lastError: string | null;
  order: { orderNo: string; email: string; status: string };
  orderItem: { productName: string; variantName: string | null; quantity: number; productKind: string };
}

interface Shipment {
  id: string;
  carrier: string | null;
  trackingNumber: string | null;
  status: string;
  order: { orderNo: string; email: string };
}

interface Supplier {
  id: string;
  code: string;
  name: string;
  type: string;
  enabled: boolean;
  hasSecret: boolean;
  products: Array<{ id: string; supplierSku: string; name: string; costMinor: number; stock: number | null; localProductId: string | null }>;
}

interface MembershipPlan {
  id: string;
  code: string;
  name: string;
  durationDays: number;
  level: number;
  active: boolean;
  product: { sku: string; name: string } | null;
}

interface Plugin {
  id: string;
  code: string;
  name: string;
  type: string;
  enabled: boolean;
  hasSecret: boolean;
  config: Record<string, unknown> | null;
}

interface BrandInfo {
  tenant: { id: string; name: string; slug: string; mode: string };
  brand: { brandName: string; logoUrl?: string | null; footerTitle?: string | null; footerText?: string | null; footerNotice?: string | null; primaryColor: string; accentColor: string; backgroundColor: string; theme: string; template: string; backgroundImageUrl: string | null; backgroundOverlay: number; customCss: string | null } | null;
  domains: Array<{ id: string; hostname: string; verified: boolean; verificationToken: string | null }>;
}

interface CatalogItem {
  id: string;
  sku: string;
  name: string;
  wholesaleMinor: number;
  suggestedMinor: number;
  stock: number | null;
  selected: boolean;
}

interface Settlement {
  summary: { availableMinor: number; frozenMinor: number; totalCommissionMinor: number };
  entries: Array<{ id: string; type: string; status: string; amountMinor: number; description: string | null }>;
  withdrawals: Array<{ id: string; amountMinor: number; status: string; method: string }>;
}

interface CommerceInfo {
  settings: {
    shippingEnabled: boolean;
    defaultShippingMinor: number;
    freeShippingThresholdMinor: number | null;
    shippingPerKgMinor: number;
    remoteProvinces: string[] | null;
    remoteSurchargeMinor: number;
    taxEnabled: boolean;
    taxRateBps: number;
    pricesIncludeTax: boolean;
    taxOnShipping: boolean;
    invoiceEnabled: boolean;
  } | null;
  shippingRules: Array<{ id: string; name: string; province: string | null; baseMinor: number; freeThresholdMinor: number | null; perKgMinor: number; active: boolean }>;
  invoices: Array<{ id: string; type: string; title: string; taxId: string | null; amountMinor: number; currency: string; status: string; invoiceNo: string | null; order: { orderNo: string; status: string } }>;
}

interface SupportInfo {
  tickets: Array<{ id: string; subject: string; category: string; priority: string; status: string; user: { email: string }; order: { orderNo: string } | null; messages: Array<{ id: string; senderType: string; body: string; internalNote: boolean }> }>;
  afterSales: Array<{ id: string; type: string; status: string; reason: string; requestedAmountMinor: number | null; user: { email: string }; order: { orderNo: string; totalMinor: number } }>;
}

interface EngagementInfo {
  reviews: Array<{ id: string; rating: number; title: string | null; body: string; status: string; user: { email: string }; product: { name: string } }>;
  pointAccounts: Array<{ id: string; balance: number; totalEarned: number; totalUsed: number; user: { email: string } }>;
}

interface LocalizationInfo {
  settings: { defaultLocale: string; enabledLocales: string[] | null; baseCurrency: string; enabledCurrencies: string[] | null } | null;
  rates: Array<{ id: string; baseCurrency: string; quoteCurrency: string; rateMicro: number; source: string }>;
  translations: Array<{ id: string; locale: string; name: string; product: { name: string; slug: string } }>;
  products: Array<{ id: string; name: string; slug: string }>;
}

interface AnalyticsInfo {
  days: number;
  timeZone?: string;
  summary: { today?: { date: string; orders: number; paidOrders: number; revenueMinor: number; newCustomers: number }; orders: number; paidOrders: number; revenueMinor: number; refundMinor: number; netRevenueMinor: number; averageOrderMinor: number; newCustomers: number; conversionRate: number; averageRating: number; reviewCount: number };
  branchCount?: number;
  branchScope?: "platform" | "subtree" | "self";
  branchTruncated?: boolean;
  branchRanking?: Array<{ tenantId: string; name: string; slug: string; status: string; isCurrent: boolean; orders: number; paidOrders: number; revenueMinor: number }>;
  recentActivity?: Array<{ type: string; id: string; orderNo: string; email: string; status: string; totalMinor: number; currency: string; createdAt: string }>;
  trend: Array<{ date: string; orders: number; revenueMinor: number }>;
  orderStatuses: Array<{ status: string; count: number }>;
  topProducts: Array<{ name: string; quantity: number; revenueMinor: number }>;
  lowStock: Array<{ id: string; name: string; sku: string; availableStock: number }>;
  supportTickets: Array<{ status: string; count: number }>;
}

interface CampaignInfo {
  campaigns: Array<{ id: string; name: string; type: string; active: boolean; soldCount: number; stockLimit: number | null; startsAt: string; endsAt: string; product: { name: string } | null }>;
  products: Array<{ id: string; name: string; priceMinor: number }>;
}

interface InteractiveInfo {
  groups: Array<{ id: string; status: string; joinedCount: number; requiredCount: number; product: { name: string } }>;
  bargains: Array<{ id: string; status: string; currentMinor: number; product: { name: string }; helps: unknown[] }>;
  lotteries: Array<{ id: string; name: string; active: boolean; pointsCost: number; prizes: Array<{ name: string; wonCount: number }>; draws: unknown[] }>;
}

interface StorageAsset {
  id: string;
  kind: string;
  visibility: string;
  status: string;
  originalName: string;
  contentType: string;
  sizeBytes: number;
  publicUrl: string | null;
}

interface JobsInfo {
  outbox: Array<{ id: string; eventType: string; status: string; attempts: number; lastError: string | null }>;
  deadLetters: Array<{ id: string; queueName: string; jobName: string; status: string; error: string; attempts: number }>;
  alerts: Array<{ id: string; severity: string; status: string; source: string; title: string; message: string }>;
  notifications: Array<{ id: string; channel: string; recipient: string; subject: string | null; status: string; attempts: number; error: string | null }>;
  refundClawbacks: Array<{ id: string; fullyRefunded: boolean; refundRatioBps: number; revokedCardKeys: number; revokedDeliveries: number; revokedMemberships: number; shortenedMembershipDays: number; reversedCommissionMinor: number }>;
}

interface Tenant {
  id: string;
  slug: string;
  name: string;
  mode: string;
  status: string;
  /** MAIN=主站 BRANCH=真分站 MERCHANT=商家独立店铺（不是分站）。 */
  kind?: "MAIN" | "BRANCH" | "MERCHANT";
  access?: { switchable: boolean; mode: string; reasonCode: string; message: string; headquartersManageable: boolean } | null;
}

function adminTenantSlug(): string {
  const fromQuery = new URLSearchParams(window.location.search).get("tenant");
  if (fromQuery && /^[a-z0-9][a-z0-9-]{1,62}$/.test(fromQuery)) {
    try { localStorage.setItem("llx-admin-tenant", fromQuery); } catch { /* 忽略 */ }
    return fromQuery;
  }
  return localStorage.getItem("llx-admin-tenant") ?? tenantSlug;
}

/** 直传文件：同源相对化 + 网络失败自动重试一次，错误信息明确可读。 */
async function putUploadFile(uploadUrl: string, file: File): Promise<void> {
  let target = uploadUrl;
  try {
    const parsed = new URL(uploadUrl, window.location.origin);
    if (parsed.pathname.startsWith("/v1/storage/mock-upload/")) {
      target = `${parsed.pathname}${parsed.search}`;
    }
  } catch { /* 保持原地址 */ }
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120000);
    try {
      const upload = await fetch(target, {
        method: "PUT",
        headers: { "content-type": file.type || "application/octet-stream" },
        body: file,
        credentials: "include",
        signal: controller.signal,
      });
      if (!upload.ok) throw new Error(`文件上传失败（${upload.status}），请重试`);
      return;
    } catch (error) {
      lastError = error;
      if (error instanceof Error && error.message.startsWith("文件上传失败（")) throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
  throw new Error(
    lastError instanceof DOMException && lastError.name === "AbortError"
      ? "文件上传超时，请检查网络后重试"
      : "文件上传网络失败，请检查网络后重试（商品尚未保存，可直接再次点击保存）",
  );
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  let response: Response;
  try {
    response = await fetch(`${apiBase()}${path}`, {
    ...init,
    signal: init.signal ?? controller.signal,
    credentials: "include",
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      "x-tenant-slug": typeof window === "undefined" ? tenantSlug : adminTenantSlug(),
      "x-llx-csrf": "1",
      ...(init.headers ?? {}),
    },
    });
  } catch (fetchError) {
    if (fetchError instanceof DOMException && fetchError.name === "AbortError") {
      throw new Error("请求超时，请检查网络后刷新重试");
    }
    throw new Error("网络请求失败，请检查网络后重试（若刚保存成功，刷新页面确认即可）");
  } finally {
    clearTimeout(timeout);
  }
  const data = (await response.json().catch(() => ({}))) as T & {
    error?: { message?: string };
  };
  if (!response.ok) {
    throw new Error(data.error?.message ?? `请求失败（${response.status}）`);
  }
  return data;
}

export type AdminSection =
  | "overview" | "products" | "orders" | "fulfillment" | "customers"
  | "marketing" | "support" | "finance" | "plugins" | "settings"
  | "system" | "platform" | "enterprise" | "domains" | "commercial" | "profile" | "epay";

// 左侧分组菜单：按总部管理视角分组，每一项对应一个独立路由页面
// （如 /platform/merchant-review），只显示该功能，不再堆在同一长页里用锚点跳转。
// 模块根路径（如 /platform、/settings）是该模块的功能索引页；同一功能的多个菜单入口
// （如店铺与品牌设置/店铺域名设置）共用同一路由。分组可折叠，折叠状态与侧栏收起状态保存在本机浏览器。
interface AdminNavItem { id: string; label: string; href: string; icon: string; note?: string }
interface AdminNavGroup { id: string; label: string; icon: string; items: AdminNavItem[] }
const adminNavGroups: AdminNavGroup[] = [
  // 菜单精简原则：只留有用且功能完整的入口；重复功能合并到同一页
  // （支付=码支付+网关+监听设备，财务=流水+资金账户+审批，
  // 仓库=库存调拨+仓库管理，开放平台=密钥+Webhook+开发者应用，
  // 系统设置=品牌域名+存储+语言币种，营销活动含拼团砍价抽奖，
  // 商品管理含批量导入与商品库选品，采购含供应商，客服含售后，
  // 经营数据含企业经营与总部分析，商业中心含申请/订阅/下级统计）。
  // 商家与分站严格分离：分站 = 独立租户 + 域名 + 套餐 + 独立后台；
  // 商家 = 平台店铺内入驻经营，分配商家域名，无套餐订阅；分站为独立租户加套餐。
  { id: "workbench", label: "工作台", icon: "home", items: [
    { id: "overview", label: "首页概览", href: "/", icon: "home" },
    { id: "analytics", label: "经营数据", href: "/analytics", icon: "chart", note: "报表 · 企业经营 · 导出" },
  ]},
  { id: "branches", label: "分站与商家", icon: "store", items: [
    { id: "tenants", label: "分站管理", href: "/platform/tenants", icon: "store", note: "独立租户 · 独立后台" },
    { id: "commercial", label: "套餐订阅与开通申请", href: "/commercial", icon: "briefcase", note: "套餐 · 申请 · 下级统计" },
    { id: "domains", label: "分站域名管理", href: "/domains", icon: "globe" },
    { id: "merchant-review", label: "商家管理", href: "/platform/merchant-review", icon: "shield", note: "入驻审核 · 佣金 · 结算提现" },
  ]},
  { id: "products", label: "商品", icon: "box", items: [
    { id: "products", label: "商品管理", href: "/products/product-list", icon: "box", note: "含批量导入 · 商品库选品" },
    { id: "categories", label: "商品分类", href: "/products/categories", icon: "layers" },
    { id: "brands", label: "品牌管理", href: "/platform/brands", icon: "store" },
  ]},
  { id: "orders", label: "订单", icon: "receipt", items: [
    { id: "orders", label: "订单管理", href: "/orders/order-list", icon: "receipt" },
    { id: "fulfillment", label: "履约发货", href: "/fulfillment/fulfillment-queue", icon: "truck" },
    { id: "central-queue", label: "总部履约队列", href: "/platform/central-queue", icon: "truck" },
    { id: "support", label: "客服工单与售后", href: "/support", icon: "message" },
  ]},
  { id: "inventory", label: "库存", icon: "layers", items: [
    { id: "inventory", label: "卡密库存", href: "/fulfillment/inventory", icon: "layers" },
    { id: "warehouse-stock", label: "仓库库存与调拨", href: "/platform/warehouse-stock", icon: "box", note: "含仓库管理" },
    { id: "procurement", label: "采购与供应商", href: "/platform/procurement", icon: "box" },
  ]},
  { id: "finance", label: "财务", icon: "wallet", items: [
    { id: "qr-payments", label: "支付管理", href: "/orders/qr-payments", icon: "wallet", note: "码支付 · LLX Pay · 网关 · 监听设备" },
    { id: "finance", label: "结算与交易规则", href: "/finance/settlement", icon: "wallet", note: "分销结算 · 运费税费发票" },
    { id: "finance-ledger", label: "财务流水与审批", href: "/platform/finance-ledger", icon: "receipt", note: "流水 · 资金账户 · 审批导出" },
  ]},
  // 易支付（聚合支付）独立分区：平台对外收款的商户、通道、订单与结算，
  // 与店铺财务、平台内商家结算分开管理，仅总部后台可见。
  { id: "epay", label: "易支付", icon: "wallet", items: [
    { id: "epay-overview", label: "易支付概览", href: "/epay", icon: "chart" },
    { id: "epay-merchants", label: "商户管理", href: "/epay/merchants", icon: "briefcase", note: "pid / key · 费率 · 冻结" },
    { id: "epay-channels", label: "通道管理", href: "/epay/channels", icon: "plug", note: "支付宝 / 微信 / QQ / 银行卡" },
    { id: "epay-orders", label: "支付订单", href: "/epay/orders", icon: "receipt" },
    { id: "epay-settlements", label: "结算管理", href: "/epay/settlements", icon: "money", note: "审核 · 打款" },
    { id: "epay-callbacks", label: "回调日志", href: "/epay/callbacks", icon: "bell" },
    { id: "epay-docs", label: "接口文档", href: "/epay/docs", icon: "message", note: "submit / mapi · 签名" },
  ]},
  { id: "users", label: "用户", icon: "users", items: [
    { id: "registered-users", label: "已注册用户", href: "/customers/registered-users", icon: "users", note: "搜索 · 角色 · 冻结恢复" },
    { id: "customers", label: "店铺成员与权限", href: "/customers/members", icon: "users" },
    { id: "crm", label: "客户关系管理", href: "/platform/crm", icon: "users" },
    { id: "engagement", label: "评价与积分", href: "/customers/engagement", icon: "message" },
  ]},
  { id: "marketing", label: "营销", icon: "megaphone", items: [
    { id: "marketing", label: "营销活动", href: "/marketing/campaigns", icon: "megaphone", note: "秒杀 · 拼团 · 砍价 · 抽奖" },
    { id: "coupons", label: "优惠券", href: "/products/coupons", icon: "receipt" },
    { id: "referrals", label: "推广员", href: "/platform/referrals", icon: "users" },
    { id: "membership", label: "会员计划", href: "/plugins/membership", icon: "users" },
  ]},
  { id: "content", label: "内容", icon: "message", items: [
    { id: "content-ads", label: "内容与广告", href: "/platform/content-ads", icon: "megaphone" },
    { id: "marquee", label: "跑马灯提示", href: "/platform/marquee", icon: "megaphone", note: "店铺顶部滚动提示" },
    { id: "messages", label: "站内消息", href: "/platform/messages", icon: "message" },
  ]},
  { id: "system", label: "系统", icon: "gear", items: [
    { id: "settings", label: "系统设置", href: "/settings", icon: "gear", note: "品牌域名 · 存储 · 语言币种" },
    { id: "plugin-market", label: "插件", href: "/platform/plugin-market", icon: "grid", note: "安装 · 配置" },
    { id: "open-platform", label: "开放平台", href: "/platform/open-platform", icon: "plug", note: "API Key · Webhook · 开发者" },
    { id: "system", label: "系统任务与告警", href: "/system", icon: "shield" },
  ]},
];
const adminNavFlat: Array<AdminNavItem & { groupLabel: string; groupId: string }> = adminNavGroups.flatMap((group) =>
  group.items.map((item) => ({ ...item, groupLabel: group.label, groupId: group.id })),
);
// 主/分店后台菜单分离：总部后台看全部；分站后台隐藏总部专属菜单，
// 其余按套餐功能开关显示（基础版核心经营，专业版增长功能，企业版全开）。
// 菜单隐藏只是界面分离，接口权限仍以后端校验为准。
const HQ_ONLY_NAV = new Set(["registered-users", "tenants", "commercial", "central-queue", "epay-overview", "epay-merchants", "epay-channels", "epay-orders", "epay-settlements", "epay-callbacks", "epay-docs"]);
const NAV_FEATURE: Record<string, string> = {
  domains: "customDomain",
  "merchant-review": "merchants",
  "warehouse-stock": "warehouse",
  procurement: "procurement",
  "finance-ledger": "financeLedger",
  marketing: "marketing",
  coupons: "marketing",
  referrals: "marketing",
  membership: "marketing",
  crm: "crm",
  "content-ads": "contentAds",
  marquee: "contentAds",
  messages: "contentAds",
  "open-platform": "apiAccess",
  "plugin-market": "plugins",
};
function visibleNavGroups(me: AdminMe | null): AdminNavGroup[] {
  if (!me || me.consoleType !== "branch") return adminNavGroups;
  const features = me.subscription?.features ?? {};
  return adminNavGroups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => {
        if (HQ_ONLY_NAV.has(item.id)) return false;
        const feature = NAV_FEATURE[item.id];
        return !feature || features[feature] === true;
      }),
    }))
    .filter((group) => group.items.length > 0);
}
// 各 section 页首标题（总部管理视角文案，不改变功能与权限）。
const sectionHeads: Partial<Record<AdminSection, { title: string; description: string }>> = {
  products: { title: "商品管理", description: "商品、分类、批量导入与优惠券统一管理。" },
  orders: { title: "订单管理", description: "订单处理、码支付确认与支付网关配置。" },
  fulfillment: { title: "履约与库存", description: "履约队列、发货、卡密库存与供应商。" },
  customers: { title: "用户与权限", description: "店铺成员、邀请、评价与积分。" },
  marketing: { title: "营销管理", description: "营销活动、限时秒杀、拼团、砍价与抽奖。" },
  support: { title: "客服与售后", description: "客服工单与售后申请处理。" },
  finance: { title: "财务管理", description: "分销结算、运费税费与发票规则。" },
  plugins: { title: "插件与会员", description: "会员计划、插件配置与多语言多币种。" },
  settings: { title: "系统设置", description: "品牌域名、交易规则、语言币种、插件支付、文件存储与系统状态统一管理。" },
  system: { title: "系统任务与安全", description: "Outbox、死信、通知记录与任务告警。" },
  platform: { title: "平台管理（总部）", description: "分站（独立域名/套餐/后台）、平台内商家、财务、库存、内容与开放平台总部管理。" },
  profile: { title: "个人设置", description: "显示名字、头像、简介、联系方式、语言时区、通知偏好与密码。" },
};
const navIconPaths: Record<string, string> = {
  home: "M4 11l8-7 8 7v9h-6v-6H10v6H4z",
  receipt: "M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6",
  box: "M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8",
  layers: "M12 4l9 5-9 5-9-5zM3 14l9 5 9-5",
  wallet: "M4 7h16v12H4zM4 7l3-3h11v3M16 13h.01",
  store: "M5 10l1-5h12l1 5M5 10v10h14V10M9 20v-6h6v6M5 10a3 3 0 006 0 3 3 0 006 0 3 3 0 002 0",
  globe: "M12 21a9 9 0 100-18 9 9 0 000 18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18",
  truck: "M3 7h11v10H3zM14 10h4l3 3v4h-7M7 20a2 2 0 100-4 2 2 0 000 4zM17 20a2 2 0 100-4 2 2 0 000 4z",
  users: "M9 11a4 4 0 100-8 4 4 0 000 8zM2 21c0-4 3-6 7-6s7 2 7 6M17 4a4 4 0 010 7M22 21c0-3-2-5-4-6",
  megaphone: "M3 11v3l4 1 2 6h3l-2-6 9 4V5L5 10zM19 9a4 4 0 010 6",
  chart: "M4 20V10M10 20V4M16 20v-8M22 20H2",
  gear: "M12 15a3 3 0 100-6 3 3 0 000 6zM12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1",
  shield: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM9 12l2 2 4-4",
  message: "M4 5h16v11H9l-5 4z",
  plug: "M9 3v6M15 3v6M6 9h12v3a6 6 0 01-12 0zM12 18v3",
  building: "M5 21V4h10v17M15 9h4v12M3 21h18M8 8h2M8 12h2M8 16h2",
  briefcase: "M4 8h16v11H4zM9 8V5h6v3M4 13h16M10 13v2h4v-2",
  grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  search: "M11 5a6 6 0 104.2 10.2L21 21M11 5a6 6 0 016 6 6 6 0 01-6 6 6 6 0 01-6-6 6 6 0 016-6z",
  cart: "M3 4h3l2 12h11l2-8H7M10 20a1 1 0 100-2 1 1 0 000 2zM18 20a1 1 0 100-2 1 1 0 000 2z",
  money: "M12 3v18M16 6.5c-.8-1-2.2-1.5-4-1.5-2.4 0-4 1.2-4 3 0 4 8 2 8 5.5 0 1.8-1.7 3-4 3-1.9 0-3.4-.7-4.2-1.8",
  bell: "M6 16v-5a6 6 0 0112 0v5l1.5 3h-15zM10 21a2.2 2.2 0 004 0",
  chevron: "M9 6l6 6-6 6",
  menu: "M4 7h16M4 12h16M4 17h16",
  close: "M6 6l12 12M18 6L6 18",
  gift: "M4 11h16v9H4zM12 11v9M4 7h16v4H4zM12 7a3 3 0 113-3c0 2-3 3-3 3zM12 7a3 3 0 10-3-3c0 2 3 3 3 3z",
};
function NavIcon({ name }: { name: string }) {
  return (
    <svg className="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={navIconPaths[name] ?? navIconPaths.grid} />
    </svg>
  );
}

/**
 * 后台 LLX ID 登录入口：与账号/邮箱密码登录并存。仅当本店已启用
 * 并配置 LLX ID 登录插件时显示；点击整页跳转 LLX ID，回调由 API
 * 按后台角色映射校验（总部管理员/本店成员），无映射回本页拒绝。
 */
function AdminIdLogin({ label, hint }: { label: string; hint: string }) {
  const [ready, setReady] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    api<{ items: Array<{ code: string; type: string; enabled: boolean; configured: boolean }> }>(
      "/v1/auth/providers",
    )
      .then((result) => {
        if (cancelled) return;
        setReady(
          (result.items ?? []).some(
            (item) => item.code === "llx-id" && item.enabled && item.configured,
          ),
        );
      })
      .catch(() => {
        if (!cancelled) setReady(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  if (!ready) return null;
  async function start() {
    setStartError(null);
    setStarting(true);
    try {
      const result = await api<{ authorizationUrl: string }>(
        "/v1/auth/providers/llx-id/start?intent=admin",
      );
      if (!result.authorizationUrl) throw new Error("登录服务未返回授权地址，请稍后重试");
      window.location.href = result.authorizationUrl;
    } catch (startErr) {
      setStarting(false);
      setStartError(startErr instanceof Error ? startErr.message : "LLX ID 登录暂时不可用，请使用账号/邮箱登录");
    }
  }
  return (
    <div className="admin-id-login">
      {startError ? <div className="alert alert-error">{startError}</div> : null}
      <button
        className="button button-primary"
        type="button"
        disabled={starting}
        onClick={() => void start()}
        style={{ width: "100%" }}
      >
        {starting ? "正在跳转 LLX ID…" : label}
      </button>
      <p className="muted" style={{ fontSize: 13 }}>{hint}</p>
    </div>
  );
}

export function AdminConsole({ section = "overview", feature }: { section?: AdminSection; feature?: string }) {
  const pathname = usePathname();
  const router = useRouter();
  const [navQuery, setNavQuery] = useState("");
  const [locale, setLocale] = useState<SupportedLocale>("zh-CN");
  const [timezone, setTimezone] = useState("Asia/Shanghai");
  const tr = (key: string, vars?: Record<string, string | number>) => t(locale, key, vars);
  // 独立功能页只渲染对应功能；模块根路径渲染功能索引（见下方 landing），
  // 单功能模块（客服/系统任务）根路径即其功能页。
  const showFeature = (...names: string[]) =>
    feature ? names.includes(feature) : section === "support" || section === "system" || (section === "settings" && names.includes("general"));
  const isModuleIndex = !feature && ["products", "orders", "fulfillment", "customers", "marketing", "finance", "plugins", "platform"].includes(section);
  const applyPreferences = useCallback((nextLocale: unknown, nextTimezone: unknown) => {
    const stored = storePreferences({
      locale: normalizeLocale(nextLocale),
      timezone: normalizeTimeZone(nextTimezone),
    });
    setLocale(stored.locale);
    setTimezone(stored.timezone);
  }, []);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [noticeOpen, setNoticeOpen] = useState(false);
  const [noticeBusy, setNoticeBusy] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>(() => {
    const active = adminNavGroups.find((group) =>
      group.items.some((item) => item.href === pathname),
    ) ?? adminNavGroups.find((group) =>
      pathname !== "/" && group.items.some((item) => item.href.startsWith(`${pathname}/`) || pathname.startsWith(`${item.href}/`)),
    );
    return { [active?.id ?? "workbench"]: true };
  });
  const searchMatches = useMemo(() => {
    const query = navQuery.trim().toLowerCase();
    if (!query) return [];
    return adminNavFlat.filter((item) => {
      const haystack = [
        item.label,
        item.groupLabel,
        item.note ?? "",
        t(locale, `nav.${item.id}`),
        t(locale, `navGroup.${item.groupId}`),
        item.note ? t(locale, `navNote.${item.id}`) : "",
      ].join(" ").toLowerCase();
      return haystack.includes(query);
    });
  }, [navQuery, locale]);
  useEffect(() => {
    const stored = readStoredPreferences();
    setLocale(stored.locale);
    setTimezone(stored.timezone);
    document.documentElement.lang = stored.locale;
    try {
      setSidebarCollapsed(localStorage.getItem("llx-admin-sidebar-collapsed") === "1");
      const saved = localStorage.getItem("llx-admin-nav-groups");
      if (saved) setOpenGroups((current) => ({ ...current, ...(JSON.parse(saved) as Record<string, boolean>) }));
    } catch { /* 本机偏好读取失败时使用默认展开 */ }
  }, []);
  useEffect(() => {
    // 旧版锚点链接（如 /platform#tenants、/#analytics）兼容跳转到独立功能路由。
    const redirectLegacyHash = () => {
      const hash = window.location.hash.slice(1);
      if (!hash) return;
      const target = adminNavFlat.find((item) => item.href === `${pathname}/${hash}`)
        ?? (pathname === "/" ? adminNavFlat.find((item) => item.href === `/${hash}`) : undefined);
      if (target && target.href !== pathname) router.replace(target.href);
      else if (target) window.history.replaceState(null, "", window.location.pathname + window.location.search);
    };
    redirectLegacyHash();
    window.addEventListener("hashchange", redirectLegacyHash);
    return () => window.removeEventListener("hashchange", redirectLegacyHash);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const toggleSidebar = () => {
    setSidebarCollapsed((current) => {
      try { localStorage.setItem("llx-admin-sidebar-collapsed", current ? "0" : "1"); } catch { /* 忽略 */ }
      return !current;
    });
  };
  const toggleGroup = (groupId: string) => {
    setOpenGroups((current) => {
      const next = { ...current, [groupId]: !current[groupId] };
      try { localStorage.setItem("llx-admin-nav-groups", JSON.stringify(next)); } catch { /* 忽略 */ }
      return next;
    });
  };
  const [me, setMe] = useState<AdminMe | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [editingProductId, setEditingProductId] = useState<string>("");
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [coupons, setCoupons] = useState<Coupon[]>([]);
  const [orders, setOrders] = useState<AdminOrder[]>([]);
  const [paymentProviders, setPaymentProviders] = useState<PaymentProvider[]>([]);
  const [qrPayments, setQrPayments] = useState<QrPayment[]>([]);
  // 订单列表「核验」弹窗与订单详情弹窗（数据复用已加载的 orders/qrPayments）。
  const [qrReviewPaymentId, setQrReviewPaymentId] = useState<string | null>(null);
  const [qrReviewNote, setQrReviewNote] = useState("");
  const [qrReviewBusy, setQrReviewBusy] = useState(false);
  const [orderDetailId, setOrderDetailId] = useState<string | null>(null);
  const [qrCategories, setQrCategories] = useState<Array<{ key: string; label: string; count: number }>>([]);
  const [qrCategory, setQrCategory] = useState<string>("");
  const [qrSearchInput, setQrSearchInput] = useState<string>("");
  const [qrSearch, setQrSearch] = useState<string>("");
  const [qrDetail, setQrDetail] = useState<{ paymentId: string; callbacks: Array<{ id: string; eventId: string; providerTradeId: string | null; amountMinor: number | null; outcome: string; reason: string | null; receivedAt: string }>; logs: Array<{ id: string; event: string; message: string; createdAt: string }> } | null>(null);
  const [qrProofPreview, setQrProofPreview] = useState<{ url: string; orderNo: string } | null>(null);
  const [qrDevices, setQrDevices] = useState<Array<{ id: string; providerConfigId: string; name: string; status: string; keyId: string; secretVersion: number; lastSeenAt: string | null; lastCallbackAt: string | null }>>([]);
  const [qrCallbackEvents, setQrCallbackEvents] = useState<Array<{ id: string; eventId: string; providerTradeId: string | null; amountMinor: number | null; outcome: string; reason: string | null; receivedAt: string }>>([]);
  const [qrDeviceSecret, setQrDeviceSecret] = useState<string>("");
  const [pluginQuery, setPluginQuery] = useState("");
  const [openPluginCodes, setOpenPluginCodes] = useState<Record<string, boolean>>({});
  const pluginHashHandledRef = useRef("");
  const [supportQuery, setSupportQuery] = useState("");
  const [supportStatus, setSupportStatus] = useState("");
  const [pageQuery, setPageQuery] = useState("");
  const [expandedTicket, setExpandedTicket] = useState<string>("");
  const [fulfillmentTasks, setFulfillmentTasks] = useState<FulfillmentTask[]>([]);
  const [cardKeySummary, setCardKeySummary] = useState<Array<{ productId: string; productName: string; sku: string; status: string; _count: { _all: number } }>>([]);
  const [shipments, setShipments] = useState<Shipment[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [membershipPlans, setMembershipPlans] = useState<MembershipPlan[]>([]);
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [brandInfo, setBrandInfo] = useState<BrandInfo | null>(null);
  // 品牌图片直接上传：assetId undefined=不改，null=清除，string=新上传资产。
  const [brandLogoAssetId, setBrandLogoAssetId] = useState<string | null | undefined>(undefined);
  const [brandLogoPreview, setBrandLogoPreview] = useState<string | null>(null);
  const [brandBackgroundAssetId, setBrandBackgroundAssetId] = useState<string | null | undefined>(undefined);
  const [brandBackgroundPreview, setBrandBackgroundPreview] = useState<string | null>(null);
  const [backgroundPreset, setBackgroundPreset] = useState<string | null>(null);
  const [productBrandLogoAssetId, setProductBrandLogoAssetId] = useState<string | null | undefined>(undefined);
  const [productBrandLogoPreview, setProductBrandLogoPreview] = useState<string | null>(null);
  // 广告图片：undefined=不改，null=清除，string=新上传资产。
  const [adImageAssetId, setAdImageAssetId] = useState<string | null | undefined>(undefined);
  const [adImagePreview, setAdImagePreview] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState<any>(null);
  const [editingAd, setEditingAd] = useState<any>(null);
  const [registrationNotice, setRegistrationNotice] = useState<{ enabled: boolean; title: string; body: string } | null>(null);
  useEffect(() => {
    if (me?.consoleType === "branch") return;
    void api<{ enabled: boolean; title: string; body: string }>("/v1/platform/registration-notice")
      .then(setRegistrationNotice).catch(() => undefined);
  }, [me?.consoleType]);
  async function saveRegistrationNotice(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const saved = await api<{ enabled: boolean; title: string; body: string }>("/v1/platform/registration-notice", {
        method: "PUT",
        body: JSON.stringify({ enabled: form.get("enabled") === "on", title: String(form.get("title") ?? "").trim(), body: String(form.get("body") ?? "").trim() }),
      });
      setRegistrationNotice(saved);
      setMessage("注册违规提示弹窗已保存，商家入驻/分站申请提交前将弹窗确认。");
    } catch (noticeError) {
      setError(noticeError instanceof Error ? noticeError.message : "保存注册提示失败");
    }
  }
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [settlement, setSettlement] = useState<Settlement | null>(null);
  const [jobs, setJobs] = useState<JobsInfo | null>(null);
  const [storageAssets, setStorageAssets] = useState<StorageAsset[]>([]);
  const [commerce, setCommerce] = useState<CommerceInfo | null>(null);
  const [support, setSupport] = useState<SupportInfo | null>(null);
  const [engagement, setEngagement] = useState<EngagementInfo | null>(null);
  const [localization, setLocalization] = useState<LocalizationInfo | null>(null);
  const [analytics, setAnalytics] = useState<AnalyticsInfo | null>(null);
  const [analyticsError, setAnalyticsError] = useState<string | null>(null);
  const [analyticsDays, setAnalyticsDays] = useState(30);
  const [campaignInfo, setCampaignInfo] = useState<CampaignInfo | null>(null);
  const [interactiveInfo, setInteractiveInfo] = useState<InteractiveInfo | null>(null);
  const [businessCenter, setBusinessCenter] = useState<any>(null);
  const [nextCenter, setNextCenter] = useState<any>(null);
  const [operationsCenter, setOperationsCenter] = useState<any>(null);
  const [enterpriseCenter, setEnterpriseCenter] = useState<any>(null);
  const [centralQueue, setCentralQueue] = useState<Array<{ id: string; tenantId: string; centralStatus: string; centralOrderNo: string | null; quantity: number; tenant: { name: string; slug: string }; order: { orderNo: string; email: string }; listing: { catalogProduct: { name: string; sku: string } } }>>([]);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [productSubmitting, setProductSubmitting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const current = await api<AdminMe>("/v1/admin/me");
      setMe(current);
      if (current.unavailableStore) {
        // 本机标识指向待开通/已停用店铺：清除以恢复默认店铺，并明确提示，
        // 不再误报店铺不存在或卡在登录页；经营接口仍由服务端拒绝。
        try {
          if (localStorage.getItem("llx-admin-tenant") === current.unavailableStore.slug) {
            localStorage.removeItem("llx-admin-tenant");
          }
          const url = new URL(window.location.href);
          if (url.searchParams.get("tenant") === current.unavailableStore.slug) {
            url.searchParams.delete("tenant");
            window.history.replaceState(null, "", url.toString());
          }
        } catch { /* 本机存储不可用时仅展示提示 */ }
        setError(`「${current.unavailableStore.name}」${current.unavailableStore.access.message}已恢复默认店铺上下文。`);
      }
      // 账号偏好为准：覆盖本机缓存，跨设备登录后语言/时区一致。
      applyPreferences(current.user.locale, current.user.timezone);
      const permissions = current.tenantMember?.permissions ?? [];
      const platformPermissions = current.platformAdmin?.permissions ?? [];
      const tasks: Array<Promise<unknown>> = [];
      const add = (condition: boolean, task: () => Promise<unknown>) => {
        if (condition) tasks.push(task().catch(() => undefined));
      };

      add(section === "customers" && permissions.includes("members.read"), async () => {
        const result = await api<{ items: Member[] }>("/v1/admin/members");
        setMembers(result.items);
      });
      add(["overview", "products"].includes(section) && permissions.includes("products.read"), async () => {
        const [productResult, categoryResult, couponResult] = await Promise.all([
          api<{ items: Product[] }>("/v1/admin/products"),
          api<{ items: Category[] }>("/v1/admin/categories"),
          api<{ items: Coupon[] }>("/v1/admin/coupons"),
        ]);
        setProducts(productResult.items);
        setCategories(categoryResult.items);
        setCoupons(couponResult.items);
      });
      add(["overview", "orders"].includes(section) && permissions.includes("orders.read"), async () => {
        const result = await api<{ items: AdminOrder[] }>("/v1/admin/orders");
        setOrders(result.items);
      });
      add(section === "fulfillment" && permissions.includes("products.read"), async () => {
        const [productResult, summaryResult] = await Promise.all([
          api<{ items: Product[] }>("/v1/admin/products"),
          api<{ items: typeof cardKeySummary }>("/v1/admin/card-keys/summary"),
        ]);
        setProducts(productResult.items);
        setCardKeySummary(summaryResult.items);
      });
      add((section === "fulfillment" || (section === "platform" && feature === "procurement")) && permissions.includes("orders.read"), async () => {
        const [taskResult, shipmentResult, supplierResult] = await Promise.all([
          api<{ items: FulfillmentTask[] }>("/v1/admin/fulfillment-tasks"),
          api<{ items: Shipment[] }>("/v1/admin/shipments"),
          api<{ items: Supplier[] }>("/v1/admin/suppliers"),
        ]);
        setFulfillmentTasks(taskResult.items);
        setShipments(shipmentResult.items);
        setSuppliers(supplierResult.items);
      });
      add(["products", "plugins"].includes(section) && permissions.includes("products.read"), async () => {
        const result = await api<{ items: MembershipPlan[] }>("/v1/admin/membership-plans");
        setMembershipPlans(result.items);
      });
      add(["plugins", "platform"].includes(section) && permissions.includes("settings.manage"), async () => {
        const result = await api<{ items: Plugin[] }>("/v1/admin/plugins");
        setPlugins(result.items);
      });
      add(section === "settings" && permissions.includes("settings.manage"), async () => {
        setBrandInfo(await api<BrandInfo>("/v1/admin/brand"));
      });
      add(["settings", "finance"].includes(section) && permissions.includes("settings.manage"), async () => {
        setCommerce(await api<CommerceInfo>("/v1/admin/commerce-settings"));
      });
      add(["support", "settings"].includes(section) && (permissions.includes("orders.read") || permissions.includes("settings.manage")), async () => {
        setSupport(await api<SupportInfo>("/v1/admin/support"));
      });
      add(["marketing", "customers"].includes(section) && permissions.includes("settings.manage"), async () => {
        setEngagement(await api<EngagementInfo>("/v1/admin/engagement"));
      });
      add(["settings", "plugins"].includes(section) && permissions.includes("settings.manage"), async () => {
        setLocalization(await api<LocalizationInfo>("/v1/admin/localization"));
      });
      if (section === "overview" && (permissions.includes("finance.read") || permissions.includes("settings.manage"))) {
        tasks.push((async () => {
          try {
            setAnalytics(await api<AnalyticsInfo>(`/v1/admin/analytics?days=${analyticsDays}`));
            setAnalyticsError(null);
          } catch (analyticsLoadError) {
            setAnalytics(null);
            setAnalyticsError(analyticsLoadError instanceof Error ? analyticsLoadError.message : "数据工作台加载失败");
          }
        })());
      }
      add(section === "marketing" && permissions.includes("settings.manage"), async () => {
        setCampaignInfo(await api<CampaignInfo>("/v1/admin/campaigns"));
      });
      add(section === "marketing" && permissions.includes("settings.manage"), async () => {
        setInteractiveInfo(await api<InteractiveInfo>("/v1/admin/interactive"));
      });
      add(permissions.includes("settings.manage"), async () => {
        setJobs(await api<JobsInfo>("/v1/admin/jobs"));
      });
      add(["products", "settings"].includes(section) && permissions.includes("products.read"), async () => {
        const result = await api<{ items: StorageAsset[] }>("/v1/admin/storage/assets");
        setStorageAssets(result.items);
      });
      add(["products", "settings"].includes(section) && permissions.includes("products.read"), async () => {
        const result = await api<{ items: CatalogItem[] }>("/v1/catalog/central");
        setCatalog(result.items);
      });
      add(section === "finance" && permissions.includes("finance.read"), async () => {
        setSettlement(await api<Settlement>("/v1/reseller/settlement"));
      });
      add(["orders", "finance"].includes(section) && permissions.includes("finance.read"), async () => {
        const [providerResult, qrResult, deviceResult, callbackResult] = await Promise.all([
          api<{ items: PaymentProvider[] }>("/v1/admin/payment-providers"),
          api<{ items: typeof qrPayments; categories: typeof qrCategories }>(
            `/v1/admin/qr-payments?limit=100${qrCategory ? `&category=${qrCategory}` : ""}${qrSearch ? `&q=${encodeURIComponent(qrSearch)}` : ""}`,
          ).catch(() => ({ items: [], categories: [] })),
          api<{ items: typeof qrDevices }>("/v1/admin/qr-listener-devices").catch(() => ({ items: [] })),
          api<{ items: typeof qrCallbackEvents }>(
            qrCategory === "DUPLICATE_CALLBACK" ? "/v1/admin/qr-callback-events?outcome=DUPLICATE&limit=100" : "/v1/admin/qr-callback-events?limit=100",
          ).catch(() => ({ items: [] })),
        ]);
        setPaymentProviders(providerResult.items);
        setQrPayments(qrResult.items);
        setQrCategories(qrResult.categories ?? []);
        setQrDevices(deviceResult.items);
        setQrCallbackEvents(callbackResult.items);
      });
      add(true, async () => {
        if (platformPermissions.includes("platform.tenants.read")) {
          // 平台店铺管理必须能看到待开通/已停用店铺才能审核处理；
          // 是否可切换由服务端 access 判定，顶栏下拉禁用不可切换项。
          const result = await api<{ items: Tenant[] }>("/v1/platform/tenants");
          setTenants(result.items);
        } else {
          const result = await api<{ items: Tenant[] }>("/v1/store-applications/mine");
          const mine = result.items;
          setTenants(
            !current.tenant || mine.some((tenant) => tenant.slug === current.tenant?.slug)
              ? mine
              : [{ id: current.tenant.slug, slug: current.tenant.slug, name: current.tenant.name, mode: current.tenant.mode, status: current.tenant.status } as Tenant, ...mine],
          );
        }
      });
      add(section === "platform" && feature !== "merchant-review" && permissions.includes("settings.manage"), async () => {
        setBusinessCenter(await api("/v1/admin/business-center"));
        setNextCenter(await api("/v1/admin/next-center"));
        setOperationsCenter(await api("/v1/admin/operations-center"));
      });
      add((section === "enterprise" || (section === "overview" && feature === "analytics")) && permissions.includes("settings.manage"), async () => {
        const month = new Date().toISOString().slice(0, 7);
        const [enterprise, replenishment, suppliers, lifecycle, bi, reconciliation, monthly] = await Promise.all([
          api("/v1/admin/enterprise-center"), api("/v1/admin/enterprise-center/replenishment"),
          api("/v1/admin/enterprise-center/suppliers/insights"), api("/v1/admin/enterprise-center/crm/lifecycle"),
          api("/v1/admin/enterprise-center/bi/summary"), api("/v1/admin/operations-center/finance-reconciliation"),
          api(`/v1/admin/enterprise-center/finance-monthly?month=${month}`),
        ]);
        setEnterpriseCenter({ enterprise, summary: enterprise, replenishment, suppliers, lifecycle, bi, reconciliation, monthly });
      });
      add(section === "platform" && platformPermissions.includes("platform.tenants.manage"), async () => {
        const queue = await api<{ items: typeof centralQueue }>("/v1/platform/central-fulfillment").catch(() => ({ items: [] }));
        setCentralQueue(queue.items);
      });

      // 首屏直接返回：账号信息到手即渲染真实页面，各模块数据在后台
      // 继续加载、到达后自动填充，不再用骨架屏等全部接口返回。
      setLoading(false);
      await Promise.all(tasks);
    } catch (loadError) {
      setMe(null);
      setError(loadError instanceof Error ? loadError.message : tr("login.loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [section, analyticsDays, qrCategory, qrSearch, applyPreferences]);

  useEffect(() => {
    void load();
  }, [load]);









  async function createLottery(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api("/v1/admin/lotteries", {
        method: "POST",
        body: JSON.stringify({
          name: form.get("name"),
          description: form.get("description") || undefined,
          pointsCost: Number(form.get("pointsCost") || 10),
          startsAt: form.get("startsAt"),
          endsAt: form.get("endsAt"),
          prizeName: form.get("prizeName"),
          prizePoints: Number(form.get("prizePoints") || 50),
          prizeWeight: Number(form.get("prizeWeight") || 10),
        }),
      });
      setMessage("抽奖活动已创建");
      event.currentTarget.reset();
      await load();
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : "创建抽奖失败");
    }
  }

  async function createCampaign(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api("/v1/admin/campaigns", {
        method: "POST",
        body: JSON.stringify({
          productId: form.get("productId") || undefined,
          name: form.get("name"),
          description: form.get("description") || undefined,
          type: form.get("type"),
          discountPercent: Number(form.get("discountPercent") || 0),
          discountMinor: Math.round(Number(form.get("discountYuan") || 0) * 100),
          thresholdMinor: Math.round(Number(form.get("thresholdYuan") || 0) * 100),
          salePriceMinor: form.get("salePriceYuan") ? Math.round(Number(form.get("salePriceYuan")) * 100) : undefined,
          stockLimit: form.get("stockLimit") ? Number(form.get("stockLimit")) : undefined,
          perUserLimit: form.get("perUserLimit") ? Number(form.get("perUserLimit")) : undefined,
          startsAt: form.get("startsAt"),
          endsAt: form.get("endsAt"),
        }),
      });
      setMessage("营销活动已创建");
      event.currentTarget.reset();
      await load();
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : "创建活动失败");
    }
  }

  async function toggleCampaign(id: string, active: boolean) {
    try {
      await api(`/v1/admin/campaigns/${id}`, { method: "PATCH", body: JSON.stringify({ active }) });
      setMessage(active ? "活动已启用" : "活动已停用");
      await load();
    } catch (toggleError) {
      setError(toggleError instanceof Error ? toggleError.message : "更新活动失败");
    }
  }

  async function downloadExport(type: string) {
    try {
      const response = await fetch(`${apiBase()}/v1/admin/exports/${type}`, {
        credentials: "include",
        headers: { "x-tenant-slug": tenantSlug },
      });
      if (!response.ok) throw new Error("导出失败");
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `llx-${type}.csv`;
      link.click();
      URL.revokeObjectURL(url);
      setMessage("CSV 已导出");
    } catch (exportError) {
      setError(exportError instanceof Error ? exportError.message : "导出失败");
    }
  }

  async function saveLocalizationSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api("/v1/admin/localization/settings", {
        method: "PUT",
        body: JSON.stringify({
          defaultLocale: form.get("defaultLocale"),
          enabledLocales: ["zh-CN", "en-US", "ja-JP", "ko-KR"],
          baseCurrency: form.get("baseCurrency"),
          enabledCurrencies: ["CNY", "USD", "EUR", "JPY", "HKD"],
        }),
      });
      setMessage("语言与币种设置已保存");
      await load();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "保存本地化设置失败");
    }
  }

  async function saveExchangeRate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api("/v1/admin/exchange-rates", {
        method: "POST",
        body: JSON.stringify({
          baseCurrency: form.get("baseCurrency"),
          quoteCurrency: form.get("quoteCurrency"),
          rate: Number(form.get("rate")),
          source: "MANUAL",
        }),
      });
      setMessage("汇率已保存");
      await load();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "保存汇率失败");
    }
  }

  async function saveProductTranslation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api("/v1/admin/product-translations", {
        method: "POST",
        body: JSON.stringify({
          productId: form.get("productId"),
          locale: form.get("locale"),
          name: form.get("name"),
          description: form.get("description") || undefined,
        }),
      });
      setMessage("商品翻译已保存");
      event.currentTarget.reset();
      await load();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "保存翻译失败");
    }
  }

  async function updateReview(id: string, status: string) {
    try {
      await api(`/v1/admin/reviews/${id}`, { method: "PATCH", body: JSON.stringify({ status }) });
      setMessage("评价状态已更新");
      await load();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "更新评价失败");
    }
  }

  async function replyReview(id: string) {
    const adminReply = window.prompt("店铺回复");
    if (!adminReply) return;
    try {
      await api(`/v1/admin/reviews/${id}`, { method: "PATCH", body: JSON.stringify({ adminReply }) });
      setMessage("评价已回复");
      await load();
    } catch (replyError) {
      setError(replyError instanceof Error ? replyError.message : "回复评价失败");
    }
  }

  async function adjustPoints(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api("/v1/admin/points/adjust", {
        method: "POST",
        body: JSON.stringify({ email: form.get("email"), points: Number(form.get("points")), description: form.get("description") || undefined }),
      });
      setMessage("积分已调整");
      event.currentTarget.reset();
      await load();
    } catch (adjustError) {
      setError(adjustError instanceof Error ? adjustError.message : "调整积分失败");
    }
  }

  async function replySupportTicket(id: string) {
    const message = window.prompt("请输入客服回复");
    if (!message) return;
    try {
      await api(`/v1/admin/support/tickets/${id}/messages`, {
        method: "POST",
        body: JSON.stringify({ message }),
      });
      setMessage("工单已回复");
      await load();
    } catch (replyError) {
      setError(replyError instanceof Error ? replyError.message : "回复工单失败");
    }
  }

  async function resolveSupportTicket(id: string) {
    try {
      await api(`/v1/admin/support/tickets/${id}/messages`, {
        method: "POST",
        body: JSON.stringify({ message: "问题已处理完成。", status: "RESOLVED" }),
      });
      setMessage("工单已解决");
      await load();
    } catch (resolveError) {
      setError(resolveError instanceof Error ? resolveError.message : "处理工单失败");
    }
  }

  async function submitSupportReply(event: FormEvent<HTMLFormElement>, id: string) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api(`/v1/admin/support/tickets/${id}/messages`, {
        method: "POST",
        body: JSON.stringify({ message: form.get("message"), status: form.get("status") || undefined, internalNote: form.get("internalNote") === "on" }),
      });
      setMessage("工单已回复，状态已更新。");
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : "回复工单失败"); }
  }

  async function submitAfterSales(event: FormEvent<HTMLFormElement>, id: string, status: string) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const amount = Number(form.get("approvedAmount") || 0);
    try {
      const result = await api<{ request: { status: string } }>(`/v1/admin/support/after-sales/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ status, adminNote: form.get("adminNote") || undefined, approvedAmountMinor: amount > 0 ? Math.round(amount * 100) : undefined }),
      });
      setMessage(`售后已处理，当前状态：${result.request.status}。退款类批准后系统按支付渠道退款状态收敛，不虚报到账。`);
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : "处理售后失败"); }
  }

  async function submitInspect(event: FormEvent<HTMLFormElement>, id: string) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api(`/v1/admin/support/after-sales/${id}/inspect`, {
        method: "POST",
        body: JSON.stringify({ restockedQuantity: Number(form.get("restockedQuantity") || 0), exchangeDiffMinor: Math.round(Number(form.get("exchangeDiff") || 0) * 100), inspectionNote: form.get("inspectionNote") || undefined, complete: form.get("complete") === "on" }),
      });
      setMessage("验货已完成，库存与换货单已按结果处理。");
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : "验货失败"); }
  }

  async function updateAfterSales(id: string, status: string) {
    const adminNote = window.prompt("处理备注（可选）") || undefined;
    try {
      await api(`/v1/admin/support/after-sales/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ status, adminNote }),
      });
      setMessage("售后状态已更新");
      await load();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "更新售后失败");
    }
  }


  async function inspectAfterSales(id: string) {
    const quantity = Number(window.prompt("重新入库数量", "1") || 0);
    const exchangeDiffMinor = Math.round(Number(window.prompt("换货差价（元，正数补款，负数退款，0 无差价）", "0") || 0) * 100);
    const inspectionNote = window.prompt("验货备注（可选）") || undefined;
    try {
      await api(`/v1/admin/support/after-sales/${id}/inspect`, {
        method: "POST",
        body: JSON.stringify({ restockedQuantity: quantity, inspectionNote, complete: true, exchangeDiffMinor }),
      });
      setMessage("退货验货完成，库存已重新入库");
      await load();
    } catch (inspectError) {
      setError(inspectError instanceof Error ? inspectError.message : "验货失败");
    }
  }

  async function syncCentralStock() {
    try {
      const result = await api<{ synced: number }>("/v1/reseller/listings/sync-stock", {
        method: "POST",
        body: "{}",
      });
      setMessage(`总库存同步完成：${result.synced} 个商品`);
      await load();
    } catch (syncError) {
      setError(syncError instanceof Error ? syncError.message : "同步总库存失败");
    }
  }

  async function saveCommerceSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api("/v1/admin/commerce-settings", {
        method: "PUT",
        body: JSON.stringify({
          shippingEnabled: form.get("shippingEnabled") === "on",
          defaultShippingMinor: Math.round(Number(form.get("defaultShipping") || 0) * 100),
          freeShippingThresholdMinor: form.get("freeThreshold") ? Math.round(Number(form.get("freeThreshold")) * 100) : null,
          shippingPerKgMinor: Math.round(Number(form.get("perKg") || 0) * 100),
          remoteProvinces: String(form.get("remoteProvinces") || "").split(/[,，]/).map((item) => item.trim()).filter(Boolean),
          remoteSurchargeMinor: Math.round(Number(form.get("remoteSurcharge") || 0) * 100),
          taxEnabled: form.get("taxEnabled") === "on",
          taxRateBps: Math.round(Number(form.get("taxRate") || 0) * 100),
          pricesIncludeTax: form.get("pricesIncludeTax") === "on",
          taxOnShipping: form.get("taxOnShipping") === "on",
          invoiceEnabled: form.get("invoiceEnabled") === "on",
        }),
      });
      setMessage("运费、税费和发票规则已保存");
      await load();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "保存规则失败");
    }
  }

  async function createShippingRule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api("/v1/admin/shipping-rules", {
        method: "POST",
        body: JSON.stringify({
          name: form.get("name"),
          country: "CN",
          province: form.get("province") || undefined,
          baseMinor: Math.round(Number(form.get("base") || 0) * 100),
          freeThresholdMinor: form.get("freeThreshold") ? Math.round(Number(form.get("freeThreshold")) * 100) : null,
          perKgMinor: Math.round(Number(form.get("perKg") || 0) * 100),
          priority: Number(form.get("priority") || 0),
          active: true,
        }),
      });
      setMessage("运费规则已创建");
      event.currentTarget.reset();
      await load();
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : "创建运费规则失败");
    }
  }

  async function updateInvoice(id: string, status: string) {
    const invoiceNo = status === "ISSUED" ? window.prompt("请输入发票号码") : undefined;
    if (status === "ISSUED" && !invoiceNo) return;
    try {
      await api(`/v1/admin/invoices/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ status, invoiceNo: invoiceNo || undefined }),
      });
      setMessage("发票状态已更新");
      await load();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "更新发票失败");
    }
  }

  async function uploadStorageFile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const file = form.get("file") as File | null;
    if (!file || file.size === 0) return;
    try {
      const created = await api<{ asset: StorageAsset; uploadUrl: string }>("/v1/admin/storage/uploads", {
        method: "POST",
        body: JSON.stringify({
          kind: form.get("kind"),
          filename: file.name,
          contentType: file.type || "application/octet-stream",
          sizeBytes: file.size,
        }),
      });
      await putUploadFile(created.uploadUrl, file);
      await api(`/v1/admin/storage/assets/${created.asset.id}/complete`, {
        method: "POST",
        body: "{}",
      });
      setMessage("文件上传完成");
      event.currentTarget.reset();
      await load();
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : "文件上传失败");
    }
  }

  async function deleteStorageAsset(id: string) {
    try {
      await api(`/v1/admin/storage/assets/${id}`, { method: "DELETE" });
      setStorageAssets((items) => items.filter((item) => item.id !== id));
      setMessage("文件已删除");
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : "删除文件失败");
    }
  }

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setError(null);
    setMessage(null);
    try {
      await api("/v1/auth/login", {
        method: "POST",
        body: JSON.stringify({
          email: form.get("email"),
          password: form.get("password"),
          mfaCode: form.get("mfaCode") || undefined,
          emailCode: form.get("emailCode") || undefined,
        }),
      });
      await load();
    } catch (loginError) {
      setError(loginError instanceof Error ? loginError.message : tr("login.failed"));
    }
  }

  async function logout() {
    await api("/v1/auth/logout", { method: "POST", body: "{}" });
    setMe(null);
    setMembers([]);
    setProducts([]);
    setTenants([]);
    setCategories([]);
    setCoupons([]);
    setOrders([]);
    setPaymentProviders([]);
    setFulfillmentTasks([]);
    setShipments([]);
    setSuppliers([]);
    setMembershipPlans([]);
    setPlugins([]);
    setBrandInfo(null);
    setCatalog([]);
    setSettlement(null);
    setJobs(null);
  }

  async function inviteMember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      await api("/v1/admin/members", {
        method: "POST",
        body: JSON.stringify({ email: form.get("email"), role: form.get("role") }),
      });
      formElement.reset();
      setMessage("成员邀请已创建。对方使用相同邮箱注册并验证后，在该店铺登录即可激活。");
      await load();
    } catch (inviteError) {
      setError(inviteError instanceof Error ? inviteError.message : "邀请失败");
    }
  }


  async function uploadProductImage(file: File): Promise<string> {
    const created = await api<{ asset: StorageAsset; uploadUrl: string }>("/v1/admin/storage/uploads", {
      method: "POST",
      body: JSON.stringify({ kind: "IMAGE", filename: file.name, contentType: file.type, sizeBytes: file.size, visibility: "PUBLIC" }),
    });
    await putUploadFile(created.uploadUrl, file);
    const completed = await api<{ asset: StorageAsset }>(`/v1/admin/storage/assets/${created.asset.id}/complete`, { method: "POST", body: "{}" });
    if (!completed.asset.publicUrl) throw new Error("图片上传完成但未返回访问地址");
    return completed.asset.publicUrl;
  }

  async function deleteProduct(product: Product) {
    if (!window.confirm(`确定删除商品“${product.name}”吗？已有订单的商品会归档下架并保留历史记录。`)) return;
    try {
      const result = await api<{ message: string }>(`/v1/admin/products/${product.id}`, { method: "DELETE" });
      setMessage(result.message);
      if (editingProductId === product.id) setEditingProductId("");
      await load();
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : "删除商品失败");
    }
  }


  async function moveProduct(product: Product, direction: -1 | 1) {
    const index = products.findIndex((item) => item.id === product.id);
    const target = products[index + direction];
    if (!target) return;
    const ordered = [...products];
    [ordered[index], ordered[index + direction]] = [ordered[index + direction], ordered[index]];
    try {
      await Promise.all(ordered.map((item, itemIndex) => api(`/v1/admin/products/${item.id}`, {
        method: "PATCH",
        body: JSON.stringify({ sortOrder: (itemIndex + 1) * 10 }),
      })));
      setMessage("商品顺序已保存，前台按左一右二、左三右四显示。");
      await load();
    } catch (moveError) {
      setError(moveError instanceof Error ? moveError.message : "调整商品顺序失败");
    }
  }

  async function createProduct(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (productSubmitting) return;
    setProductSubmitting(true);
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      // 先上传图片再创建商品：上传失败时不留下无图半成品商品，
      // 用户可直接再次点击保存，不会产生重复商品。
      const imageFiles = form.getAll("imageFile").filter((item): item is File => item instanceof File && item.size > 0);
      const uploadedImageUrls: string[] = [];
      for (const imageFile of imageFiles) {
        uploadedImageUrls.push(await uploadProductImage(imageFile));
      }
      const createdProduct = await api<{ id: string }>("/v1/admin/products", {
        method: "POST",
        body: JSON.stringify({
          sku: String(form.get("sku") || "").trim() || `LLXJT-${Date.now().toString(36).toUpperCase()}`,
          slug: String(form.get("slug") || "").trim() || `product-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
          name: form.get("name"),
          kind: form.get("kind"),
          fulfillmentMode: form.get("fulfillmentMode"),
          status: form.get("status"),
          priceMinor: Math.round(Number(form.get("price")) * 100),
          currency: "CNY",
          stock: String(form.get("stock") || "").trim() ? Number(form.get("stock")) : 999999999,
          categoryId: form.get("categoryId") || undefined,
          description: form.get("description") || undefined,
          sortOrder: Number(form.get("sortOrder") || 0),
        }),
      });
      for (const [index, imageUrl] of uploadedImageUrls.entries()) {
        await api(`/v1/admin/products/${createdProduct.id}/images`, {
          method: "POST",
          body: JSON.stringify({ url: imageUrl, altText: String(form.get("name") || ""), isPrimary: index === 0, sortOrder: index }),
        });
      }
      formElement.reset();
      setMessage("商品已创建，图片已上传。");
      await load();
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : "创建商品失败");
    } finally {
      setProductSubmitting(false);
    }
  }



  async function importProducts(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (productSubmitting) return;
    setProductSubmitting(true);
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const file = form.get("csvFile") as File | null;
    const text = file && file.size > 0 ? await file.text() : String(form.get("csvText") || "");
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!lines.length) { setError("请上传 CSV 文件或粘贴商品数据"); setProductSubmitting(false); return; }
    let success = 0;
    const failures: string[] = [];
    for (const [index, line] of lines.entries()) {
      if (index === 0 && /商品名称|name/i.test(line)) continue;
      const [name, price, stock = "", kind = "SERVICE", description = ""] = line.split(",").map((item) => item.trim());
      if (!name || !price) { failures.push(`第 ${index + 1} 行缺少名称或价格`); continue; }
      try {
        await api("/v1/admin/products", {
          method: "POST",
          body: JSON.stringify({
            sku: `LLXJT-${Date.now().toString(36).toUpperCase()}-${index + 1}`,
            slug: `product-${Date.now().toString(36)}-${index + 1}-${Math.random().toString(36).slice(2, 6)}`,
            name,
            kind: ["PHYSICAL", "CARD_KEY", "DIGITAL_FILE", "MEMBERSHIP", "SERVICE"].includes(kind) ? kind : "SERVICE",
            fulfillmentMode: "MANUAL",
            status: "ACTIVE",
            priceMinor: Math.round(Number(price) * 100),
            currency: "CNY",
            stock: stock ? Number(stock) : 999999999,
            description: description || undefined,
          }),
        });
        success += 1;
      } catch (importError) {
        failures.push(`第 ${index + 1} 行：${importError instanceof Error ? importError.message : "导入失败"}`);
      }
    }
    setMessage(`批量导入完成：成功 ${success} 个${failures.length ? `，失败 ${failures.length} 个` : ""}`);
    if (failures.length) setError(failures.join("；"));
    formElement.reset();
    await load();
    setProductSubmitting(false);
  }

  async function createCategory(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      await api("/v1/admin/categories", {
        method: "POST",
        body: JSON.stringify({
          slug: form.get("slug"),
          name: form.get("name"),
          description: form.get("description") || undefined,
          sortOrder: Number(form.get("sortOrder") || 0),
          active: true,
        }),
      });
      formElement.reset();
      setMessage("分类已创建。");
      await load();
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : "创建分类失败");
    }
  }

  async function updateProduct(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const productId = String(form.get("productId"));
    try {
      await api(`/v1/admin/products/${productId}`, {
        method: "PATCH",
        body: JSON.stringify({
          sku: String(form.get("sku") || "").trim() || `LLXJT-${Date.now().toString(36).toUpperCase()}`,
          slug: String(form.get("slug") || "").trim() || `product-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
          name: form.get("name"),
          description: form.get("description") || null,
          categoryId: form.get("categoryId") || null,
          kind: form.get("kind"),
          fulfillmentMode: form.get("fulfillmentMode"),
          status: form.get("status"),
          priceMinor: Math.round(Number(form.get("price")) * 100),
          stock: String(form.get("stock") || "").trim() ? Number(form.get("stock")) : 999999999,
          sortOrder: Number(form.get("sortOrder") || 0),
        }),
      });
      const imageFiles = form.getAll("imageFile").filter((item): item is File => item instanceof File && item.size > 0);
      for (const [index, imageFile] of imageFiles.entries()) {
        const imageUrl = await uploadProductImage(imageFile);
        await api(`/v1/admin/products/${productId}/images`, {
          method: "POST",
          body: JSON.stringify({ url: imageUrl, altText: form.get("imageAlt") || undefined, isPrimary: index === 0, sortOrder: index }),
        });
      }
      const variantSku = String(form.get("variantSku") || "").trim();
      if (variantSku) {
        await api(`/v1/admin/products/${productId}/variants`, {
          method: "POST",
          body: JSON.stringify({
            sku: variantSku,
            name: form.get("variantName"),
            priceMinor: Math.round(Number(form.get("variantPrice")) * 100),
            stock: Number(form.get("variantStock") || 0),
            status: "ACTIVE",
          }),
        });
      }
      setMessage("商品已更新。");
      await load();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "更新商品失败");
    }
  }

  async function createCoupon(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const type = String(form.get("type"));
    try {
      await api("/v1/admin/coupons", {
        method: "POST",
        body: JSON.stringify({
          code: form.get("code"),
          name: form.get("name"),
          type,
          value: type === "PERCENT" ? Number(form.get("value")) : Math.round(Number(form.get("value")) * 100),
          currency: "CNY",
          minSubtotalMinor: Math.round(Number(form.get("minSubtotal") || 0) * 100),
          active: true,
        }),
      });
      formElement.reset();
      setMessage("优惠券已创建。");
      await load();
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : "创建优惠券失败");
    }
  }


  async function updateOrderStatus(orderId: string, status: string) {
    try {
      await api(`/v1/admin/orders/${orderId}/status`, {
        method: "PATCH",
        body: JSON.stringify({ status, reason: "管理后台更新" }),
      });
      setMessage("订单状态已更新。");
      await load();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "更新订单失败");
    }
  }

  async function sendSuccessEmail(orderId: string) {
    try {
      const result = await api<{ email: string; status?: string; suppressed?: boolean }>(`/v1/admin/orders/${orderId}/send-success-email`, { method: "POST", body: "{}" });
      // 被收件人偏好过滤时服务端返回 SKIPPED/suppressed，必须如实提示未发送。
      setMessage(result.suppressed || result.status === "SKIPPED"
        ? tr("payment.successEmailSuppressed", { email: result.email })
        : tr("payment.successEmailSent", { email: result.email }));
    } catch (sendError) {
      setError(sendError instanceof Error ? sendError.message : tr("payment.successEmailFailed"));
    }
  }

  async function expireOrders() {
    try {
      const result = await api<{ expired: number }>("/v1/admin/orders/expire-pending", {
        method: "POST",
        body: "{}",
      });
      setMessage(`已处理 ${result.expired} 个超时待支付订单。`);
      await load();
    } catch (expireError) {
      setError(expireError instanceof Error ? expireError.message : "处理超时订单失败");
    }
  }

  async function refundPayment(paymentId: string) {
    try {
      const refund = await api<{ status?: string }>(`/v1/admin/payments/${paymentId}/refund`, {
        method: "POST",
        headers: { "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify({ reason: "管理后台退款" }),
      });
      // 自有收款码等人工渠道受理后停在 PENDING：必须提示人工登记，
      // 不能报「已更新订单状态」误导管理员以为已到账。
      setMessage(
        refund.status === "SUCCEEDED"
          ? "退款已成功并更新订单状态。"
          : refund.status === "PENDING"
            ? "退款已受理，待人工登记：请在收款账户人工退回后到 LLX Pay 后台登记，登记成功后系统自动同步退款状态。"
            : refund.status === "FAILED"
              ? "退款被渠道拒绝，未产生退款，请查看支付记录后重试。"
              : "退款处理中，系统将自动对账同步状态，请勿重复提交。",
      );
      await load();
    } catch (refundError) {
      setError(refundError instanceof Error ? refundError.message : "退款失败");
    }
  }


  // noteInput 有值时来自核验弹窗的备注框；未传时沿用列表直达按钮的 prompt。
  async function reviewQrPayment(
    paymentId: string,
    action: "APPROVE" | "REJECT" | "MARK_REVIEW" | "REOPEN",
    noteInput?: string,
  ) {
    const note = noteInput !== undefined
      ? noteInput.trim() || undefined
      : window.prompt(action === "APPROVE" ? "确认到账备注（可选）" : "处理说明（可选）") || undefined;
    setQrReviewBusy(true);
    try {
      await api(`/v1/admin/qr-payments/${paymentId}/review`, {
        method: "POST",
        body: JSON.stringify({ action, note }),
      });
      setMessage(
        action === "APPROVE" ? "已确认到账，订单已进入履约。"
          : action === "REJECT" ? "已拒绝该付款凭证。"
          : action === "MARK_REVIEW" ? "已转人工复核。"
          : "已重开人工复核。",
      );
      setQrReviewPaymentId(null);
      setQrReviewNote("");
      await load();
    } catch (reviewError) {
      setError(reviewError instanceof Error ? reviewError.message : "审核码支付失败");
    } finally {
      setQrReviewBusy(false);
    }
  }

  function openQrReview(paymentId: string) {
    setQrReviewNote("");
    setOrderDetailId(null);
    setQrReviewPaymentId(paymentId);
  }

  async function viewQrProof(paymentId: string, orderNo: string) {
    try {
      const result = await api<{ kind: string; downloadUrl?: string; legacyProofUrl?: string }>(
        `/v1/admin/qr-payments/${paymentId}/proof`,
      );
      const url = result.downloadUrl ?? result.legacyProofUrl;
      if (!url) throw new Error("该支付单没有付款截图");
      // 页内预览，不新开窗口跳转：历史外部链接若不是图片，后端已拦截，
      // 这里再兜底校验，避免误跳到无关外站。
      if (result.kind === "LEGACY_EXTERNAL_URL") {
        let parsed: URL | null = null;
        try { parsed = new URL(url); } catch { parsed = null; }
        if (!parsed || !/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(parsed.pathname)) {
          throw new Error("历史外部截图链接不是图片文件，无法预览，已阻止跳转到外部网站；请让客户重新上传付款截图");
        }
      }
      setQrProofPreview({ url, orderNo });
    } catch (proofError) {
      setError(proofError instanceof Error ? proofError.message : "查看付款截图失败");
    }
  }

  async function viewQrDetail(paymentId: string) {
    if (qrDetail?.paymentId === paymentId) { setQrDetail(null); return; }
    try {
      const result = await api<{ callbacks: NonNullable<typeof qrDetail>["callbacks"]; logs: NonNullable<typeof qrDetail>["logs"] }>(
        `/v1/admin/qr-payments/${paymentId}`,
      );
      setQrDetail({ paymentId, callbacks: result.callbacks, logs: result.logs });
    } catch (detailError) {
      setError(detailError instanceof Error ? detailError.message : "查看支付详情失败");
    }
  }

  async function registerQrDevice(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const result = await api<{ device: { id: string; keyId: string }; secret: string }>(
        "/v1/admin/qr-listener-devices",
        {
          method: "POST",
          body: JSON.stringify({ name: form.get("name"), providerConfigId: form.get("providerConfigId") }),
        },
      );
      setQrDeviceSecret(`设备ID：${result.device.id}\nkeyId：${result.device.keyId}\n密钥：${result.secret}`);
      setMessage("监听设备已注册，密钥仅显示一次，请立即保存到监听程序配置。");
      await load();
    } catch (deviceError) {
      setError(deviceError instanceof Error ? deviceError.message : "注册监听设备失败");
    }
  }

  async function rotateQrDevice(deviceId: string) {
    if (!window.confirm("轮换后旧密钥立即失效，监听程序需同步更新。继续？")) return;
    try {
      const result = await api<{ device: { id: string; keyId: string }; secret: string }>(
        `/v1/admin/qr-listener-devices/${deviceId}/rotate`,
        { method: "POST", body: JSON.stringify({}) },
      );
      setQrDeviceSecret(`设备ID：${result.device.id}\nkeyId：${result.device.keyId}\n密钥：${result.secret}`);
      setMessage("设备密钥已轮换，新密钥仅显示一次。");
      await load();
    } catch (deviceError) {
      setError(deviceError instanceof Error ? deviceError.message : "轮换设备密钥失败");
    }
  }

  async function revokeQrDevice(deviceId: string) {
    if (!window.confirm("撤销后该设备轮询与回调将全部被拒绝。继续？")) return;
    try {
      await api(`/v1/admin/qr-listener-devices/${deviceId}/revoke`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      setMessage("监听设备已撤销。");
      await load();
    } catch (deviceError) {
      setError(deviceError instanceof Error ? deviceError.message : "撤销监听设备失败");
    }
  }


  // 支付宝官方模式配置：environment 默认沙箱，product 默认电脑网站；
  // 应用私钥走密钥字段加密存储，config 只保存 appId/支付宝公钥等公开字段。
  function alipayConfigFromForm(form: FormData, oldConfig: Record<string, unknown> = {}) {
    const text = (name: string) => String(form.get(name) ?? "").trim();
    return {
      ...oldConfig,
      integrationMode: text("alipayIntegrationMode") || undefined,
      environment: text("alipayEnvironment") || "sandbox",
      product: text("alipayProduct") || "page",
      appId: text("alipayAppId") || undefined,
      signMode: text("alipaySignMode") || "key",
      alipayPublicKey: text("alipayPublicKey") || undefined,
      appCert: text("alipayAppCert") || undefined,
      alipayPublicCert: text("alipayPublicCert") || undefined,
      alipayRootCert: text("alipayRootCert") || undefined,
      sellerId: text("alipaySellerId") || text("merchantId") || undefined,
      notifyUrl: text("alipayNotifyUrl") || undefined,
      returnUrl: text("alipayReturnUrl") || undefined,
    };
  }

  function alipayIntegrationLabel(provider: PaymentProvider): string {
    const integration = provider.integration;
    if (!integration) return "";
    if (integration.mode === "REAL") {
      const env = integration.environment === "production" ? "正式环境" : "沙箱环境";
      const product = integration.product === "wap" ? "手机网站" : integration.product === "precreate" ? "当面付" : "电脑网站";
      return `支付宝官方模式（${env} · ${product}）`;
    }
    if (integration.mode === "SIMULATED") return "模拟模式（不产生真实资金）";
    if (integration.mode === "BLOCKED") {
      return integration.missingConfig?.length
        ? `配置不完整：${integration.missingConfig.join("、")}`
        : "未启用（真实联调 BLOCKED）";
    }
    return "人工核对到账";
  }

  async function createPaymentProvider(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      await api("/v1/admin/payment-providers", {
        method: "POST",
        body: JSON.stringify({
          code: form.get("code"),
          name: form.get("name"),
          type: form.get("type"),
          enabled: form.get("enabled") === "on",
          merchantId: (form.get("type") === "ALIPAY"
            ? String(form.get("alipaySellerId") ?? "").trim() || form.get("merchantId")
            : form.get("merchantId")) || undefined,
          config: form.get("type") === "ALIPAY" ? alipayConfigFromForm(form) : form.get("type") === "QR_CODE" ? {
            qrCodeUrl: await (async () => {
              const file = form.get("qrCodeFile") as File | null;
              return file && file.size > 0 ? uploadProductImage(file) : "";
            })(),
            qrInstructions: form.get("qrInstructions"),
            accountName: form.get("accountName"),
          } : ["EPAY", "ALIPAY", "WECHAT_PAY"].includes(String(form.get("type"))) ? {
            ...(form.get("type") === "EPAY" ? {
              apiUrl: form.get("epayApiUrl"),
              notifyUrl: form.get("epayNotifyUrl"),
              returnUrl: form.get("epayReturnUrl"),
              signType: form.get("epaySignType"),
            } : {}),
            // 微信/易支付真实联调 BLOCKED：仅非生产模拟模式可启用；
            // 支付宝在上方单独走官方/模拟模式配置。
            ...(form.get("simulatedMode") === "on" ? { integrationMode: "SIMULATED" } : {}),
          } : undefined,
          secret: form.get("secret") || undefined,
        }),
      });
      formElement.reset();
      setMessage("支付网关配置已保存，密钥已加密且不会回显。");
      await load();
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : "保存支付网关失败");
    }
  }


  async function updatePaymentProvider(event: FormEvent<HTMLFormElement>, provider: PaymentProvider) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const oldConfig = provider.config ?? {};
    try {
      let config: Record<string, unknown> | undefined;
      if (provider.type === "QR_CODE") {
        const file = form.get("qrCodeFile") as File | null;
        config = {
          qrCodeUrl: file && file.size > 0 ? await uploadProductImage(file) : String(oldConfig.qrCodeUrl ?? ""),
          qrInstructions: form.get("qrInstructions"),
          accountName: form.get("accountName"),
        };
      } else if (provider.type === "ALIPAY") {
        config = alipayConfigFromForm(form, oldConfig);
      } else if (["EPAY", "WECHAT_PAY"].includes(provider.type)) {
        config = {
          ...oldConfig,
          ...(provider.type === "EPAY" ? {
            apiUrl: form.get("epayApiUrl"),
            notifyUrl: form.get("epayNotifyUrl"),
            returnUrl: form.get("epayReturnUrl"),
            signType: form.get("epaySignType"),
          } : {}),
          integrationMode: form.get("simulatedMode") === "on" ? "SIMULATED" : undefined,
        };
      }
      await api(`/v1/admin/payment-providers/${provider.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: form.get("name"),
          enabled: form.get("enabled") === "on",
          merchantId: (provider.type === "ALIPAY"
            ? String(form.get("alipaySellerId") ?? "").trim() || form.get("merchantId")
            : form.get("merchantId")) || undefined,
          config,
          secret: form.get("secret") || undefined,
        }),
      });
      setMessage(`${provider.name} 配置已保存。`);
      await load();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "保存支付配置失败");
    }
  }

  async function deleteUnusedCardKeys(productId: string, productName: string) {
    if (!window.confirm(`确认删除“${productName}”全部未使用卡密吗？已售卡密不会删除。`)) return;
    try {
      const result = await api<{ deleted: number }>("/v1/admin/card-keys/delete-unused", { method: "POST", body: JSON.stringify({ productId }) });
      setMessage(`已删除 ${result.deleted} 个未使用卡密。`);
      await load();
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : "删除卡密失败");
    }
  }

  async function refulfillOrder(orderId: string) {
    try {
      await api(`/v1/admin/orders/${orderId}/fulfill`, { method: "POST", body: "{}" });
      setMessage("已重新处理发货。");
      await load();
    } catch (fulfillError) {
      setError(fulfillError instanceof Error ? fulfillError.message : "补发失败");
    }
  }

  async function manualDeliver(taskId: string) {
    const content = window.prompt("请输入交付内容（激活码、服务结果或说明）");
    if (!content) return;
    try {
      await api(`/v1/admin/fulfillment-tasks/${taskId}/manual-deliver`, {
        method: "POST",
        body: JSON.stringify({ content }),
      });
      setMessage("人工交付已完成，客户可在订单页查看。");
      await load();
    } catch (deliverError) {
      setError(deliverError instanceof Error ? deliverError.message : "人工交付失败");
    }
  }

  async function retryFulfillment(taskId: string) {
    try {
      await api(`/v1/admin/fulfillment-tasks/${taskId}/retry`, { method: "POST", body: "{}" });
      setMessage("履约任务已重新处理。");
      await load();
    } catch (retryError) {
      setError(retryError instanceof Error ? retryError.message : "重试履约失败");
    }
  }

  async function shipOrder(shipmentId: string) {
    const carrier = window.prompt("物流公司", "顺丰速运");
    if (!carrier) return;
    const trackingNumber = window.prompt("物流单号");
    if (!trackingNumber) return;
    try {
      await api(`/v1/admin/shipments/${shipmentId}`, {
        method: "PATCH",
        body: JSON.stringify({ carrier, trackingNumber, status: "SHIPPED" }),
      });
      setMessage("订单已发货，客户可在订单页查看物流。");
      await load();
    } catch (shipError) {
      setError(shipError instanceof Error ? shipError.message : "发货失败");
    }
  }

  async function importCardKeys(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const values = String(form.get("values") ?? "").split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
    try {
      const result = await api<{ imported: number; skipped: number }>("/v1/admin/card-keys/import", {
        method: "POST",
        body: JSON.stringify({
          productId: form.get("productId"),
          variantId: form.get("variantId") || undefined,
          values,
        }),
      });
      formElement.reset();
      setMessage(`卡密导入完成：新增 ${result.imported} 个，跳过重复 ${result.skipped} 个。`);
      await load();
    } catch (importError) {
      setError(importError instanceof Error ? importError.message : "导入卡密失败");
    }
  }

  async function generateCardKeys(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const exportOnce = form.get("exportOnce") === "on";
    try {
      const result = await api<{ generated: number; values?: string[] }>("/v1/admin/card-keys/generate", {
        method: "POST",
        body: JSON.stringify({
          productId: form.get("productId"),
          variantId: form.get("variantId") || undefined,
          quantity: Number(form.get("quantity") ?? 100),
          prefix: String(form.get("prefix") ?? "").trim() || undefined,
          length: Number(form.get("length") ?? 16),
          charset: form.get("charset"),
          groupSize: Number(form.get("groupSize") ?? 4),
          separator: form.get("separator"),
          avoidAmbiguous: form.get("avoidAmbiguous") === "on",
          exportOnce,
        }),
      });
      if (exportOnce && result.values?.length) {
        const blob = new Blob([result.values.join("\n")], { type: "text/plain;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "card-keys.txt";
        link.click();
        URL.revokeObjectURL(url);
      }
      setMessage(`卡密自动生成完成：已加密入库 ${result.generated} 个，库存已同步。`);
      await load();
    } catch (generateError) {
      setError(generateError instanceof Error ? generateError.message : "生成卡密失败");
    }
  }

  async function syncSupplier(supplierId: string) {
    try {
      const result = await api<{ synced: number }>(`/v1/admin/suppliers/${supplierId}/sync-products`, {
        method: "POST",
        body: "{}",
      });
      setMessage(`供应商商品同步完成：${result.synced} 个。`);
      await load();
    } catch (syncError) {
      setError(syncError instanceof Error ? syncError.message : "同步供应商商品失败");
    }
  }


  async function grantMembership(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      await api("/v1/admin/memberships/grant", {
        method: "POST",
        body: JSON.stringify({
          email: form.get("email"),
          planCode: form.get("planCode"),
          durationDays: form.get("durationDays") ? Number(form.get("durationDays")) : undefined,
          reason: form.get("reason") || undefined,
        }),
      });
      formElement.reset();
      setMessage("会员已赠送或延长，客户可在会员中心查看。");
      await load();
    } catch (grantError) {
      setError(grantError instanceof Error ? grantError.message : "赠送会员失败");
    }
  }


  // 点已安装插件的「在本页配置」：展开对应表单、滚动定位并聚焦首个
  // 输入框。表单不在 DOM（数据未到/旧记录未补齐）时先重新加载再定位，
  // 仍找不到则明确报错，不再点了没反应。
  function openPluginConfig(catalogCode: string, retry = true) {
    const code = pluginConfigCode(catalogCode);
    setOpenPluginCodes((current) => ({ ...current, [code]: true }));
    try {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#plugin-config-${code}`);
    } catch { /* 地址栏更新失败不影响展开定位 */ }
    window.setTimeout(() => {
      const target = document.getElementById(`plugin-config-${code}`);
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "start" });
        target.querySelector<HTMLInputElement>("input:not([type='hidden']):not([type='checkbox'])")?.focus({ preventScroll: true });
      } else if (retry) {
        void load().then(() => openPluginConfig(catalogCode, false));
      } else {
        setError("插件配置表单未加载，请刷新页面后重试。");
      }
    }, 80);
  }

  // 带 #plugin-config-<code> 打开/刷新本页时，数据到达后自动展开定位。
  useEffect(() => {
    const hash = window.location.hash.slice(1);
    if (!hash.startsWith("plugin-config-") || pluginHashHandledRef.current === hash) return;
    const code = hash.slice("plugin-config-".length);
    if (!plugins.some((plugin) => plugin.code === code)) return;
    pluginHashHandledRef.current = hash;
    openPluginConfig(code, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plugins]);

  async function savePlugin(event: FormEvent<HTMLFormElement>, plugin: Plugin) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const secret = String(form.get("secret") || "").trim();
    if (secret && secret.length < 8) {
      setError("密钥至少 8 位；不修改密钥请留空。");
      return;
    }
    // 合并原有配置再覆盖表单字段：表单未展示的键（如自写插件
    // manifest、Telegram syncLimit）不丢失；字段清空即保存为空。
    const config: Record<string, unknown> = { ...(plugin.config ?? {}) };
    for (const [key, value] of form.entries()) {
      if (key.startsWith("config_") && typeof value === "string") config[key.slice(7)] = value.trim();
    }
    if (plugin.code === "smtp") {
      config.sendPaymentSuccessEmail = form.get("config_sendPaymentSuccessEmail") === "on" ? "true" : "false";
      config.unifiedSender = form.get("config_unifiedSender") === "on" ? "true" : "false";
    }
    if (plugin.code.startsWith("notify-")) {
      config.events = form.getAll("notify_event").filter((v): v is string => typeof v === "string").join(",");
    }
    try {
      await api(`/v1/admin/plugins/${plugin.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: form.get("name"),
          enabled: form.get("enabled") === "on",
          config,
          secret: secret || undefined,
        }),
      });
      setMessage(`插件 ${plugin.name} 配置已保存。`);
      await load();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "保存插件配置失败");
    }
  }

  async function installMarketPlugin(event: FormEvent<HTMLFormElement>, catalogCode: string) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api("/v1/admin/next-center/plugin-installations", {
        method: "POST",
        body: JSON.stringify({
          pluginCode: catalogCode,
          permissions: String(form.get("permissions") || "").trim() || undefined,
        }),
      });
      setMessage("插件已安装，请在本页填写配置并保存。");
      await load();
      openPluginConfig(catalogCode, false);
    } catch (installError) {
      setError(installError instanceof Error ? installError.message : "安装插件失败");
    }
  }

  async function togglePlugin(plugin: Plugin) {
    try {
      await api(`/v1/admin/plugins/${plugin.id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !plugin.enabled }),
      });
      setMessage(`插件 ${plugin.name} 已${plugin.enabled ? "停用" : "启用"}。`);
      await load();
    } catch (toggleError) {
      setError(toggleError instanceof Error ? toggleError.message : "更新插件失败");
    }
  }

  async function testNotifyChannel(plugin: Plugin) {
    try {
      await api(`/v1/admin/plugins/${plugin.code}/test-notification`, {
        method: "POST",
        body: JSON.stringify({ recipient: "admin", message: `${plugin.name}测试：管理员通知渠道已连通。` }),
      });
      setMessage(`${plugin.name}测试消息已发送，请到对应群里确认。`);
      await load();
    } catch (testError) {
      setError(testError instanceof Error ? testError.message : "测试发送失败");
    }
  }

  async function testPluginConfig(plugin: Plugin) {
    try {
      const result = await api<{ message: string }>(`/v1/admin/plugins/${plugin.code}/test-config`, { method: "POST", body: "{}" });
      setMessage(`插件 ${plugin.name} 测试通过：${result.message}`);
      await load();
    } catch (testError) {
      setError(testError instanceof Error ? testError.message : "测试配置失败");
    }
  }

  async function testSmtpEmail() {
    const to = window.prompt("测试邮件发到哪个邮箱？", "");
    if (!to) return;
    try {
      const result = await api<{ message: string }>("/v1/admin/plugins/smtp/test-email", { method: "POST", body: JSON.stringify({ to: to.trim() }) });
      setMessage(result.message);
    } catch (testError) {
      setError(testError instanceof Error ? testError.message : "测试发送失败");
    }
  }

  async function syncTelegramShop() {
    try {
      const result = await api<{ count: number }>("/v1/admin/plugins/telegram-shop/sync-products", {
        method: "POST",
        body: JSON.stringify({ limit: 20 }),
      });
      setMessage(`已同步 ${result.count} 个在售商品到 Telegram。`);
      await load();
    } catch (syncError) {
      setError(syncError instanceof Error ? syncError.message : "Telegram 商品同步失败");
    }
  }

  async function downloadPlugin(code: string) {
    try {
      const response = await fetch(`${apiBase()}/v1/admin/plugins/${code}/download`, {
        credentials: "include",
        headers: { "x-tenant-slug": tenantSlug },
      });
      if (!response.ok) throw new Error("插件包下载失败");
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${code}.llx-plugin.json`;
      link.click();
      URL.revokeObjectURL(url);
      setMessage("插件包已下载，可修改后在插件市场重新安装。");
    } catch (downloadError) {
      setError(downloadError instanceof Error ? downloadError.message : "插件包下载失败");
    }
  }

  async function installCustomPlugin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      let raw = String(form.get("manifest") ?? "").trim();
      const file = form.get("manifestFile");
      if (file instanceof File && file.size > 0) raw = await file.text();
      if (!raw) throw new Error("请粘贴插件 manifest JSON，或选择插件包文件");
      const parsed = JSON.parse(raw);
      const manifest = parsed.manifest ?? parsed;
      const installed = await api<{ code: string; name: string }>("/v1/admin/plugins/custom", {
        method: "POST",
        body: JSON.stringify({ manifest, secret: String(form.get("secret") ?? "").trim() || undefined }),
      });
      setMessage(`插件「${installed.name}」已安装，请在本页配置表单填写并保存启用。`);
      await load();
      openPluginConfig(installed.code, false);
    } catch (installError) {
      setError(installError instanceof Error ? installError.message : "自写插件安装失败");
    }
  }

  async function deleteCustomPlugin(plugin: Plugin) {
    if (!window.confirm(`确定删除自写插件「${plugin.name}」吗？`)) return;
    try {
      await api(`/v1/admin/plugins/${plugin.id}`, { method: "DELETE" });
      setMessage("自写插件已删除。");
      await load();
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : "删除插件失败");
    }
  }

  async function uploadBrandImage(file: File): Promise<{ assetId: string; publicUrl: string }> {
    if (!file.type.startsWith("image/")) throw new Error("请选择图片文件（JPEG、PNG、WebP、GIF 或 AVIF）");
    if (file.size > 10 * 1024 * 1024) throw new Error("品牌图片不能超过 10 MB，请换一张图片");
    const created = await api<{ asset: { id: string }; uploadUrl: string }>("/v1/admin/brand/images/uploads", {
      method: "POST",
      body: JSON.stringify({ filename: file.name, contentType: file.type, sizeBytes: file.size }),
    });
    await putUploadFile(created.uploadUrl, file);
    return api<{ assetId: string; publicUrl: string }>("/v1/admin/brand/images/complete", {
      method: "POST",
      body: JSON.stringify({ assetId: created.asset.id }),
    });
  }

  function brandImageField(input: {
    label: string;
    previewUrl: string | null;
    onUploaded: (assetId: string, publicUrl: string) => void;
    onClear: () => void;
  }) {
    return (
      <div className="brand-image-field">
        <span>{input.label}（直接上传）</span>
        <div className="brand-image-row">
          {input.previewUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={input.previewUrl} alt={`${input.label}预览`} />
          ) : (
            <span className="brand-image-empty">未设置</span>
          )}
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp,image/gif,image/avif"
            aria-label={`上传${input.label}`}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (!file) return;
              void uploadBrandImage(file)
                .then((result) => {
                  input.onUploaded(result.assetId, result.publicUrl);
                  setMessage(`${input.label}已上传，保存后生效。`);
                  setError(null);
                })
                .catch((uploadError) => setError(uploadError instanceof Error ? uploadError.message : "品牌图片上传失败"));
            }}
          />
          {input.previewUrl ? (
            <button className="button button-secondary" type="button" onClick={input.onClear}>移除</button>
          ) : null}
        </div>
        <small>支持 JPEG、PNG、WebP、GIF、AVIF，单张不超过 10 MB。</small>
      </div>
    );
  }

  async function saveBrand(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api("/v1/admin/brand", {
        method: "PUT",
        body: JSON.stringify({
          brandName: form.get("brandName"),
          primaryColor: form.get("primaryColor"),
          accentColor: form.get("accentColor"),
          backgroundColor: form.get("backgroundColor"),
          supportEmail: form.get("supportEmail") || undefined,
          senderName: form.get("senderName") || undefined,
          footerTitle: String(form.get("footerTitle") || "").trim() || null,
          footerText: String(form.get("footerText") || "").trim() || null,
          footerNotice: String(form.get("footerNotice") || "").trim() || null,
          theme: form.get("theme"),
          template: form.get("template"),
          logoAssetId: brandLogoAssetId,
          backgroundAssetId: brandBackgroundAssetId,
          backgroundImageUrl: brandBackgroundAssetId !== undefined || backgroundPreset === null
            ? undefined
            : backgroundPreset || null,
          backgroundOverlay: Number(form.get("backgroundOverlay") ?? 0),
          customCss: form.get("customCss") || null,
        }),
      });
      setMessage("品牌设置已保存，前台将使用新的品牌与主题色。");
      setBrandLogoAssetId(undefined);
      setBrandBackgroundAssetId(undefined);
      setBackgroundPreset(null);
      await load();
    } catch (brandError) {
      setError(brandError instanceof Error ? brandError.message : "保存品牌失败");
    }
  }

  async function addDomain(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      const result = await api<{ dnsRecord: { host: string; value: string } }>("/v1/admin/domains", {
        method: "POST",
        body: JSON.stringify({ hostname: form.get("hostname") }),
      });
      formElement.reset();
      setMessage(`域名已添加。请添加 DNS TXT：${result.dnsRecord.host} = ${result.dnsRecord.value}`);
      await load();
    } catch (domainError) {
      setError(domainError instanceof Error ? domainError.message : "添加域名失败");
    }
  }

  async function selectCatalogItem(item: CatalogItem) {
    const salePrice = window.prompt("分销售价（元）", (item.suggestedMinor / 100).toFixed(2));
    if (!salePrice) return;
    try {
      await api("/v1/reseller/listings", {
        method: "POST",
        body: JSON.stringify({
          catalogProductId: item.id,
          salePriceMinor: Math.round(Number(salePrice) * 100),
          commissionBps: 0,
        }),
      });
      setMessage("已加入本店商品。");
      await load();
    } catch (selectError) {
      setError(selectError instanceof Error ? selectError.message : "选品失败");
    }
  }

  async function requestWithdrawal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      await api("/v1/reseller/withdrawals", {
        method: "POST",
        body: JSON.stringify({
          amountMinor: Math.round(Number(form.get("amount")) * 100),
          method: form.get("method"),
          accountName: form.get("accountName"),
          accountRef: form.get("accountRef"),
        }),
      });
      formElement.reset();
      setMessage("提现申请已提交，可用余额已冻结。");
      await load();
    } catch (withdrawalError) {
      setError(withdrawalError instanceof Error ? withdrawalError.message : "提现申请失败");
    }
  }


  async function retryDeadLetter(id: string) {
    try {
      await api(`/v1/admin/jobs/dead-letters/${id}/retry`, { method: "POST", body: "{}" });
      setMessage("死信已重置为待处理，Worker 将重新发布。");
      await load();
    } catch (retryError) {
      setError(retryError instanceof Error ? retryError.message : "死信重试失败");
    }
  }

  async function resolveDeadLetter(id: string) {
    if (!window.confirm("确认标记处理？该死信将关闭且不再重新投递（记录保留可查）。")) return;
    try {
      await api(`/v1/admin/jobs/dead-letters/${id}/resolve`, { method: "POST", body: "{}" });
      setMessage("死信已标记处理，不再重新投递。");
      await load();
    } catch (resolveError) {
      setError(resolveError instanceof Error ? resolveError.message : "标记处理死信失败");
    }
  }

  async function markAllNoticesRead() {
    setNoticeBusy(true);
    try {
      const result = await api<{ alertsAcknowledged: number; remaining: { openDeadLetters: number; failedNotifications: number } }>(
        "/v1/admin/jobs/notifications/read-all",
        { method: "POST", body: "{}" },
      );
      const remaining = result.remaining.openDeadLetters + result.remaining.failedNotifications;
      setMessage(
        `已将 ${result.alertsAcknowledged} 条告警标记已读。` +
          (remaining ? `另有 ${remaining} 条死信/失败通知需在系统任务中处理。` : ""),
      );
      await load();
    } catch (readError) {
      setError(readError instanceof Error ? readError.message : "全部已读失败");
    } finally {
      setNoticeBusy(false);
    }
  }

  async function clearNotices() {
    if (!window.confirm("确认清空通知？未解决告警将标记解决（记录保留可查）；死信与失败通知不会被清空。")) return;
    setNoticeBusy(true);
    try {
      const result = await api<{ alertsResolved: number; remaining: { openDeadLetters: number; failedNotifications: number } }>(
        "/v1/admin/jobs/notifications/clear",
        { method: "POST", body: "{}" },
      );
      const remaining = result.remaining.openDeadLetters + result.remaining.failedNotifications;
      setMessage(
        `已清空 ${result.alertsResolved} 条告警。` +
          (remaining ? `另有 ${remaining} 条死信/失败通知需在系统任务中处理。` : ""),
      );
      await load();
    } catch (clearError) {
      setError(clearError instanceof Error ? clearError.message : "清空通知失败");
    } finally {
      setNoticeBusy(false);
    }
  }


  async function deleteAllJobRecords() {
    const total = jobs ? jobs.outbox.length + jobs.deadLetters.length + jobs.alerts.length + jobs.notifications.length : 0;
    if (!window.confirm(`确认删除全部系统任务记录？\n\n将永久删除本店 Outbox 事件、死信、任务告警和通知记录（当前页显示约 ${total} 条，实际按全量删除），待处理事件删除后未发送通知将不再发送。此操作不可恢复。\n\n退款回收属于财务记录，不会删除。`)) return;
    setNoticeBusy(true);
    try {
      const result = await api<{ total: number; deleted: { outbox: number; deadLetters: number; alerts: number; notifications: number } }>(
        "/v1/admin/jobs/delete-all",
        { method: "POST", body: JSON.stringify({ confirm: true }) },
      );
      setMessage(`已删除全部系统任务记录 ${result.total} 条（Outbox ${result.deleted.outbox}、死信 ${result.deleted.deadLetters}、告警 ${result.deleted.alerts}、通知 ${result.deleted.notifications}）。`);
      await load();
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : "删除全部记录失败");
    } finally {
      setNoticeBusy(false);
    }
  }

  async function resolveAlert(id: string) {
    try {
      await api(`/v1/admin/jobs/alerts/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "RESOLVED" }),
      });
      setMessage("任务告警已解决。");
      await load();
    } catch (alertError) {
      setError(alertError instanceof Error ? alertError.message : "处理告警失败");
    }
  }


  async function updateCentralFulfillment(item: (typeof centralQueue)[number], centralStatus: string) {
    const carrier = centralStatus === "SHIPPED" ? window.prompt("物流公司", "顺丰") || undefined : undefined;
    const trackingNumber = centralStatus === "SHIPPED" ? window.prompt("物流单号") || undefined : undefined;
    try {
      await api(`/v1/platform/central-fulfillment/${item.id}`, {
        method: "PATCH",
        body: JSON.stringify({ tenantId: item.tenantId, centralStatus, carrier, trackingNumber }),
      });
      setMessage("总部履约状态已更新");
      await load();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "更新总部履约失败");
    }
  }


  async function restockCentral(item: (typeof centralQueue)[number]) {
    const quantity = Number(window.prompt("补货数量", String(item.quantity)) || 0);
    if (quantity <= 0) return;
    try {
      await api(`/v1/platform/central-fulfillment/${item.id}/restock`, {
        method: "POST",
        body: JSON.stringify({ tenantId: item.tenantId, quantity }),
      });
      setMessage("补货完成，订单已重新进入履约队列");
      await load();
    } catch (restockError) {
      setError(restockError instanceof Error ? restockError.message : "补货失败");
    }
  }

  async function updateTenantStatus(tenant: Tenant, status: string, label: string) {
    if (!window.confirm(`确认${label}“${tenant.name}”吗？`)) return;
    try {
      const result = await api<{ message: string }>(`/v1/platform/tenants/${tenant.id}/status`, {
        method: "PATCH",
        body: JSON.stringify({ status, reason: label }),
      });
      setMessage(result.message);
      await load();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "处理店铺失败");
    }
  }

  async function createBusinessRecord(event: FormEvent<HTMLFormElement>, path: string, fields: string[], numericFields: string[] = []) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const body: Record<string, unknown> = {};
    for (const field of fields) {
      const value = form.get(field);
      if (value !== null && value !== "") body[field] = numericFields.includes(field) ? Math.round(Number(value) * (field === "amountMinor" ? 100 : 1)) : value;
    }
    try {
      const result = await api<any>(path, { method: "POST", body: JSON.stringify(body) });
      setMessage(
        result.plainKey
          ? `API Key 已创建，只显示一次：${result.plainKey}`
          : result.plainSecret
            ? `Webhook 已创建，签名密钥只显示一次，请配置到接收方验签：${result.plainSecret}`
            : "已保存。",
      );
      formElement.reset();
      await load().catch(() => undefined);
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : "保存失败");
    }
  }

  async function saveContentPage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const body = {
      slug: String(form.get("slug") ?? "").trim(),
      title: String(form.get("title") ?? "").trim(),
      category: String(form.get("category") ?? "公告").trim() || "公告",
      content: String(form.get("content") ?? ""),
      status: String(form.get("status") ?? "PUBLISHED"),
      sortOrder: Number(form.get("sortOrder") ?? 0) || 0,
    };
    try {
      if (editingContent) {
        await api(`/v1/admin/business-center/content-pages/${editingContent.id}`, { method: "PATCH", body: JSON.stringify(body) });
        setMessage("内容已保存。");
      } else {
        await api("/v1/admin/business-center/content-pages", { method: "POST", body: JSON.stringify(body) });
        setMessage("内容已发布/保存。");
      }
      setEditingContent(null);
      await load().catch(() => undefined);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "保存内容失败");
    }
  }

  async function contentPageAction(item: any, action: "publish" | "offline" | "delete") {
    if (action === "delete" && !window.confirm(`确定删除内容「${item.title}」吗？删除后不可恢复。`)) return;
    try {
      if (action === "delete") {
        await api(`/v1/admin/business-center/content-pages/${item.id}`, { method: "DELETE" });
        if (editingContent?.id === item.id) setEditingContent(null);
        setMessage("内容已删除。");
      } else {
        await api(`/v1/admin/business-center/content-pages/${item.id}`, {
          method: "PATCH",
          body: JSON.stringify({ status: action === "publish" ? "PUBLISHED" : "OFFLINE" }),
        });
        setMessage(action === "publish" ? "内容已发布上线。" : "内容已下线。");
      }
      await load().catch(() => undefined);
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "操作失败");
    }
  }

  async function saveAdvertisement(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const linkUrl = String(form.get("linkUrl") ?? "").trim();
    try {
      if (editingAd) {
        await api(`/v1/admin/business-center/advertisements/${editingAd.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            title: String(form.get("title") ?? "").trim(),
            placement: String(form.get("placement") ?? "首页").trim() || "首页",
            linkUrl: linkUrl || null,
            sortOrder: Number(form.get("sortOrder") ?? 0) || 0,
            startsAt: String(form.get("startsAt") ?? "") ? new Date(String(form.get("startsAt"))).toISOString() : null,
            endsAt: String(form.get("endsAt") ?? "") ? new Date(String(form.get("endsAt"))).toISOString() : null,
            ...(adImageAssetId !== undefined ? { imageAssetId: adImageAssetId } : {}),
          }),
        });
        setMessage("广告已保存。");
      } else {
        await api("/v1/admin/business-center/advertisements", {
          method: "POST",
          body: JSON.stringify({
            title: String(form.get("title") ?? "").trim(),
            placement: String(form.get("placement") ?? "首页").trim() || "首页",
            ...(adImageAssetId ? { imageAssetId: adImageAssetId } : {}),
            linkUrl: linkUrl || undefined,
            sortOrder: Number(form.get("sortOrder") ?? 0) || 0,
            ...(String(form.get("startsAt") ?? "") ? { startsAt: new Date(String(form.get("startsAt"))).toISOString() } : {}),
            ...(String(form.get("endsAt") ?? "") ? { endsAt: new Date(String(form.get("endsAt"))).toISOString() } : {}),
          }),
        });
        setMessage("广告已保存。");
      }
      setEditingAd(null);
      setAdImageAssetId(undefined);
      setAdImagePreview(null);
      await load().catch(() => undefined);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "保存广告失败");
    }
  }

  async function deleteAdvertisement(item: any) {
    if (!window.confirm(`确定删除广告「${item.title}」吗？删除后不可恢复。`)) return;
    try {
      await api(`/v1/admin/business-center/advertisements/${item.id}`, { method: "DELETE" });
      if (editingAd?.id === item.id) { setEditingAd(null); setAdImageAssetId(undefined); setAdImagePreview(null); }
      setMessage("广告已删除。");
      await load().catch(() => undefined);
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "删除广告失败");
    }
  }

  async function updateOperationsRecord(path: string, body: Record<string, unknown>) {
    try {
      await api(path, { method: "PATCH", body: JSON.stringify(body) });
      setMessage("已处理。");
      await load();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "处理失败");
    }
  }

  async function reviewFinanceApproval(id: string, status: string) {
    try {
      await api(`/v1/admin/next-center/finance-approvals/${id}`, { method: "PATCH", body: JSON.stringify({ status }) });
      setMessage("财务审批已处理。");
      await load();
    } catch (reviewError) {
      setError(reviewError instanceof Error ? reviewError.message : "审批失败");
    }
  }


  async function toggleBusinessRecord(kind: string, id: string, active: boolean) {
    try {
      await api(`/v1/admin/business-center/${kind}/${id}/toggle`, { method: "PATCH", body: JSON.stringify({ active }) });
      setMessage(active ? "已启用。" : "已停用。");
      await load();
    } catch (toggleError) {
      setError(toggleError instanceof Error ? toggleError.message : "操作失败");
    }
  }

  async function createTenant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      await api("/v1/platform/tenants", {
        method: "POST",
        body: JSON.stringify({
          slug: form.get("slug"),
          name: form.get("name"),
          mode: form.get("mode"),
          status: "PENDING",
          hostname: form.get("hostname") || undefined,
        }),
      });
      formElement.reset();
      setMessage("店铺已创建，域名仍需完成所有权验证后才能启用。");
      await load();
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : "创建店铺失败");
    }
  }

  const runEnterpriseAction = async (path: string) => {
    try { await api(path, { method: "POST", body: JSON.stringify({}) }); setMessage("企业经营中心任务已执行"); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : "执行失败"); }
  };

  if (loading && !me) {
    // 不再显示骨架屏：直接渲染真实后台导航与页头，账号与数据
    // 返回后自动填充正文；菜单在等待期间即可点击切换。
    const initialItem =
      adminNavFlat.find((item) => item.href === pathname) ??
      adminNavFlat.find((item) => pathname.startsWith(`${item.href}/`));
    return (
      <main className="admin-layout">
        <aside className="admin-sidebar" aria-label={tr("common.adminSidebar")}>
          <div className="sidebar-brand">
            <span className="sidebar-logo"><img src="/icon-192.png?v=20261228c" alt="LLX Store" width={30} height={30} /></span>
            <div className="sidebar-brand-text"><strong>LLX Store</strong><small>{tr("common.hqCenter")}</small></div>
          </div>
          <nav aria-label={tr("common.adminNav")}>
            {adminNavGroups.map((group) => (
              <div key={group.id} className="nav-group expanded">
                <button type="button" className="nav-group-head" aria-expanded="true">
                  <NavIcon name={group.icon} />
                  <span>{tr(`navGroup.${group.id}`)}</span>
                </button>
                <div className="nav-group-items">
                  {group.items.map((item) => (
                    <Link
                      key={item.id}
                      href={item.href}
                      className={item.id === initialItem?.id ? "active" : ""}
                      aria-current={item.id === initialItem?.id ? "page" : undefined}
                    >
                      <NavIcon name={item.icon} /><span>{tr(`nav.${item.id}`)}</span>
                    </Link>
                  ))}
                </div>
              </div>
            ))}
          </nav>
        </aside>
        <div className="admin-main" aria-busy="true">
          <header className="topbar">
            <div className="topbar-tenant">
              <strong>{initialItem ? `${tr(`navGroup.${initialItem.groupId}`)} · ${tr(`nav.${initialItem.id}`)}` : "LLX Store"}</strong>
            </div>
          </header>
        </div>
      </main>
    );
  }

  if (!me) {
    return (
      <main className="login-shell">
        <section className="login-card">
          <div className="brand"><span>L</span> LLX Store</div>
          <p className="eyebrow">{tr("login.eyebrow")}</p>
          <h1>{tr("login.title")}</h1>
          <p className="muted">{tr("login.subtitle", { slug: tenantSlug })}</p>
          {error ? <div className="alert alert-error">{error}</div> : null}
          {!error && typeof window !== "undefined" && new URLSearchParams(window.location.search).get("error") ? (
            <div className="alert alert-error">
              {new URLSearchParams(window.location.search).get("error")?.slice(0, 200)}
            </div>
          ) : null}
          <AdminIdLogin label={tr("login.llxId")} hint={tr("login.llxIdHint")} />
          <p className="muted" style={{ textAlign: "center", margin: "16px 0 8px" }}>{tr("login.orAccount")}</p>
          <label>
            {tr("common.language")}
            <select
              value={locale}
              onChange={(event) => applyPreferences(event.target.value, timezone)}
              aria-label={tr("common.language")}
            >
              {LOCALE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </label>
          <form onSubmit={login}>
            <label>{tr("login.email")}<input name="email" type="email" required autoComplete="email" /></label>
            <label>{tr("login.password")}<input name="password" type="password" required autoComplete="current-password" /></label>
            <label>{tr("login.mfaCode")}<input name="mfaCode" inputMode="numeric" autoComplete="one-time-code" /></label>
            <label>{tr("login.emailCode")}<input name="emailCode" inputMode="numeric" autoComplete="one-time-code" maxLength={6} /></label>
            <button className="button button-primary" type="submit">{tr("login.submit")}</button>
          </form>
          <p className="muted" style={{ textAlign: "center", marginTop: 12 }}><a href="/forgot-password">{tr("login.forgotPassword")}</a></p>
        </section>
      </main>
    );
  }

  const permissions = me.tenantMember?.permissions ?? [];
  const platformPermissions = me.platformAdmin?.permissions ?? [];

  // ---- 码支付待核验与订单的关联（订单列表标记/核验入口/详情共用）----
  // qrPayments 由 finance.read 加载（订单页与财务页同一份数据）；
  // 同一订单多笔时优先展示待核验的那笔。
  const qrPaymentByOrderNo = new Map<string, QrPayment>();
  for (const payment of qrPayments) {
    const existing = qrPaymentByOrderNo.get(payment.order.orderNo);
    if (!existing || (isQrPendingVerify(payment.qrState) && !isQrPendingVerify(existing.qrState))) {
      qrPaymentByOrderNo.set(payment.order.orderNo, payment);
    }
  }
  const pendingQrPayments = qrPayments.filter((payment) => isQrPendingVerify(payment.qrState));
  const qrReviewPayment = qrReviewPaymentId
    ? qrPayments.find((payment) => payment.id === qrReviewPaymentId) ?? null
    : null;
  const qrReviewOrder = qrReviewPayment
    ? orders.find((order) => order.orderNo === qrReviewPayment.order.orderNo) ?? null
    : null;
  const orderDetail = orderDetailId ? orders.find((order) => order.id === orderDetailId) ?? null : null;
  const orderDetailQr = orderDetail ? qrPaymentByOrderNo.get(orderDetail.orderNo) ?? null : null;

  // 收款归属：码支付收款码为平台总部配置，账户名取网关配置 accountName，
  // 接口未返回时如实标注，不写死任何账户名。
  const receivingAccountLabel = (payment: QrPayment): string => {
    const provider = paymentProviders.find((item) => item.id === payment.providerConfigId)
      ?? (payment.providerConfig
        ? paymentProviders.find((item) => item.id === payment.providerConfig?.id)
        : undefined);
    const accountName = String(
      provider?.config?.accountName ?? payment.providerConfig?.config?.accountName ?? "",
    ).trim();
    if (accountName) return `${accountName}（平台总部收款）`;
    const providerName = provider?.name ?? payment.providerConfig?.name;
    return providerName
      ? `${providerName}（平台总部收款，接口未返回账户名）`
      : "平台总部收款账户（接口未返回账户名）";
  };

  // 金额拆分与商家归属：只展示接口已返回字段；缺失项返回 null，
  // 由弹窗统一提示「接口未返回」，不按总额猜测拆分。
  const ownershipSummary = (order: AdminOrder | null, payment: QrPayment | null) => {
    const items = order?.items ?? payment?.order.items ?? [];
    const itemLineTotal = items.length && items.every((item) => typeof item.lineTotalMinor === "number")
      ? items.reduce((sum, item) => sum + (item.lineTotalMinor ?? 0), 0)
      : null;
    const goodsMinor = order?.subtotalMinor ?? payment?.order.subtotalMinor ?? itemLineTotal;
    const shippingMinor = order?.shippingMinor ?? payment?.order.shippingMinor ?? null;
    const discountMinor = order?.discountMinor ?? payment?.order.discountMinor ?? null;
    const taxMinor = order?.taxMinor ?? payment?.order.taxMinor ?? null;
    const merchantGroups = new Map<string, { name: string; goodsMinor: number | null; rateBps: number | null }>();
    for (const item of items) {
      const name = item.merchantName ?? item.merchant?.name ?? null;
      if (!name) continue;
      const group = merchantGroups.get(name) ?? { name, goodsMinor: 0, rateBps: null };
      group.goodsMinor = group.goodsMinor !== null && typeof item.lineTotalMinor === "number"
        ? group.goodsMinor + item.lineTotalMinor
        : null;
      group.rateBps = item.commissionRateBps ?? item.merchant?.commissionRateBps ?? group.rateBps;
      merchantGroups.set(name, group);
    }
    const merchants = [...merchantGroups.values()].map((group) => {
      // 佣金口径与后端结算一致：商家商品金额 × 佣金率，向下取整到分。
      const commissionMinor = group.goodsMinor !== null && group.rateBps !== null
        ? Math.floor((group.goodsMinor * group.rateBps) / 10000)
        : null;
      return {
        ...group,
        commissionMinor,
        settlementMinor: commissionMinor !== null && group.goodsMinor !== null
          ? group.goodsMinor - commissionMinor
          : null,
      };
    });
    return { items, goodsMinor, shippingMinor, discountMinor, taxMinor, merchants };
  };
  const moneyText = (minor: number | null | undefined, currency = "CNY") =>
    minor === null || minor === undefined ? "—（接口未返回）" : formatMoney(minor, currency, locale);

  // ---- 首页概览数据（全部来自现有接口已加载数据，无数据时为 0 / 暂无）----
  // analytics: GET /v1/admin/analytics?days=N（summary/trend/orderStatuses/topProducts/lowStock）
  // orders: GET /v1/admin/orders；tenants: GET /v1/platform/tenants 或 /v1/store-applications/mine（仅 ACTIVE）
  const todayTrend = analytics && analytics.trend.length ? analytics.trend[analytics.trend.length - 1] : null;
  const trendSlice = analytics ? analytics.trend.slice(-30) : [];
  const trendMax = Math.max(...trendSlice.map((item) => item.revenueMinor), 1);
  const chartW = 640, chartH = 220, chartPadT = 18, chartPadB = 30, chartPadX = 10;
  const chartPoints = trendSlice.map((item, index) => {
    const x = chartPadX + (trendSlice.length <= 1 ? (chartW - chartPadX * 2) / 2 : (index / (trendSlice.length - 1)) * (chartW - chartPadX * 2));
    const y = chartPadT + (1 - item.revenueMinor / trendMax) * (chartH - chartPadT - chartPadB);
    return { ...item, x, y };
  });
  const chartLine = chartPoints.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(" ");
  const chartArea = chartPoints.length
    ? `${chartPadX},${chartH - chartPadB} ${chartLine} ${chartW - chartPadX},${chartH - chartPadB}`
    : "";
  const statusTotal = (analytics?.orderStatuses ?? []).reduce((sum, item) => sum + item.count, 0);
  const donutPalette = ["#2563eb", "#16a34a", "#f59e0b", "#dc2626", "#7c3aed", "#0891b2", "#64748b"];
  const donutC = 2 * Math.PI * 54;
  let donutAcc = 0;
  const donutSegments = (analytics?.orderStatuses ?? []).map((item, index) => {
    const fraction = statusTotal > 0 ? item.count / statusTotal : 0;
    const segment = { ...item, color: donutPalette[index % donutPalette.length], dash: fraction * donutC, offset: -donutAcc * donutC, fraction };
    donutAcc += fraction;
    return segment;
  });
  const today = analytics?.summary.today ?? null;
  const branchRanking = analytics?.branchRanking ?? [];
  const branchCount = analytics?.branchCount ?? tenants.filter((tenant) => tenant.kind === "BRANCH" && tenant.status === "ACTIVE").length;
  const branchScopeLabel = analytics?.branchScope === "platform" ? "全部正常分站（不含商家店铺）" : analytics?.branchScope === "subtree" ? "下级真分站（不含商家店铺）" : "真分站（不含商家店铺）";
  const recentActivity = analytics?.recentActivity ?? [];
  // 顶栏只显示名字（不显示登录用户名/邮箱）；未设置名字时用通用称呼，
  // 本人可在个人设置中自由修改显示名字与头像。
  const adminName = me.user.displayName?.trim() || tr("common.admin");
  const roleLabel = me.platformAdmin ? `${tr("common.platform")} · ${me.platformAdmin.role}` : me.tenantMember ? `${tr("common.store")} · ${me.tenantMember.role}` : tr("common.admin");
  const activeItem =
    adminNavFlat.find((item) => item.href === pathname) ??
    adminNavFlat.find((item) => pathname.startsWith(`${item.href}/`));
  // 未读口径：OPEN 为未读；「全部已读」转 ACKNOWLEDGED 后不再计入角标，
  // 「清空」转 RESOLVED。死信/失败通知是待处理事项，始终计入。
  const openAlerts = (jobs?.alerts ?? []).filter((alert) => alert.status === "OPEN");
  const acknowledgedAlerts = (jobs?.alerts ?? []).filter((alert) => alert.status === "ACKNOWLEDGED");
  const openDeadLetters = (jobs?.deadLetters ?? []).filter((item) => item.status === "OPEN");
  const failedNotifications = (jobs?.notifications ?? []).filter((item) => item.status === "FAILED");
  const noticeCount = openAlerts.length + openDeadLetters.length + failedNotifications.length;
  const navLabel = (item: AdminNavItem) => { const text = tr(`nav.${item.id}`); return text === `nav.${item.id}` ? item.label : text; };
  const navNote = (item: AdminNavItem) => (item.note ? tr(`navNote.${item.id}`) : "");
  const renderNavItem = (item: AdminNavItem) => (
    <Link
      key={item.id}
      href={item.href}
      title={item.note ? `${navLabel(item)}（${navNote(item)}）` : navLabel(item)}
      className={item.id === activeItem?.id ? "active" : ""}
      aria-current={item.id === activeItem?.id ? "page" : undefined}
      onClick={() => setMobileNavOpen(false)}
    >
      <NavIcon name={item.icon} /><span>{navLabel(item)}</span>
    </Link>
  );

  return (
    <main className={`admin-layout${sidebarCollapsed ? " sidebar-collapsed" : ""}${mobileNavOpen ? " mobile-nav-open" : ""}`}>
      {mobileNavOpen ? (
        <button type="button" className="sidebar-backdrop" aria-label={tr("common.closeNav")} onClick={() => setMobileNavOpen(false)} />
      ) : null}
      <aside className="admin-sidebar" aria-label={tr("common.adminSidebar")}>
        <div className="sidebar-brand">
          <span className="sidebar-logo"><img src="/icon-192.png?v=20261228c" alt="LLX Store" width={30} height={30} /></span>
          <div className="sidebar-brand-text"><strong>LLX Store</strong><small>{me.consoleType === "branch" ? `分站后台${me.subscription ? ` · ${me.subscription.planName}` : ""}` : tr("common.hqCenter")}</small></div>
          <button
            type="button"
            className="sidebar-collapse-btn"
            onClick={toggleSidebar}
            aria-label={sidebarCollapsed ? tr("common.expandSidebar") : tr("common.collapseSidebar")}
            title={sidebarCollapsed ? tr("common.expandSidebar") : tr("common.collapseSidebar")}
          >
            <NavIcon name="chevron" />
          </button>
          <button
            type="button"
            className="sidebar-close-btn"
            onClick={() => setMobileNavOpen(false)}
            aria-label={tr("common.closeNav")}
          >
            <NavIcon name="close" />
          </button>
        </div>
        <nav aria-label={tr("common.adminNav")}>
          {visibleNavGroups(me).map((group) => {
            const expanded = sidebarCollapsed ? false : Boolean(openGroups[group.id]) || group.items.some((item) => item.id === activeItem?.id);
            return (
              <div key={group.id} className={`nav-group${expanded ? " expanded" : ""}`}>
                <button
                  type="button"
                  className="nav-group-head"
                  aria-expanded={expanded}
                  title={tr(`navGroup.${group.id}`)}
                  onClick={() => (sidebarCollapsed ? toggleSidebar() : toggleGroup(group.id))}
                >
                  <NavIcon name={group.icon} />
                  <span>{tr(`navGroup.${group.id}`)}</span>
                  <span className="nav-chevron"><NavIcon name="chevron" /></span>
                </button>
                {expanded ? <div className="nav-group-items">{group.items.map(renderNavItem)}</div> : null}
              </div>
            );
          })}
        </nav>
        <div className="sidebar-foot">
          <small>{tr("common.currentStore")}</small>
          <strong>{me.tenant?.name ?? tr("common.noStore")}</strong>
          <small>{me.tenant?.slug ?? ""}</small>
        </div>
      </aside>
      <div className="admin-main">
      <header className="topbar">
        <button
          type="button"
          className="topbar-menu-btn"
          onClick={() => setMobileNavOpen(true)}
          aria-label={tr("common.openNav")}
        >
          <NavIcon name="menu" />
        </button>
        <div className="topbar-tenant">
          <strong>{activeItem ? `${tr(`navGroup.${activeItem.groupId}`)} · ${navLabel(activeItem)}` : me.tenant?.name ?? tr("common.noStore")}</strong>
          <small>{me.tenant ? `${me.tenant.name} · ${me.tenant.slug} · ${me.tenant.mode === "INDEPENDENT" ? tr("common.independentStore") : me.tenant.mode === "RESELLER" ? tr("common.resellerStore") : tr("common.brandStore")}` : tr("common.noStore")}</small>
        </div>
        <div className="topbar-search">
          <NavIcon name="search" />
          <input
            value={navQuery}
            onChange={(event) => setNavQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter" && searchMatches[0]) { router.push(searchMatches[0].href); setNavQuery(""); } if (event.key === "Escape") setNavQuery(""); }}
            placeholder={tr("common.searchModules")}
            aria-label={tr("common.searchModulesLabel")}
          />
          {navQuery.trim() ? (
            <div className="search-results">
              {searchMatches.length ? searchMatches.slice(0, 12).map((item) => (
                <Link key={`${item.groupLabel}-${item.id}`} href={item.href} onClick={() => setNavQuery("")}>
                  <span>{navLabel(item)}</span><small>{tr(`navGroup.${item.groupId}`)}{item.note ? ` · ${navNote(item)}` : ""}</small>
                </Link>
              )) : <p>{tr("common.noMatchingModule")}</p>}
            </div>
          ) : null}
        </div>
        <div className="account">
          <div className="notice-wrap">
            <button
              type="button"
              className="notice-btn"
              aria-label={noticeCount ? tr("common.notificationsPending", { count: noticeCount }) : tr("common.notifications")}
              aria-expanded={noticeOpen}
              onClick={() => setNoticeOpen((current) => !current)}
            >
              <NavIcon name="bell" />
              {noticeCount ? <span className="notice-badge">{noticeCount > 99 ? "99+" : noticeCount}</span> : null}
            </button>
            {noticeOpen ? (
              <div className="notice-panel" role="menu" aria-label={tr("common.notifications")}>
                <div className="notice-head">
                  <strong>{tr("common.notifications")}</strong>
                  <small>{noticeCount ? tr("common.pendingCount", { count: noticeCount }) : tr("common.noPending")}</small>
                  <span className="notice-actions">
                    <button type="button" disabled={noticeBusy || openAlerts.length === 0} onClick={() => void markAllNoticesRead()}>全部已读</button>
                    <button type="button" disabled={noticeBusy || openAlerts.length + acknowledgedAlerts.length === 0} onClick={() => void clearNotices()}>清空</button>
                  </span>
                </div>
                <p className="notice-note">全部已读/清空只处理任务告警；死信与失败通知需在系统任务中重投或标记处理，不会被隐藏。</p>
                {openAlerts.slice(0, 5).map((alert) => (
                  <Link key={alert.id} href="/system" onClick={() => setNoticeOpen(false)}>
                    <strong>{alert.title}</strong><small>{alert.source} · {alert.message}</small>
                  </Link>
                ))}
                {openDeadLetters.length ? (
                  <Link href="/system" onClick={() => setNoticeOpen(false)}>
                    <strong>死信队列 {openDeadLetters.length} 条待重新投递</strong><small>系统任务 · 死信队列</small>
                  </Link>
                ) : null}
                {failedNotifications.length ? (
                  <Link href="/system" onClick={() => setNoticeOpen(false)}>
                    <strong>通知发送失败 {failedNotifications.length} 条</strong><small>系统任务 · 订单通知记录</small>
                  </Link>
                ) : null}
                {!jobs ? <p>当前账号无系统任务权限，或通知数据暂未加载。</p> : null}
                {jobs && noticeCount === 0 ? <p>暂无未解决告警、死信或失败通知。</p> : null}
                <div className="notice-links">
                  <Link href="/support" onClick={() => setNoticeOpen(false)}>客服工单与售后</Link>
                  <Link href="/platform/messages" onClick={() => setNoticeOpen(false)}>站内消息</Link>
                  <Link href="/system" onClick={() => setNoticeOpen(false)}>全部通知与告警</Link>
                </div>
              </div>
            ) : null}
          </div>
          {tenants.filter((tenant) => tenant.kind !== "MERCHANT").length > 1 ? (
            <label className="tenant-switch">{tr("common.switchStore")}
              <select
                value={me.tenant?.slug ?? ""}
                onChange={(event) => {
                  const next = event.target.value;
                  const target = tenants.find((tenant) => tenant.slug === next);
                  if (!target || next === me.tenant?.slug) return;
                  // 待开通/已停用/总部只读店铺不可切换：明确提示，不写本机标识。
                  if (target.access && !target.access.switchable) {
                    setError(`「${target.name}」${target.access.message}`);
                    return;
                  }
                  if (!target.access && target.status !== "ACTIVE") {
                    setError(`「${target.name}」${target.status === "PENDING" ? tr("commercial.pendingStoreHint") : tr("commercial.suspendedStoreHint")}`);
                    return;
                  }
                  // 切换前经服务端校验成员关系与店铺状态，防改标识越权。
                  void (async () => {
                    try {
                      const check = await api<{ access: { switchable: boolean; message: string } }>(
                        `/v1/admin/store-switch-check?slug=${encodeURIComponent(next)}`,
                      );
                      if (!check.access.switchable) {
                        setError(`「${target.name}」${check.access.message}`);
                        return;
                      }
                    } catch (checkError) {
                      setError(tr("commercial.switchCheckFailed", { message: checkError instanceof Error ? checkError.message : "请求失败" }));
                      return;
                    }
                    if (window.confirm(tr("common.switchStoreConfirm", { slug: next }))) {
                      localStorage.setItem("llx-admin-tenant", next);
                      window.location.reload();
                    }
                  })();
                }}
              >
                {tenants.filter((tenant) => tenant.kind !== "MERCHANT").map((tenant) => {
                  const blocked = tenant.access ? !tenant.access.switchable : tenant.status !== "ACTIVE";
                  const suffix = tenant.status === "PENDING" ? "待开通 · 不可切换" : tenant.status === "SUSPENDED" ? "已停用 · 不可切换" : blocked ? "只读 · 不可切换" : "";
                  const kindLabel = tenant.kind === "MAIN" ? "主站" : "分站";
                  return (
                    <option key={tenant.id} value={tenant.slug} disabled={blocked && tenant.slug !== me.tenant?.slug}>
                      {tenant.name}（{tenant.slug}）· {kindLabel}{suffix ? ` · ${suffix}` : ""}
                    </option>
                  );
                })}
              </select>
            </label>
          ) : null}
          <div className="account-wrap">
            <button
              type="button"
              className="admin-chip admin-chip-btn"
              aria-haspopup="menu"
              aria-expanded={accountOpen}
              aria-label={tr("profile.topbarLabel", { name: adminName })}
              title={`${adminName} · ${tr("nav.profile")}`}
              onClick={() => { setAccountOpen((current) => !current); setNoticeOpen(false); }}
            >
              {me.user.avatarUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img className="admin-avatar admin-avatar-img" src={me.user.avatarUrl} alt="" width={38} height={38} />
              ) : (
                <span className="admin-avatar">{adminName.slice(0, 1).toUpperCase()}</span>
              )}
              <div><strong>{adminName}</strong><small>{roleLabel}</small></div>
              <span className="account-chevron" aria-hidden="true"><NavIcon name="chevron" /></span>
            </button>
            {accountOpen ? (
              <div className="account-panel" role="menu" aria-label={tr("nav.profile")}>
                <div className="account-panel-head">
                  {me.user.avatarUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img className="admin-avatar admin-avatar-img account-panel-avatar" src={me.user.avatarUrl} alt="" width={52} height={52} />
                  ) : (
                    <span className="admin-avatar account-panel-avatar">{adminName.slice(0, 1).toUpperCase()}</span>
                  )}
                  <div><strong>{adminName}</strong><small>{roleLabel}</small></div>
                </div>
                <Link className="account-profile-link" href="/profile" role="menuitem" onClick={() => setAccountOpen(false)}>
                  <strong>个人设置</strong>
                  <small>修改显示名字、头像、简介与通知偏好</small>
                </Link>
                <Link className="account-menu-link" href="/profile" role="menuitem" onClick={() => setAccountOpen(false)}>账号安全与修改密码</Link>
                <button
                  type="button"
                  className="account-menu-link account-logout"
                  role="menuitem"
                  onClick={() => { setAccountOpen(false); void logout(); }}
                >
                  {tr("common.logout")}
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </header>

      {message ? <div className="alert alert-success">{message}</div> : null}
      {error ? <div className="alert alert-error">{error}</div> : null}

      {section === "overview" && !feature ? (
        <div className="dashboard">
          <div className="page-head">
            <div>
              <h1>数据工作台</h1>
              <p className="muted">{me.tenant ? `${me.tenant.name} · ${me.tenant.slug} · ${me.tenant.mode === "INDEPENDENT" ? tr("common.independentStore") : me.tenant.mode === "RESELLER" ? tr("common.resellerStore") : tr("common.brandStore")}` : tr("common.noStore")}</p>
            </div>
            <div className="page-head-actions">
              <label>统计周期
                <select value={analyticsDays} onChange={(event) => setAnalyticsDays(Number(event.target.value))}>
                  <option value={7}>近 7 天</option><option value={30}>近 30 天</option><option value={90}>近 90 天</option><option value={365}>近 365 天</option>
                </select>
              </label>
              <button className="button button-secondary" type="button" onClick={() => void load()}>{tr("common.refresh")}</button>
            </div>
          </div>

          {analyticsError ? (
            <div className="alert alert-error" role="alert">
              数据工作台加载失败：{analyticsError}
              <button className="button button-secondary" type="button" style={{ marginLeft: 12 }} onClick={() => void load()}>重试</button>
            </div>
          ) : null}
          {!analytics && !analyticsError ? <p className="empty-note">暂无工作台数据（当前账号可能没有财务数据权限）。</p> : null}

          <div className="kpi-grid">
            <section className="kpi-card">
              <span className="kpi-icon kpi-blue"><NavIcon name="cart" /></span>
              <div><small>今日订单</small><strong>{today ? today.orders : todayTrend ? todayTrend.orders : 0}</strong>
              <p>{today ? `${today.date} · 已支付 ${today.paidOrders} 单` : todayTrend ? `${todayTrend.date} · 已支付订单口径` : "暂无数据"}</p></div>
            </section>
            <section className="kpi-card">
              <span className="kpi-icon kpi-green"><NavIcon name="money" /></span>
              <div><small>今日销售额</small><strong>¥{today ? (today.revenueMinor / 100).toFixed(2) : todayTrend ? (todayTrend.revenueMinor / 100).toFixed(2) : "0.00"}</strong>
              <p>{today ? `${today.date} · 已支付订单` : todayTrend ? `${todayTrend.date} · 已支付订单` : "暂无数据"}</p></div>
            </section>
            <section className="kpi-card">
              <span className="kpi-icon kpi-violet"><NavIcon name="users" /></span>
              <div><small>今日新增用户</small><strong>{today ? today.newCustomers : analytics ? analytics.summary.newCustomers : 0}</strong>
              <p>{analytics ? `近 ${analytics.days} 天新增 ${analytics.summary.newCustomers} 人` : "暂无数据"}</p></div>
            </section>
            <section className="kpi-card">
              <span className="kpi-icon kpi-amber"><NavIcon name="store" /></span>
              <div><small>分站数</small><strong>{branchCount}</strong>
              <p>{branchScopeLabel}{analytics?.branchTruncated ? " · 排行仅统计前 200 个" : ""}</p></div>
            </section>
          </div>

          <div className="dash-grid">
            <section className="card panel">
              <div className="panel-head"><h2>销售趋势</h2><small>{analytics ? `近 ${trendSlice.length} 天 · 已支付销售额` : "暂无数据"}</small></div>
              {chartPoints.length ? (
                <>
                  <svg className="trend-chart" viewBox={`0 0 ${chartW} ${chartH}`} role="img" aria-label="销售趋势折线图">
                    {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
                      const y = chartPadT + ratio * (chartH - chartPadT - chartPadB);
                      return <line key={ratio} x1={chartPadX} x2={chartW - chartPadX} y1={y} y2={y} className="chart-grid" />;
                    })}
                    <polygon points={chartArea} className="chart-area" />
                    <polyline points={chartLine} className="chart-line" />
                    {chartPoints.map((point) => (
                      <circle key={point.date} cx={point.x} cy={point.y} r="3" className="chart-dot">
                        <title>{`${point.date} · ¥${(point.revenueMinor / 100).toFixed(2)} · ${point.orders} 单`}</title>
                      </circle>
                    ))}
                    <text x={chartPadX} y={12} className="chart-label">最高 ¥{(trendMax / 100).toFixed(2)}</text>
                    <text x={chartPadX} y={chartH - 8} className="chart-label">{trendSlice[0]?.date.slice(5)}</text>
                    <text x={chartW / 2} y={chartH - 8} textAnchor="middle" className="chart-label">{trendSlice[Math.floor(trendSlice.length / 2)]?.date.slice(5)}</text>
                    <text x={chartW - chartPadX} y={chartH - 8} textAnchor="end" className="chart-label">{trendSlice[trendSlice.length - 1]?.date.slice(5)}</text>
                  </svg>
                  {trendMax <= 1 ? <p className="muted">该周期暂无已支付销售额。</p> : null}
                </>
              ) : <p className="empty-note">暂无销售趋势数据（无数据分析权限或接口无返回）。</p>}
            </section>

            <section className="card panel">
              <div className="panel-head"><h2>订单分布</h2><small>{analytics ? `近 ${analytics.days} 天` : "暂无数据"}</small></div>
              <div className="donut-wrap">
                <svg className="donut-chart" viewBox="0 0 140 140" role="img" aria-label="订单分布环图">
                  <circle cx="70" cy="70" r="54" className="donut-track" />
                  {donutSegments.map((segment) => (
                    <circle key={segment.status} cx="70" cy="70" r="54" fill="none" stroke={segment.color} strokeWidth="18"
                      strokeDasharray={`${Math.max(segment.dash - 2, 0)} ${donutC}`} strokeDashoffset={segment.offset}
                      transform="rotate(-90 70 70)">
                      <title>{`${statusLabel(segment.status, locale)} ${segment.count}`}</title>
                    </circle>
                  ))}
                  <text x="70" y="66" textAnchor="middle" className="donut-total">{statusTotal}</text>
                  <text x="70" y="86" textAnchor="middle" className="chart-label">订单总数</text>
                </svg>
                {donutSegments.length ? (
                  <ul className="legend">
                    {donutSegments.map((segment) => (
                      <li key={segment.status}><span style={{ background: segment.color }} />{statusLabel(segment.status, locale)}<strong>{segment.count}（{(segment.fraction * 100).toFixed(1)}%）</strong></li>
                    ))}
                  </ul>
                 ) : <p className="empty-note">暂无订单分布数据，该周期内没有订单。</p>}
              </div>
            </section>
          </div>

          <div className="dash-grid">
            <section className="card panel">
              <div className="panel-head"><h2>分站排行</h2><Link className="panel-link" href="/platform/tenants">分站管理</Link></div>
              <p className="muted panel-note">{analytics ? `近 ${analytics.days} 天已支付销售额 · ${branchScopeLabel}，仅显示脱敏聚合` : "暂无数据"}{analytics?.branchTruncated ? " · 分站超过 200 个，排行仅统计前 200 个" : ""}</p>
              {branchRanking.length ? (
                <ol className="rank-list">
                  {branchRanking.map((branch, index) => (
                    <li key={branch.tenantId} className={branch.isCurrent ? "current" : ""}>
                      <span className="rank-no">{index + 1}</span>
                      <div><strong>{branch.name}{branch.isCurrent ? "（当前分站）" : ""}</strong>
                      <small>{branch.slug} · 订单 {branch.orders} 单</small></div>
                      <span className="rank-value">¥{(branch.revenueMinor / 100).toFixed(2)}<small>已支付 {branch.paidOrders} 单</small></span>
                    </li>
                  ))}
                </ol>
              ) : <p className="empty-note">暂无分站排行数据。</p>}
            </section>

            <section className="card panel">
              <div className="panel-head"><h2>{tr("finance.overview")}</h2><Link className="panel-link" href="/finance/settlement">财务管理</Link></div>
              {analytics ? (
                <dl className="finance-rows">
                  <div><dt>销售额（近 {analytics.days} 天）</dt><dd>¥{(analytics.summary.revenueMinor / 100).toFixed(2)}</dd></div>
                  <div><dt>退款</dt><dd>¥{(analytics.summary.refundMinor / 100).toFixed(2)}</dd></div>
                  <div><dt>净收入</dt><dd>¥{(analytics.summary.netRevenueMinor / 100).toFixed(2)}</dd></div>
                  <div><dt>客单价</dt><dd>¥{(analytics.summary.averageOrderMinor / 100).toFixed(2)}</dd></div>
                  <div><dt>已支付订单 / 订单</dt><dd>{analytics.summary.paidOrders} / {analytics.summary.orders}</dd></div>
                  <div><dt>支付转化率</dt><dd>{(analytics.summary.conversionRate * 100).toFixed(1)}%</dd></div>
                </dl>
              ) : <p className="empty-note">暂无财务数据（无数据分析权限或接口无返回）。</p>}
            </section>
          </div>

          <section className="card panel">
            <div className="panel-head"><h2>最新动态</h2><Link className="panel-link" href="/orders/order-list">订单管理</Link></div>
            {recentActivity.length ? (
              <ul className="activity-list">
                {recentActivity.map((item) => (
                  <li key={item.id}>
                    <span className="activity-dot" />
                    <div><strong>{item.orderNo}</strong><small>{item.email} · {formatDateTime(item.createdAt, locale, timezone)}</small></div>
                    <span className="activity-amount">¥{(item.totalMinor / 100).toFixed(2)}</span>
                    <StatusBadge status={item.status} />
                  </li>
                ))}
              </ul>
            ) : orders.length ? (
              <ul className="activity-list">
                {orders.slice(0, 5).map((order) => (
                  <li key={order.id}>
                    <span className="activity-dot" />
                    <div><strong>{order.orderNo}</strong><small>{order.email}</small></div>
                    <span className="activity-amount">¥{(order.totalMinor / 100).toFixed(2)}</span>
                    <StatusBadge status={order.status} />
                  </li>
                ))}
              </ul>
            ) : <p className="empty-note">暂无最新动态，有新订单后会显示在这里。</p>}
            {analytics && (analytics.lowStock.length || analytics.supportTickets.length) ? (
              <p className="muted panel-note">
                {analytics.lowStock.length ? `低库存商品 ${analytics.lowStock.length} 个` : ""}
                {analytics.lowStock.length && analytics.supportTickets.length ? " · " : ""}
                {analytics.supportTickets.length ? `客服工单：${analytics.supportTickets.map((item) => `${statusLabel(item.status, locale)} ${item.count}`).join("、")}` : ""}
              </p>
            ) : null}
            <div className="inline-actions">
              {adminNavFlat.filter((item) => ["orders", "products", "inventory", "finance", "tenants", "domains"].includes(item.id)).map((item) => <button key={item.id} type="button" onClick={() => router.push(item.href)}>{navLabel(item)}</button>)}
            </div>
          </section>
        </div>
      ) : null}

      {section === "enterprise" || (section === "overview" && feature === "analytics") ? <EnterpriseCenter data={enterpriseCenter} locale={locale} onAction={(path) => void runEnterpriseAction(path)} onCreate={(event, path, fields, numeric) => void createBusinessRecord(event, path, fields, numeric)} /> : null}
      {section === "domains" ? <DomainCenter request={api} locale={locale} /> : null}
      {section === "epay" ? <EpayCenter request={api} feature={feature} /> : null}
      {section === "platform" && feature === "merchant-review" && (permissions.includes("settings.manage") || platformPermissions.length > 0) ? <MerchantCenter request={api} locale={locale} /> : null}
      {section === "customers" && feature === "registered-users" ? (
        platformPermissions.includes("platform.users.read") ? (
          <PlatformUsers
            request={api}
            canManage={platformPermissions.includes("platform.users.manage")}
            actorRole={me.platformAdmin?.role ?? null}
          />
        ) : (
          <section className="card"><h2>已注册用户</h2><p className="muted">只有总部管理员可以查看和管理全站注册用户。</p></section>
        )
      ) : null}
      {section === "platform" && feature === "referrals" && permissions.includes("settings.manage") ? <PlatformOps request={api} feature="referrals" /> : null}
      {section === "platform" && feature === "warehouse-stock" && permissions.includes("settings.manage") ? <PlatformOps request={api} feature="warehouse-stock" /> : null}
      {section === "platform" && feature === "finance-ledger" && permissions.includes("settings.manage") ? <PlatformOps request={api} feature="finance-approvals" /> : null}
      {section === "commercial" && me.tenant ? <CommercialCenter request={api} locale={locale} feature={feature} currentTenantSlug={me.tenant.slug} currentTenantName={me.tenant.name} /> : null}
      {section === "profile" ? (
        <ProfileSettings
          request={api}
          initialLocale={locale}
          onProfileChange={(profile: AdminProfile) => {
            applyPreferences(profile.locale, profile.timezone);
            setMe((current) =>
              current
                ? {
                    ...current,
                    user: {
                      ...current.user,
                      displayName: profile.displayName,
                      avatarUrl: profile.avatarUrl,
                      locale: profile.locale,
                      timezone: profile.timezone,
                    },
                  }
                : current,
            );
          }}
        />
      ) : null}
      {sectionHeads[section] ? (
        <div className="page-head section-head">
          <div>
            <h1>{feature && activeItem ? navLabel(activeItem) : tr(`section.${section}.title`)}</h1>
            <p className="muted">{tr(`section.${section}.description`)}</p>
          </div>
          <button className="button button-secondary" type="button" onClick={() => void load()}>{tr("common.refresh")}</button>
        </div>
      ) : null}
      {isModuleIndex ? (
        <section className="card">
          <h2>{tr(`section.${section}.title`)}</h2>
          <p className="muted">选择要处理的功能，每个功能是独立页面。</p>
          {section === "platform" ? (
            <div className="stats-grid">
              <div><small>分站总数</small><strong>{tenants.filter((x) => x.kind === "BRANCH").length}</strong></div>
              <div><small>正常分站</small><strong>{tenants.filter((x) => x.kind === "BRANCH" && x.status === "ACTIVE").length}</strong></div>
              <div><small>待开通分站</small><strong>{tenants.filter((x) => x.kind === "BRANCH" && x.status === "PENDING").length}</strong></div>
              <div><small>商家店铺</small><strong>{tenants.filter((x) => x.kind === "MERCHANT").length}</strong></div>
              <div><small>商家申请待审</small><strong>{businessCenter?.merchantApplications?.filter((x: any) => x.status === "PENDING").length ?? "-"}</strong></div>
              <div><small>已发布内容</small><strong>{businessCenter?.contentPages?.filter((x: any) => x.status === "PUBLISHED").length ?? "-"}</strong></div>
              <div><small>上线广告</small><strong>{businessCenter?.advertisements?.filter((x: any) => x.active).length ?? "-"}</strong></div>
              <div><small>未读站内消息</small><strong>{businessCenter?.messages?.filter((x: any) => !x.readAt).length ?? "-"}</strong></div>
              <div><small>已安装插件</small><strong>{nextCenter?.pluginInstallations?.filter((x: any) => x.enabled).length ?? "-"}</strong></div>
              <div><small>开发者待审</small><strong>{nextCenter?.developerApps?.filter((x: any) => x.status === "PENDING").length ?? "-"}</strong></div>
              <div><small>客户数</small><strong>{operationsCenter?.summary?.customerCount ?? "-"}</strong></div>
              <div><small>待处理售后</small><strong>{operationsCenter?.summary?.afterSalesPending ?? "-"}</strong></div>
              <div><small>未解决告警</small><strong>{jobs?.alerts?.filter((x) => x.status !== "RESOLVED").length ?? "-"}</strong></div>
            </div>
          ) : null}
          <div className="inline-actions">
            {Array.from(new Map(adminNavFlat.filter((item) => item.href.startsWith(`/${section}/`)).map((item) => [item.href, item])).values()).map((item) => (
              <Link key={item.href} className="button button-secondary" href={item.href}>{navLabel(item)}</Link>
            ))}
          </div>
        </section>
      ) : null}
      <div className="grid">
        {section === "customers" && permissions.includes("members.read") && showFeature("members") ? (
          <section className="card">
            <h2 id="members">店铺成员</h2>
            <ul className="list">
              {members.map((member) => (
                <li key={member.id}>
                  <div><strong>{member.email}</strong><small>{member.role}</small></div>
                  <StatusBadge status={member.status} />
                </li>
              ))}
            </ul>
            {permissions.includes("members.manage") ? (
              <form className="compact-form" onSubmit={inviteMember}>
                <h3>邀请成员</h3>
                <label>{tr("login.email")}<input name="email" type="email" required /></label>
                <label>角色
                  <select name="role" defaultValue="OPERATOR">
                    <option value="OWNER">所有者</option>
                    <option value="ADMIN">管理员</option>
                    <option value="OPERATOR">运营</option>
                    <option value="SUPPORT">客服</option>
                    <option value="FINANCE">财务</option>
                    <option value="FINANCE_READONLY">只读财务</option>
                  </select>
                </label>
                <button className="button button-primary" type="submit">创建邀请</button>
              </form>
            ) : null}
          </section>
        ) : null}

        {section === "products" && permissions.includes("products.read") && showFeature("product-list") ? (
          <section className="card">
            <h2 id="product-list">{tr("products.list")}</h2>
            <ul className="list">
              {products.map((product, productIndex) => (
                <li key={product.id}>
                  <div>
                    {product.images?.[0] ? <img src={product.images[0].url} alt={product.name} style={{ width: 72, height: 72, objectFit: "cover", borderRadius: 10, marginBottom: 8 }} /> : null}
                    <strong>{product.name}</strong>
                    <small>{tr("products.position", { position: productIndex + 1, side: productIndex % 2 === 0 ? tr("products.left") : tr("products.right"), sort: product.sortOrder ?? 0, sku: product.sku, price: (product.priceMinor / 100).toFixed(2), stock: product.stock >= 999999999 ? tr("products.unlimited") : Math.max(product.stock - product.reservedStock, 0) })}</small>
                    {permissions.includes("products.manage") ? (
                      <div className="inline-actions">
                        <button type="button" onClick={() => { setEditingProductId(product.id); setMessage(tr("products.editing", { name: product.name })); window.setTimeout(() => document.getElementById("product-editor")?.scrollIntoView({ behavior: "smooth", block: "start" }), 50); }}>{tr("common.edit")}</button>
                        <button type="button" onClick={() => void moveProduct(product, -1)} disabled={productIndex === 0}>{tr("products.moveUp")}</button>
                        <button type="button" onClick={() => void moveProduct(product, 1)} disabled={productIndex === products.length - 1}>{tr("products.moveDown")}</button>
                        <button type="button" onClick={() => void deleteProduct(product)}>{tr("common.delete")}</button>
                      </div>
                    ) : null}
                  </div>
                  <StatusBadge status={product.status} />
                </li>
              ))}
            </ul>
            {permissions.includes("products.manage") ? (
              <form className="compact-form" onSubmit={createProduct}>
                <h3>{tr("products.create")}</h3>
                <label>{tr("products.name")}<input name="name" required placeholder={tr("products.namePlaceholder")} /></label>
                <label>{tr("products.sku")}<input name="sku" placeholder={tr("products.autoGenerate")} /></label>
                <label>{tr("products.slug")}<input name="slug" pattern="[a-z0-9][a-z0-9-]{1,62}" placeholder={tr("products.autoGenerate")} /></label>
                <label>{tr("common.type")}
                  <select name="kind" defaultValue="CARD_KEY">
                    <option value="PHYSICAL">{tr("products.kind.physical")}</option>
                    <option value="CARD_KEY">{tr("products.kind.cardKey")}</option>
                    <option value="DIGITAL_FILE">{tr("products.kind.digitalFile")}</option>
                    <option value="MEMBERSHIP">{tr("products.kind.membership")}</option>
                    <option value="SERVICE">{tr("products.kind.service")}</option>
                  </select>
                </label>
                <label>{tr("products.deliveryMode")}
                  <select name="fulfillmentMode" defaultValue="AUTO">
                    <option value="AUTO">{tr("products.delivery.auto")}</option>
                    <option value="MANUAL">{tr("products.delivery.manual")}</option>
                    <option value="SUPPLIER_API">{tr("products.delivery.supplier")}</option>
                  </select>
                </label>
                <label>{tr("common.status")}
                  <select name="status" defaultValue="DRAFT">
                    <option value="DRAFT">{tr("products.status.draft")}</option>
                    <option value="ACTIVE">{tr("products.status.active")}</option>
                    <option value="ARCHIVED">{tr("products.status.archived")}</option>
                  </select>
                </label>
                <label>{tr("products.price")}<input name="price" type="number" min="0" step="0.01" required /></label>
                <label>{tr("products.stock")}<input name="stock" type="number" min="0" step="1" placeholder={tr("products.stockPlaceholder")} /></label>
                <label>{tr("products.sortOrder")}<input name="sortOrder" type="number" step="1" defaultValue="0" /></label>
                <label>{tr("common.category")}
                  <select name="categoryId" defaultValue="">
                    <option value="">{tr("products.noCategory")}</option>
                    {categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
                  </select>
                </label>
                <label>{tr("products.description")}<textarea name="description" rows={3} /></label>
                <label>{tr("products.images")}<input name="imageFile" type="file" accept="image/jpeg,image/png,image/webp,image/gif,image/avif" multiple /></label>
                <button className="button button-primary" type="submit" disabled={productSubmitting}>{productSubmitting ? tr("products.uploading") : tr("products.createSubmit")}</button>
              </form>
            ) : null}
          </section>
        ) : null}


        {section === "products" && permissions.includes("products.manage") && showFeature("product-import", "product-list") ? (
          <section className="card">
            <h2 id="product-import">{tr("products.import")}</h2>
            <p className="muted">{tr("products.importHint")}</p>
            <form className="compact-form" onSubmit={importProducts}>
              <label>{tr("products.importCsvFile")}<input name="csvFile" type="file" accept=".csv,text/csv,text/plain" /></label>
              <label>{tr("products.importCsvText")}<textarea name="csvText" rows={6} placeholder={"商品名称,价格,库存,类型,说明\n示例商品,99,100,SERVICE,商品说明"} /></label>
              <button className="button button-primary" type="submit" disabled={productSubmitting}>{productSubmitting ? tr("products.importing") : tr("products.importSubmit")}</button>
            </form>
          </section>
        ) : null}

        {section === "products" && permissions.includes("products.read") && showFeature("categories") ? (
          <section className="card">
            <h2 id="categories">{tr("products.categories")}</h2>
            <ul className="list">
              {categories.map((category) => (
                <li key={category.id}>
                  <div><strong>{category.name}</strong><small>{category.slug}</small></div>
                  <span className="status">{category.active ? tr("common.enabled") : tr("common.disabled")}</span>
                </li>
              ))}
            </ul>
            {permissions.includes("products.manage") ? (
              <form className="compact-form" onSubmit={createCategory}>
                <h3>{tr("products.createCategory")}</h3>
                <label>Slug<input name="slug" required pattern="[a-z0-9][a-z0-9-]{1,62}" /></label>
                <label>{tr("common.name")}<input name="name" required /></label>
                <label>{tr("common.description")}<input name="description" /></label>
                <label>{tr("products.sort")}<input name="sortOrder" type="number" defaultValue="0" /></label>
                <button className="button button-primary" type="submit">{tr("products.createCategorySubmit")}</button>
              </form>
            ) : null}
          </section>
        ) : null}

        {section === "products" && permissions.includes("products.manage") && products.length && showFeature("product-list") ? (
          <section className="card" id="product-editor">
            <h2>{tr("products.editTitle")}</h2>
            {(() => {
              const product = products.find((item) => item.id === editingProductId) ?? products[0];
              return (
                <form className="compact-form" key={product.id} onSubmit={updateProduct}>
                  <label>{tr("products.select")}
                    <select name="productId" value={product.id} onChange={(event) => setEditingProductId(event.target.value)}>
                      {products.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.sku}</option>)}
                    </select>
                  </label>
                  {product.images?.[0] ? <img src={product.images[0].url} alt={product.name} style={{ width: "100%", maxHeight: 260, objectFit: "contain", borderRadius: 12 }} /> : null}
                  <label>SKU<input name="sku" defaultValue={product.sku} required /></label>
                  <label>Slug<input name="slug" defaultValue={product.slug} required pattern="[a-z0-9][a-z0-9-]{1,62}" /></label>
                  <label>{tr("common.name")}<input name="name" defaultValue={product.name} required /></label>
                  <label>{tr("common.category")}
                    <select name="categoryId" defaultValue={product.categoryId ?? ""}>
                      <option value="">{tr("products.noCategory")}</option>
                      {categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
                    </select>
                  </label>
                  <label>{tr("common.type")}
                    <select name="kind" defaultValue={product.kind}>
                      <option value="PHYSICAL">{tr("products.kind.physical")}</option><option value="CARD_KEY">{tr("products.kind.cardKey")}</option><option value="DIGITAL_FILE">{tr("products.kind.digitalFile")}</option><option value="MEMBERSHIP">{tr("products.kind.membership")}</option><option value="SERVICE">{tr("products.kind.service")}</option>
                    </select>
                  </label>
                  <label>{tr("products.deliveryMode")}
                    <select name="fulfillmentMode" defaultValue={product.fulfillmentMode}>
                      <option value="AUTO">{tr("products.delivery.auto")}</option><option value="MANUAL">{tr("products.delivery.manual")}</option><option value="SUPPLIER_API">{tr("products.delivery.supplier")}</option>
                    </select>
                  </label>
                  <label>{tr("common.status")}
                    <select name="status" defaultValue={product.status}>
                      <option value="DRAFT">{tr("products.status.draft")}</option><option value="ACTIVE">{tr("products.status.active")}</option><option value="ARCHIVED">{tr("products.status.archived")}</option>
                    </select>
                  </label>
                  <label>{tr("products.price")}<input name="price" type="number" min="0" step="0.01" defaultValue={(product.priceMinor / 100).toFixed(2)} required /></label>
                  <label>{tr("products.stock")}<input name="stock" type="number" min="0" step="1" defaultValue={product.stock >= 999999999 ? "" : product.stock} placeholder={tr("products.stockPlaceholder")} /></label>
                  <label>{tr("products.sortOrder")}<input name="sortOrder" type="number" step="1" defaultValue={product.sortOrder ?? 0} /></label>
                  <label>{tr("products.description")}<textarea name="description" rows={4} defaultValue={product.description ?? ""} /></label>
                  <label>{tr("products.replaceImages")}<input name="imageFile" type="file" accept="image/jpeg,image/png,image/webp,image/gif,image/avif" multiple /></label>
                  <label>{tr("products.imageAlt")}<input name="imageAlt" defaultValue={product.images?.[0]?.altText ?? ""} /></label>
                  <label>{tr("products.variantSku")}<input name="variantSku" /></label>
                  <label>{tr("products.variantName")}<input name="variantName" /></label>
                  <label>{tr("products.variantPrice")}<input name="variantPrice" type="number" min="0" step="0.01" /></label>
                  <label>{tr("products.variantStock")}<input name="variantStock" type="number" min="0" step="1" defaultValue="0" /></label>
                  <button className="button button-primary" type="submit">{tr("products.saveChanges")}</button>
                  <button className="button" type="button" onClick={() => void deleteProduct(product)}>{tr("products.deleteSubmit")}</button>
                </form>
              );
            })()}
          </section>
        ) : null}

        {section === "products" && permissions.includes("products.read") && showFeature("coupons") ? (
          <section className="card">
            <h2 id="coupons">{tr("products.coupons")}</h2>
            <ul className="list">
              {coupons.map((coupon) => (
                <li key={coupon.id}>
                  <div><strong>{coupon.code}</strong><small>{coupon.name} · {tr("products.couponUsed", { count: coupon.usedCount })}</small></div>
                  <span className="status">{coupon.active ? tr("common.enabled") : tr("common.disabled")}</span>
                </li>
              ))}
            </ul>
            {permissions.includes("products.manage") ? (
              <form className="compact-form" onSubmit={createCoupon}>
                <h3>{tr("products.createCoupon")}</h3>
                <label>{tr("products.couponCode")}<input name="code" required /></label>
                <label>{tr("common.name")}<input name="name" required /></label>
                <label>{tr("common.type")}
                  <select name="type" defaultValue="PERCENT">
                    <option value="PERCENT">{tr("products.couponPercent")}</option>
                    <option value="FIXED">{tr("products.couponFixed")}</option>
                  </select>
                </label>
                <label>{tr("products.couponValue")}<input name="value" type="number" min="0.01" step="0.01" required /></label>
                <label>{tr("products.couponMinSubtotal")}<input name="minSubtotal" type="number" min="0" step="0.01" defaultValue="0" /></label>
                <button className="button button-primary" type="submit">{tr("products.createCouponSubmit")}</button>
              </form>
            ) : null}
          </section>
        ) : null}


        {section === "orders" && permissions.includes("orders.read") && showFeature("order-list") ? (
          <section className="card">
            <h2 id="order-list">{tr("orders.list")}</h2>
            {permissions.includes("finance.read") && pendingQrPayments.length > 0 ? (
              <div className="pending-verify-banner" role="status">
                <strong>有 {pendingQrPayments.length} 笔码支付凭证待核验</strong>
                <span>已提交付款凭证的订单在下方以「待核验」标记，点「核验」查看截图并确认到账或驳回；也可到支付管理统一处理。</span>
                <Link className="button button-secondary button-small" href="/orders/qr-payments">支付管理</Link>
              </div>
            ) : null}
            {permissions.includes("orders.manage") ? (
              <button className="button button-secondary" onClick={() => void expireOrders()}>{tr("orders.expirePending")}</button>
            ) : null}
            <ul className="list">
              {orders.map((order) => {
                const qrPayment = qrPaymentByOrderNo.get(order.orderNo) ?? null;
                const pendingVerify = qrPayment !== null && isQrPendingVerify(qrPayment.qrState);
                return (
                <li key={order.id} className={pendingVerify ? "order-pending-verify" : undefined}>
                  <div>
                    <strong>{order.orderNo}</strong>
                    {pendingVerify && qrPayment ? (
                      <span className="status status-pending-verify">{qrPendingLabel(qrPayment.qrState)}</span>
                    ) : null}
                    <small>{order.email} · ¥{(order.totalMinor / 100).toFixed(2)} · {statusLabel(order.status, locale)}</small>
                    {pendingVerify && qrPayment ? (
                      <small>
                        码支付凭证已提交，等待核验 · 自报流水/备注：{qrPayment.qrReference?.trim() ? qrPayment.qrReference : "未填写"}
                        {qrPayment.qrSubmittedAt ? ` · 提交于 ${formatDateTime(qrPayment.qrSubmittedAt, locale, timezone)}` : ""}
                      </small>
                    ) : null}
                    <div className="inline-actions">
                      {pendingVerify && qrPayment && permissions.includes("finance.read") ? (
                        <button type="button" className="button-verify" onClick={() => openQrReview(qrPayment.id)}>核验</button>
                      ) : null}
                      <button type="button" onClick={() => setOrderDetailId(order.id)}>订单详情</button>
                      {permissions.includes("orders.manage") ? (<>
                        {order.status === "PAID" ? <button onClick={() => void updateOrderStatus(order.id, "PROCESSING")}>{tr("orders.startProcessing")}</button> : null}
                        {order.status === "PROCESSING" || order.status === "PAID" ? <button onClick={() => void updateOrderStatus(order.id, "FULFILLED")}>{tr("orders.markFulfilled")}</button> : null}
                        {/* 已提交凭证待核验时不直接取消订单：先核验确认到账或驳回凭证，避免已付款订单被误取消。 */}
                        {order.status === "PENDING_PAYMENT" && !pendingVerify ? <button onClick={() => void updateOrderStatus(order.id, "CANCELLED")}>{tr("common.cancel")}</button> : null}
                        {["PAID", "PROCESSING", "FULFILLED"].includes(order.status) ? <button onClick={() => void sendSuccessEmail(order.id)}>{tr("orders.sendSuccessEmail")}</button> : null}
                        {["PAID", "PROCESSING"].includes(order.status) ? <button onClick={() => void refulfillOrder(order.id)}>{tr("orders.refulfill")}</button> : null}
                        {order.payments.filter((payment) => payment.status === "PAID" || payment.status === "PARTIALLY_REFUNDED").map((payment) => (
                          <button key={payment.id} onClick={() => void refundPayment(payment.id)}>{tr("orders.fullRefund")}</button>
                        ))}
                      </>) : null}
                    </div>
                  </div>
                  <StatusBadge status={order.status} />
                </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        {section === "orders" && permissions.includes("finance.read") && showFeature("qr-payments", "payment-gateways", "qr-listener-devices") ? (
          <section className="card">
            {showFeature("qr-payments") ? (<>
            <h2 id="qr-payments">{tr("payment.management")}</h2>
            <div className="inline-actions">
              <button onClick={() => setQrCategory("")} aria-pressed={qrCategory === ""}>全部</button>
              {qrCategories.map((category) => (
                <button key={category.key} onClick={() => setQrCategory(category.key)} aria-pressed={qrCategory === category.key}>
                  {category.label}（{category.count}）
                </button>
              ))}
            </div>
            <form className="compact-form" onSubmit={(event) => { event.preventDefault(); setQrSearch(qrSearchInput.trim()); }}>
              <label>搜索订单号 / 邮箱 / 自报流水 / 渠道流水
                <input value={qrSearchInput} onChange={(event) => setQrSearchInput(event.target.value)} placeholder="输入后点击搜索" />
              </label>
              <button type="submit">搜索</button>
              {qrSearch ? <button type="button" onClick={() => { setQrSearchInput(""); setQrSearch(""); }}>清除搜索</button> : null}
            </form>
            {!permissions.includes("finance.manage") ? <p className="muted">{tr("payment.readonlyHint")}</p> : null}
            {qrPayments.length === 0 ? <p className="muted">{tr("payment.noQrRecords")}</p> : (
              <ul className="list">
                {qrPayments.map((payment) => (
                  <li key={payment.id} className={isQrPendingVerify(payment.qrState) ? "order-pending-verify" : undefined}>
                    <div>
                      <strong>{payment.order.orderNo} · ¥{(payment.amountMinor / 100).toFixed(2)}</strong>
                      {isQrPendingVerify(payment.qrState) ? (
                        <span className="status status-pending-verify">{qrPendingLabel(payment.qrState)}</span>
                      ) : null}
                      <small>{payment.order.email} · 自报流水/备注：{payment.qrReference?.trim() ? payment.qrReference : "未填写"} · 渠道流水：{payment.providerTradeId ?? "无"}{payment.qrProofAsset ? " · 已上传私有截图" : payment.hasLegacyProofUrl ? " · 历史外部截图链接" : " · 无截图"}{payment.duplicateCallbackCount > 0 ? ` · 重复回调 ${payment.duplicateCallbackCount} 次` : ""}{payment.latestCallback ? ` · 最近回调：${statusLabel(payment.latestCallback.outcome, locale)} ${formatDateTime(payment.latestCallback.receivedAt, locale, timezone)}` : ""}</small>
                      <small>收款账户：{receivingAccountLabel(payment)}</small>
                      <div className="inline-actions">
                        {isQrPendingVerify(payment.qrState) ? (
                          <button type="button" className="button-verify" onClick={() => openQrReview(payment.id)}>核验</button>
                        ) : null}
                        {payment.allowedActions.includes("APPROVE") ? (
                          <button onClick={() => void reviewQrPayment(payment.id, "APPROVE")}>确认到账</button>
                        ) : null}
                        {payment.allowedActions.includes("REJECT") ? (
                          <button onClick={() => void reviewQrPayment(payment.id, "REJECT")}>拒绝</button>
                        ) : null}
                        {payment.allowedActions.includes("MARK_REVIEW") ? (
                          <button onClick={() => void reviewQrPayment(payment.id, "MARK_REVIEW")}>转人工复核</button>
                        ) : null}
                        {payment.allowedActions.includes("REOPEN") ? (
                          <button onClick={() => void reviewQrPayment(payment.id, "REOPEN")}>重新开放</button>
                        ) : null}
                        {payment.hasProof || payment.qrProofAsset || payment.hasLegacyProofUrl ? (
                          <button onClick={() => void viewQrProof(payment.id, payment.order.orderNo)}>查看截图</button>
                        ) : null}
                        <button onClick={() => void viewQrDetail(payment.id)}>{qrDetail?.paymentId === payment.id ? "收起流水与回调" : "查看流水与回调"}</button>
                      </div>
                      {qrDetail?.paymentId === payment.id ? (
                        <div>
                          {qrDetail.callbacks.length === 0 ? <small>暂无设备回调记录。</small> : qrDetail.callbacks.map((event) => (
                            <small key={event.id}>回调 {event.eventId} · 渠道流水 {event.providerTradeId ?? "无"} · {event.amountMinor === null ? "金额未知" : `¥${(event.amountMinor / 100).toFixed(2)}`} · {statusLabel(event.outcome, locale)}{event.reason ? ` · ${event.reason}` : ""} · {formatDateTime(event.receivedAt, locale, timezone)}</small>
                          ))}
                          {qrDetail.logs.map((log) => (
                            <small key={log.id}>{log.message} · {formatDateTime(log.createdAt, locale, timezone)}</small>
                          ))}
                        </div>
                      ) : null}
                    </div>
                    <StatusBadge status={payment.qrState} />
                  </li>
                ))}
              </ul>
            )}
            </>) : null}
            <h2 id="qr-listener-devices">扫码监听设备</h2>
            <p className="muted">注册后把一次性显示的设备ID、keyId、密钥填到 Windows 监听程序的“绑定监听设备”页，服务端地址填本站域名。每台设备独立密钥，撤销后立即失效。</p>
            {qrDeviceSecret ? <pre className="muted" style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{qrDeviceSecret}</pre> : null}
            {permissions.includes("finance.manage") ? (
              <form className="compact-form" onSubmit={(event) => void registerQrDevice(event)}>
                <label>设备名称<input name="name" required placeholder="例如：店内监听电脑" /></label>
                <label>绑定码支付网关
                  <select name="providerConfigId" required>
                    {paymentProviders.filter((provider) => provider.type === "QR_CODE").map((provider) => (
                      <option key={provider.id} value={provider.id}>{provider.name}（{provider.code}）</option>
                    ))}
                  </select>
                </label>
                {paymentProviders.some((provider) => provider.type === "QR_CODE") ? <button type="submit">注册设备</button> : <p className="muted">暂无码支付网关，请先在下方添加并启用码支付，再注册监听设备。</p>}
              </form>
            ) : null}
            {qrDevices.length === 0 ? <p className="muted">暂无监听设备。</p> : (
              <ul className="list">
                {qrDevices.map((device) => (
                  <li key={device.id}>
                    <div>
                      <strong>{device.name}</strong>
                      <small>keyId：{device.keyId} · 密钥版本 {device.secretVersion}{device.lastCallbackAt ? ` · 最近回调 ${formatDateTime(device.lastCallbackAt, locale, timezone)}` : ""}</small>
                      {device.status === "ACTIVE" && permissions.includes("finance.manage") ? (
                        <div className="inline-actions">
                          <button onClick={() => void rotateQrDevice(device.id)}>轮换密钥</button>
                          <button onClick={() => void revokeQrDevice(device.id)}>撤销设备</button>
                        </div>
                      ) : null}
                    </div>
                    <StatusBadge status={device.status} />
                  </li>
                ))}
              </ul>
            )}
            <h3>{qrCategory === "DUPLICATE_CALLBACK" ? "重复回调记录" : "最近设备回调"}</h3>
            {qrCallbackEvents.length === 0 ? <p className="muted">暂无设备回调记录。</p> : (
              <ul className="list">
                {qrCallbackEvents.map((event) => (
                  <li key={event.id}>
                    <div>
                      <strong>{event.providerTradeId ?? event.eventId}</strong>
                      <small>{formatDateTime(event.receivedAt, locale, timezone)}{event.reason ? ` · ${event.reason}` : ""}</small>
                    </div>
                    <StatusBadge status={event.outcome} />
                  </li>
                ))}
              </ul>
            )}
            {showFeature("payment-gateways", "qr-payments") ? (<>
            <h2 id="payment-gateways">{tr("payment.gateways")}</h2>
            <LlxPayPanel
              request={api}
              canManage={permissions.includes("settings.manage") || permissions.includes("finance.manage")}
            />
            <div className="stack">
              {paymentProviders.filter((provider) => provider.type !== "LLX_PAY" && provider.code !== "llx-pay").map((provider) => {
                const cfg = provider.config ?? {};
                return (
                  <form className="compact-form" key={provider.id} onSubmit={(event) => void updatePaymentProvider(event, provider)}>
                    <h3>{provider.name.replace("Mock 模拟支付", "测试支付")}（{provider.enabled ? "已启用" : "已停用"}）</h3>
                    <p className="muted">代码 {provider.code} · 类型 {provider.type} · 密钥{provider.hasSecret ? "已保存，留空不修改" : "未配置"}{provider.integration ? ` · 集成状态 ${provider.type === "ALIPAY" ? alipayIntegrationLabel(provider) : provider.integration.mode === "SIMULATED" ? "模拟（真实联调 BLOCKED）" : provider.integration.mode === "BLOCKED" ? "真实联调 BLOCKED" : "人工核对到账"}` : ""}</p>
                    <label>{tr("common.name")}<input name="name" defaultValue={provider.name.replace("Mock 模拟支付", "测试支付")} required /></label>
                    {provider.type !== "ALIPAY" ? <label>商户号<input name="merchantId" defaultValue={provider.merchantId ?? ""} placeholder="码支付可留空" /></label> : null}
                    {provider.type === "QR_CODE" ? <>
                      {cfg.qrCodeUrl ? <p className="muted">当前收款码已上传，重新选择图片可替换。</p> : null}
                      <label>收款码图片（直接上传）<input name="qrCodeFile" type="file" accept="image/jpeg,image/png,image/webp" /></label>
                      <label>收款账户名称<input name="accountName" defaultValue={String(cfg.accountName ?? "")} /></label>
                      <label>扫码付款说明<input name="qrInstructions" defaultValue={String(cfg.qrInstructions ?? "")} /></label>
                    </> : null}
                    {provider.type === "EPAY" ? <>
                      <label>易支付接口地址<input name="epayApiUrl" defaultValue={String(cfg.apiUrl ?? "")} placeholder="服务商提供的接口地址" /></label>
                      <label>异步通知地址<input name="epayNotifyUrl" defaultValue={String(cfg.notifyUrl ?? "https://shop.example.com/v1/payments/epay/notify")} /></label>
                      <label>同步返回地址<input name="epayReturnUrl" defaultValue={String(cfg.returnUrl ?? "https://shop.example.com/account")} /></label>
                      <label>签名方式<select name="epaySignType" defaultValue={String(cfg.signType ?? "MD5")}><option value="MD5">MD5</option><option value="RSA">RSA</option></select></label>
                    </> : null}
                    {provider.type === "ALIPAY" ? <>
                      <label>支付宝模式<select name="alipayIntegrationMode" defaultValue={String(cfg.integrationMode ?? "")}>
                        <option value="">未选择（不启用官方收款）</option>
                        <option value="REAL">官方模式（支付宝开放平台）</option>
                        <option value="SIMULATED">模拟模式（仅非生产，不产生真实资金）</option>
                      </select></label>
                      <label>网关环境<select name="alipayEnvironment" defaultValue={String(cfg.environment ?? "sandbox")}>
                        <option value="sandbox">沙箱环境（默认，不产生真实资金）</option>
                        <option value="production">正式环境（真实收款，仅生产环境可启用）</option>
                      </select></label>
                      <label>支付产品<select name="alipayProduct" defaultValue={String(cfg.product ?? "page")}>
                        <option value="page">电脑网站支付</option>
                        <option value="wap">手机网站支付</option>
                        <option value="precreate">当面付（扫码）</option>
                      </select></label>
                      <label>应用 appId<input name="alipayAppId" defaultValue={String(cfg.appId ?? "")} placeholder="开放平台应用 ID" autoComplete="off" /></label>
                      <label>收款方 sellerId<input name="alipaySellerId" defaultValue={String(cfg.sellerId ?? provider.merchantId ?? "")} placeholder="2088 开头的 PID" autoComplete="off" /></label>
                      <label>密钥模式<select name="alipaySignMode" defaultValue={String(cfg.signMode ?? "key")}>
                        <option value="key">普通公钥模式</option>
                        <option value="cert">证书模式（公钥证书）</option>
                      </select></label>
                      <label>支付宝公钥（普通公钥模式）<textarea name="alipayPublicKey" defaultValue={String(cfg.alipayPublicKey ?? "")} rows={4} placeholder="开放平台复制的支付宝公钥（不是应用公钥）；证书模式可留空" autoComplete="off" /></label>
                      <label>应用公钥证书（证书模式）<textarea name="alipayAppCert" defaultValue={String(cfg.appCert ?? "")} rows={4} placeholder="appCertPublicKey_*.crt 全文" autoComplete="off" /></label>
                      <label>支付宝公钥证书（证书模式）<textarea name="alipayPublicCert" defaultValue={String(cfg.alipayPublicCert ?? "")} rows={4} placeholder="alipayCertPublicKey_RSA2.crt 全文" autoComplete="off" /></label>
                      <label>支付宝根证书（证书模式）<textarea name="alipayRootCert" defaultValue={String(cfg.alipayRootCert ?? "")} rows={4} placeholder="alipayRootCert.crt 全文" autoComplete="off" /></label>
                      <label>异步通知地址（可选）<input name="alipayNotifyUrl" defaultValue={String(cfg.notifyUrl ?? "")} placeholder="留空按店铺域名自动生成 /v1/payments/alipay/notify" /></label>
                      <label>同步返回地址（可选）<input name="alipayReturnUrl" defaultValue={String(cfg.returnUrl ?? "")} placeholder="留空返回订单页" /></label>
                      <p className="muted">官方模式配置完整（appId、支付宝公钥、sellerId、应用私钥）才可启用；环境默认沙箱，正式环境须显式选择且完成沙箱联调后再开启。应用私钥填下方密钥字段，加密存储、不回显。</p>
                    </> : null}
                    {["EPAY", "WECHAT_PAY"].includes(provider.type) ? <>
                      <label><input name="simulatedMode" type="checkbox" defaultChecked={cfg.integrationMode === "SIMULATED"} /> 模拟模式（仅非生产，内部模拟签名，不产生真实资金）</label>
                      <p className="muted">真实联调 BLOCKED：未取得官方文档、商户凭据与沙箱联调记录前，生产环境禁止启用真实收款。</p>
                    </> : null}
                    {provider.type !== "QR_CODE" ? <label>{provider.type === "ALIPAY" ? "应用私钥 / 模拟密钥（留空不修改）" : "密钥（留空不修改）"}<textarea name="secret" rows={3} autoComplete="new-password" placeholder={provider.type === "ALIPAY" ? "官方模式填应用私钥（PEM 或无头尾 Base64）；模拟模式填至少 32 字符模拟密钥" : ""} /></label> : null}
                    <label><input name="enabled" type="checkbox" defaultChecked={provider.enabled} /> 启用这个支付方式</label>
                    <button className="button button-primary" type="submit">保存{provider.name.replace("Mock 模拟支付", "测试支付")}配置</button>
                  </form>
                );
              })}
            </div>
            {permissions.includes("settings.manage") ? (
              <form className="compact-form" onSubmit={createPaymentProvider}>
                <h3>{tr("payment.addGateway")}</h3>
                <label>{tr("products.couponCode")}<input name="code" required pattern="[a-z0-9][a-z0-9_-]{1,62}" /></label>
                <label>{tr("common.name")}<input name="name" required /></label>
                <label>{tr("common.type")}
                  <select name="type" defaultValue="EPAY">
                    <option value="QR_CODE">{tr("payment.qrCode")}</option>
                    <option value="EPAY">{tr("payment.epay")}</option>
                    <option value="ALIPAY">{tr("payment.alipay")}</option>
                    <option value="WECHAT_PAY">{tr("payment.wechatPay")}</option>
                    <option value="MOCK">{tr("payment.testPayment")}</option>
                  </select>
                </label>
                <label>商户号<input name="merchantId" /></label>
                <label>收款码图片（直接上传）<input name="qrCodeFile" type="file" accept="image/jpeg,image/png,image/webp" /></label>
                <label>收款账户名称（码支付）<input name="accountName" placeholder="例如：集解" /></label>
                <label>扫码付款说明（码支付）<input name="qrInstructions" placeholder="付款备注填写订单号" /></label>
                <label>易支付接口地址<input name="epayApiUrl" placeholder="https://pay.example.com/submit.php" /></label>
                <label>易支付异步通知地址<input name="epayNotifyUrl" placeholder="https://shop.example.com/v1/payments/epay/notify" /></label>
                <label>易支付同步返回地址<input name="epayReturnUrl" placeholder="https://shop.example.com/account" /></label>
                <label>易支付签名方式<select name="epaySignType" defaultValue="MD5"><option value="MD5">MD5</option><option value="RSA">RSA</option></select></label>
                <label>支付宝模式<select name="alipayIntegrationMode" defaultValue="">
                  <option value="">未选择（不启用官方收款）</option>
                  <option value="REAL">官方模式（支付宝开放平台）</option>
                  <option value="SIMULATED">模拟模式（仅非生产，不产生真实资金）</option>
                </select></label>
                <label>支付宝网关环境<select name="alipayEnvironment" defaultValue="sandbox">
                  <option value="sandbox">沙箱环境（默认，不产生真实资金）</option>
                  <option value="production">正式环境（真实收款，仅生产环境可启用）</option>
                </select></label>
                <label>支付宝支付产品<select name="alipayProduct" defaultValue="page">
                  <option value="page">电脑网站支付</option>
                  <option value="wap">手机网站支付</option>
                  <option value="precreate">当面付（扫码）</option>
                </select></label>
                <label>支付宝应用 appId<input name="alipayAppId" placeholder="开放平台应用 ID" autoComplete="off" /></label>
                <label>支付宝收款方 sellerId<input name="alipaySellerId" placeholder="2088 开头的 PID" autoComplete="off" /></label>
                <label>支付宝密钥模式<select name="alipaySignMode" defaultValue="key">
                  <option value="key">普通公钥模式</option>
                  <option value="cert">证书模式（公钥证书）</option>
                </select></label>
                <label>支付宝公钥（普通公钥模式）<textarea name="alipayPublicKey" rows={4} placeholder="开放平台复制的支付宝公钥（不是应用公钥）；证书模式可留空" autoComplete="off" /></label>
                <label>应用公钥证书（证书模式）<textarea name="alipayAppCert" rows={4} placeholder="appCertPublicKey_*.crt 全文" autoComplete="off" /></label>
                <label>支付宝公钥证书（证书模式）<textarea name="alipayPublicCert" rows={4} placeholder="alipayCertPublicKey_RSA2.crt 全文" autoComplete="off" /></label>
                <label>支付宝根证书（证书模式）<textarea name="alipayRootCert" rows={4} placeholder="alipayRootCert.crt 全文" autoComplete="off" /></label>
                <label>支付宝异步通知地址（可选）<input name="alipayNotifyUrl" placeholder="留空按店铺域名自动生成 /v1/payments/alipay/notify" /></label>
                <label>支付宝同步返回地址（可选）<input name="alipayReturnUrl" placeholder="留空返回订单页" /></label>
                <label>密钥 / 支付宝应用私钥（只写入，不回显）<textarea name="secret" rows={3} autoComplete="new-password" placeholder="支付宝官方模式填应用私钥（PEM 或无头尾 Base64）" /></label>
                <label><input name="simulatedMode" type="checkbox" /> 模拟模式（微信/易支付，仅非生产；支付宝请在上方选择模拟模式）</label>
                <label><input name="enabled" type="checkbox" /> 启用</label>
                <p className="muted">{tr("payment.realBlocked")}</p>
                <button className="button button-primary" type="submit">保存支付网关</button>
              </form>
            ) : null}
            </>) : null}
          </section>
        ) : null}


        {section === "fulfillment" && permissions.includes("orders.read") && showFeature("fulfillment-queue") ? (
          <section className="card">
            <h2 id="fulfillment-queue">履约队列</h2>
            <ul className="list">
              {fulfillmentTasks.map((task) => (
                <li key={task.id}>
                  <div>
                    <strong>{task.order.orderNo} · {task.orderItem.productName}</strong>
                    <small>{task.mode} · {task.orderItem.productKind} × {task.orderItem.quantity} · 尝试 {task.attempts} 次{task.lastError ? ` · ${task.lastError}` : ""}</small>
                    {permissions.includes("orders.manage") ? (
                      <div className="inline-actions">
                        {task.status === "WAITING_MANUAL" ? <button onClick={() => void manualDeliver(task.id)}>人工交付</button> : null}
                        {task.status === "FAILED" || task.status === "ESCALATED" ? <button onClick={() => void retryFulfillment(task.id)}>重试</button> : null}
                      </div>
                    ) : null}
                  </div>
                  <StatusBadge status={task.status} />
                </li>
              ))}
            </ul>
            <h3>发货队列</h3>
            <ul className="list">
              {shipments.map((shipment) => (
                <li key={shipment.id}>
                  <div>
                    <strong>{shipment.order.orderNo}</strong>
                    <small>{shipment.order.email} · {shipment.carrier ?? "未发货"} {shipment.trackingNumber ?? ""}</small>
                    {permissions.includes("orders.manage") && shipment.status === "PENDING" ? (
                      <div className="inline-actions"><button onClick={() => void shipOrder(shipment.id)}>填写物流并发货</button></div>
                    ) : null}
                  </div>
                  <StatusBadge status={shipment.status} />
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {section === "fulfillment" && permissions.includes("products.manage") && showFeature("inventory") ? (
          <section className="card" id="inventory">
            <h2>卡密库存</h2>
            {cardKeySummary.length === 0 ? <p className="muted">暂无卡密库存。</p> : (
              <ul className="list">
                {products.map((product) => {
                  const rows = cardKeySummary.filter((item) => item.productId === product.id);
                  if (!rows.length) return null;
                  const count = (status: string) => rows.filter((item) => item.status === status).reduce((sum, item) => sum + item._count._all, 0);
                  const available = count("AVAILABLE");
                  return (
                    <li key={product.id}>
                      <div>
                        <strong>{product.name}</strong>
                        <small>{product.sku} · 可用 {available} · 已锁定 {count("RESERVED")} · 已售 {count("DELIVERED")} · 作废 {count("REVOKED")} · 已过期 {count("EXPIRED")}{available <= 5 ? " · 库存不足，请及时补充" : ""}</small>
                        <div className="inline-actions"><button onClick={() => void deleteUnusedCardKeys(product.id, product.name)}>删除未使用卡密</button></div>
                      </div>
                      <span className="status">{available} 个可用</span>
                    </li>
                  );
                })}
              </ul>
            )}

            <h2>卡密自动生成</h2>
            <form className="compact-form" onSubmit={generateCardKeys}>
              <label>商品
                <select name="productId" required>
                  {products.map((product) => <option key={product.id} value={product.id}>{product.name}（{product.sku}）</option>)}
                </select>
              </label>
              <label>规格 ID（可选）<input name="variantId" /></label>
              <label>生成数量<input name="quantity" type="number" min={1} max={1000} defaultValue={100} required /></label>
              <label>前缀（可选）<input name="prefix" maxLength={20} placeholder="如 LLX" /></label>
              <label>随机长度<input name="length" type="number" min={8} max={64} defaultValue={16} required /></label>
              <label>字符集
                <select name="charset" defaultValue="UPPER_DIGITS">
                  <option value="UPPER_DIGITS">大写字母+数字</option>
                  <option value="LETTERS_DIGITS">大小写字母+数字</option>
                  <option value="DIGITS">纯数字</option>
                  <option value="HEX">十六进制</option>
                </select>
              </label>
              <label>每组字符数（0 不分组）<input name="groupSize" type="number" min={0} max={16} defaultValue={4} /></label>
              <label>分隔符
                <select name="separator" defaultValue="-">
                  <option value="-">-</option>
                  <option value="_">_</option>
                  <option value="">无</option>
                </select>
              </label>
              <label><input name="avoidAmbiguous" type="checkbox" defaultChecked /> 避开易混淆字符（0/O/1/I/l）</label>
              <label><input name="exportOnce" type="checkbox" /> 生成后导出一次明文（操作记入审计）</label>
              <p className="muted">生成后直接加密入库并同步商品库存，默认不回显明文。</p>
              <button className="button button-primary" type="submit">批量生成并入库</button>
            </form>
            <h2>卡密导入</h2>
            <form className="compact-form" onSubmit={importCardKeys}>
              <label>商品
                <select name="productId" required>
                  {products.map((product) => <option key={product.id} value={product.id}>{product.name}（{product.sku}）</option>)}
                </select>
              </label>
              <label>规格 ID（可选）<input name="variantId" /></label>
              <label>卡密（每行一个）<textarea name="values" required rows={6} /></label>
              <p className="muted">卡密会加密保存，导入后不会在后台列表中明文展示。</p>
              <button className="button button-primary" type="submit">加密导入卡密</button>
            </form>
          </section>
        ) : null}

        {((section === "fulfillment" && showFeature("suppliers")) || (section === "platform" && showFeature("procurement"))) && permissions.includes("orders.read") && suppliers.length ? (
          <section className="card" id="suppliers">
            <h2>供应商</h2>
            <ul className="list">
              {suppliers.map((supplier) => (
                <li key={supplier.id}>
                  <div>
                    <strong>{supplier.name}</strong>
                    <small>{supplier.code} · {supplier.type} · 商品 {supplier.products.length} 个 · 密钥{supplier.hasSecret ? "已加密保存" : "未配置"}</small>
                    {supplier.products.map((product) => (
                      <small key={product.id}>{product.supplierSku} · 成本 ¥{(product.costMinor / 100).toFixed(2)} · 库存 {product.stock ?? "未知"}{product.localProductId ? " · 已绑定本地商品" : ""}</small>
                    ))}
                    {permissions.includes("products.manage") ? (
                      <div className="inline-actions"><button onClick={() => void syncSupplier(supplier.id)}>同步商品</button></div>
                    ) : null}
                  </div>
                  <span className="status">{supplier.enabled ? "启用" : "停用"}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}


        {section === "plugins" && permissions.includes("products.read") && showFeature("membership") ? (
          <section className="card">
            <h2 id="membership">会员计划</h2>
            <ul className="list">
              {membershipPlans.map((plan) => (
                <li key={plan.id}>
                  <div>
                    <strong>{plan.name}</strong>
                    <small>{plan.code} · {plan.durationDays} 天 · 等级 {plan.level}{plan.product ? ` · 绑定 ${plan.product.sku}` : ""}</small>
                  </div>
                  <span className="status">{plan.active ? "启用" : "停用"}</span>
                </li>
              ))}
            </ul>
            {permissions.includes("settings.manage") ? (
              <form className="compact-form" onSubmit={grantMembership}>
                <h3>赠送或延长会员</h3>
                <label>客户邮箱<input name="email" type="email" required /></label>
                <label>会员计划
                  <select name="planCode" required>
                    {membershipPlans.map((plan) => <option key={plan.id} value={plan.code}>{plan.name}</option>)}
                  </select>
                </label>
                <label>天数（留空使用计划时长）<input name="durationDays" type="number" min="1" /></label>
                <label>原因<input name="reason" /></label>
                <button className="button button-primary" type="submit">赠送会员</button>
              </form>
            ) : null}
          </section>
        ) : null}

        {permissions.includes("settings.manage") && ((section === "plugins" && showFeature("plugins")) || (section === "platform" && showFeature("plugin-market"))) ? (
          <section className="card">
            <h2 id="plugins">已安装插件配置</h2>
            <p className="muted">管理员通知与用户通知分开：企业微信、飞书、钉钉、管理员邮箱由管理员自设渠道与事件，只收经营提醒；用户通知走站内消息、订单邮件与个人通知偏好。SMTP 与 Google 登录保留；Telegram 改为商城插件同步商品。密钥加密保存不回显，留空不修改。</p>
            {plugins.length === 0 ? <p className="muted">暂无已安装插件，请先在下方插件市场安装，安装后配置表单会显示在本页。</p> : null}
            {plugins.map((plugin) => {
              const cfg = plugin.config ?? {};
              const fields: Array<[string, string, string]> =
                plugin.code === "telegram-shop" ? [["chatId", "Telegram 频道/群 Chat ID", "@频道用户名或 -100 开头 ID"], ["shopUrl", "商城地址", "https://shop.example.com"], ["botUsername", "Bot 用户名", ""], ["syncLimit", "每次同步商品数量（1-50）", "20"]] :
                plugin.code === "notify-admin-email" ? [["recipients", "管理员邮箱（多个用逗号分隔）", "admin@example.com"]] :
                plugin.code.startsWith("notify-") ? [] :
                plugin.type === "GOOGLE_OIDC" || plugin.type === "LLX_ID" ? [["issuer", "Issuer 地址", ""], ["clientId", "Client ID", ""], ["redirectUri", "回调地址", `https://商城域名/v1/auth/providers/${plugin.code}/callback`]] :
                plugin.type === "QQ_LOGIN" ? [["appId", "QQ App ID", ""], ["redirectUri", "回调地址", `https://商城域名/v1/auth/providers/${plugin.code}/callback`]] :
                plugin.code === "smtp" ? [["host", "SMTP 服务器", "smtp.example.com"], ["port", "端口", "465"], ["username", "发件邮箱账号", ""], ["fromName", "发件人名称", "集解"], ["fromEmail", "发件邮箱", ""], ["secure", "SSL（true/false）", "true"]] :
                plugin.code === "payment-epay" ? [["apiBaseUrl", "易支付接口地址", "https://pay.example.com"], ["merchantId", "商户 ID（PID）", ""], ["notifyUrl", "异步回调地址", ""], ["returnUrl", "同步返回地址", ""]] :
                plugin.code === "payment-qr" ? [["accountName", "收款账户名", ""], ["instructions", "付款说明", "付款时请备注订单号"]] :
                plugin.code === "payment-alipay" || plugin.code === "payment-wechat" ? [["appId", "App ID", ""], ["merchantId", "商户号", ""], ["notifyUrl", "支付回调地址", ""]] :
                plugin.code === "auto-delivery" ? [["deliveryNote", "自动发货说明", ""], ["lowStockThreshold", "卡密库存提醒阈值", "5"]] :
                plugin.code === "logistics" ? [["provider", "物流服务商", ""], ["apiBaseUrl", "物流查询 API 地址", ""]] :
                plugin.code === "domain-monitor" ? [["checkIntervalMinutes", "检查间隔（分钟）", "30"], ["alertEmail", "告警邮箱", ""]] :
                plugin.code === "open-api" ? [["apiBaseUrl", "开放 API 地址", ""], ["rateLimitPerMinute", "每分钟调用上限", "120"]] :
                plugin.type === "ST_API" ? [["apiBaseUrl", "API 地址", ""], ["botUsername", "Bot 用户名", ""]] :
                [["apiBaseUrl", "API 地址", ""], ["username", "账号", ""], ["remark", "备注", ""]];
              const secretLabel = plugin.code === "smtp" ? "SMTP 密码 / 授权码" : plugin.code === "telegram-shop" ? "Telegram Bot Token" : plugin.code.startsWith("notify-") && plugin.code !== "notify-admin-email" ? "群机器人 Webhook 地址" : plugin.type === "QQ_LOGIN" ? "QQ App Key" : plugin.code === "payment-epay" ? "商户密钥（KEY）" : plugin.code === "payment-qr" ? "监听设备密钥（如有）" : "Client Secret / API 密钥";
              const configOpen = Boolean(openPluginCodes[plugin.code]);
              const installedInMarket = Boolean(nextCenter?.pluginInstallations?.some((item: any) => pluginConfigCode(item.pluginCode) === plugin.code));
              const notifyEvents: Array<[string, string]> = [["order.created", "新订单"], ["order.paid", "订单支付成功"], ["payment.qr_proof_submitted", "扫码付款凭证待核验"], ["order.refunded", "订单退款"], ["order.partially_refunded", "部分退款"], ["order.cancelled", "订单取消"]];
              const selectedEvents = typeof cfg.events === "string" ? cfg.events.split(",") : notifyEvents.map(([code]) => code);
              return (
                <form className="compact-form" id={`plugin-config-${plugin.code}`} key={plugin.id} onSubmit={(event) => void savePlugin(event, plugin)} style={{ borderTop: "1px solid var(--border)", paddingTop: 18, marginTop: 18, ...(configOpen ? { position: "fixed" as const, inset: "12px", zIndex: 60, overflowY: "auto" as const, border: "1px solid var(--accent, #2563eb)", borderRadius: 12, padding: 18, background: "var(--card, #fff)", boxShadow: "0 12px 48px rgba(0,0,0,.35)" } : {}) }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
                    <div>
                      <h3 style={{ margin: 0 }}>{plugin.name}</h3>
                      <p className="muted">{plugin.code} · {plugin.type} · {installedInMarket ? "已安装" : "内置配置"} · {plugin.enabled ? "已启用" : "未启用"} · 密钥{plugin.hasSecret ? "已保存" : "未配置"}</p>
                    </div>
                    <button type="button" className="button button-secondary" aria-expanded={configOpen} onClick={() => setOpenPluginCodes((current) => ({ ...current, [plugin.code]: !configOpen }))}>{configOpen ? "关闭配置" : "展开配置"}</button>
                  </div>
                  {configOpen ? (<>
                  <label>插件名称<input name="name" defaultValue={plugin.name} required /></label>
                  {plugin.code === "smtp" ? (
                    <label>邮箱类型（选预设自动填服务器，也可填发件邮箱后自动识别）
                      <select defaultValue="" onChange={(event) => {
                        const presets: Record<string, [string, string, string]> = {
                          "126": ["smtp.126.com", "465", "true"],
                          "163": ["smtp.163.com", "465", "true"],
                          qq: ["smtp.qq.com", "465", "true"],
                          gmail: ["smtp.gmail.com", "465", "true"],
                          outlook: ["smtp.office365.com", "587", "false"],
                          yahoo: ["smtp.mail.yahoo.com", "465", "true"],
                          aliyun: ["smtp.mxhichina.com", "465", "true"],
                          tencent: ["smtp.exmail.qq.com", "465", "true"],
                        };
                        const preset = presets[event.target.value];
                        const form = event.target.closest("form");
                        if (!preset || !form) return;
                        const set = (name: string, value: string) => { const el = form.querySelector<HTMLInputElement>(`input[name="${name}"]`); if (el) el.value = value; };
                        set("config_host", preset[0]); set("config_port", preset[1]); set("config_secure", preset[2]);
                      }}>
                        <option value="">请选择（126/163/QQ/Gmail/Outlook/Yahoo/企业邮箱/自有域名）</option>
                        <option value="126">126 邮箱（smtp.126.com）</option>
                        <option value="163">163 邮箱（smtp.163.com）</option>
                        <option value="qq">QQ 邮箱（smtp.qq.com）</option>
                        <option value="gmail">Gmail（smtp.gmail.com）</option>
                        <option value="outlook">Outlook / Microsoft 365（smtp.office365.com）</option>
                        <option value="yahoo">Yahoo（smtp.mail.yahoo.com）</option>
                        <option value="aliyun">阿里企业邮箱（smtp.mxhichina.com）</option>
                        <option value="tencent">腾讯企业邮箱（smtp.exmail.qq.com）</option>
                        <option value="custom">自有域名 / 其他 SMTP（手动填服务器）</option>
                      </select>
                      <span className="muted">126/163/QQ/Gmail/Yahoo 需在邮箱设置里开启 SMTP 并使用授权码/应用专用密码，不是登录密码。只要支持 SMTP 的邮箱都能填。</span>
                    </label>
                  ) : null}
                  {fields.map(([key, label, placeholder]) => (
                    <label key={key}>{label}<input name={`config_${key}`} defaultValue={typeof cfg[key] === "string" ? String(cfg[key]) : ""} placeholder={placeholder}
                      onBlur={plugin.code === "smtp" && (key === "username" || key === "fromEmail") ? (event) => {
                        const domain = event.target.value.trim().toLowerCase().split("@")[1] ?? "";
                        const byDomain: Record<string, [string, string, string]> = {
                          "126.com": ["smtp.126.com", "465", "true"],
                          "163.com": ["smtp.163.com", "465", "true"],
                          "qq.com": ["smtp.qq.com", "465", "true"],
                          "foxmail.com": ["smtp.qq.com", "465", "true"],
                          "gmail.com": ["smtp.gmail.com", "465", "true"],
                          "outlook.com": ["smtp.office365.com", "587", "false"],
                          "hotmail.com": ["smtp.office365.com", "587", "false"],
                          "live.com": ["smtp.office365.com", "587", "false"],
                          "yahoo.com": ["smtp.mail.yahoo.com", "465", "true"],
                        };
                        const preset = byDomain[domain];
                        const form = event.target.closest("form");
                        if (!preset || !form) return;
                        const set = (name: string, value: string) => { const el = form.querySelector<HTMLInputElement>(`input[name="${name}"]`); if (el && !el.value.trim()) el.value = value; };
                        set("config_host", preset[0]); set("config_port", preset[1]); set("config_secure", preset[2]);
                        const other = form.querySelector<HTMLInputElement>(`input[name="${key === "username" ? "config_fromEmail" : "config_username"}"]`);
                        if (other && !other.value.trim()) other.value = event.target.value.trim();
                      } : undefined} /></label>
                  ))}
                  {plugin.code === "smtp" ? <label><input name="config_sendPaymentSuccessEmail" type="checkbox" defaultChecked={String(cfg.sendPaymentSuccessEmail ?? "true") !== "false"} /> 支付成功后自动发送邮件通知（包含口令/卡密和交付内容）</label> : null}
              {plugin.code === "smtp" ? <label><input name="config_unifiedSender" type="checkbox" defaultChecked={String(cfg.unifiedSender ?? "false") === "true"} /> 设为全站统一发信邮箱（勾选并启用后，注册验证、找回密码、商家申请验证码、支付成功、订单通知、管理员邮件全部只用这个邮箱发送；仅总部可设置）</label> : null}
                  {plugin.code.startsWith("notify-") ? (
                    <fieldset>
                      <legend>管理员接收事件（自设）</legend>
                      {notifyEvents.map(([code, label]) => (
                        <label key={code}><input name="notify_event" type="checkbox" value={code} defaultChecked={selectedEvents.includes(code)} /> {label}</label>
                      ))}
                    </fieldset>
                  ) : null}
                  <label>{secretLabel}（留空不修改）<input name="secret" type="password" autoComplete="new-password" placeholder={plugin.hasSecret ? "已保存，输入新值可覆盖" : "请输入密钥"} /></label>
                  <label><input name="enabled" type="checkbox" defaultChecked={plugin.enabled} /> 启用插件</label>
                  <div className="inline-actions">
                    <button className="button button-primary" type="submit">保存配置</button>
                    <button type="button" onClick={() => void testPluginConfig(plugin)}>测试配置</button>
                    {plugin.code === "smtp" ? <button type="button" onClick={() => void testSmtpEmail()}>测试发送邮件</button> : null}
                    {plugin.code.startsWith("notify-") && plugin.code !== "notify-admin-email" && plugin.enabled ? <button type="button" onClick={() => void testNotifyChannel(plugin)}>发送测试消息</button> : null}
                    {plugin.code === "telegram-shop" && plugin.enabled ? <button type="button" onClick={() => void syncTelegramShop()}>同步商品到 Telegram</button> : null}
                    <button type="button" onClick={() => void downloadPlugin(plugin.code)}>下载插件包</button>
                    {cfg.custom === "true" ? <button type="button" onClick={() => void deleteCustomPlugin(plugin)}>删除自写插件</button> : null}
                  </div>
                  </>) : <p className="muted">点「展开配置」填写参数并保存；也可以在下方插件市场点该插件的「在本页配置」直接定位到这里。</p>}
                </form>
              );
            })}
          </section>
        ) : null}


        {section === "settings" && showFeature("general") ? (
          <section className="card">
            <h2 id="settings">系统设置</h2>
            <p className="muted">品牌域名、文件存储、语言币种在本页直接修改；交易规则在结算页，插件与支付各有独立页。</p>
            <ul className="list">
              <li><div><strong>店铺与品牌</strong><small>{brandInfo ? `${brandInfo.brand?.brandName ?? brandInfo.tenant.name}（${brandInfo.tenant.slug}）· 模板 ${brandInfo.brand?.template ?? "simple"} · 域名 ${brandInfo.domains.length} 个` : "加载中…"}</small></div><Link className="button button-secondary" href="/settings#brand">品牌与域名设置</Link></li>
              <li><div><strong>交易规则</strong><small>{commerce?.settings ? `运费${commerce.settings.shippingEnabled ? "启用" : "停用"} · 默认运费 ¥${(commerce.settings.defaultShippingMinor / 100).toFixed(2)} · 税费${commerce.settings.taxEnabled ? `启用 ${(commerce.settings.taxRateBps / 100).toFixed(2)}%` : "停用"} · 发票${commerce.settings.invoiceEnabled ? "允许" : "不允许"}` : "尚未保存交易规则"}</small></div><Link className="button button-secondary" href="/finance/settlement">运费税费发票</Link></li>
              <li><div><strong>语言与币种</strong><small>{localization?.settings ? `默认 ${localization.settings.defaultLocale} · 基础币种 ${localization.settings.baseCurrency} · 汇率 ${localization.rates.length} 条` : "使用默认语言币种"}</small></div><Link className="button button-secondary" href="/settings#localization">多语言多币种</Link></li>
              <li><div><strong>客服与售后</strong><small>{support ? `工单 ${support.tickets.length}（待处理 ${support.tickets.filter((t) => ["OPEN", "WAITING_SUPPORT"].includes(t.status)).length}）· 售后 ${support.afterSales.length}（待审 ${support.afterSales.filter((a) => a.status === "PENDING").length}）` : "加载中…"}</small></div><Link className="button button-secondary" href="/support">客服售后处理</Link></li>
              <li><div><strong>插件与支付</strong><small>插件安装与参数、登录与邮件都在插件页配置；支付方式与扫码监听设备在支付管理页配置。</small></div><span className="inline-actions"><Link className="button button-secondary" href="/platform/plugin-market">插件</Link><Link className="button button-secondary" href="/orders/qr-payments">支付管理</Link></span></li>
              <li><div><strong>文件存储</strong><small>商品图片公开访问，数字文件私有签名下载；已上传 {storageAssets.length} 个文件。</small></div><Link className="button button-secondary" href="/settings#storage">图片与数字文件</Link></li>
              <li><div><strong>系统任务与告警</strong><small>{jobs ? `Outbox ${jobs.outbox.length} · 死信 ${jobs.deadLetters.filter((d) => d.status === "OPEN").length} · 未处理告警 ${jobs.alerts.filter((a) => a.status === "OPEN").length} · 通知 ${jobs.notifications.length}` : "加载中…"}</small></div><Link className="button button-secondary" href="/system">系统任务</Link></li>
              <li><div><strong>账号与权限</strong><small>个人名字头像、通知偏好与密码在个人设置；成员角色在店铺成员与权限。</small></div><span className="inline-actions"><Link className="button button-secondary" href="/profile">个人设置</Link><Link className="button button-secondary" href="/customers/members">成员权限</Link></span></li>
              <li><div><strong>商品库选品</strong><small>中央商品库 {catalog.length} 个商品可选品上架。</small></div><Link className="button button-secondary" href="/products/product-list#catalog">商品库选品</Link></li>
            </ul>
          </section>
        ) : null}

        {section === "settings" && brandInfo && showFeature("brand", "general") ? (
          <section className="card">
            <h2 id="brand">店铺与品牌设置</h2>
            <p className="muted">当前店铺：{brandInfo.tenant.name}（{brandInfo.tenant.slug}）· 模式 {brandInfo.tenant.mode === "INDEPENDENT" ? "独立分站" : brandInfo.tenant.mode === "RESELLER" ? "分销分站" : "品牌分站"}</p>
            <form className="compact-form" onSubmit={saveBrand}>
              <label>品牌名<input name="brandName" defaultValue={brandInfo.brand?.brandName ?? brandInfo.tenant.name} required /></label>
              {brandImageField({
                label: "品牌 Logo",
                previewUrl: brandLogoAssetId === null ? null : brandLogoPreview ?? brandInfo.brand?.logoUrl ?? null,
                onUploaded: (assetId, publicUrl) => { setBrandLogoAssetId(assetId); setBrandLogoPreview(publicUrl); },
                onClear: () => { setBrandLogoAssetId(null); setBrandLogoPreview(null); },
              })}
              <label>主色<input name="primaryColor" type="color" defaultValue={brandInfo.brand?.primaryColor ?? "#7c3aed"} /></label>
              <label>强调色<input name="accentColor" type="color" defaultValue={brandInfo.brand?.accentColor ?? "#22d3ee"} /></label>
              <label>背景色<input name="backgroundColor" type="color" defaultValue="#070b1a" /></label>
              <label>客服邮箱<input name="supportEmail" type="email" /></label>
              <label>邮件发件名<input name="senderName" /></label>
              <label>页脚标题（备注：显示在网站最下面第一行；不填不显示）<input name="footerTitle" defaultValue={brandInfo.brand?.footerTitle ?? ""} placeholder="不填不显示" /></label>
              <label>页脚说明（备注：显示在页脚标题下面；不填不显示）<input name="footerText" defaultValue={brandInfo.brand?.footerText ?? ""} placeholder="不填不显示" /></label>
              <label>页脚底部提示（备注：显示在页脚最下面一行；不填用默认提示）<input name="footerNotice" defaultValue={brandInfo.brand?.footerNotice ?? ""} placeholder="下单前请确认商品规格、收货信息与应付金额。" /></label>
              <label>主题
                <select name="theme" defaultValue={brandInfo.brand?.theme ?? "dark"}>
                  <option value="dark">深色</option>
                  <option value="light">浅色</option>
                </select>
              </label>

              <label>全局模板
                <select name="template" defaultValue={brandInfo.brand?.template ?? "simple"}>
                  <option value="simple">极简模板（像 Google，默认）</option>
                  <option value="classic">经典商城模板</option>
                  <option value="gradient">渐变美化模板</option>
                  <option value="photo">背景壁纸模板</option>
                  <option value="showcase">橱窗商城模板</option>
                </select>
              </label>
              <label>背景模板
                <select
                  value={backgroundPreset ?? (wallpaperPresets.some((wallpaper) => wallpaper.url === brandInfo.brand?.backgroundImageUrl) ? brandInfo.brand?.backgroundImageUrl ?? "" : "__current__")}
                  onChange={(event) => setBackgroundPreset(event.target.value)}
                >
                  {wallpaperPresets.map((wallpaper) => (
                    <option key={wallpaper.name} value={wallpaper.url}>{wallpaper.name}</option>
                  ))}
                  {brandInfo.brand?.backgroundImageUrl && !wallpaperPresets.some((wallpaper) => wallpaper.url === brandInfo.brand?.backgroundImageUrl) ? (
                    <option value="__current__">当前上传的背景图</option>
                  ) : null}
                </select>
              </label>
              {brandImageField({
                label: "自定义背景图",
                previewUrl: brandBackgroundAssetId === null
                  ? null
                  : brandBackgroundPreview
                    ?? (brandInfo.brand?.backgroundImageUrl && !wallpaperPresets.some((wallpaper) => wallpaper.url === brandInfo.brand?.backgroundImageUrl)
                      ? brandInfo.brand.backgroundImageUrl
                      : null),
                onUploaded: (assetId, publicUrl) => { setBrandBackgroundAssetId(assetId); setBrandBackgroundPreview(publicUrl); },
                onClear: () => { setBrandBackgroundAssetId(null); setBrandBackgroundPreview(null); },
              })}
              <div className="wallpaper-grid">
                {wallpaperPresets.filter((wallpaper) => wallpaper.url).map((wallpaper) => (
                  <figure key={wallpaper.url}>
                    <div className="wallpaper-swatch" style={{ background: wallpaper.url }} aria-label={wallpaper.name} />
                    <figcaption>{wallpaper.name}</figcaption>
                  </figure>
                ))}
              </div>
              <label>背景白色遮罩（0–90，数字越大越淡）<input name="backgroundOverlay" type="number" min="0" max="90" defaultValue={brandInfo.brand?.backgroundOverlay ?? 35} /></label>
              <label>全局自定义 CSS（高级）<textarea name="customCss" rows={5} defaultValue={brandInfo.brand?.customCss ?? ""} placeholder="body { } .hero { }" /></label>
              <button className="button button-primary" type="submit">保存品牌与模板</button>
            </form>
            <h3>域名</h3>
            <ul className="list">
              {brandInfo.domains.map((domain) => (
                <li key={domain.id}>
                  <div><strong>{domain.hostname}</strong><small>{domain.verificationToken ? `TXT _llx-store.${domain.hostname} = ${domain.verificationToken}` : "开发域名"}</small></div>
                  <span className="status">{domain.verified ? "已验证" : "待验证"}</span>
                </li>
              ))}
            </ul>
            <form className="compact-form" onSubmit={addDomain}>
              <label>自定义域名<input name="hostname" placeholder="shop.example.com" required /></label>
              <button className="button button-secondary" type="submit">添加并生成验证记录</button>
            </form>
          </section>
        ) : null}

        {section === "products" && catalog.length && showFeature("catalog", "product-list") ? (
          <section className="card">
            <h2 id="catalog">商品库选品</h2>
            <ul className="list">
              {catalog.map((item) => (
                <li key={item.id}>
                  <div>
                    <strong>{item.name}</strong>
                    <small>{item.sku} · 批发 ¥{(item.wholesaleMinor / 100).toFixed(2)} · 建议售价 ¥{(item.suggestedMinor / 100).toFixed(2)} · 库存 {item.stock ?? "未知"}</small>
                    <div className="inline-actions"><button onClick={() => void selectCatalogItem(item)}>{item.selected ? "更新售价" : "选品上架"}</button></div>
                  </div>
                  <span className="status">{item.selected ? "已选品" : "未选品"}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {section === "finance" && settlement && showFeature("settlement") ? (
          <section className="card">
            <h2 id="settlement">分销结算</h2><button className="button button-secondary" type="button" onClick={() => void syncCentralStock()}>同步总库存</button>
            <p>可用余额 ¥{(settlement.summary.availableMinor / 100).toFixed(2)} · 冻结佣金 ¥{(settlement.summary.frozenMinor / 100).toFixed(2)} · 累计释放 ¥{(settlement.summary.totalCommissionMinor / 100).toFixed(2)}</p>
            <ul className="list">
              {settlement.entries.slice(0, 20).map((entry) => (
                <li key={entry.id}>
                  <div><strong>{entry.type}</strong><small>{entry.description ?? ""}</small></div>
                  <span className="status">{statusLabel(entry.status, locale)} {formatMoney(entry.amountMinor)}</span>
                </li>
              ))}
            </ul>
            <form className="compact-form" onSubmit={requestWithdrawal}>
              <h3>申请提现</h3>
              <label>金额（元）<input name="amount" type="number" min="0.01" step="0.01" required /></label>
              <label>方式<input name="method" placeholder="银行转账 / 支付宝" required /></label>
              <label>账户名<input name="accountName" required /></label>
              <label>账户标识<input name="accountRef" required /></label>
              <button className="button button-primary" type="submit">提交提现申请</button>
            </form>
          </section>
        ) : null}










        {section === "marketing" && interactiveInfo && showFeature("interactive", "campaigns") ? (
          <section className="card">
            <h2 id="interactive">拼团、砍价与抽奖</h2>
            <h3>拼团</h3>
            <ul className="list">{interactiveInfo.groups.slice(0, 20).map((group) => <li key={group.id}><div><strong>{group.product.name}</strong><small>{group.joinedCount}/{group.requiredCount} 人</small></div><StatusBadge status={group.status} /></li>)}</ul>
            <h3>砍价</h3>
            <ul className="list">{interactiveInfo.bargains.slice(0, 20).map((bargain) => <li key={bargain.id}><div><strong>{bargain.product.name}</strong><small>当前 ¥{(bargain.currentMinor / 100).toFixed(2)} · {bargain.helps.length} 人助力</small></div><StatusBadge status={bargain.status} /></li>)}</ul>
            <h3>抽奖</h3>
            <ul className="list">{interactiveInfo.lotteries.map((lottery) => <li key={lottery.id}><div><strong>{lottery.name}</strong><small>每次 {lottery.pointsCost} 积分 · 已抽 {lottery.draws.length} 次 · {lottery.prizes.map((prize) => `${prize.name} ${prize.wonCount}`).join(" / ")}</small></div><span className="status">{lottery.active ? "进行中" : "已停用"}</span></li>)}</ul>
            <form className="compact-form" onSubmit={createLottery}>
              <label>抽奖名称<input name="name" required /></label>
              <label>{tr("common.description")}<input name="description" /></label>
              <label>每次消耗积分<input name="pointsCost" type="number" min="0" defaultValue="10" /></label>
              <label>奖品名称<input name="prizeName" required /></label>
              <label>奖品积分<input name="prizePoints" type="number" min="0" defaultValue="50" /></label>
              <label>中奖权重<input name="prizeWeight" type="number" min="1" defaultValue="10" /></label>
              <label>开始时间<input name="startsAt" type="datetime-local" required /></label>
              <label>结束时间<input name="endsAt" type="datetime-local" required /></label>
              <button className="button button-primary" type="submit">创建抽奖</button>
            </form>
          </section>
        ) : null}

        {section === "marketing" && campaignInfo && showFeature("campaigns") ? (
          <section className="card">
            <h2 id="campaigns">营销活动与限时秒杀</h2>
            <ul className="list">
              {campaignInfo.campaigns.map((campaign) => (
                <li key={campaign.id}>
                  <div><strong>{campaign.name}</strong><small>{campaign.type} · {campaign.product?.name ?? "全店"} · 已售 {campaign.soldCount}{campaign.stockLimit ? ` / ${campaign.stockLimit}` : ""} · {formatDateTime(campaign.endsAt, locale, timezone)}</small></div>
                  <span className="status">{campaign.active ? "进行中" : "已停用"}</span>
                  <button className="button" type="button" onClick={() => void toggleCampaign(campaign.id, !campaign.active)}>{campaign.active ? "停用" : "启用"}</button>
                </li>
              ))}
            </ul>
            <form className="compact-form" onSubmit={createCampaign}>
              <label>活动名称<input name="name" required /></label>
              <label>活动说明<input name="description" /></label>
              <label>活动类型
                <select name="type" defaultValue="FLASH_SALE">
                  <option value="FLASH_SALE">限时秒杀</option>
                  <option value="PERCENT_OFF">百分比折扣</option>
                  <option value="FULL_REDUCTION">满减</option>
                </select>
              </label>
              <label>商品（满减可不选）
                <select name="productId">
                  <option value="">全店</option>
                  {campaignInfo.products.map((product) => <option key={product.id} value={product.id}>{product.name} ¥{(product.priceMinor / 100).toFixed(2)}</option>)}
                </select>
              </label>
              <label>秒杀价（元）<input name="salePriceYuan" type="number" min="0" step="0.01" /></label>
              <label>折扣百分比<input name="discountPercent" type="number" min="0" max="100" defaultValue="0" /></label>
              <label>满减门槛（元）<input name="thresholdYuan" type="number" min="0" step="0.01" defaultValue="0" /></label>
              <label>满减金额（元）<input name="discountYuan" type="number" min="0" step="0.01" defaultValue="0" /></label>
              <label>活动库存<input name="stockLimit" type="number" min="1" /></label>
              <label>每人限购<input name="perUserLimit" type="number" min="1" /></label>
              <label>开始时间<input name="startsAt" type="datetime-local" required /></label>
              <label>结束时间<input name="endsAt" type="datetime-local" required /></label>
              <button className="button button-primary" type="submit">创建活动</button>
            </form>
          </section>
        ) : null}

        {section === "overview" && feature === "analytics" ? (
          <section className="card panel" id="analytics">
            <div className="panel-head"><h2>数据分析报表</h2><label>统计周期 <select value={analyticsDays} onChange={(event) => setAnalyticsDays(Number(event.target.value))}><option value={7}>近 7 天</option><option value={30}>近 30 天</option><option value={90}>近 90 天</option><option value={365}>近 365 天</option></select></label></div>
            {analyticsError ? <div className="alert alert-error">报表加载失败：{analyticsError}<button className="button button-secondary" type="button" style={{ marginLeft: 12 }} onClick={() => void load()}>重试</button></div> : null}
            {!analytics && !analyticsError ? <p className="empty-note">正在加载报表数据；若长时间无数据，请确认当前账号有财务数据权限。</p> : null}
            {analytics ? (<>
            <div className="stats-grid">
              <div><small>订单</small><strong>{analytics.summary.orders}</strong></div>
              <div><small>已支付订单</small><strong>{analytics.summary.paidOrders}</strong></div>
              <div><small>销售额</small><strong>¥{(analytics.summary.revenueMinor / 100).toFixed(2)}</strong></div>
              <div><small>退款</small><strong>¥{(analytics.summary.refundMinor / 100).toFixed(2)}</strong></div>
              <div><small>净收入</small><strong>¥{(analytics.summary.netRevenueMinor / 100).toFixed(2)}</strong></div>
              <div><small>客单价</small><strong>¥{(analytics.summary.averageOrderMinor / 100).toFixed(2)}</strong></div>
              <div><small>新客户</small><strong>{analytics.summary.newCustomers}</strong></div>
              <div><small>支付转化率</small><strong>{(analytics.summary.conversionRate * 100).toFixed(1)}%</strong></div>
              <div><small>平均评分</small><strong>{analytics.summary.averageRating.toFixed(1)}（{analytics.summary.reviewCount}）</strong></div>
            </div>
            <h3>热销商品</h3>
            {analytics.topProducts.length ? (
              <ul className="list">
                {analytics.topProducts.map((product) => (
                  <li key={product.name}><div><strong>{product.name}</strong><small>销量 {product.quantity}</small></div><span className="status">¥{(product.revenueMinor / 100).toFixed(2)}</span></li>
                ))}
              </ul>
            ) : <p className="empty-note">暂无热销商品数据</p>}
            <h3>低库存</h3>
            {analytics.lowStock.length ? (
              <ul className="list">
                {analytics.lowStock.map((product) => (
                  <li key={product.id}><div><strong>{product.name}</strong><small>{product.sku}</small></div><span className="status">库存 {product.availableStock}</span></li>
                ))}
              </ul>
            ) : <p className="empty-note">暂无低库存商品</p>}
            <h3>每日趋势</h3>
            <ul className="list">{analytics.trend.slice(-14).map((d) => <li key={d.date}><div><strong>{d.date}</strong><small>订单 {d.orders}</small></div><span className="status">¥{(d.revenueMinor / 100).toFixed(2)}</span></li>)}</ul>
            <h3>订单状态分布</h3>
            <ul className="list">{analytics.orderStatuses.map((x) => <li key={x.status}><div><strong>{statusLabel(x.status, locale)}</strong></div><span className="status">{x.count} 单</span></li>)}</ul>
            <h3>客服工单</h3>
            {analytics.supportTickets.length ? <ul className="list">{analytics.supportTickets.map((x) => <li key={x.status}><div><strong>{statusLabel(x.status, locale)}</strong></div><span className="status">{x.count}</span></li>)}</ul> : <p className="empty-note">暂无工单数据</p>}
            <h3>导出 CSV</h3>
            <div className="inline-actions">
              <button className="button button-secondary" type="button" onClick={() => void downloadExport("orders")}>导出订单</button>
              <button className="button button-secondary" type="button" onClick={() => void downloadExport("products")}>导出商品</button>
              <button className="button button-secondary" type="button" onClick={() => void downloadExport("customers")}>导出客户</button>
              <button className="button button-secondary" type="button" onClick={() => void downloadExport("finance")}>{tr("finance.export")}</button>
            </div>
            </>) : null}
          </section>
        ) : null}

        {((section === "plugins" && showFeature("localization")) || (section === "settings" && showFeature("general"))) && localization ? (
          <section className="card">
            <h2 id="localization">多语言、多币种与汇率</h2>
            <form className="compact-form" onSubmit={saveLocalizationSettings}>
              <label>默认语言
                <select name="defaultLocale" defaultValue={localization.settings?.defaultLocale ?? "zh-CN"}>
                  <option value="zh-CN">简体中文</option><option value="en-US">English</option><option value="ja-JP">日本語</option><option value="ko-KR">한국어</option>
                </select>
              </label>
              <label>基准币种
                <select name="baseCurrency" defaultValue={localization.settings?.baseCurrency ?? "CNY"}>
                  <option value="CNY">CNY</option><option value="USD">USD</option><option value="EUR">EUR</option><option value="JPY">JPY</option><option value="HKD">HKD</option>
                </select>
              </label>
              <button className="button button-primary" type="submit">保存语言币种</button>
            </form>
            <h3>汇率</h3>
            <ul className="list">
              {localization.rates.map((rate) => (
                <li key={rate.id}><div><strong>1 {rate.baseCurrency} = {(rate.rateMicro / 1000000).toFixed(6)} {rate.quoteCurrency}</strong><small>{rate.source}</small></div></li>
              ))}
            </ul>
            <form className="compact-form" onSubmit={saveExchangeRate}>
              <label>基准币种<select name="baseCurrency" defaultValue="CNY"><option>CNY</option><option>USD</option><option>EUR</option><option>JPY</option><option>HKD</option></select></label>
              <label>目标币种<select name="quoteCurrency" defaultValue="USD"><option>CNY</option><option>USD</option><option>EUR</option><option>JPY</option><option>HKD</option></select></label>
              <label>汇率<input name="rate" type="number" min="0" step="0.000001" required /></label>
              <button className="button" type="submit">保存汇率</button>
            </form>
            <h3>商品翻译</h3>
            <ul className="list">
              {localization.translations.slice(0, 20).map((item) => (
                <li key={item.id}><div><strong>{item.name}</strong><small>{item.product.name} · {item.locale}</small></div></li>
              ))}
            </ul>
            <form className="compact-form" onSubmit={saveProductTranslation}>
              <label>商品
                <select name="productId" required>
                  {localization.products.map((product) => <option key={product.id} value={product.id}>{product.name}</option>)}
                </select>
              </label>
              <label>语言<select name="locale" defaultValue="en-US"><option value="en-US">English</option><option value="ja-JP">日本語</option><option value="ko-KR">한국어</option><option value="zh-CN">简体中文</option></select></label>
              <label>翻译名称<input name="name" required /></label>
              <label>翻译说明<textarea name="description" /></label>
              <button className="button" type="submit">保存翻译</button>
            </form>
          </section>
        ) : null}

        {section === "customers" && engagement && showFeature("engagement") ? (
          <section className="card">
            <h2 id="engagement">评价与积分</h2>
            <h3>商品评价</h3>
            {engagement.reviews.length === 0 ? <p className="muted">暂无评价。</p> : (
              <ul className="list">
                {engagement.reviews.slice(0, 30).map((review) => (
                  <li key={review.id}>
                    <div><strong>{review.product.name} · {review.rating} 星</strong><small>{review.user.email}：{review.body}</small></div>
                    <StatusBadge status={review.status} />
                    <button className="button" type="button" onClick={() => void replyReview(review.id)}>回复</button>
                    <button className="button" type="button" onClick={() => void updateReview(review.id, "APPROVED")}>显示</button>
                    <button className="button" type="button" onClick={() => void updateReview(review.id, "HIDDEN")}>隐藏</button>
                  </li>
                ))}
              </ul>
            )}
            <h3>积分账户</h3>
            {engagement.pointAccounts.length === 0 ? <p className="muted">暂无积分账户。</p> : (
              <ul className="list">
                {engagement.pointAccounts.slice(0, 30).map((account) => (
                  <li key={account.id}><div><strong>{account.user.email}</strong><small>累计获得 {account.totalEarned} · 累计使用 {account.totalUsed}</small></div><span className="status">{account.balance} 积分</span></li>
                ))}
              </ul>
            )}
            <form className="compact-form" onSubmit={adjustPoints}>
              <label>用户邮箱<input name="email" type="email" required /></label>
              <label>调整积分（可负数）<input name="points" type="number" required /></label>
              <label>{tr("common.description")}<input name="description" /></label>
              <button className="button" type="submit">调整积分</button>
            </form>
          </section>
        ) : null}

        {section === "support" && showFeature("support") ? (
          <section className="card">
            <h2 id="support">客服工单与售后</h2>
            {!support ? <p className="muted">正在加载工单与售后数据…</p> : (<>
            <div className="inline-actions">
              <span className="status">工单 {support.tickets.length}</span>
              <span className="status">待处理 {support.tickets.filter((t) => ["OPEN", "WAITING_SUPPORT"].includes(t.status)).length}</span>
              <span className="status">售后 {support.afterSales.length}</span>
              <span className="status">售后待审 {support.afterSales.filter((a) => a.status === "PENDING").length}</span>
            </div>
            <form className="compact-form" onSubmit={(e) => e.preventDefault()}>
              <label>搜索工单/售后<input value={supportQuery} onChange={(e) => setSupportQuery(e.target.value)} placeholder="主题、邮箱、订单号、原因" /></label>
              <label>工单状态
                <select value={supportStatus} onChange={(e) => setSupportStatus(e.target.value)}>
                  <option value="">全部状态</option><option value="OPEN">待处理</option><option value="WAITING_SUPPORT">等待客服</option><option value="WAITING_CUSTOMER">等待客户</option><option value="RESOLVED">已解决</option><option value="CLOSED">已关闭</option>
                </select>
              </label>
            </form>
            <h3>工单处理</h3>
            {support.tickets.filter((t) => (!supportStatus || t.status === supportStatus) && (!supportQuery || `${t.subject} ${t.user.email} ${t.order?.orderNo ?? ""}`.includes(supportQuery))).length === 0 ? <p className="muted">暂无符合条件的工单。</p> : (
              <ul className="list">
                {support.tickets.filter((t) => (!supportStatus || t.status === supportStatus) && (!supportQuery || `${t.subject} ${t.user.email} ${t.order?.orderNo ?? ""}`.includes(supportQuery))).slice(0, 50).map((ticket) => (
                  <li key={ticket.id}>
                    <div>
                      <strong>{ticket.subject}</strong>
                      <small>{ticket.user.email} · {ticket.order?.orderNo ?? "无订单"} · {ticket.category} · 优先级 {ticket.priority} · {ticket.messages.length} 条消息</small>
                      <div className="inline-actions">
                        <button type="button" onClick={() => setExpandedTicket(expandedTicket === ticket.id ? "" : ticket.id)}>{expandedTicket === ticket.id ? "收起对话" : "查看对话并回复"}</button>
                        <button type="button" onClick={() => void resolveSupportTicket(ticket.id)}>标记解决</button>
                      </div>
                      {expandedTicket === ticket.id ? (<>
                        <ul className="list">{ticket.messages.map((m) => <li key={m.id}><div><strong>{m.senderType === "CUSTOMER" ? "客户" : "客服"}{m.internalNote ? "（内部备注）" : ""}</strong><small>{m.body}</small></div></li>)}</ul>
                        <form className="compact-form" onSubmit={(e) => void submitSupportReply(e, ticket.id)}>
                          <label>回复内容<textarea name="message" required rows={3} placeholder="回复客户，或勾选内部备注只给内部看" /></label>
                          <label>回复后状态
                            <select name="status" defaultValue="WAITING_CUSTOMER">
                              <option value="WAITING_CUSTOMER">等待客户</option><option value="WAITING_SUPPORT">等待客服</option><option value="OPEN">待处理</option><option value="RESOLVED">已解决</option><option value="CLOSED">关闭工单</option>
                            </select>
                          </label>
                          <label><input name="internalNote" type="checkbox" /> 内部备注（客户不可见）</label>
                          <button className="button button-primary" type="submit">发送回复</button>
                        </form>
                      </>) : null}
                    </div>
                    <StatusBadge status={ticket.status} />
                  </li>
                ))}
              </ul>
            )}
            <h3>售后审核与退款</h3>
            <p className="muted">批准仅退款或完成退货退款时，系统按原支付记录发起退款并以渠道结果收敛状态；未联调渠道不会虚报到账。</p>
            {support.afterSales.filter((a) => !supportQuery || `${a.reason} ${a.user.email} ${a.order.orderNo}`.includes(supportQuery)).length === 0 ? <p className="muted">暂无符合条件的售后申请。</p> : (
              <ul className="list">
                {support.afterSales.filter((a) => !supportQuery || `${a.reason} ${a.user.email} ${a.order.orderNo}`.includes(supportQuery)).slice(0, 50).map((item) => (
                  <li key={item.id}>
                    <div>
                      <strong>{item.reason}</strong>
                      <small>{item.user.email} · 订单 {item.order.orderNo}（¥{(item.order.totalMinor / 100).toFixed(2)}）· {item.type} · 申请 {item.requestedAmountMinor ? `¥${(item.requestedAmountMinor / 100).toFixed(2)}` : "未填金额"}</small>
                      <form className="compact-form" onSubmit={(e) => e.preventDefault()}>
                        <label>批准金额（元，可选）<input name="approvedAmount" type="number" min="0" step="0.01" defaultValue={item.requestedAmountMinor ? (item.requestedAmountMinor / 100).toFixed(2) : ""} /></label>
                        <label>处理备注<input name="adminNote" placeholder="客户可见的处理说明" /></label>
                        <div className="inline-actions">
                          <button type="button" onClick={(e) => void submitAfterSales({ preventDefault: () => undefined, currentTarget: (e.currentTarget as HTMLButtonElement).form } as unknown as FormEvent<HTMLFormElement>, item.id, "APPROVED")}>批准</button>
                          <button type="button" onClick={(e) => void submitAfterSales({ preventDefault: () => undefined, currentTarget: (e.currentTarget as HTMLButtonElement).form } as unknown as FormEvent<HTMLFormElement>, item.id, "WAITING_RETURN")}>待退货</button>
                          <button type="button" onClick={(e) => void submitAfterSales({ preventDefault: () => undefined, currentTarget: (e.currentTarget as HTMLButtonElement).form } as unknown as FormEvent<HTMLFormElement>, item.id, "PROCESSING")}>处理中</button>
                          <button type="button" onClick={(e) => void submitAfterSales({ preventDefault: () => undefined, currentTarget: (e.currentTarget as HTMLButtonElement).form } as unknown as FormEvent<HTMLFormElement>, item.id, "COMPLETED")}>完成/退款</button>
                          <button type="button" onClick={(e) => void submitAfterSales({ preventDefault: () => undefined, currentTarget: (e.currentTarget as HTMLButtonElement).form } as unknown as FormEvent<HTMLFormElement>, item.id, "REJECTED")}>拒绝</button>
                        </div>
                      </form>
                      <form className="compact-form" onSubmit={(e) => void submitInspect(e, item.id)}>
                        <label>验货重新入库数量<input name="restockedQuantity" type="number" min="0" step="1" defaultValue="0" /></label>
                        <label>换货差价（元，正补款负退款）<input name="exchangeDiff" type="number" step="0.01" defaultValue="0" /></label>
                        <label>验货备注<input name="inspectionNote" /></label>
                        <label><input name="complete" type="checkbox" defaultChecked /> 验货后完成售后</label>
                        <button className="button" type="submit">验货入库</button>
                      </form>
                    </div>
                    <StatusBadge status={item.status} />
                  </li>
                ))}
              </ul>
            )}
            </>)}
          </section>
        ) : null}

        {section === "finance" && commerce && showFeature("commerce-rules", "settlement") ? (
          <section className="card">
            <h2 id="commerce-rules">运费、税费与发票规则</h2>
            <form className="compact-form" onSubmit={saveCommerceSettings}>
              <label><input name="shippingEnabled" type="checkbox" defaultChecked={commerce.settings?.shippingEnabled ?? true} /> 启用运费</label>
              <label>默认运费（元）<input name="defaultShipping" type="number" min="0" step="0.01" defaultValue={((commerce.settings?.defaultShippingMinor ?? 800) / 100).toFixed(2)} /></label>
              <label>满额包邮门槛（元）<input name="freeThreshold" type="number" min="0" step="0.01" defaultValue={commerce.settings?.freeShippingThresholdMinor ? (commerce.settings.freeShippingThresholdMinor / 100).toFixed(2) : ""} /></label>
              <label>续重每公斤（元）<input name="perKg" type="number" min="0" step="0.01" defaultValue={((commerce.settings?.shippingPerKgMinor ?? 200) / 100).toFixed(2)} /></label>
              <label>偏远省份（逗号分隔）<input name="remoteProvinces" defaultValue={(commerce.settings?.remoteProvinces ?? []).join(",")} /></label>
              <label>偏远地区附加费（元）<input name="remoteSurcharge" type="number" min="0" step="0.01" defaultValue={((commerce.settings?.remoteSurchargeMinor ?? 1500) / 100).toFixed(2)} /></label>
              <label><input name="taxEnabled" type="checkbox" defaultChecked={commerce.settings?.taxEnabled ?? false} /> 启用税费</label>
              <label>税率（%）<input name="taxRate" type="number" min="0" max="100" step="0.01" defaultValue={((commerce.settings?.taxRateBps ?? 600) / 100).toFixed(2)} /></label>
              <label><input name="pricesIncludeTax" type="checkbox" defaultChecked={commerce.settings?.pricesIncludeTax ?? true} /> 商品价格含税</label>
              <label><input name="taxOnShipping" type="checkbox" defaultChecked={commerce.settings?.taxOnShipping ?? true} /> 运费计税</label>
              <label><input name="invoiceEnabled" type="checkbox" defaultChecked={commerce.settings?.invoiceEnabled ?? true} /> 允许发票申请</label>
              <button className="button button-primary" type="submit">保存规则</button>
            </form>
            <h3>地区运费规则</h3>
            <ul className="list">
              {commerce.shippingRules.map((rule) => (
                <li key={rule.id}><div><strong>{rule.name}</strong><small>{rule.province ?? "全国"} · 首重 ¥{(rule.baseMinor / 100).toFixed(2)} · 续重 ¥{(rule.perKgMinor / 100).toFixed(2)}/kg</small></div><span className="status">{rule.active ? "启用" : "停用"}</span></li>
              ))}
            </ul>
            <form className="compact-form" onSubmit={createShippingRule}>
              <label>规则名称<input name="name" required /></label>
              <label>省份<input name="province" placeholder="留空为全国" /></label>
              <label>首重运费（元）<input name="base" type="number" min="0" step="0.01" required /></label>
              <label>满额包邮（元）<input name="freeThreshold" type="number" min="0" step="0.01" /></label>
              <label>续重每公斤（元）<input name="perKg" type="number" min="0" step="0.01" defaultValue="0" /></label>
              <label>优先级<input name="priority" type="number" defaultValue="0" /></label>
              <button className="button" type="submit">新增运费规则</button>
            </form>
            <h3>发票申请</h3>
            {commerce.invoices.length === 0 ? <p className="muted">暂无发票申请。</p> : (
              <ul className="list">
                {commerce.invoices.map((invoice) => (
                  <li key={invoice.id}>
                    <div><strong>{invoice.title}</strong><small>{invoice.order.orderNo} · {invoice.type} · ¥{(invoice.amountMinor / 100).toFixed(2)}{invoice.invoiceNo ? ` · 发票号 ${invoice.invoiceNo}` : ""}</small></div>
                    <StatusBadge status={invoice.status} />
                    <button className="button" type="button" onClick={() => void updateInvoice(invoice.id, "APPROVED")}>批准</button>
                    <button className="button" type="button" onClick={() => void updateInvoice(invoice.id, "ISSUED")}>开具</button>
                    <button className="button" type="button" onClick={() => void updateInvoice(invoice.id, "VOIDED")}>作废</button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : null}

        {section === "settings" && showFeature("storage", "general") ? (
        <section className="card">
          <h2 id="storage">图片与数字文件存储</h2>
          <p className="muted">图片默认公开访问；数字文件默认私有，购买后通过限时签名链接下载。</p>
          <form className="compact-form" onSubmit={uploadStorageFile}>
            <label>{tr("common.type")}
              <select name="kind" defaultValue="IMAGE">
                <option value="IMAGE">商品图片</option>
                <option value="DIGITAL_FILE">{tr("products.kind.digitalFile")}</option>
                <option value="OTHER">其他文件</option>
              </select>
            </label>
            <label>选择文件<input name="file" type="file" required /></label>
            <button className="button button-primary" type="submit">上传到对象存储</button>
          </form>
          {storageAssets.length === 0 ? <p className="muted">暂无已上传文件。</p> : (
            <ul className="list">
              {storageAssets.slice(0, 30).map((asset) => (
                <li key={asset.id}>
                  <div>
                    <strong>{asset.originalName}</strong>
                    <small>{asset.kind} · {asset.visibility} · {(asset.sizeBytes / 1024).toFixed(1)} KB · ID {asset.id}</small>
                    {asset.publicUrl ? <small>{asset.publicUrl}</small> : null}
                  </div>
                  <StatusBadge status={asset.status} />
                  <button className="button" type="button" onClick={() => void deleteStorageAsset(asset.id)}>删除</button>
                </li>
              ))}
            </ul>
          )}
        </section>
        ) : null}

        {section === "system" ? (
          <section className="card">
            <h2 id="jobs">任务、死信与告警</h2>
            {!jobs ? <p className="empty-note">正在加载任务数据；若长时间无数据，请确认当前账号有系统设置权限。</p> : (<>
            <div className="stats-grid">
              <div><small>Outbox 事件</small><strong>{jobs.outbox.length}</strong></div>
              <div><small>待处理事件</small><strong>{jobs.outbox.filter((x) => x.status !== "PUBLISHED" && x.status !== "DONE").length}</strong></div>
              <div><small>开放死信</small><strong>{jobs.deadLetters.filter((x) => x.status === "OPEN").length}</strong></div>
              <div><small>未解决告警</small><strong>{jobs.alerts.filter((x) => x.status !== "RESOLVED").length}</strong></div>
              <div><small>严重告警</small><strong>{jobs.alerts.filter((x) => x.severity === "CRITICAL" && x.status !== "RESOLVED").length}</strong></div>
              <div><small>失败通知</small><strong>{jobs.notifications.filter((x) => x.status === "FAILED").length}</strong></div>
            </div>
            <div className="inline-actions">
              <button type="button" onClick={() => void load()}>刷新</button>
              <button type="button" disabled={noticeBusy} onClick={() => void markAllNoticesRead()}>告警全部已读</button>
              <button type="button" disabled={noticeBusy} onClick={() => void clearNotices()}>清空告警</button>
              <button type="button" disabled={noticeBusy} onClick={() => void deleteAllJobRecords()}>删除全部记录</button>
              <Link className="button button-secondary" href="/platform/messages">站内消息</Link>
            </div>
            <h3>最近 Outbox 事件</h3>
            <ul className="list">
              {jobs.outbox.slice(0, 20).map((event) => (
                <li key={event.id}>
                  <div><strong>{event.eventType}</strong><small>尝试 {event.attempts} 次{event.lastError ? ` · ${event.lastError}` : ""}</small></div>
                  <StatusBadge status={event.status} />
                </li>
              ))}
            </ul>
            <h3>死信队列</h3>
            {jobs.deadLetters.length === 0 ? <p className="muted">暂无死信。</p> : (
              <ul className="list">
                {jobs.deadLetters.slice(0, 20).map((item) => (
                  <li key={item.id}>
                    <div>
                      <strong>{item.jobName}</strong>
                      <small>{item.queueName} · 尝试 {item.attempts} 次 · {item.error}</small>
                      {item.status === "OPEN" ? <div className="inline-actions"><button onClick={() => void retryDeadLetter(item.id)}>重新投递</button><button onClick={() => void resolveDeadLetter(item.id)}>标记处理</button></div> : null}
                    </div>
                    <StatusBadge status={item.status} />
                  </li>
                ))}
              </ul>
            )}
            <h3>退款回收记录</h3>
            {jobs.refundClawbacks.length === 0 ? <p className="muted">暂无退款回收。</p> : (
              <ul className="list">
                {jobs.refundClawbacks.slice(0, 20).map((item) => (
                  <li key={item.id}>
                    <div>
                      <strong>{item.fullyRefunded ? "全额退款回收" : "部分退款回收"}</strong>
                      <small>退款比例 {(item.refundRatioBps / 100).toFixed(2)}% · 卡密作废 {item.revokedCardKeys} · 交付撤销 {item.revokedDeliveries} · 会员缩短 {item.shortenedMembershipDays} 天 · 佣金冲正 ¥{(item.reversedCommissionMinor / 100).toFixed(2)}</small>
                    </div>
                    <span className="status">已回收</span>
                  </li>
                ))}
              </ul>
            )}
            <h3>订单通知记录</h3>
            {jobs.notifications.length === 0 ? <p className="muted">暂无通知。</p> : (
              <ul className="list">
                {jobs.notifications.slice(0, 20).map((notification) => (
                  <li key={notification.id}>
                    <div>
                      <strong>{notification.subject ?? notification.channel}</strong>
                      <small>{notification.channel} · {notification.recipient} · 尝试 {notification.attempts} 次{notification.error ? ` · ${notification.error}` : ""}</small>
                    </div>
                    <StatusBadge status={notification.status} />
                  </li>
                ))}
              </ul>
            )}
            <h3>任务告警</h3>
            {jobs.alerts.length === 0 ? <p className="muted">暂无告警。</p> : (
              <ul className="list">
                {jobs.alerts.slice(0, 20).map((alert) => (
                  <li key={alert.id}>
                    <div>
                      <strong>{alert.title}</strong>
                      <small>{alert.source} · {alert.message}</small>
                      {alert.status !== "RESOLVED" ? <div className="inline-actions"><button onClick={() => void resolveAlert(alert.id)}>标记解决</button></div> : null}
                    </div>
                    <span className="status">{alert.severity === "CRITICAL" ? "严重" : alert.severity === "WARNING" ? "警告" : "提示"} · {statusLabel(alert.status, locale)}</span>
                  </li>
                ))}
              </ul>
            )}
            </>)}
          </section>
        ) : null}

        {section === "platform" && feature && feature !== "merchant-review" && feature !== "referrals" && (platformPermissions.includes("platform.tenants.read") || permissions.includes("settings.manage")) ? (
          <section className="card">
            {showFeature("central-queue") ? (<>
            <h2 id="central-queue">总部履约队列</h2>
            {centralQueue.length === 0 ? <p className="muted">暂无待总部履约订单。</p> : (
              <ul className="list">
                {centralQueue.map((item) => (
                  <li key={item.id}>
                    <div>
                      <strong>{item.listing.catalogProduct.name}</strong>
                      <small>{item.tenant.name} · {item.order.orderNo} · {item.centralOrderNo ?? "未生成总部单号"} · 数量 {item.quantity}</small>
                    </div>
                    <StatusBadge status={item.centralStatus} />
                    {item.centralStatus === "CENTRAL_STOCK_SHORTAGE" ? <button className="button" type="button" onClick={() => void restockCentral(item)}>补货</button> : null}
                    <button className="button" type="button" onClick={() => void updateCentralFulfillment(item, "SHIPPED")}>总部发货</button>
                    <button className="button button-primary" type="button" onClick={() => void updateCentralFulfillment(item, "FULFILLED")}>履约完成</button>
                  </li>
                ))}
              </ul>
            )}
            </>) : null}
            {showFeature("tenants") ? (<>
            <h2 id="tenants">店铺管理</h2>
            <p className="muted">只显示主站与真分站；商家店铺在商家管理中处理。</p>
            <ul className="list">
              {tenants.filter((tenant) => tenant.kind !== "MERCHANT").map((tenant) => (
                <li key={tenant.id}>
                  <div>
                    <strong>{tenant.name}</strong>
                    <small>{tenant.slug} · {tenant.kind === "MERCHANT" ? "商家店铺（商家入驻生成，不是分站）" : tenant.kind === "MAIN" ? "主站" : tenant.mode === "INDEPENDENT" ? "独立分站" : tenant.mode === "RESELLER" ? "分销分站" : "品牌分站"}</small>
                    {tenant.status === "PENDING" ? <small>待开通：总部可在此审核开通或拒绝；开通前不能切换进入该店经营后台，店主仅可只读查看订阅与申请状态。</small> : null}
                    {tenant.status === "SUSPENDED" ? <small>已停用：不能切换进入该店经营后台；总部可在此重新开通或改回待审核。</small> : null}
                    {tenant.kind === "MERCHANT" ? <small>商家店铺请在商家管理中冻结/恢复，不在此按分站处理。</small> : platformPermissions.includes("platform.tenants.manage") ? (
                      <div className="inline-actions">
                        {tenant.status === "PENDING" ? <button onClick={() => void updateTenantStatus(tenant, "ACTIVE", "审核通过并开通")}>审核通过</button> : null}
                        {tenant.status === "PENDING" ? <button onClick={() => void updateTenantStatus(tenant, "SUSPENDED", "拒绝申请")}>拒绝申请</button> : null}
                        {tenant.status === "ACTIVE" && tenant.slug !== tenantSlug ? <button onClick={() => void updateTenantStatus(tenant, "SUSPENDED", "停用店铺")}>停用</button> : null}
                        {tenant.status === "SUSPENDED" ? <button onClick={() => void updateTenantStatus(tenant, "ACTIVE", "重新开通")}>重新开通</button> : null}
                        {tenant.status === "SUSPENDED" ? <button onClick={() => void updateTenantStatus(tenant, "PENDING", "改回待审核")}>改回待审核</button> : null}
                      </div>
                    ) : null}
                  </div>
                  <StatusBadge status={tenant.status} />
                </li>
              ))}
            </ul>
            </>) : null}
            {operationsCenter ? (
              <>
                {showFeature("procurement") ? (<>
                <h2 id="procurement">采购与供应商</h2>
                <form className="compact-form" onSubmit={(event) => void createBusinessRecord(event, "/v1/admin/operations-center/purchase-orders", ["supplierName", "productName", "quantity", "unitCostMinor", "note"], ["quantity", "unitCostMinor"])}>
                  <label>供应商<input name="supplierName" required /></label>
                  <label>采购商品<input name="productName" required /></label>
                  <label>数量<input name="quantity" type="number" min="1" required /></label>
                  <label>单价（分）<input name="unitCostMinor" type="number" min="0" required /></label>
                  <label>备注<input name="note" /></label>
                  <button className="button button-primary">创建采购单</button>
                </form>
                <ul className="list">{operationsCenter.purchaseOrders.map((item: any) => <li key={item.id}><div><strong>{item.productName}</strong><small>{item.supplierName} · {item.quantity} 件 · ¥{(item.totalMinor / 100).toFixed(2)} · 已入库 {item.receivedQuantity}</small><div className="inline-actions"><button onClick={() => void updateOperationsRecord(`/v1/admin/operations-center/purchase-orders/${item.id}`, { status: "APPROVED" })}>审核通过</button><button onClick={() => void updateOperationsRecord(`/v1/admin/operations-center/purchase-orders/${item.id}`, { status: "RECEIVED", receivedQuantity: item.quantity })}>确认入库</button><button onClick={() => void updateOperationsRecord(`/v1/admin/operations-center/purchase-orders/${item.id}`, { status: "RETURNED" })}>退货</button></div></div><span className="status">{item.status}</span></li>)}</ul>
                <form className="compact-form" onSubmit={(event) => void createBusinessRecord(event, "/v1/admin/operations-center/supplier-payments", ["supplierName", "amountMinor", "reference", "note"], ["amountMinor"])}>
                  <h3>供应商付款</h3>
                  <label>供应商<input name="supplierName" required /></label>
                  <label>金额（元）<input name="amountMinor" type="number" min="0.01" step="0.01" required /></label>
                  <label>付款编号<input name="reference" /></label>
                  <button className="button button-primary">记录付款</button>
                </form>
                <form className="compact-form" onSubmit={(event) => void createBusinessRecord(event, "/v1/admin/operations-center/supplier-reviews", ["supplierName", "score", "content"], ["score"])}>
                  <h3>供应商评价</h3>
                  <label>供应商<input name="supplierName" required /></label>
                  <label>评分<input name="score" type="number" min="1" max="5" defaultValue="5" /></label>
                  <label>评价<input name="content" /></label>
                  <button className="button button-primary">保存评价</button>
                </form>
                </>) : null}
                {showFeature("fund-accounts", "finance-ledger") ? (<>
                <h2 id="fund-accounts">资金账户与自动分账核算</h2>
                <form className="compact-form" onSubmit={(event) => void createBusinessRecord(event, "/v1/admin/operations-center/fund-accounts", ["ownerType", "ownerName", "balanceMinor", "frozenMinor"], ["balanceMinor", "frozenMinor"])}>
                  <label>账户类型<select name="ownerType"><option value="PLATFORM">平台</option><option value="BRANCH">分站</option><option value="MERCHANT">商家（平台内）</option><option value="SUPPLIER">供应商</option></select></label>
                  <label>账户名称<input name="ownerName" required /></label>
                  <label>余额（元）<input name="balanceMinor" type="number" step="0.01" defaultValue="0" /></label>
                  <label>冻结（元）<input name="frozenMinor" type="number" min="0" step="0.01" defaultValue="0" /></label>
                  <button className="button button-primary">保存资金账户</button>
                </form>
                <ul className="list">{operationsCenter.fundAccounts.map((item: any) => <li key={item.id}><div><strong>{item.ownerName}</strong><small>{item.ownerType} · 冻结 ¥{(item.frozenMinor / 100).toFixed(2)}</small></div><span className="status">¥{(item.balanceMinor / 100).toFixed(2)}</span></li>)}</ul>
                <form className="compact-form" onSubmit={(event) => void createBusinessRecord(event, "/v1/admin/operations-center/fund-splits", ["orderNo", "totalMinor", "platformRateBps", "branchRateBps", "costMinor"], ["totalMinor", "platformRateBps", "branchRateBps", "costMinor"])}>
                  <h3>订单分账核算</h3>
                  <label>订单号<input name="orderNo" required /></label>
                  <label>订单金额（元）<input name="totalMinor" type="number" min="0.01" step="0.01" required /></label>
                  <label>平台比例基点<input name="platformRateBps" type="number" defaultValue="1000" /></label>
                  <label>分站比例基点<input name="branchRateBps" type="number" defaultValue="2000" /></label>
                  <label>成本（元）<input name="costMinor" type="number" min="0" step="0.01" defaultValue="0" /></label>
                  <button className="button button-primary">计算分账</button>
                </form>
                <ul className="list">{operationsCenter.fundSplits.map((item: any) => <li key={item.id}><div><strong>{item.orderNo}</strong><small>平台 ¥{(item.platformMinor / 100).toFixed(2)} · 分站 ¥{(item.branchMinor / 100).toFixed(2)} · 商家 ¥{(item.merchantMinor / 100).toFixed(2)} · 成本 ¥{(item.costMinor / 100).toFixed(2)}</small></div><span className="status">¥{(item.totalMinor / 100).toFixed(2)}</span></li>)}</ul>
                </>) : null}
                {showFeature("crm") ? (<>
                <h2 id="crm">客户关系管理</h2>
                <div className="stats-grid">
                  <div><small>客户总数</small><strong>{operationsCenter.summary.customerCount}</strong></div>
                  <div><small>复购客户</small><strong>{operationsCenter.summary.repeatCustomerCount}</strong></div>
                  <div><small>复购率</small><strong>{operationsCenter.summary.customerCount ? ((operationsCenter.summary.repeatCustomerCount / operationsCenter.summary.customerCount) * 100).toFixed(1) : "0.0"}%</strong></div>
                  <div><small>跟进记录</small><strong>{operationsCenter.customerFollowUps.length}</strong></div>
                </div>
                <label>搜索客户或跟进<input value={pageQuery} onChange={(e) => setPageQuery(e.target.value)} placeholder="邮箱、标签、等级、记录" /></label>
                <h3>客户消费排行</h3>
                {operationsCenter.topCustomers.filter((item: any) => !pageQuery || item.email.includes(pageQuery)).length === 0 ? <p className="muted">暂无符合条件的客户。</p> : <ul className="list">{operationsCenter.topCustomers.filter((item: any) => !pageQuery || item.email.includes(pageQuery)).map((item: any) => <li key={item.email}><div><strong>{item.email}</strong><small>订单 {item.orders} · 消费 ¥{(item.amountMinor / 100).toFixed(2)} · 客单价 ¥{(item.amountMinor / Math.max(item.orders, 1) / 100).toFixed(2)}</small><div className="inline-actions"><Link href="/platform/messages">发站内消息</Link><Link href="/orders/order-list">查看订单</Link></div></div><span className="status">{item.orders > 1 ? "复购" : "新客"}</span></li>)}</ul>}
                <h3>新增跟进</h3>
                <form className="compact-form" onSubmit={(event) => void createBusinessRecord(event, "/v1/admin/operations-center/customer-follow-ups", ["customerEmail", "tag", "level", "source", "note"])}>
                  <label>客户邮箱<input name="customerEmail" type="email" required /></label>
                  <label>标签<input name="tag" placeholder="如 高意向、待回访" /></label>
                  <label>等级<select name="level" defaultValue=""><option value="">未定级</option><option>普通</option><option>重要</option><option>VIP</option></select></label>
                  <label>来源<select name="source" defaultValue=""><option value="">未填写</option><option>商城订单</option><option>客服工单</option><option>活动</option><option>转介绍</option><option>其他</option></select></label>
                  <label>跟进记录<textarea name="note" required rows={3} /></label>
                  <button className="button button-primary">保存跟进</button>
                </form>
                <h3>跟进记录</h3>
                {operationsCenter.customerFollowUps.filter((item: any) => !pageQuery || `${item.customerEmail} ${item.tag ?? ""} ${item.level ?? ""} ${item.note}`.includes(pageQuery)).length === 0 ? <p className="muted">暂无符合条件的跟进记录。</p> : <ul className="list">{operationsCenter.customerFollowUps.filter((item: any) => !pageQuery || `${item.customerEmail} ${item.tag ?? ""} ${item.level ?? ""} ${item.note}`.includes(pageQuery)).map((item: any) => <li key={item.id}><div><strong>{item.customerEmail}</strong><small>{[item.tag, item.level, item.source].filter(Boolean).join(" · ") || "未分类"} · {formatDateTime(item.createdAt, locale, timezone)}</small><small>{item.note}</small></div><span className="status">已记录</span></li>)}</ul>}
                </>) : null}
              </>
            ) : null}
            {nextCenter ? (
              <>
                {showFeature("brands") ? (<>
                <h2 id="brands">品牌管理</h2>
                <div className="stats-grid"><div><small>品牌总数</small><strong>{nextCenter.brands.length}</strong></div></div>
                <form className="compact-form" onSubmit={(event) => { void createBusinessRecord(event, "/v1/admin/next-center/brands", ["name", "description"]); }}>
                  <h3>新增品牌</h3>
                  <label>品牌名称<input name="name" required /></label>
                  <label>品牌说明<textarea name="description" rows={3} /></label>
                  <button className="button button-primary">保存品牌</button>
                </form>
                {nextCenter.brands.length === 0 ? <p className="muted">暂无品牌，新增后会显示在这里。</p> : <ul className="list">{nextCenter.brands.map((item: any) => <li key={item.id}><div><strong>{item.name}</strong><small>{item.description ?? "暂无说明"} · {formatDateTime(item.createdAt, locale, timezone)}</small></div><span className="status">品牌</span></li>)}</ul>}
                </>) : null}
                {showFeature("marquee") ? (<>
                <h2 id="marquee">跑马灯提示</h2>
                <p className="muted">店铺顶部滚动提示，只显示在本店（总部只在主站、分站只在分站，商家在商家后台「设置 → 跑马灯提示」单独设置，互不串站）。新增一条并上线后，前台顶部立即滚动显示。</p>
                {!businessCenter ? <p className="empty-note">正在加载跑马灯数据。</p> : (<>
                <form key={editingAd?.id ?? "new-marquee"} className="compact-form" onSubmit={(event) => void saveAdvertisement(event)}>
                  <h3>{editingAd && editingAd.placement === "跑马灯" ? `编辑跑马灯：${editingAd.title}` : "新增跑马灯提示"}</h3>
                  <input type="hidden" name="placement" value="跑马灯" />
                  <label>提示文字<input name="title" required defaultValue={editingAd?.placement === "跑马灯" ? editingAd.title : ""} placeholder="如：新店开业，全场包邮" /></label>
                  <label>排序（小在前）<input name="sortOrder" type="number" defaultValue={editingAd?.placement === "跑马灯" ? editingAd.sortOrder ?? 0 : 0} /></label>
                  <label>跳转链接（可选）<input name="linkUrl" type="url" defaultValue={editingAd?.placement === "跑马灯" ? editingAd.linkUrl ?? "" : ""} /></label>
                  <button className="button button-primary">{editingAd?.placement === "跑马灯" ? "保存修改" : "保存并上线"}</button>
                  {editingAd?.placement === "跑马灯" ? <button type="button" className="button" onClick={() => setEditingAd(null)}>取消编辑</button> : null}
                </form>
                {businessCenter.advertisements.filter((item: any) => item.placement === "跑马灯").length === 0 ? <p className="muted">暂无跑马灯提示，新增后会显示在这里并在前台顶部滚动。</p> : <ul className="list">{businessCenter.advertisements.filter((item: any) => item.placement === "跑马灯").map((item: any) => <li key={item.id}><div><strong>{item.title}</strong><small>排序 {item.sortOrder}</small><div className="inline-actions"><button onClick={() => setEditingAd(item)}>编辑</button><button onClick={() => void toggleBusinessRecord("advertisements", item.id, !item.active)}>{item.active ? "下线停用" : "上线启用"}</button><button onClick={() => void deleteAdvertisement(item)}>删除</button></div></div><span className="status">{item.active ? "滚动中" : "已下线"}</span></li>)}</ul>}
                </>)}
                </>) : null}
                {showFeature("content-ads") ? (<>
                <h2 id="content-ads">内容与广告</h2>
                {!businessCenter ? <p className="empty-note">正在加载内容与广告数据。</p> : (<>
                <div className="stats-grid">
                  <div><small>内容总数</small><strong>{businessCenter.contentPages.length}</strong></div>
                  <div><small>已发布</small><strong>{businessCenter.contentPages.filter((x: any) => x.status === "PUBLISHED").length}</strong></div>
                  <div><small>广告总数</small><strong>{businessCenter.advertisements.length}</strong></div>
                  <div><small>上线广告</small><strong>{businessCenter.advertisements.filter((x: any) => x.active).length}</strong></div>
                  <div><small>广告点击</small><strong>{businessCenter.advertisements.reduce((sum: number, x: any) => sum + (x.clicks ?? 0), 0)}</strong></div>
                </div>
                <label>搜索内容或广告<input value={pageQuery} onChange={(e) => setPageQuery(e.target.value)} placeholder="标题、分类、位置" /></label>
                <form key={editingContent?.id ?? "new-content"} className="compact-form" onSubmit={(event) => void saveContentPage(event)}>
                  <h3>{editingContent ? `编辑内容：${editingContent.title}` : "新增内容 / 公告"}</h3>
                  <label>标识 slug<input name="slug" required pattern="[a-z0-9][a-z0-9-]*" defaultValue={editingContent?.slug ?? ""} placeholder="如 shipping-policy" /></label>
                  <label>标题<input name="title" required defaultValue={editingContent?.title ?? ""} /></label>
                  <label>分类<input name="category" defaultValue={editingContent?.category ?? "公告"} /></label>
                  <label>状态<select name="status" defaultValue={editingContent?.status ?? "PUBLISHED"}><option value="PUBLISHED">发布上线</option><option value="DRAFT">草稿</option><option value="OFFLINE">下线</option></select></label>
                  <label>排序<input name="sortOrder" type="number" defaultValue={editingContent?.sortOrder ?? 0} /></label>
                  <label>正文<textarea name="content" required rows={6} defaultValue={editingContent?.content ?? ""} /></label>
                  <button className="button button-primary">{editingContent ? "保存修改" : "保存内容"}</button>
                  {editingContent ? <button type="button" className="button" onClick={() => setEditingContent(null)}>取消编辑</button> : null}
                </form>
                {businessCenter.contentPages.filter((item: any) => !pageQuery || `${item.title} ${item.category} ${item.slug}`.includes(pageQuery)).length === 0 ? <p className="muted">暂无符合条件的内容。</p> : <ul className="list">{businessCenter.contentPages.filter((item: any) => !pageQuery || `${item.title} ${item.category} ${item.slug}`.includes(pageQuery)).map((item: any) => <li key={item.id}><div><strong>{item.title}</strong><small>{item.category} · /{item.slug} · 排序 {item.sortOrder}</small><div className="inline-actions"><button onClick={() => setEditingContent(item)}>编辑</button>{item.status !== "PUBLISHED" ? <button onClick={() => void contentPageAction(item, "publish")}>发布上线</button> : <button onClick={() => void contentPageAction(item, "offline")}>下线</button>}<button onClick={() => void contentPageAction(item, "delete")}>删除</button></div></div><StatusBadge status={item.status} /></li>)}</ul>}
                <form key={editingAd?.id ?? "new-ad"} className="compact-form" onSubmit={(event) => void saveAdvertisement(event)}>
                  <h3>{editingAd ? `编辑广告：${editingAd.title}` : "新增广告"}</h3>
                  <label>标题<input name="title" required defaultValue={editingAd?.title ?? ""} /></label>
                  <label>位置<select name="placement" defaultValue={editingAd?.placement ?? "首页"}><option value="首页">首页图片区（精选推荐）</option><option value="客户中心">客户中心图片区</option><option value="跑马灯">跑马灯提示（店铺顶部滚动，只显示在本店）</option></select></label>
                  <label>排序（小在前）<input name="sortOrder" type="number" defaultValue={editingAd?.sortOrder ?? 0} /></label>
                  <label>开始时间（可选）<input name="startsAt" type="datetime-local" defaultValue={editingAd?.startsAt ? String(editingAd.startsAt).slice(0, 16) : ""} /></label>
                  <label>结束时间（可选）<input name="endsAt" type="datetime-local" defaultValue={editingAd?.endsAt ? String(editingAd.endsAt).slice(0, 16) : ""} /></label>
                  {brandImageField({
                    label: "广告图片",
                    previewUrl: adImagePreview,
                    onUploaded: (assetId, publicUrl) => { setAdImageAssetId(assetId); setAdImagePreview(publicUrl); },
                    onClear: () => { setAdImageAssetId(editingAd ? null : undefined); setAdImagePreview(null); },
                  })}
                  <label>跳转链接<input name="linkUrl" type="url" defaultValue={editingAd?.linkUrl ?? ""} /></label>
                  <button className="button button-primary">{editingAd ? "保存修改" : "保存广告"}</button>
                  {editingAd ? <button type="button" className="button" onClick={() => { setEditingAd(null); setAdImageAssetId(undefined); setAdImagePreview(null); }}>取消编辑</button> : null}
                </form>
                {me?.consoleType !== "branch" && registrationNotice ? (
                <form className="compact-form" key={JSON.stringify(registrationNotice)} onSubmit={(event) => void saveRegistrationNotice(event)}>
                  <h3>注册违规提示弹窗（总部配置）</h3>
                  <p className="muted">商家入驻、分站申请提交前弹窗提示，必须确认后才能继续。</p>
                  <label>启用弹窗<input name="enabled" type="checkbox" defaultChecked={registrationNotice.enabled} /></label>
                  <label>弹窗标题<input name="title" required maxLength={80} defaultValue={registrationNotice.title} /></label>
                  <label>弹窗内容<textarea name="body" required rows={4} maxLength={1000} defaultValue={registrationNotice.body} /></label>
                  <button className="button button-primary">保存注册提示</button>
                </form>) : null}
                <ul className="list">{businessCenter.advertisements.map((item: any) => <li key={item.id}><div><strong>{item.title}</strong><small>{item.placement} · 点击 {item.clicks}</small><div className="inline-actions"><button onClick={() => { setEditingAd(item); setAdImageAssetId(undefined); setAdImagePreview(item.imageUrl ?? null); }}>编辑</button><button onClick={() => void toggleBusinessRecord("advertisements", item.id, !item.active)}>{item.active ? "下线停用" : "上线启用"}</button><button onClick={() => void deleteAdvertisement(item)}>删除</button></div></div><span className="status">{item.active ? "已上线" : "已下线"}</span></li>)}</ul>
                
                </>)}
                </>) : null}
                {showFeature("finance-ledger") ? (<>
                <h2 id="finance-ledger">{tr("finance.ledger")}</h2>
                <p className="muted">收入 ¥{(businessCenter.financeSummary.incomeMinor / 100).toFixed(2)} · 支出 ¥{(businessCenter.financeSummary.expenseMinor / 100).toFixed(2)} · 净额 ¥{(businessCenter.financeSummary.netMinor / 100).toFixed(2)}</p>
                <form className="compact-form" onSubmit={(event) => void createBusinessRecord(event, "/v1/admin/business-center/finance-ledger", ["type", "category", "amountMinor", "reference", "note"], ["amountMinor"])}>
                  <label>{tr("common.type")}<select name="type"><option value="INCOME">收入</option><option value="EXPENSE">支出</option><option value="REFUND">退款</option><option value="COMMISSION">佣金</option><option value="SETTLEMENT">结算</option><option value="WITHDRAWAL">提现</option><option value="ADJUSTMENT">调整</option></select></label>
                  <label>{tr("common.category")}<input name="category" required /></label>
                  <label>金额（元）<input name="amountMinor" type="number" min="0.01" step="0.01" required /></label>
                  <label>关联编号<input name="reference" /></label>
                  <label>备注<input name="note" /></label>
                  <button className="button button-primary">{tr("finance.recordEntry")}</button>
                </form>
                <ul className="list">{businessCenter.financeLedger.map((item: any) => <li key={item.id}><div><strong>{item.category}</strong><small>{item.type} · {item.reference ?? ""} · {item.note ?? ""}</small></div><span className="status">¥{(item.amountMinor / 100).toFixed(2)}</span></li>)}</ul>
                </>) : null}
                {showFeature("warehouses", "warehouse-stock") ? (<>
                <h2 id="warehouses">仓库管理</h2>
                <form className="compact-form" onSubmit={(event) => void createBusinessRecord(event, "/v1/admin/business-center/warehouses", ["name", "address", "manager"])}>
                  <label>仓库名称<input name="name" required /></label>
                  <label>地址<input name="address" /></label>
                  <label>负责人<input name="manager" /></label>
                  <button className="button button-primary">新增仓库</button>
                </form>
                <ul className="list">{businessCenter.warehouses.map((item: any) => <li key={item.id}><div><strong>{item.name}</strong><small>{item.address ?? ""} · {item.manager ?? ""}</small><div className="inline-actions"><button onClick={() => void toggleBusinessRecord("warehouses", item.id, !item.active)}>{item.active ? "停用" : "启用"}</button></div></div><span className="status">{item.active ? "启用" : "停用"}</span></li>)}</ul>
                </>) : null}
                {showFeature("open-platform") ? (<>
                <h2 id="open-platform">开放平台</h2>
                <form className="compact-form" onSubmit={(event) => void createBusinessRecord(event, "/v1/admin/business-center/api-keys", ["name", "scopes"])}>
                  <h3>创建 API Key</h3>
                  <label>{tr("common.name")}<input name="name" required /></label>
                  <label>权限<input name="scopes" defaultValue="products.read,orders.read" /></label>
                  <button className="button button-primary">创建密钥</button>
                </form>
                <ul className="list">{businessCenter.apiKeys.map((item: any) => <li key={item.id}><div><strong>{item.name}</strong><small>{item.keyPrefix}… · {item.scopes}</small><div className="inline-actions"><button onClick={() => void toggleBusinessRecord("api-keys", item.id, !item.active)}>{item.active ? "撤销" : "启用"}</button></div></div><span className="status">{item.active ? "启用" : "停用"}</span></li>)}</ul>
                <form className="compact-form" onSubmit={(event) => void createBusinessRecord(event, "/v1/admin/business-center/webhooks", ["name", "url", "events", "secret"])}>
                  <h3>新增 Webhook</h3>
                  <label>{tr("common.name")}<input name="name" required /></label>
                  <label>接收地址<input name="url" type="url" required /></label>
                  <label>事件<input name="events" defaultValue="order.created,payment.succeeded" /></label>
                  <label>签名密钥（留空自动生成，至少 16 位）<input name="secret" type="password" /></label>
                  <button className="button button-primary">保存 Webhook</button>
                </form>
                <ul className="list">{businessCenter.webhookEndpoints.map((item: any) => <li key={item.id}><div><strong>{item.name}</strong><small>{item.url} · {item.events}</small><div className="inline-actions"><button onClick={() => void toggleBusinessRecord("webhooks", item.id, !item.active)}>{item.active ? "停用" : "启用"}</button></div></div><span className="status">{item.active ? "启用" : "停用"}</span></li>)}</ul>
                </>) : null}
                {showFeature("plugin-market") ? (<>
                <h2 id="plugin-market">插件市场</h2>
                <p className="muted">插件可安装、下载插件包；也可安装自己写的插件（声明式 manifest：名称、版本、权限、事件、Webhook，服务端校验保存，不执行任意代码）。已安装插件点「在本页配置」会直接弹出配置表单填写保存；下载的插件包填好配置后可在此上传安装，密钥保留不覆盖；收款方式与扫码监听设备另在支付网关页维护。</p>
                <form className="compact-form" onSubmit={(e) => void installCustomPlugin(e)}>
                  <h3>安装插件包 / 自写插件</h3>
                  <label>插件包文件<input name="manifestFile" type="file" accept=".json,application/json" /></label>
                  <label>或粘贴 manifest JSON<textarea name="manifest" rows={6} placeholder={'{"code":"my-plugin","name":"我的插件","version":"1.0.0","description":"说明","permissions":["orders.read"],"events":["order.paid"],"webhookUrl":"https://example.com/hook"}'} /></label>
                  <label>插件密钥（可选，加密保存）<input name="secret" type="password" autoComplete="new-password" /></label>
                  <button className="button button-primary" type="submit">上传安装插件</button>
                </form>
                <div className="inline-actions">
                  <span className="status">目录 {nextCenter.pluginItems.length}</span>
                  <span className="status">已安装 {nextCenter.pluginInstallations.filter((i: any) => i.active).length}</span>
                  <button type="button" className="button button-secondary" onClick={() => {
                    const firstInstalled = nextCenter.pluginInstallations[0];
                    if (firstInstalled) openPluginConfig(firstInstalled.pluginCode);
                    else document.getElementById("plugins")?.scrollIntoView({ behavior: "smooth", block: "start" });
                  }}>在本页配置已安装插件</button>
                  <Link className="button button-secondary" href="/orders/qr-payments">去支付网关配置</Link>
                </div>
                <form className="compact-form" onSubmit={(e) => e.preventDefault()}>
                  <label>搜索插件<input value={pluginQuery} onChange={(e) => setPluginQuery(e.target.value)} placeholder="名称、分类、说明" /></label>
                </form>
                <ul className="list">
                  {nextCenter.pluginItems.filter((item: any) => !pluginQuery || `${item.name} ${item.category} ${item.description} ${item.code}`.includes(pluginQuery)).map((item: any) => {
                    const installed = nextCenter.pluginInstallations.find((i: any) => i.pluginCode === item.code);
                    return (
                      <li key={item.id}>
                        <div>
                          <strong>{item.name}</strong>
                          <small>{item.category} · v{item.version} · {item.code} · {item.description}{installed ? ` · 权限：${installed.permissions || "默认"}` : ""}</small>
                          {installed ? (
                            <div className="inline-actions">
                              <button type="button" onClick={() => void updateOperationsRecord(`/v1/admin/next-center/plugin-installations/${installed.id}`, { active: !installed.active })}>{installed.active ? "停用插件" : "启用插件"}</button>
                              <button type="button" onClick={() => void downloadPlugin(pluginConfigCode(item.code))}>下载插件包</button>
                              <button type="button" className="button button-secondary" onClick={() => openPluginConfig(item.code)}>在本页配置</button>
                            </div>
                          ) : (
                            <form className="compact-form" onSubmit={(e) => void installMarketPlugin(e, item.code)}>
                              <label>授权权限（可选）<input name="permissions" placeholder="如 orders.read,notifications.send" /></label>
                              <button className="button button-primary" type="submit">安装插件</button>
                              <button type="button" onClick={() => void downloadPlugin(pluginConfigCode(item.code))}>下载插件包</button>
                            </form>
                          )}
                        </div>
                        <span className="status">{installed ? (installed.active ? "已安装启用" : "已安装停用") : "未安装"}</span>
                      </li>
                    );
                  })}
                </ul>
                </>) : null}
                {showFeature("developer", "open-platform") ? (<>
                <h2 id="developer">开发者与开放平台</h2>
                <p className="muted">开放接口需 API Key（请求头 x-api-key）与对应权限：GET /v1/open/products（products.read）、GET /v1/open/orders（orders.read）、GET /v1/open/inventory（inventory.read）。密钥与 Webhook 在开放平台页管理。</p>
                <div className="inline-actions">
                  <span className="status">开发者应用 {nextCenter.developerApps.length}</span>
                  <span className="status">待审核 {nextCenter.developerApps.filter((a: any) => a.status === "PENDING").length}</span>
                  <span className="status">API 调用 {nextCenter.apiUsageLogs.length}</span>
                  <span className="status">Webhook 投递 {nextCenter.webhookDeliveries.length}</span>
                  <Link className="button button-secondary" href="/platform/open-platform">API Key 与 Webhook</Link>
                </div>
                <form className="compact-form" onSubmit={(e) => void createBusinessRecord(e, "/v1/admin/next-center/developer-apps", ["ownerEmail", "name", "description", "status"])}>
                  <h3>登记开发者应用</h3>
                  <label>开发者邮箱<input name="ownerEmail" type="email" required /></label>
                  <label>应用名称<input name="name" required /></label>
                  <label>应用说明<input name="description" /></label>
                  <label>状态<select name="status" defaultValue="PENDING"><option value="PENDING">待审核</option><option value="APPROVED">已批准</option><option value="REJECTED">已拒绝</option><option value="DISABLED">已禁用</option></select></label>
                  <button className="button button-primary" type="submit">保存应用</button>
                </form>
                {nextCenter.developerApps.length === 0 ? <p className="muted">暂无开发者应用。</p> : (
                  <ul className="list">{nextCenter.developerApps.map((appItem: any) => (
                    <li key={appItem.id}>
                      <div><strong>{appItem.name}</strong><small>{appItem.ownerEmail} · {appItem.description ?? ""}</small>
                        <div className="inline-actions">
                          <button type="button" onClick={() => void updateOperationsRecord(`/v1/admin/next-center/developer-apps/${appItem.id}`, { status: "APPROVED" })}>批准</button>
                          <button type="button" onClick={() => void updateOperationsRecord(`/v1/admin/next-center/developer-apps/${appItem.id}`, { status: "REJECTED" })}>拒绝</button>
                          <button type="button" onClick={() => void updateOperationsRecord(`/v1/admin/next-center/developer-apps/${appItem.id}`, { status: "DISABLED" })}>禁用</button>
                          <button type="button" onClick={() => void updateOperationsRecord(`/v1/admin/next-center/developer-apps/${appItem.id}`, { status: "PENDING" })}>改回待审核</button>
                        </div>
                      </div>
                      <StatusBadge status={appItem.status} />
                    </li>
                  ))}</ul>
                )}
                <h3>最近 API 调用</h3>
                {nextCenter.apiUsageLogs.length === 0 ? <p className="muted">暂无 API 调用记录。</p> : (
                  <ul className="list">{nextCenter.apiUsageLogs.slice(0, 30).map((log: any) => <li key={log.id}><div><strong>{log.method} {log.path}</strong><small>{formatDateTime(log.createdAt, locale, timezone)}</small></div><span className="status">{log.statusCode}</span></li>)}</ul>
                )}
                <h3>Webhook 投递记录</h3>
                {nextCenter.webhookDeliveries.length === 0 ? <p className="muted">暂无 Webhook 投递记录。</p> : (
                  <ul className="list">{nextCenter.webhookDeliveries.slice(0, 30).map((d: any) => (
                    <li key={d.id}><div><strong>{d.event}</strong><small>尝试 {d.attempts} 次{d.lastError ? ` · ${d.lastError}` : ""} · {formatDateTime(d.createdAt, locale, timezone)}</small>
                      <div className="inline-actions"><button type="button" onClick={() => void api(`/v1/admin/next-center/webhook-deliveries/${d.id}/retry`, { method: "POST", body: "{}" }).then(() => load()).catch((e) => setError(e instanceof Error ? e.message : "重试失败"))}>重新投递</button></div>
                    </div><StatusBadge status={d.status} /></li>
                  ))}</ul>
                )}
                </>) : null}
                {showFeature("messages") ? (<>
                <h2 id="messages">站内消息</h2>
                <div className="stats-grid">
                  <div><small>消息总数</small><strong>{businessCenter.messages.length}</strong></div>
                  <div><small>未读</small><strong>{businessCenter.messages.filter((x: any) => !x.readAt).length}</strong></div>
                  <div><small>已读</small><strong>{businessCenter.messages.filter((x: any) => x.readAt).length}</strong></div>
                  <div><small>接收客户</small><strong>{new Set(businessCenter.messages.map((x: any) => x.email)).size}</strong></div>
                </div>
                <label>搜索消息<input value={pageQuery} onChange={(e) => setPageQuery(e.target.value)} placeholder="邮箱、标题、分类、内容" /></label>
                <form className="compact-form" onSubmit={(event) => void createBusinessRecord(event, "/v1/admin/business-center/messages", ["email", "category", "title", "content"])}>
                  <label>客户邮箱<input name="email" type="email" required /></label>
                  <label>{tr("common.category")}<select name="category" defaultValue="系统通知"><option>系统通知</option><option>订单通知</option><option>活动通知</option><option>售后通知</option><option>账户通知</option></select></label>
                  <label>标题<input name="title" required /></label>
                  <label>内容<textarea name="content" required rows={3} /></label>
                  <button className="button button-primary">发送站内消息</button>
                </form>
                {businessCenter.messages.filter((item: any) => !pageQuery || `${item.email} ${item.title} ${item.category} ${item.content}`.includes(pageQuery)).length === 0 ? <p className="muted">暂无符合条件的站内消息。</p> : <ul className="list">{businessCenter.messages.filter((item: any) => !pageQuery || `${item.email} ${item.title} ${item.category} ${item.content}`.includes(pageQuery)).slice(0, 50).map((item: any) => <li key={item.id}><div><strong>{item.title}</strong><small>{item.email} · {item.category} · {formatDateTime(item.createdAt, locale, timezone)}</small><small>{item.content}</small></div><span className="status">{item.readAt ? "已读" : "未读"}</span></li>)}</ul>}
                </>) : null}
              </>
            ) : null}
            {showFeature("tenants") ? (<>
            {platformPermissions.includes("platform.tenants.manage") ? (
              <form className="compact-form" onSubmit={createTenant}>
                <h3>新建分站（独立租户）</h3>
                <label>Slug<input name="slug" required pattern="[a-z0-9][a-z0-9-]{1,62}" /></label>
                <label>{tr("common.name")}<input name="name" required /></label>
                <label>模式
                  <select name="mode" defaultValue="INDEPENDENT">
                    <option value="INDEPENDENT">独立分站</option>
                    <option value="RESELLER">分销分站</option>
                    <option value="WHITE_LABEL">品牌分站</option>
                  </select>
                </label>
                <label>域名（可选）<input name="hostname" placeholder="store.example.com" /></label>
                <button className="button button-primary" type="submit">创建分站</button>
              </form>
            ) : null}
            </>) : null}
          </section>
        ) : null}
      </div>
      </div>
      {/* 码支付核验弹窗：订单列表/支付管理/订单详情共用，复用 review 接口与截图预览。
          处理权限由后端 allowedActions（finance.manage）控制，无权限只读。 */}
      {qrReviewPayment ? (() => {
        const summary = ownershipSummary(qrReviewOrder, qrReviewPayment);
        const currency = qrReviewPayment.currency || qrReviewOrder?.currency || "CNY";
        const hasMissingFields = summary.goodsMinor === null
          || summary.shippingMinor === null
          || summary.merchants.length === 0;
        return (
          <AdminDialog
            title="码支付核验"
            description={`订单 ${qrReviewPayment.order.orderNo} · ${qrPendingLabel(qrReviewPayment.qrState)}`}
            onClose={() => { if (!qrReviewBusy) setQrReviewPaymentId(null); }}
          >
            <dl className="finance-rows">
              <div><dt>订单状态</dt><dd>{statusLabel(qrReviewOrder?.status ?? qrReviewPayment.order.status, locale)}</dd></div>
              <div><dt>支付金额</dt><dd>{formatMoney(qrReviewPayment.amountMinor, currency, locale)}</dd></div>
              <div><dt>订单总额</dt><dd>{moneyText(qrReviewOrder?.totalMinor ?? qrReviewPayment.order.totalMinor ?? null, currency)}</dd></div>
              <div><dt>收款账户</dt><dd>{receivingAccountLabel(qrReviewPayment)}</dd></div>
              <div><dt>商品金额</dt><dd>{moneyText(summary.goodsMinor, currency)}</dd></div>
              <div><dt>运费</dt><dd>{moneyText(summary.shippingMinor, currency)}</dd></div>
              {summary.discountMinor !== null && summary.discountMinor > 0 ? (
                <div><dt>优惠</dt><dd>-{formatMoney(summary.discountMinor, currency, locale)}</dd></div>
              ) : null}
              {summary.taxMinor !== null && summary.taxMinor > 0 ? (
                <div><dt>税费</dt><dd>{formatMoney(summary.taxMinor, currency, locale)}</dd></div>
              ) : null}
              <div>
                <dt>商家归属</dt>
                <dd>{summary.merchants.length ? summary.merchants.map((merchant) => merchant.name).join("、") : "—（接口未返回）"}</dd>
              </div>
              {summary.merchants.map((merchant) => (
                <div key={merchant.name}>
                  <dt>{merchant.name} 佣金/预计结算</dt>
                  <dd>
                    {merchant.rateBps === null
                      ? "佣金率 —（接口未返回）"
                      : `佣金率 ${(merchant.rateBps / 100).toFixed(2).replace(/\.?0+$/, "")}%`}
                    {merchant.commissionMinor !== null && merchant.settlementMinor !== null
                      ? ` · 预计佣金 ${formatMoney(merchant.commissionMinor, currency, locale)} · 预计结算 ${formatMoney(merchant.settlementMinor, currency, locale)}（商品金额扣佣金）`
                      : " · 预计结算 —（接口未返回商家商品金额）"}
                  </dd>
                </div>
              ))}
              <div><dt>自报流水/备注</dt><dd>{qrReviewPayment.qrReference?.trim() ? qrReviewPayment.qrReference : "未填写"}</dd></div>
              <div><dt>渠道流水</dt><dd>{qrReviewPayment.providerTradeId ?? "无"}</dd></div>
              {qrReviewPayment.qrSubmittedAt ? (
                <div><dt>凭证提交时间</dt><dd>{formatDateTime(qrReviewPayment.qrSubmittedAt, locale, timezone)}</dd></div>
              ) : null}
              <div>
                <dt>付款截图</dt>
                <dd>{qrReviewPayment.hasProof || qrReviewPayment.qrProofAsset || qrReviewPayment.hasLegacyProofUrl ? "已上传" : "无截图"}</dd>
              </div>
            </dl>
            {summary.items.length ? (
              <ul className="list">
                {summary.items.map((item, index) => (
                  <li key={`${item.productName}-${index}`}>
                    <div>
                      <strong>{item.productName}{item.variantName ? ` · ${item.variantName}` : ""}</strong>
                      <small>
                        数量 {item.quantity}
                        {typeof item.unitPriceMinor === "number" ? ` · 单价 ${formatMoney(item.unitPriceMinor, currency, locale)}` : ""}
                        {typeof item.lineTotalMinor === "number" ? ` · 小计 ${formatMoney(item.lineTotalMinor, currency, locale)}` : " · 金额接口未返回"}
                        {(item.merchantName ?? item.merchant?.name) ? ` · 商家 ${item.merchantName ?? item.merchant?.name}` : ""}
                      </small>
                    </div>
                  </li>
                ))}
              </ul>
            ) : null}
            {hasMissingFields ? (
              <p className="muted">商品金额/运费拆分或商家佣金字段接口未返回，上方以「—」标注；确认到账前请按订单总额、付款截图与自报流水核对。</p>
            ) : null}
            {qrReviewPayment.hasProof || qrReviewPayment.qrProofAsset || qrReviewPayment.hasLegacyProofUrl ? (
              <div className="inline-actions">
                <button type="button" onClick={() => void viewQrProof(qrReviewPayment.id, qrReviewPayment.order.orderNo)}>查看付款截图</button>
              </div>
            ) : null}
            {qrReviewPayment.allowedActions.length === 0 ? (
              <p className="muted">{tr("payment.readonlyHint")}</p>
            ) : (
              <label>处理备注（可选）
                <textarea
                  value={qrReviewNote}
                  onChange={(event) => setQrReviewNote(event.target.value)}
                  maxLength={500}
                  rows={2}
                  placeholder="确认到账或驳回说明"
                />
              </label>
            )}
            <div className="dialog-actions">
              <button type="button" className="button button-secondary" disabled={qrReviewBusy} onClick={() => setQrReviewPaymentId(null)}>关闭</button>
              {qrReviewPayment.allowedActions.includes("MARK_REVIEW") ? (
                <button type="button" className="button button-secondary" disabled={qrReviewBusy} onClick={() => void reviewQrPayment(qrReviewPayment.id, "MARK_REVIEW", qrReviewNote)}>转人工复核</button>
              ) : null}
              {qrReviewPayment.allowedActions.includes("REJECT") ? (
                <button type="button" className="button button-danger" disabled={qrReviewBusy} onClick={() => void reviewQrPayment(qrReviewPayment.id, "REJECT", qrReviewNote)}>驳回凭证</button>
              ) : null}
              {qrReviewPayment.allowedActions.includes("APPROVE") ? (
                <button type="button" className="button button-primary" disabled={qrReviewBusy} onClick={() => void reviewQrPayment(qrReviewPayment.id, "APPROVE", qrReviewNote)}>确认到账</button>
              ) : null}
            </div>
          </AdminDialog>
        );
      })() : null}

      {/* 订单详情弹窗：订单项快照、金额拆分、收款归属与待核验入口。 */}
      {orderDetail ? (() => {
        const summary = ownershipSummary(orderDetail, orderDetailQr);
        const pendingVerify = orderDetailQr !== null && isQrPendingVerify(orderDetailQr.qrState);
        return (
          <AdminDialog
            title="订单详情"
            description={`订单 ${orderDetail.orderNo} · ${statusLabel(orderDetail.status, locale)}`}
            onClose={() => setOrderDetailId(null)}
          >
            {pendingVerify && orderDetailQr ? (
              <div className="pending-verify-banner" role="status">
                <strong>码支付凭证{qrPendingLabel(orderDetailQr.qrState)}</strong>
                <span>客户已提交付款凭证，确认到账后订单才进入履约。</span>
                {permissions.includes("finance.read") ? (
                  <button type="button" className="button-verify" onClick={() => openQrReview(orderDetailQr.id)}>核验</button>
                ) : null}
              </div>
            ) : null}
            <dl className="finance-rows">
              <div><dt>客户邮箱</dt><dd>{orderDetail.email}</dd></div>
              <div><dt>订单总额</dt><dd>{formatMoney(orderDetail.totalMinor, orderDetail.currency, locale)}</dd></div>
              <div><dt>商品金额</dt><dd>{moneyText(summary.goodsMinor, orderDetail.currency)}</dd></div>
              <div><dt>运费</dt><dd>{moneyText(summary.shippingMinor, orderDetail.currency)}</dd></div>
              {summary.discountMinor !== null && summary.discountMinor > 0 ? (
                <div><dt>优惠</dt><dd>-{formatMoney(summary.discountMinor, orderDetail.currency, locale)}</dd></div>
              ) : null}
              {summary.taxMinor !== null && summary.taxMinor > 0 ? (
                <div><dt>税费</dt><dd>{formatMoney(summary.taxMinor, orderDetail.currency, locale)}</dd></div>
              ) : null}
              {orderDetailQr ? (
                <div><dt>收款账户</dt><dd>{receivingAccountLabel(orderDetailQr)}</dd></div>
              ) : null}
              <div>
                <dt>商家归属</dt>
                <dd>{summary.merchants.length ? summary.merchants.map((merchant) => merchant.name).join("、") : "—（接口未返回）"}</dd>
              </div>
              {summary.merchants.map((merchant) => (
                <div key={merchant.name}>
                  <dt>{merchant.name} 佣金/预计结算</dt>
                  <dd>
                    {merchant.rateBps === null
                      ? "佣金率 —（接口未返回）"
                      : `佣金率 ${(merchant.rateBps / 100).toFixed(2).replace(/\.?0+$/, "")}%`}
                    {merchant.commissionMinor !== null && merchant.settlementMinor !== null
                      ? ` · 预计佣金 ${formatMoney(merchant.commissionMinor, orderDetail.currency, locale)} · 预计结算 ${formatMoney(merchant.settlementMinor, orderDetail.currency, locale)}（商品金额扣佣金）`
                      : " · 预计结算 —（接口未返回商家商品金额）"}
                  </dd>
                </div>
              ))}
              {orderDetail.createdAt ? (
                <div><dt>下单时间</dt><dd>{formatDateTime(orderDetail.createdAt, locale, timezone)}</dd></div>
              ) : null}
              {orderDetailQr ? (
                <div><dt>码支付状态</dt><dd>{qrPendingLabel(orderDetailQr.qrState)}</dd></div>
              ) : null}
            </dl>
            {summary.items.length ? (
              <ul className="list">
                {summary.items.map((item, index) => (
                  <li key={`${item.productName}-${index}`}>
                    <div>
                      <strong>{item.productName}{item.variantName ? ` · ${item.variantName}` : ""}</strong>
                      <small>
                        数量 {item.quantity}
                        {typeof item.unitPriceMinor === "number" ? ` · 单价 ${formatMoney(item.unitPriceMinor, orderDetail.currency, locale)}` : ""}
                        {typeof item.lineTotalMinor === "number" ? ` · 小计 ${formatMoney(item.lineTotalMinor, orderDetail.currency, locale)}` : " · 金额接口未返回"}
                        {(item.merchantName ?? item.merchant?.name) ? ` · 商家 ${item.merchantName ?? item.merchant?.name}` : ""}
                      </small>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">订单项接口未返回。</p>
            )}
            {orderDetail.payments.length ? (
              <ul className="list">
                {orderDetail.payments.map((payment) => (
                  <li key={payment.id}>
                    <div>
                      <strong>{payment.provider} · {formatMoney(payment.amountMinor, orderDetail.currency, locale)}</strong>
                      <small>
                        {statusLabel(payment.status, locale)}
                        {payment.qrState ? ` · 码支付 ${qrPendingLabel(payment.qrState)}` : ""}
                        {payment.refundedMinor > 0 ? ` · 已退款 ${formatMoney(payment.refundedMinor, orderDetail.currency, locale)}` : ""}
                      </small>
                    </div>
                    <StatusBadge status={payment.status} />
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="dialog-actions">
              <button type="button" className="button button-secondary" onClick={() => setOrderDetailId(null)}>关闭</button>
              {pendingVerify && orderDetailQr && permissions.includes("finance.read") ? (
                <button type="button" className="button button-primary" onClick={() => openQrReview(orderDetailQr.id)}>核验码支付凭证</button>
              ) : null}
            </div>
          </AdminDialog>
        );
      })() : null}

      {/* 付款截图预览：全局渲染，订单列表核验弹窗内也可打开。 */}
      {qrProofPreview ? (
        <AdminDialog title="付款截图" description={`订单 ${qrProofPreview.orderNo}`} onClose={() => setQrProofPreview(null)}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={qrProofPreview.url}
            alt={`订单 ${qrProofPreview.orderNo} 付款截图`}
            style={{ display: "block", width: "100%", maxHeight: "70dvh", objectFit: "contain", borderRadius: 8 }}
            onError={() => { setQrProofPreview(null); setError("付款截图加载失败，链接可能已失效；请让客户重新上传付款截图"); }}
          />
        </AdminDialog>
      ) : null}
    </main>
  );
}
