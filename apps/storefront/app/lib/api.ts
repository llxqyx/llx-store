const configuredApiUrl = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000").replace(/\/$/, "");
// 浏览器端默认同源相对路径：主站、分站（分站域名）与商家
// （商家域名）域名都经 Nginx 反代 /v1 到 API，同源请求既无
// CORS 问题，也能让后端按 Host 识别当前店铺。仅本地开发（页面在
// localhost）且配置指向其他地址时，才使用配置地址直连本地 API；
// 正式域名上即使构建期误填了其他地址也回落同源，避免请求串到
// 错误的店铺/环境。
export function apiBase(): string {
  if (typeof window === "undefined") return configuredApiUrl;
  const pageHost = window.location.hostname;
  const pageIsLocal = pageHost === "localhost" || pageHost === "127.0.0.1" || pageHost === "::1";
  if (!pageIsLocal) return "";
  try {
    const configured = new URL(configuredApiUrl, window.location.origin);
    if (configured.origin === window.location.origin) return "";
  } catch { return ""; }
  return configuredApiUrl;
}
export const apiUrl = configuredApiUrl;
export const tenantSlug = process.env.NEXT_PUBLIC_TENANT_SLUG ?? "demo";

export interface Category {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  productCount: number;
}

export interface ProductVariant {
  id: string;
  sku: string;
  name: string;
  options: Record<string, string> | null;
  priceMinor: number;
  displayPriceMinor?: number;
  compareAtPriceMinor: number | null;
  availableStock: number | null;
}

export interface Product {
  id: string;
  /** 商家归属：null 为店铺自营（主站商品），非空为入驻商家商品，只在商家店铺页展示。 */
  merchantId: string | null;
  merchant: { id: string; name: string } | null;
  sku: string;
  slug: string;
  name: string;
  description: string | null;
  kind: string;
  fulfillmentMode: string;
  priceMinor: number;
  displayPriceMinor?: number;
  displayCurrency?: string;
  compareAtPriceMinor: number | null;
  currency: string;
  availableStock: number | null;
  category: { id: string; slug: string; name: string } | null;
  images: Array<{ id: string; url: string; altText: string | null; isPrimary: boolean }>;
  variants: ProductVariant[];
}

export interface MerchantShop {
  id: string;
  name: string;
  businessScope: string | null;
  productCount: number;
  createdAt: string;
}

/** 商品详情链接：商家商品必须带商家上下文，主站自营商品不带。 */
export function productHref(product: Pick<Product, "slug" | "merchantId">): string {
  return product.merchantId
    ? `/product/${product.slug}?merchantId=${encodeURIComponent(product.merchantId)}`
    : `/product/${product.slug}`;
}

export interface CartItem {
  id: string;
  productId: string;
  variantId: string | null;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
  availableStock: number | null;
  product: {
    id: string;
    sku: string;
    slug: string;
    name: string;
    kind: string;
    fulfillmentMode: string;
    currency: string;
    category: { name: string } | null;
    image: { url: string; altText: string | null } | null;
  };
  variant: { id: string; sku: string; name: string } | null;
}

export interface Cart {
  id: string | null;
  currency: string;
  items: CartItem[];
  coupon: { code: string; name: string; type: string; value: number } | null;
  pricing: {
    subtotalMinor: number;
    discountMinor: number;
    shippingMinor: number;
    taxMinor: number;
    totalMinor: number;
    couponError: string | null;
  };
}

/** 接口错误：保留 HTTP 状态码，结算等关键请求据此判断能否安全重试。 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  /** 网关/服务暂时不可用（502/503/504）或网络中断时为 true。 */
  readonly retryable: boolean;

  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryable = status === 0 || status === 502 || status === 503 || status === 504;
  }
}

/** 把浏览器原生英文网络错误统一转成中文友好文案，页面不裸露 Failed to fetch。 */
export function friendlyErrorMessage(error: unknown, fallback = "操作失败，请稍后重试"): string {
  const message = error instanceof Error ? error.message : "";
  if (!message || /failed to fetch|networkerror|load failed|fetch failed/i.test(message)) {
    return "网络请求失败，服务可能正在更新或网络不稳定，请稍后点重试";
  }
  if (/aborterror|the operation was aborted/i.test(message)) return "请求超时，请稍后重试";
  return message;
}

export function isRetryableApiError(error: unknown): boolean {
  return error instanceof ApiError && error.retryable;
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  // 请求超时保护：接口无响应时页面不能无限停在加载状态。
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  let response: Response;
  try {
    response = await fetch(`${apiBase()}${path}`, {
      ...init,
      signal: init.signal ?? controller.signal,
      credentials: "include",
      headers: {
        // 无请求体（如 DELETE 删除商品）不带 JSON 头，
        // 避免空 JSON 体被服务端拒绝（400）。
        ...(init.body ? { "content-type": "application/json" } : {}),
        "x-tenant-slug": tenantSlug,
        "x-llx-csrf": "1",
        ...(init.headers ?? {}),
      },
    });
  } catch (fetchError) {
    if (fetchError instanceof DOMException && fetchError.name === "AbortError") {
      throw new ApiError("请求超时，服务可能仍在处理，请稍后重试", 0, "TIMEOUT");
    }
    throw new ApiError("网络请求失败，请检查网络后重试", 0, "NETWORK_ERROR");
  } finally {
    clearTimeout(timeout);
  }
  const data = (await response.json().catch(() => ({}))) as T & {
    error?: {
      code?: string;
      message?: string;
      details?: Array<{ path?: string; message?: string }>;
    };
  };
  if (!response.ok) {
    // 502 多为网关上游暂时不可用，响应体通常是网关 HTML 而非业务 JSON，
    // 不能把原始状态码直接丢给客户，也不能当成业务校验失败处理。
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      throw new ApiError(
        data.error?.message ?? `服务暂时不可用（${response.status}），请稍后重试`,
        response.status,
        data.error?.code ?? "UPSTREAM_UNAVAILABLE",
      );
    }
    const detail = data.error?.details?.find((item) => item.message)?.message;
    throw new ApiError(
      detail && data.error?.message === "请求参数不正确"
        ? `请求参数不正确：${detail}`
        : data.error?.message ?? `请求失败（${response.status}）`,
      response.status,
      data.error?.code ?? null,
    );
  }
  return data;
}

export function formatPrice(minor: number, currency = "CNY"): string {
  const amount = Number.isFinite(minor) ? minor / 100 : 0;
  try {
    return new Intl.NumberFormat("zh-CN", {
      style: "currency",
      currency: currency || "CNY",
    }).format(amount);
  } catch {
    // 币种代码异常时按人民币显示，不让金额格式问题导致整页异常。
    return new Intl.NumberFormat("zh-CN", {
      style: "currency",
      currency: "CNY",
    }).format(amount);
  }
}

export const kindLabels: Record<string, string> = {
  PHYSICAL: "实物商品",
  CARD_KEY: "激活码",
  DIGITAL_FILE: "数字文件",
  MEMBERSHIP: "会员订阅",
  SERVICE: "数字服务",
};

export const fulfillmentLabels: Record<string, string> = {
  AUTO: "自动交付",
  MANUAL: "人工交付",
  SUPPLIER_API: "供应商交付",
};
