import {
  createHash,
  createHmac,
  randomBytes,
  createPrivateKey,
  createPublicKey,
  timingSafeEqual,
} from "node:crypto";
import { AppError, badRequest } from "./errors.js";
import {
  AlipayApiError,
  AlipayClient,
  AlipayResponseError,
  type AlipayEnvironment,
  type AlipayFetch,
} from "./payment/alipay/client.js";
import { normalizePrivateKey, normalizePublicKey } from "./payment/alipay/sign.js";
import {
  isValidCertificate,
  resolveAlipayCertificates,
  type AlipayCertificateConfig,
} from "./payment/alipay/cert.js";
import { decryptSecret, type EncryptionKeyring } from "./secret.js";
import {
  LlxPayApiError,
  LlxPayClient,
  type LlxPayFetch,
} from "./payment/llx-pay/client.js";

/**
 * 支付适配器统一接口（第三阶段）。
 *
 * 渠道：MOCK（测试）、QR_CODE（码支付，人工核对到账）、EPAY（易支付）、
 * ALIPAY（支付宝）、WECHAT_PAY（微信支付）。五者共用同一接口：
 * 下单 createPayment、查单 queryPayment、回调验签/解析
 * verifyWebhook/parseCallback、退款 refund、查退款 queryRefund。
 *
 * 真实联调状态（禁止把模拟或未联调说成已真实收款）：
 * - 支付宝已接官方开放平台客户端（payment/alipay/client）：配置
 *   integrationMode="REAL" 且配置完整（appId、支付宝公钥、sellerId、
 *   encryptedSecret 中的应用私钥）才可启用；config.environment
 *   默认 sandbox（沙箱网关），production（正式网关）必须显式选择且
 *   只能在生产环境（NODE_ENV=production）启用。config.product 决定
 *   下单产品：page 电脑网站 / wap 手机网站 / precreate 当面付预下单。
 *   代码已按官方接口实现下单/查单/退款/查退款与异步通知验签，但
 *   尚无商户凭据做沙箱或正式联调（见 docs 支付宝沙箱测试报告），
 *   配置完整不等于联调通过。
 * - 微信支付 / 易支付真实协议仍未联调：真实模式一律返回
 *   501 REAL_INTEGRATION_BLOCKED，不虚构服务商协议字段；易支付的
 *   独立系统见 epay-service，与本适配器的 EPAY 模拟渠道互不影响。
 * - 三者均保留「模拟模式」：配置 integrationMode="SIMULATED" 且非生产
 *   环境时，用本系统内部的 HMAC-SHA256 模拟签名（与支付宝 RSA2、微信
 *   支付 API v3、易支付各服务商签名均无关）跑通下单/查询/回调/退款的
 *   状态机与幂等逻辑。模拟网关状态只存在于本进程内存，重启即失，
 *   不产生任何真实资金变动，生产环境强制禁用。
 * - 码支付为人工核对到账（MANUAL_CONFIRMATION），无自动回调，
 *   verifyWebhook 恒为 false，不伪装自动支付。
 */

export type PaymentProviderType = "MOCK" | "EPAY" | "QR_CODE" | "ALIPAY" | "WECHAT_PAY" | "LLX_PAY";
export type SimulatedChannel = "EPAY" | "ALIPAY" | "WECHAT_PAY";

export const PAYMENT_PROVIDER_TYPES: PaymentProviderType[] = [
  "MOCK",
  "EPAY",
  "QR_CODE",
  "ALIPAY",
  "WECHAT_PAY",
  "LLX_PAY",
];

/** LLX Pay 网关固定 code（每租户一个，对应一个 LLX Pay 商户）。 */
export const LLX_PAY_PROVIDER_CODE = "llx-pay";
export const LLX_PAY_DEFAULT_BASE_URL = "https://pay.llxqy.me";
export type LlxPayMode = "TEST" | "PROD";

export const SIMULATED_CHANNELS: SimulatedChannel[] = ["EPAY", "ALIPAY", "WECHAT_PAY"];

export type IntegrationMode = "SIMULATED" | "MANUAL" | "BLOCKED" | "REAL";

/** 支付宝下单产品：电脑网站 / 手机网站 / 当面付预下单。 */
export type AlipayProduct = "page" | "wap" | "precreate";
export const ALIPAY_PRODUCTS: AlipayProduct[] = ["page", "wap", "precreate"];
export type { AlipayEnvironment };

export interface PaymentIntegrationInfo {
  /** 当前适配器实际运行模式。 */
  mode: IntegrationMode;
  /**
   * 真实资金联调状态：BLOCKED 表示不可真实收款；CONFIGURED 表示
   * 支付宝官方模式配置完整可启用，但不代表已完成沙箱/正式联调。
   */
  realIntegration:
    | "BLOCKED"
    | "MANUAL_CONFIRMATION"
    | "NOT_APPLICABLE"
    | "CONFIGURED";
  simulated: boolean;
  blockedReason?: string;
  requiredForRealIntegration: string[];
  /** 支付宝官方模式：网关环境（默认 sandbox）与下单产品。 */
  environment?: AlipayEnvironment;
  product?: AlipayProduct;
  /** 支付宝官方模式配置是否完整（私钥以 hasSecret 是否提供为准）。 */
  configComplete?: boolean;
  /** 配置不完整时缺失/不合法的字段说明（不含任何密钥内容）。 */
  missingConfig?: string[];
  /** LLX Pay 模式：TEST 测试通道（模拟）/ PROD 正式；非 LLX Pay 为 null。 */
  llxPayMode?: LlxPayMode | null;
}

const REAL_INTEGRATION_REQUIREMENTS: Record<SimulatedChannel, string[]> = {
  ALIPAY: [
    "支付宝开放平台应用 appId 与签约产品（电脑网站/手机网站/当面付）确认",
    "应用私钥（填入密钥字段加密存储）、支付宝公钥（RSA2）与 sellerId",
    "后台选择 integrationMode=REAL、environment（默认沙箱）与 product",
    "公网 HTTPS 异步通知地址与沙箱下单/回调/退款到账联调记录",
  ],
  WECHAT_PAY: [
    "微信支付商户号、API v3 密钥、商户证书序列号与私钥、平台证书",
    "应用 APPID（公众号/小程序/App）与支付产品（JSAPI/Native/H5）确认",
    "官方接口文档版本：下单、查单、退款、查退款、回调解密与验签规则",
    "公网 HTTPS 回调地址与沙箱/小额真实下单、回调、退款到账联调记录",
  ],
  EPAY: [
    "具体易支付服务商名称与官方接口文档（不同服务商字段/签名/回调不统一）",
    "商户号、密钥、签名方式（MD5/RSA）与沙箱/测试凭据",
    "下单、查单、退款、异步通知的字段、状态码与验签规则",
    "公网 HTTPS 回调地址与沙箱下单/回调/退款到账联调记录",
  ],
};

const CHANNEL_LABEL: Record<PaymentProviderType, string> = {
  MOCK: "测试支付",
  EPAY: "易支付",
  QR_CODE: "码支付",
  ALIPAY: "支付宝",
  WECHAT_PAY: "微信支付",
  LLX_PAY: "LLX Pay",
};

export function isSimulatedChannel(type: string): type is SimulatedChannel {
  return (SIMULATED_CHANNELS as string[]).includes(type);
}

/** 网关配置 JSON 中与适配器相关的字段（其余字段原样保留在配置里）。 */
export interface ProviderAdapterConfig {
  integrationMode?: unknown;
  simulatedScenario?: unknown;
  qrCodeUrl?: unknown;
  /** 支付宝官方模式：sandbox（默认）/ production。 */
  environment?: unknown;
  /** 支付宝官方模式：page / wap / precreate。 */
  product?: unknown;
  appId?: unknown;
  /** 密钥模式：key 普通公钥（默认）/ cert 证书模式。 */
  signMode?: unknown;
  alipayPublicKey?: unknown;
  appCert?: unknown;
  alipayPublicCert?: unknown;
  alipayRootCert?: unknown;
  sellerId?: unknown;
  notifyUrl?: unknown;
  returnUrl?: unknown;
  /** LLX Pay：支付中心地址（默认 https://pay.llxqy.me）。 */
  apiBaseUrl?: unknown;
  /** LLX Pay：API 凭证 ID（secret 只存 encryptedSecret）。 */
  credentialId?: unknown;
  /** LLX Pay：商户 id（与 merchantId 列同步）。 */
  llxMerchantId?: unknown;
  /** LLX Pay：TEST 测试通道 / PROD 正式，缺省 TEST。 */
  mode?: unknown;
  [key: string]: unknown;
}

export function providerConfigRecord(config: unknown): ProviderAdapterConfig {
  return config && typeof config === "object" && !Array.isArray(config)
    ? (config as ProviderAdapterConfig)
    : {};
}

function configText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** RSA 密钥可解析且位数达标（支付宝 RSA2 为 2048 位）。 */
function rsaKeyUsable(key: string, kind: "private" | "public"): boolean {
  try {
    const parsed =
      kind === "private"
        ? createPrivateKey(normalizePrivateKey(key))
        : createPublicKey(normalizePublicKey(key));
    if (parsed.asymmetricKeyType !== "rsa") return false;
    const modulusLength = parsed.asymmetricKeyDetails?.modulusLength;
    return typeof modulusLength === "number" && modulusLength >= 2048;
  } catch {
    return false;
  }
}

/** 校验应用私钥（PEM 或无头尾 Base64，RSA 2048 位以上）。 */
export function isValidAlipayPrivateKey(key: string): boolean {
  return rsaKeyUsable(key, "private");
}

/** 校验支付宝公钥（PEM 或无头尾 Base64，RSA 2048 位以上）。 */
export function isValidAlipayPublicKey(key: string): boolean {
  return rsaKeyUsable(key, "public");
}

function absoluteHttpUrl(value: string | null): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

export interface AlipayProviderConfig {
  environment: AlipayEnvironment;
  product: AlipayProduct;
  appId: string | null;
  signMode: "key" | "cert";
  alipayPublicKey: string | null;
  certificates: AlipayCertificateConfig | null;
  sellerId: string | null;
  notifyUrl: string | null;
  returnUrl: string | null;
  quitUrl: string | null;
  subject: string | null;
  timeoutExpress: string | null;
  /** 缺失或不合法的必填字段说明（不含密钥内容）。 */
  missing: string[];
}

const ALIPAY_PRODUCT_ALIASES: Record<string, AlipayProduct> = {
  page: "page",
  wap: "wap",
  precreate: "precreate",
  fast_instant_trade_pay: "page",
  quick_wap_way: "wap",
  face_to_face_payment: "precreate",
};

/**
 * 解析支付宝官方模式配置。environment 缺省为 sandbox、product 缺省
 * 为 page；appId / alipayPublicKey / sellerId 必填且做格式校验，
 * sellerId 可由网关 merchantId 兜底（与异步通知核对口径一致）。
 * 应用私钥不在 config 中，只存 encryptedSecret，由调用方以
 * hasSecret / secret 参与完整性判断，绝不写入 config JSON。
 */
export function parseAlipayProviderConfig(
  config: unknown,
  merchantId?: string | null,
): AlipayProviderConfig {
  const cfg = providerConfigRecord(config);
  const missing: string[] = [];

  const rawEnvironment = configText(cfg.environment)?.toLowerCase();
  let environment: AlipayEnvironment = "sandbox";
  if (rawEnvironment === "production") {
    environment = "production";
  } else if (rawEnvironment && rawEnvironment !== "sandbox") {
    missing.push("environment 只能是 sandbox（沙箱）或 production（正式）");
  }

  const rawProduct = configText(cfg.product)?.toLowerCase();
  let product: AlipayProduct = "page";
  if (rawProduct) {
    const mapped = ALIPAY_PRODUCT_ALIASES[rawProduct];
    if (mapped) product = mapped;
    else missing.push("product 只能是 page（电脑网站）、wap（手机网站）或 precreate（当面付）");
  }

  const appId = configText(cfg.appId) ?? configText(cfg.app_id);
  if (!appId) missing.push("appId（开放平台应用 ID）");
  else if (!/^\d{8,32}$/.test(appId)) missing.push("appId 格式不合法（应为开放平台数字应用 ID）");

  const rawSignMode = configText(cfg.signMode)?.toLowerCase();
  let signMode: "key" | "cert" = "key";
  if (rawSignMode === "cert" || rawSignMode === "certificate") {
    signMode = "cert";
  } else if (rawSignMode && rawSignMode !== "key") {
    missing.push("signMode 只能是 key（普通公钥）或 cert（证书模式）");
  }

  let alipayPublicKey =
    configText(cfg.alipayPublicKey) ?? configText(cfg.alipay_public_key);
  let certificates: AlipayCertificateConfig | null = null;
  if (signMode === "cert") {
    const appCert = configText(cfg.appCert);
    const alipayPublicCert = configText(cfg.alipayPublicCert);
    const alipayRootCert = configText(cfg.alipayRootCert);
    if (!appCert) missing.push("appCert（应用公钥证书）");
    else if (!isValidCertificate(appCert)) missing.push("appCert 不是有效的 PEM 证书");
    if (!alipayPublicCert) missing.push("alipayPublicCert（支付宝公钥证书）");
    else if (!isValidCertificate(alipayPublicCert)) missing.push("alipayPublicCert 不是有效的 PEM 证书");
    if (!alipayRootCert) missing.push("alipayRootCert（支付宝根证书）");
    else if (!isValidCertificate(alipayRootCert)) missing.push("alipayRootCert 不是有效的 PEM 证书");
    if (appCert && alipayPublicCert && alipayRootCert) {
      try {
        const resolved = resolveAlipayCertificates({
          appCert,
          alipayPublicCert,
          alipayRootCert,
        });
        certificates = { appCert, alipayPublicCert, alipayRootCert };
        // 通知验签公钥由支付宝公钥证书提取，与客户端口径一致。
        alipayPublicKey = resolved.alipayPublicKey;
      } catch (error) {
        missing.push(
          error instanceof Error ? error.message : "支付宝证书解析失败",
        );
      }
    }
  } else if (!alipayPublicKey) {
    missing.push("alipayPublicKey（支付宝公钥）");
  } else if (!isValidAlipayPublicKey(alipayPublicKey)) {
    missing.push("alipayPublicKey 不是有效的 RSA 公钥（须填支付宝公钥，不是应用公钥）");
  }

  const sellerId =
    configText(cfg.sellerId) ?? configText(cfg.seller_id) ?? configText(merchantId);
  if (!sellerId) missing.push("sellerId（收款方 PID，2088 开头）");
  else if (!/^2088\d{12}$/.test(sellerId)) {
    missing.push("sellerId 格式不合法（应为 2088 开头的 16 位 PID）");
  }

  const notifyUrl = configText(cfg.notifyUrl);
  if (notifyUrl) {
    const parsed = absoluteHttpUrl(notifyUrl);
    if (!parsed) missing.push("notifyUrl 必须是 http/https 绝对地址");
    else if (environment === "production" && parsed.protocol !== "https:") {
      missing.push("正式环境 notifyUrl 必须使用 https");
    }
  }
  const returnUrl = configText(cfg.returnUrl);
  if (returnUrl && !absoluteHttpUrl(returnUrl)) {
    missing.push("returnUrl 必须是 http/https 绝对地址");
  }

  return {
    environment,
    product,
    appId,
    signMode,
    alipayPublicKey,
    certificates,
    sellerId,
    notifyUrl,
    returnUrl,
    quitUrl: configText(cfg.quitUrl),
    subject: configText(cfg.subject),
    timeoutExpress: configText(cfg.timeoutExpress),
    missing,
  };
}

/**
 * 支付宝官方模式完整性：config 字段齐全 + 应用私钥已配置
 * （secret 提供时进一步校验私钥可解析；仅 hasSecret 时以存在为准，
 * 适配器构造时再做私钥解析校验，下单前失败而不是下单后失败）。
 */
export function alipayConfigMissing(input: {
  config: unknown;
  merchantId?: string | null;
  hasSecret?: boolean;
  secret?: string | null;
}): { parsed: AlipayProviderConfig; missing: string[]; complete: boolean } {
  const parsed = parseAlipayProviderConfig(input.config, input.merchantId);
  const missing = [...parsed.missing];
  if (input.secret) {
    if (!isValidAlipayPrivateKey(input.secret)) {
      missing.push("应用私钥不是有效的 RSA 私钥（填入密钥字段，加密存储）");
    }
  } else if (!input.hasSecret) {
    missing.push("应用私钥（填入密钥字段，加密存储、不回显）");
  }
  return { parsed, missing, complete: missing.length === 0 };
}

export interface LlxPayProviderConfig {
  apiBaseUrl: string;
  credentialId: string | null;
  llxMerchantId: string | null;
  mode: LlxPayMode;
  /** 缺失或不合法的必填字段说明（不含密钥内容）。 */
  missing: string[];
}

/**
 * 解析 LLX Pay 网关配置。apiBaseUrl 缺省 https://pay.llxqy.me，
 * mode 缺省 TEST（自有收款码未启用时默认测试通道，不对客户真实收款）；
 * llxMerchantId 可由 merchantId 列兜底。API secret 不在 config 中，
 * 只存 encryptedSecret，由调用方以 hasSecret 参与完整性判断。
 */
export function parseLlxPayProviderConfig(
  config: unknown,
  merchantId?: string | null,
  defaultBaseUrl?: string | null,
): LlxPayProviderConfig {
  const cfg = providerConfigRecord(config);
  const missing: string[] = [];

  const rawMode = configText(cfg.mode)?.toUpperCase();
  let mode: LlxPayMode = "TEST";
  if (rawMode === "PROD") mode = "PROD";
  else if (rawMode && rawMode !== "TEST") {
    missing.push("mode 只能是 TEST（测试通道）或 PROD（正式）");
  }

  const rawBaseUrl =
    configText(cfg.apiBaseUrl) ?? configText(defaultBaseUrl) ?? LLX_PAY_DEFAULT_BASE_URL;
  const parsedBase = absoluteHttpUrl(rawBaseUrl);
  if (!parsedBase) missing.push("apiBaseUrl 必须是 http/https 绝对地址");
  else if (
    mode === "PROD" &&
    parsedBase.protocol !== "https:" &&
    parsedBase.hostname !== "localhost" &&
    parsedBase.hostname !== "127.0.0.1"
  ) {
    missing.push("正式模式 apiBaseUrl 必须使用 https");
  }
  const apiBaseUrl = (parsedBase ? parsedBase.toString() : rawBaseUrl).replace(/\/$/, "");

  const credentialId = configText(cfg.credentialId);
  if (!credentialId) missing.push("credentialId（LLX Pay API 凭证 ID）");
  const llxMerchantId = configText(cfg.llxMerchantId) ?? configText(merchantId);
  if (!llxMerchantId) missing.push("llxMerchantId（LLX Pay 商户 ID）");

  return { apiBaseUrl, credentialId, llxMerchantId, mode, missing };
}

export function llxPayConfigMissing(input: {
  config: unknown;
  merchantId?: string | null;
  hasSecret?: boolean;
  defaultBaseUrl?: string | null;
}): { parsed: LlxPayProviderConfig; missing: string[]; complete: boolean } {
  const parsed = parseLlxPayProviderConfig(input.config, input.merchantId, input.defaultBaseUrl);
  const missing = [...parsed.missing];
  if (!input.hasSecret) missing.push("API secret（填入密钥字段，加密存储、不回显）");
  return { parsed, missing, complete: missing.length === 0 };
}

export interface IntegrationInfoOptions {
  merchantId?: string | null;
  /** 网关是否已保存加密密钥；支付宝官方模式完整性判断必需。 */
  hasSecret?: boolean;
  /** LLX Pay 默认支付中心地址（env LLXP_API_BASE_URL）。 */
  llxpApiBaseUrl?: string | null;
}

/**
 * 由网关类型 + 配置 + 环境推导集成状态，与适配器实际行为一致，
 * 供后台列表、支付方式列表与报告统一引用，避免各处口径漂移。
 * 支付宝：SIMULATED 仅非生产；REAL 须配置完整，environment 默认
 * sandbox，正式网关（production）仅 NODE_ENV=production 可用，
 * 非生产环境选正式网关一律 BLOCKED，防止开发/测试误连真实资金。
 */
export function integrationInfoFor(
  type: PaymentProviderType,
  config: unknown,
  nodeEnv: string,
  options: IntegrationInfoOptions = {},
): PaymentIntegrationInfo {
  if (type === "MOCK") {
    return {
      mode: "SIMULATED",
      realIntegration: "NOT_APPLICABLE",
      simulated: true,
      requiredForRealIntegration: [],
    };
  }
  if (type === "QR_CODE") {
    return {
      mode: "MANUAL",
      realIntegration: "MANUAL_CONFIRMATION",
      simulated: false,
      requiredForRealIntegration: [],
    };
  }
  const cfg = providerConfigRecord(config);
  if (type === "ALIPAY" && cfg.integrationMode === "REAL") {
    const { parsed, missing, complete } = alipayConfigMissing({
      config,
      merchantId: options.merchantId,
      hasSecret: options.hasSecret,
    });
    const base = {
      simulated: false,
      environment: parsed.environment,
      product: parsed.product,
      configComplete: complete,
      missingConfig: missing,
      requiredForRealIntegration: REAL_INTEGRATION_REQUIREMENTS.ALIPAY,
    };
    if (!complete) {
      return {
        ...base,
        mode: "BLOCKED",
        realIntegration: "BLOCKED",
        blockedReason: `支付宝官方模式配置不完整，禁止启用：缺少或不合法 ${missing.join("、")}。`,
      };
    }
    if (parsed.environment === "production" && nodeEnv !== "production") {
      return {
        ...base,
        mode: "BLOCKED",
        realIntegration: "BLOCKED",
        blockedReason:
          "支付宝正式网关（environment=production）只能在生产环境启用；非生产环境请使用默认的 sandbox 沙箱网关。",
      };
    }
    return { ...base, mode: "REAL", realIntegration: "CONFIGURED", requiredForRealIntegration: [] };
  }
  if (type === "LLX_PAY") {
    const { parsed, missing, complete } = llxPayConfigMissing({
      config,
      merchantId: options.merchantId,
      hasSecret: options.hasSecret,
      defaultBaseUrl: options.llxpApiBaseUrl,
    });
    const base = {
      llxPayMode: parsed.mode,
      configComplete: complete,
      missingConfig: missing,
    };
    if (!complete) {
      return {
        ...base,
        mode: "BLOCKED",
        realIntegration: "BLOCKED",
        simulated: parsed.mode === "TEST",
        blockedReason: `LLX Pay 配置不完整，禁止启用：缺少或不合法 ${missing.join("、")}。`,
        requiredForRealIntegration: [
          "在总部后台开通 LLX Pay 商户（自动开通）或补齐 credentialId、llxMerchantId 与 API secret",
        ],
      };
    }
    if (parsed.mode === "TEST") {
      // 测试通道不产生真实资金：按模拟渠道标注，结算页明确提示；
      // 订单/账本隔离见 llx-pay-service（只置支付单 PAID）。
      return {
        ...base,
        mode: "SIMULATED",
        realIntegration: "BLOCKED",
        simulated: true,
        requiredForRealIntegration: [
          "在 LLX Pay 后台启用自有收款码渠道并完成小额真实下单/核验/回调/退款联调后，后台切换 mode=PROD",
        ],
      };
    }
    return {
      ...base,
      mode: "REAL",
      realIntegration: "CONFIGURED",
      simulated: false,
      requiredForRealIntegration: [],
    };
  }
  const simulated = cfg.integrationMode === "SIMULATED" && nodeEnv !== "production";
  return {
    mode: simulated ? "SIMULATED" : "BLOCKED",
    realIntegration: "BLOCKED",
    simulated,
    blockedReason:
      type === "ALIPAY"
        ? "支付宝未启用官方模式：请在后台选择 integrationMode=REAL 并补齐 appId、支付宝公钥、sellerId 与应用私钥（environment 默认沙箱）；非生产环境也可选择 SIMULATED 模拟模式验证流程。"
        : `${CHANNEL_LABEL[type]}真实联调未完成（BLOCKED）：未取得官方文档、商户凭据与沙箱联调记录，禁止真实收款；当前仅支持非生产环境的内部模拟签名流程。`,
    requiredForRealIntegration: REAL_INTEGRATION_REQUIREMENTS[type],
  };
}

/**
 * 启用网关前的统一校验（后台新建/修改共用）：
 * - MOCK 生产禁止启用（既有口径）；
 * - 支付宝官方模式（REAL）：配置完整才允许启用（appId、支付宝公钥、
 *   sellerId、应用私钥），environment 默认 sandbox；正式网关仅生产
 *   环境可启用，沙箱网关在生产环境可启用（不产生真实资金）；
 * - 支付宝模拟模式与微信/易支付：生产禁止启用，非生产须显式模拟
 *   模式并已配置模拟签名密钥，否则明确拒绝而不是启用后下单才失败。
 */
export function assertProviderEnableAllowed(input: {
  type: PaymentProviderType;
  enabled: boolean;
  config: unknown;
  nodeEnv: string;
  hasSecret: boolean;
  merchantId?: string | null;
  /** 本次提交或已保存解密出的密钥明文（仅校验格式，不记录）。 */
  secret?: string | null;
}): void {
  if (!input.enabled) return;
  if (input.type === "MOCK" && input.nodeEnv === "production") {
    throw badRequest("生产环境不能启用 Mock 支付");
  }
  if (input.type === "LLX_PAY") {
    const { missing, complete } = llxPayConfigMissing({
      config: input.config,
      merchantId: input.merchantId,
      hasSecret: input.hasSecret,
    });
    if (!complete) {
      throw new AppError(
        400,
        "LLX_PAY_CONFIG_INCOMPLETE",
        `LLX Pay 配置不完整，禁止启用：缺少或不合法 ${missing.join("、")}。`,
      );
    }
    return;
  }
  if (!isSimulatedChannel(input.type)) return;
  const label = CHANNEL_LABEL[input.type];
  const cfg = providerConfigRecord(input.config);
  if (input.type === "ALIPAY" && cfg.integrationMode === "REAL") {
    const { parsed, missing, complete } = alipayConfigMissing({
      config: input.config,
      merchantId: input.merchantId,
      hasSecret: input.hasSecret,
      secret: input.secret,
    });
    if (!complete) {
      throw new AppError(
        400,
        "ALIPAY_CONFIG_INCOMPLETE",
        `支付宝官方模式配置不完整，禁止启用：缺少或不合法 ${missing.join("、")}。`,
      );
    }
    if (parsed.environment === "production" && input.nodeEnv !== "production") {
      throw new AppError(
        400,
        "ALIPAY_PRODUCTION_GATEWAY_FORBIDDEN",
        "支付宝正式网关（environment=production）只能在生产环境启用；非生产环境请使用默认的 sandbox 沙箱网关。",
      );
    }
    return;
  }
  if (input.nodeEnv === "production") {
    throw new AppError(
      400,
      "REAL_INTEGRATION_BLOCKED",
      input.type === "ALIPAY"
        ? "支付宝生产环境仅可启用配置完整的官方模式（integrationMode=REAL，environment 默认沙箱）；模拟模式在生产环境禁止启用。"
        : `${label}真实联调未完成（BLOCKED），生产环境禁止启用；取得官方文档、商户凭据并完成沙箱联调后另行评审上线。`,
    );
  }
  if (cfg.integrationMode !== "SIMULATED") {
    throw new AppError(
      400,
      "REAL_INTEGRATION_BLOCKED",
      input.type === "ALIPAY"
        ? "支付宝请显式选择模式：官方模式 integrationMode=REAL 并补齐配置，或非生产模拟模式 integrationMode=SIMULATED（内部模拟签名，不产生真实资金）。"
        : `${label}真实联调未完成（BLOCKED）；如需在非生产环境验证流程，请将配置 integrationMode 设为 SIMULATED（内部模拟签名，不产生真实资金）。`,
    );
  }
  if (!input.hasSecret || (input.secret != null && input.secret.length < 32)) {
    throw badRequest(`${label}模拟模式必须配置模拟签名密钥（至少 32 个字符，加密存储、不回显）`);
  }
}

export interface CreatePaymentInput {
  tenantId: string;
  orderId: string;
  orderNo: string;
  paymentId: string;
  amountMinor: number;
  currency: string;
  method?: string;
  notifyUrl: string;
  returnUrl?: string;
  /** 订单标题（支付宝 subject）；不传时由适配器按订单号生成。 */
  subject?: string;
}

export interface CreatePaymentResult {
  providerTradeId: string;
  checkoutUrl: string;
  expiresAt: Date;
  simulated: boolean;
  integrationMode: IntegrationMode;
  /** 支付宝当面付预下单的二维码码串（checkoutUrl 同值），前台渲染二维码。 */
  qrCode?: string;
  /** 支付宝官方模式的下单产品与网关环境。 */
  product?: AlipayProduct;
  environment?: AlipayEnvironment;
  /** LLX Pay 订单号 order_no（providerTradeId 存 out_trade_no）。 */
  providerOrderNo?: string;
  llxPayMode?: LlxPayMode;
}

export type PaymentCallbackEventType =
  | "payment.succeeded"
  | "payment.failed"
  | "refund.succeeded"
  | "refund.failed"
  | "refund.processing";

export interface PaymentWebhookPayload {
  eventId: string;
  eventType: PaymentCallbackEventType;
  orderNo: string;
  paymentId: string;
  providerTradeId: string;
  amountMinor: number;
  currency: string;
  merchantId?: string;
  occurredAt: string;
  /** 退款回调专用：本地退款单 id 与网关退款号（二者至少其一）。 */
  refundId?: string;
  providerRefundId?: string;
}

export interface QueryPaymentResult {
  providerTradeId: string;
  status: "PENDING" | "PAID" | "FAILED" | "CLOSED" | "UNKNOWN";
  amountMinor?: number;
  currency?: string;
  simulated: boolean;
  integrationMode: IntegrationMode;
  /** 网关明确查无此单（LLX Pay 404），与网络未知区分。 */
  notFound?: boolean;
  /** LLX Pay 订单号 order_no。 */
  providerOrderNo?: string;
  /** LLX Pay 渠道代码（TEST 为测试通道，其余为正式渠道如自有收款码）。 */
  channelCode?: string | null;
}

export interface RefundInput {
  providerTradeId: string;
  amountMinor: number;
  currency: string;
  reason?: string;
  /** 本地退款单 id 与退款幂等键：网关侧防重复提交的依据。 */
  refundId?: string;
  idempotencyKey?: string;
  /** 商户订单号（支付宝 out_trade_no，本系统为 Payment.id）。 */
  outTradeNo?: string;
}

export interface RefundResult {
  providerRefundId: string | null;
  status: "SUCCEEDED" | "PROCESSING" | "PENDING" | "FAILED" | "UNKNOWN";
  simulated: boolean;
  integrationMode: IntegrationMode;
  failureCode?: string;
  failureMessage?: string;
  /** 渠道说明（如自有收款码退款待人工登记），落支付日志供管理员处理。 */
  notice?: string;
  /** true 表示退款不会自动到账，须人工在收款账户退回并登记后才收敛。 */
  manualPending?: boolean;
}

export interface QueryRefundInput {
  providerTradeId: string;
  providerRefundId?: string | null;
  refundId?: string;
  idempotencyKey?: string;
  /** 商户订单号（支付宝 out_trade_no，本系统为 Payment.id）。 */
  outTradeNo?: string;
}

export interface QueryPaymentContext {
  /** 商户订单号（支付宝 out_trade_no，本系统为 Payment.id）。 */
  outTradeNo?: string;
}

export interface PaymentAdapter {
  readonly type: PaymentProviderType;
  readonly integration: PaymentIntegrationInfo;
  createPayment(input: CreatePaymentInput): Promise<CreatePaymentResult>;
  /** 纯验签（含时间戳防重放窗口），无副作用。 */
  verifyWebhook(payload: PaymentWebhookPayload, signature: string, timestamp: string): boolean;
  /** 验签通过后返回标准化回调；验签失败返回 null。模拟网关在此同步模拟状态。 */
  parseCallback(
    payload: PaymentWebhookPayload,
    signature: string,
    timestamp: string,
  ): PaymentWebhookPayload | null;
  queryPayment(providerTradeId: string, context?: QueryPaymentContext): Promise<QueryPaymentResult>;
  refund(input: RefundInput): Promise<RefundResult>;
  queryRefund(input: QueryRefundInput): Promise<RefundResult>;
  /** 仅模拟/测试适配器提供：生成模拟回调签名。真实渠道不得用此伪造回调。 */
  signCallback?(payload: PaymentWebhookPayload, timestamp: string): string;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

function hmacHex(secret: string, message: string): string {
  return createHmac("sha256", secret).update(message).digest("hex");
}

function signatureMatches(expectedHex: string, actualHex: string): boolean {
  // 严格校验十六进制格式：Buffer.from 会静默截断非法字符，
  // 不加校验时 "正确签名+zz" 之类的变形签名也会被接受。
  if (!/^[0-9a-f]{64}$/i.test(actualHex)) return false;
  const expected = Buffer.from(expectedHex, "hex");
  const actual = Buffer.from(actualHex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function timestampFresh(timestamp: string, now = Date.now()): boolean {
  // 只接受纯数字秒级时间戳，拒绝空串、空格、小数与科学计数法等变形输入。
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  const timestampMs = Number(timestamp) * 1000;
  return Number.isFinite(timestampMs) && Math.abs(now - timestampMs) <= 5 * 60 * 1000;
}

export function signWebhookPayload(
  payload: PaymentWebhookPayload,
  secret: string,
  timestamp: string,
): string {
  return hmacHex(secret, `${timestamp}.${canonicalJson(payload)}`);
}

export function verifyWebhookSignature(
  payload: PaymentWebhookPayload,
  secret: string,
  signature: string,
  timestamp: string,
  now = Date.now(),
): boolean {
  if (!timestampFresh(timestamp, now)) return false;
  return signatureMatches(signWebhookPayload(payload, secret, timestamp), signature);
}

/**
 * 模拟渠道签名：按渠道做域分离，同一密钥下支付宝模拟回调不能冒充
 * 微信/易支付模拟回调。明确声明：这不是任何真实渠道的签名算法。
 */
export function signSimulatedCallback(
  channel: SimulatedChannel,
  payload: PaymentWebhookPayload,
  secret: string,
  timestamp: string,
): string {
  return hmacHex(secret, `llx-simulated:${channel}:${timestamp}.${canonicalJson(payload)}`);
}

export function verifySimulatedCallback(
  channel: SimulatedChannel,
  payload: PaymentWebhookPayload,
  secret: string,
  signature: string,
  timestamp: string,
  now = Date.now(),
): boolean {
  if (!timestampFresh(timestamp, now)) return false;
  return signatureMatches(signSimulatedCallback(channel, payload, secret, timestamp), signature);
}

export class MockPaymentAdapter implements PaymentAdapter {
  readonly type = "MOCK" as const;
  readonly integration: PaymentIntegrationInfo = integrationInfoFor("MOCK", null, "test");

  constructor(private readonly secret: string) {
    if (secret.length < 32) {
      throw new Error("Mock payment secret must be at least 32 characters");
    }
  }

  async createPayment(input: CreatePaymentInput): Promise<CreatePaymentResult> {
    return {
      providerTradeId: `mock_${input.paymentId}`,
      checkoutUrl: `/pay/mock?paymentId=${encodeURIComponent(input.paymentId)}&orderNo=${encodeURIComponent(input.orderNo)}`,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      simulated: true,
      integrationMode: "SIMULATED",
    };
  }

  verifyWebhook(payload: PaymentWebhookPayload, signature: string, timestamp: string): boolean {
    return verifyWebhookSignature(payload, this.secret, signature, timestamp);
  }

  parseCallback(
    payload: PaymentWebhookPayload,
    signature: string,
    timestamp: string,
  ): PaymentWebhookPayload | null {
    return this.verifyWebhook(payload, signature, timestamp) ? payload : null;
  }

  signCallback(payload: PaymentWebhookPayload, timestamp: string): string {
    return signWebhookPayload(payload, this.secret, timestamp);
  }

  sign(payload: PaymentWebhookPayload, timestamp: string): string {
    return this.signCallback(payload, timestamp);
  }

  async queryPayment(providerTradeId: string): Promise<QueryPaymentResult> {
    return { providerTradeId, status: "PENDING", simulated: true, integrationMode: "SIMULATED" };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    // 带幂等键时网关退款号确定性生成：重复提交同一键得到同一退款号。
    const seed = input.idempotencyKey ?? `${input.providerTradeId}:${Date.now()}`;
    return {
      providerRefundId: `mock_refund_${createHash("sha256").update(seed).digest("hex").slice(0, 24)}`,
      status: "SUCCEEDED",
      simulated: true,
      integrationMode: "SIMULATED",
    };
  }

  async queryRefund(input: QueryRefundInput): Promise<RefundResult> {
    return {
      providerRefundId: input.providerRefundId ?? null,
      status: "SUCCEEDED",
      simulated: true,
      integrationMode: "SIMULATED",
    };
  }
}

export class QrCodePaymentAdapter implements PaymentAdapter {
  readonly type = "QR_CODE" as const;
  readonly integration: PaymentIntegrationInfo = integrationInfoFor("QR_CODE", null, "production");

  constructor(private readonly qrCodeUrl: string) {
    if (!qrCodeUrl) {
      throw new AppError(501, "QR_CODE_NOT_CONFIGURED", "码支付尚未配置收款码图片");
    }
  }

  async createPayment(input: CreatePaymentInput): Promise<CreatePaymentResult> {
    return {
      providerTradeId: `qr_${input.paymentId}`,
      checkoutUrl: this.qrCodeUrl,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      simulated: false,
      integrationMode: "MANUAL",
    };
  }

  verifyWebhook(): boolean {
    return false;
  }

  parseCallback(): PaymentWebhookPayload | null {
    return null;
  }

  async queryPayment(providerTradeId: string): Promise<QueryPaymentResult> {
    // 码支付无网关查单：状态以管理员核对真实到账的人工确认为准。
    return { providerTradeId, status: "PENDING", simulated: false, integrationMode: "MANUAL" };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    // 码支付退款由管理员在收款账户侧人工退回后在此登记为成功；
    // 系统不向任何渠道发起真实退款指令。
    const seed = input.idempotencyKey ?? `${input.providerTradeId}:${Date.now()}`;
    return {
      providerRefundId: `qr_refund_${createHash("sha256").update(seed).digest("hex").slice(0, 24)}`,
      status: "SUCCEEDED",
      simulated: false,
      integrationMode: "MANUAL",
    };
  }

  async queryRefund(input: QueryRefundInput): Promise<RefundResult> {
    return {
      providerRefundId: input.providerRefundId ?? null,
      status: "SUCCEEDED",
      simulated: false,
      integrationMode: "MANUAL",
    };
  }
}

export type SimulatedScenario =
  | "normal"
  | "create_failed"
  | "create_timeout_unknown"
  | "query_unknown"
  | "refund_failed"
  | "refund_timeout_unknown"
  | "refund_pending";

export const SIMULATED_SCENARIOS: SimulatedScenario[] = [
  "normal",
  "create_failed",
  "create_timeout_unknown",
  "query_unknown",
  "refund_failed",
  "refund_timeout_unknown",
  "refund_pending",
];

interface SimulatedTrade {
  channel: SimulatedChannel;
  providerTradeId: string;
  amountMinor: number;
  currency: string;
  status: "PENDING" | "PAID" | "FAILED" | "CLOSED";
}

interface SimulatedRefund {
  channel: SimulatedChannel;
  providerRefundId: string;
  providerTradeId: string;
  amountMinor: number;
  currency: string;
  status: "PROCESSING" | "PENDING" | "SUCCEEDED" | "FAILED";
}

/**
 * 模拟网关状态（进程内）：让下单→回调→查单、退款→查退款在同一进程内
 * 形成闭环。重启即失、不可跨实例，报告与接口均标注 simulated=true，
 * 不得作为真实渠道状态依据。
 */
const simulatedTrades = new Map<string, SimulatedTrade>();
const simulatedRefunds = new Map<string, SimulatedRefund>();

export function clearSimulatedPaymentStoreForTests(): void {
  simulatedTrades.clear();
  simulatedRefunds.clear();
}

export interface SimulatedAdapterOptions {
  /** 模拟签名密钥（加密存储、解密后传入）；模拟模式必填且至少 32 字符。 */
  secret?: string;
  merchantId?: string | null;
  /** 仅 integrationMode=SIMULATED 且非生产时为 true；否则适配器整体 BLOCKED。 */
  simulated?: boolean;
  /** 异常注入场景（仅模拟模式）：验证超时/失败/未知结果的隔离处理。 */
  scenario?: SimulatedScenario;
}

/**
 * 支付宝 / 微信支付 / 易支付共用的模拟适配器基类。
 * 真实模式（simulated=false）所有资金动作抛 501 REAL_INTEGRATION_BLOCKED；
 * 模拟模式走内部 HMAC 签名与进程内状态机，不访问任何外部网络。
 */
export abstract class SimulatedGatewayAdapter implements PaymentAdapter {
  abstract readonly type: SimulatedChannel;
  readonly integration: PaymentIntegrationInfo;
  protected readonly secret: string;
  protected readonly merchantId?: string;
  protected readonly scenario: SimulatedScenario;

  constructor(options: SimulatedAdapterOptions = {}) {
    const simulated = options.simulated === true;
    this.integration = {
      mode: simulated ? "SIMULATED" : "BLOCKED",
      realIntegration: "BLOCKED",
      simulated,
      blockedReason: undefined,
      requiredForRealIntegration: [],
    };
    this.secret = options.secret ?? "";
    this.merchantId = options.merchantId ?? undefined;
    this.scenario = options.scenario ?? "normal";
    if (simulated && this.secret.length < 32) {
      throw new AppError(
        501,
        "SIMULATED_SECRET_NOT_CONFIGURED",
        "模拟支付未配置至少 32 个字符的模拟签名密钥",
      );
    }
  }

  /** 子类确定 type 后补齐 BLOCKED 说明（构造期抽象字段尚未赋值）。 */
  protected finalizeIntegration(): PaymentIntegrationInfo {
    const info = integrationInfoFor(
      this.type,
      this.integration.simulated ? { integrationMode: "SIMULATED" } : null,
      this.integration.simulated ? "test" : "production",
    );
    (this as { integration: PaymentIntegrationInfo }).integration = info;
    return info;
  }

  /** 工厂按完整配置推导的状态覆盖构造期默认值（支付宝 BLOCKED 原因等）。 */
  setIntegration(info: PaymentIntegrationInfo): void {
    (this as { integration: PaymentIntegrationInfo }).integration = info;
  }

  protected get label(): string {
    return CHANNEL_LABEL[this.type];
  }

  protected assertSimulated(): void {
    if (!this.integration.simulated) {
      throw new AppError(
        501,
        "REAL_INTEGRATION_BLOCKED",
        this.type === "ALIPAY"
          ? "支付宝未启用官方模式（BLOCKED）：请在后台选择 integrationMode=REAL 并补齐 appId、支付宝公钥、sellerId 与应用私钥（environment 默认沙箱）；非生产环境也可启用 integrationMode=SIMULATED 的内部模拟流程。"
          : `${this.label}真实联调未完成（BLOCKED）：请先取得官方文档、商户凭据并完成沙箱联调；非生产环境可启用 integrationMode=SIMULATED 的内部模拟流程。`,
      );
    }
  }

  private tradeIdFor(paymentId: string): string {
    return `sim_${this.type.toLowerCase()}_${paymentId}`;
  }

  private refundIdFor(input: RefundInput): string {
    const seed =
      input.idempotencyKey ??
      input.refundId ??
      `${input.providerTradeId}:${input.amountMinor}:${input.currency}`;
    return `sim_${this.type.toLowerCase()}_refund_${createHash("sha256")
      .update(`${this.type}:${seed}`)
      .digest("hex")
      .slice(0, 24)}`;
  }

  async createPayment(input: CreatePaymentInput): Promise<CreatePaymentResult> {
    this.assertSimulated();
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw badRequest("模拟下单金额必须为正整数（分）");
    }
    const providerTradeId = this.tradeIdFor(input.paymentId);
    const existing = simulatedTrades.get(providerTradeId);
    if (existing && (existing.amountMinor !== input.amountMinor || existing.currency !== input.currency)) {
      throw new AppError(409, "SIMULATED_TRADE_CONFLICT", "同一模拟支付单金额或币种不一致，拒绝重复下单");
    }
    if (!existing) {
      simulatedTrades.set(providerTradeId, {
        channel: this.type,
        providerTradeId,
        amountMinor: input.amountMinor,
        currency: input.currency,
        status: "PENDING",
      });
    }
    if (this.scenario === "create_failed") {
      simulatedTrades.get(providerTradeId)!.status = "FAILED";
      throw new AppError(502, "SIMULATED_CREATE_FAILED", `${this.label}模拟下单被网关拒绝（异常注入场景）`);
    }
    if (this.scenario === "create_timeout_unknown") {
      // 网关侧已受理但响应超时：本地结果未知，只能靠查单对账。
      throw new AppError(
        504,
        "SIMULATED_CREATE_TIMEOUT",
        `${this.label}模拟下单超时，结果未知，请查单对账（异常注入场景）`,
        { providerTradeId },
      );
    }
    return {
      providerTradeId,
      checkoutUrl: `/pay/simulated/${this.type.toLowerCase()}?paymentId=${encodeURIComponent(input.paymentId)}&orderNo=${encodeURIComponent(input.orderNo)}`,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      simulated: true,
      integrationMode: "SIMULATED",
    };
  }

  verifyWebhook(payload: PaymentWebhookPayload, signature: string, timestamp: string): boolean {
    if (!this.integration.simulated) return false;
    return verifySimulatedCallback(this.type, payload, this.secret, signature, timestamp);
  }

  parseCallback(
    payload: PaymentWebhookPayload,
    signature: string,
    timestamp: string,
  ): PaymentWebhookPayload | null {
    if (!this.verifyWebhook(payload, signature, timestamp)) return null;
    const trade = simulatedTrades.get(payload.providerTradeId);
    if (trade && trade.channel === this.type) {
      if (payload.eventType === "payment.succeeded") trade.status = "PAID";
      if (payload.eventType === "payment.failed") trade.status = "FAILED";
    }
    if (payload.providerRefundId) {
      const refund = simulatedRefunds.get(payload.providerRefundId);
      if (refund && refund.channel === this.type) {
        if (payload.eventType === "refund.succeeded") refund.status = "SUCCEEDED";
        if (payload.eventType === "refund.failed") refund.status = "FAILED";
        if (payload.eventType === "refund.processing") refund.status = "PROCESSING";
      }
    }
    return payload;
  }

  signCallback(payload: PaymentWebhookPayload, timestamp: string): string {
    this.assertSimulated();
    return signSimulatedCallback(this.type, payload, this.secret, timestamp);
  }

  async queryPayment(providerTradeId: string): Promise<QueryPaymentResult> {
    this.assertSimulated();
    if (this.scenario === "query_unknown") {
      return { providerTradeId, status: "UNKNOWN", simulated: true, integrationMode: "SIMULATED" };
    }
    const trade = simulatedTrades.get(providerTradeId);
    if (!trade || trade.channel !== this.type) {
      return { providerTradeId, status: "UNKNOWN", simulated: true, integrationMode: "SIMULATED" };
    }
    return {
      providerTradeId,
      status: trade.status,
      amountMinor: trade.amountMinor,
      currency: trade.currency,
      simulated: true,
      integrationMode: "SIMULATED",
    };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    this.assertSimulated();
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw badRequest("模拟退款金额必须为正整数（分）");
    }
    const providerRefundId = this.refundIdFor(input);
    const existing = simulatedRefunds.get(providerRefundId);
    if (
      existing &&
      (existing.providerTradeId !== input.providerTradeId ||
        existing.amountMinor !== input.amountMinor ||
        existing.currency !== input.currency)
    ) {
      throw new AppError(409, "SIMULATED_REFUND_CONFLICT", "同一退款幂等键对应金额或原交易不一致，拒绝重复退款");
    }
    if (existing) {
      // 同幂等键重复提交：返回既有退款状态，不重复受理。
      return {
        providerRefundId,
        status: existing.status,
        simulated: true,
        integrationMode: "SIMULATED",
      };
    }
    if (this.scenario === "refund_failed") {
      simulatedRefunds.set(providerRefundId, {
        channel: this.type,
        providerRefundId,
        providerTradeId: input.providerTradeId,
        amountMinor: input.amountMinor,
        currency: input.currency,
        status: "FAILED",
      });
      return {
        providerRefundId,
        status: "FAILED",
        simulated: true,
        integrationMode: "SIMULATED",
        failureCode: "SIMULATED_REFUND_FAILED",
        failureMessage: `${this.label}模拟退款被网关拒绝（异常注入场景）`,
      };
    }
    const status = this.scenario === "refund_pending" ? "PENDING" : "PROCESSING";
    simulatedRefunds.set(providerRefundId, {
      channel: this.type,
      providerRefundId,
      providerTradeId: input.providerTradeId,
      amountMinor: input.amountMinor,
      currency: input.currency,
      status,
    });
    if (this.scenario === "refund_timeout_unknown") {
      // 网关已受理但响应超时：本地只能记 UNKNOWN，靠查退款对账。
      throw new AppError(
        504,
        "SIMULATED_REFUND_TIMEOUT",
        `${this.label}模拟退款超时，结果未知，请查退款对账（异常注入场景）`,
        { providerRefundId },
      );
    }
    return { providerRefundId, status, simulated: true, integrationMode: "SIMULATED" };
  }

  async queryRefund(input: QueryRefundInput): Promise<RefundResult> {
    this.assertSimulated();
    const providerRefundId =
      input.providerRefundId ??
      this.refundIdFor({
        providerTradeId: input.providerTradeId,
        amountMinor: 0,
        currency: "CNY",
        refundId: input.refundId,
        idempotencyKey: input.idempotencyKey,
      });
    if (this.scenario === "query_unknown") {
      return { providerRefundId, status: "UNKNOWN", simulated: true, integrationMode: "SIMULATED" };
    }
    const refund = simulatedRefunds.get(providerRefundId);
    if (!refund || refund.channel !== this.type) {
      return { providerRefundId, status: "UNKNOWN", simulated: true, integrationMode: "SIMULATED" };
    }
    // 模拟结算：处理中/待确认的退款在查退款时推进为成功，
    // 使同步对账流程可在隔离环境完整验证；真实渠道以网关返回为准。
    if (refund.status === "PROCESSING" || refund.status === "PENDING") {
      refund.status = "SUCCEEDED";
    }
    return {
      providerRefundId,
      status: refund.status,
      simulated: true,
      integrationMode: "SIMULATED",
    };
  }
}

export interface AlipayAdapterOptions extends SimulatedAdapterOptions {
  /** true 时走支付宝官方接口（payment/alipay/client），与 simulated 互斥。 */
  real?: boolean;
  /** 网关配置 JSON（environment/product/appId/alipayPublicKey/sellerId 等）。 */
  config?: unknown;
  /** 应用私钥明文（由 encryptedSecret 解密）；不传时用 secret 字段。 */
  privateKey?: string;
  /** 运行环境；正式网关仅 production 可用，缺省按非生产处理。 */
  nodeEnv?: string;
  /** 注入 fetch（测试/出站治理）；不传走全局 fetch 直连支付宝网关。 */
  fetch?: AlipayFetch;
  now?: () => Date;
}

/**
 * 支付宝适配器：三种互斥状态。
 * - 模拟（simulated）：内部 HMAC 模拟签名，仅非生产，兼容既有测试；
 * - 官方（real）：接 AlipayClient 下单/查单/退款/查退款，
 *   environment 默认 sandbox，配置不完整构造即抛
 *   ALIPAY_CONFIG_INCOMPLETE，不产生半可用适配器；
 * - 未配置：BLOCKED，所有资金动作抛 501。
 * 商户订单号 out_trade_no 约定为 Payment.id（与异步通知定位一致）；
 * 下单返回的 providerTradeId 先存 out_trade_no，通知入账后由
 * trade_no 覆盖。退款 out_request_no 由本地退款单 id 确定性生成，
 * 同一退款单重试恒定，providerRefundId 存 out_request_no。
 */
export class AlipayPaymentAdapter extends SimulatedGatewayAdapter {
  readonly type = "ALIPAY" as const;
  private readonly client: AlipayClient | null;
  private readonly realConfig: AlipayProviderConfig | null;

  constructor(options: AlipayAdapterOptions = {}) {
    super(options);
    if (!options.real) {
      this.client = null;
      this.realConfig = null;
      this.finalizeIntegration();
      return;
    }
    if (options.simulated) {
      throw new AppError(400, "ALIPAY_MODE_CONFLICT", "支付宝模拟模式与官方模式不能同时启用");
    }
    const privateKey = options.privateKey ?? options.secret ?? "";
    const { parsed, missing, complete } = alipayConfigMissing({
      config: options.config,
      merchantId: options.merchantId,
      secret: privateKey || null,
      hasSecret: Boolean(privateKey),
    });
    if (!complete) {
      throw new AppError(
        501,
        "ALIPAY_CONFIG_INCOMPLETE",
        `支付宝官方模式配置不完整，禁止启用：缺少或不合法 ${missing.join("、")}。`,
      );
    }
    if (parsed.environment === "production" && options.nodeEnv !== "production") {
      throw new AppError(
        501,
        "ALIPAY_PRODUCTION_GATEWAY_FORBIDDEN",
        "支付宝正式网关（environment=production）只能在生产环境启用；非生产环境请使用默认的 sandbox 沙箱网关。",
      );
    }
    this.realConfig = parsed;
    this.client = new AlipayClient({
      appId: parsed.appId!,
      privateKey,
      alipayPublicKey: parsed.alipayPublicKey ?? undefined,
      certificates: parsed.certificates ?? undefined,
      environment: parsed.environment,
      notifyUrl: parsed.notifyUrl ?? undefined,
      returnUrl: parsed.returnUrl ?? undefined,
      fetch: options.fetch,
      now: options.now,
    });
    this.setIntegration({
      mode: "REAL",
      realIntegration: "CONFIGURED",
      simulated: false,
      requiredForRealIntegration: [],
      environment: parsed.environment,
      product: parsed.product,
      configComplete: true,
      missingConfig: [],
    });
  }

  private get real(): { client: AlipayClient; config: AlipayProviderConfig } | null {
    return this.client && this.realConfig
      ? { client: this.client, config: this.realConfig }
      : null;
  }

  private assertCny(currency: string): void {
    if (currency !== "CNY") {
      throw new AppError(400, "ALIPAY_CURRENCY_NOT_SUPPORTED", "支付宝官方支付仅支持 CNY 订单");
    }
  }

  private resolveNotifyUrl(input: CreatePaymentInput, config: AlipayProviderConfig): string {
    const candidate = config.notifyUrl ?? input.notifyUrl;
    const parsed = absoluteHttpUrl(candidate);
    if (!parsed) {
      throw new AppError(
        501,
        "ALIPAY_NOTIFY_URL_NOT_CONFIGURED",
        "支付宝异步通知地址未配置或不是 http/https 绝对地址（店铺域名下 /v1/payments/alipay/notify）",
      );
    }
    if (config.environment === "production" && parsed.protocol !== "https:") {
      throw new AppError(501, "ALIPAY_NOTIFY_URL_NOT_CONFIGURED", "支付宝正式环境异步通知地址必须使用 https");
    }
    return candidate;
  }

  private resolveReturnUrl(input: CreatePaymentInput, config: AlipayProviderConfig): string | undefined {
    const candidate = input.returnUrl ?? config.returnUrl ?? undefined;
    if (candidate && !absoluteHttpUrl(candidate)) {
      throw badRequest("支付宝同步返回地址必须是 http/https 绝对地址");
    }
    return candidate;
  }

  /** 订单超时（timeout_express）换算本地过期时间，缺省 30 分钟。 */
  private expiresAt(config: AlipayProviderConfig): Date {
    const match = /^(\d+)([mhd])$/.exec(config.timeoutExpress ?? "");
    const minutes = match
      ? Number(match[1]) * (match[2] === "m" ? 1 : match[2] === "h" ? 60 : 24 * 60)
      : 30;
    return new Date(Date.now() + minutes * 60 * 1000);
  }

  override async createPayment(input: CreatePaymentInput): Promise<CreatePaymentResult> {
    const real = this.real;
    if (!real) return super.createPayment(input);
    this.assertCny(input.currency);
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw badRequest("支付宝下单金额必须为正整数（分）");
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.paymentId)) {
      throw badRequest("支付宝商户订单号（Payment.id）格式不合法");
    }
    const { client, config } = real;
    const payInput = {
      outTradeNo: input.paymentId,
      totalAmountMinor: input.amountMinor,
      subject: (input.subject ?? config.subject ?? `订单 ${input.orderNo}`).slice(0, 256),
      timeoutExpress: config.timeoutExpress ?? "30m",
      notifyUrl: this.resolveNotifyUrl(input, config),
      returnUrl: this.resolveReturnUrl(input, config),
    };
    const base = {
      providerTradeId: input.paymentId,
      expiresAt: this.expiresAt(config),
      simulated: false,
      integrationMode: "REAL" as const,
      product: config.product,
      environment: config.environment,
    };
    if (config.product === "page") {
      return { ...base, checkoutUrl: client.buildPagePayUrl(payInput) };
    }
    if (config.product === "wap") {
      return {
        ...base,
        checkoutUrl: client.buildWapPayUrl({ ...payInput, quitUrl: config.quitUrl ?? undefined }),
      };
    }
    try {
      const precreated = await client.precreate(payInput);
      if (!precreated.qrCode) {
        throw new AppError(502, "ALIPAY_PRECREATE_NO_QR_CODE", "支付宝当面付预下单未返回二维码码串");
      }
      return { ...base, checkoutUrl: precreated.qrCode, qrCode: precreated.qrCode };
    } catch (error) {
      throw this.mapCreateError(error, input.paymentId);
    }
  }

  /** 区分 trade_no（纯数字长串）与 out_trade_no（Payment.id）。 */
  private tradeRef(providerTradeId: string, outTradeNo?: string): { outTradeNo?: string; tradeNo?: string } {
    if (outTradeNo) return { outTradeNo };
    if (/^\d{20,32}$/.test(providerTradeId)) return { tradeNo: providerTradeId };
    return { outTradeNo: providerTradeId };
  }

  override async queryPayment(
    providerTradeId: string,
    context?: QueryPaymentContext,
  ): Promise<QueryPaymentResult> {
    const real = this.real;
    if (!real) return super.queryPayment(providerTradeId);
    try {
      const result = await real.client.query(this.tradeRef(providerTradeId, context?.outTradeNo));
      const status =
        result.tradeStatus === "WAIT_BUYER_PAY"
          ? "PENDING"
          : result.tradeStatus === "TRADE_SUCCESS" || result.tradeStatus === "TRADE_FINISHED"
            ? "PAID"
            : result.tradeStatus === "TRADE_CLOSED"
              ? "CLOSED"
              : "UNKNOWN";
      return {
        providerTradeId: result.tradeNo || providerTradeId,
        status,
        amountMinor: result.totalAmountMinor ?? undefined,
        currency: "CNY",
        simulated: false,
        integrationMode: "REAL",
      };
    } catch {
      // 查单失败（含交易不存在、验签失败、网络异常）一律 UNKNOWN，
      // 不据此改动本地账务，靠异步通知与再次查单对账收敛。
      return { providerTradeId, status: "UNKNOWN", simulated: false, integrationMode: "REAL" };
    }
  }

  /** out_request_no：本地退款单 id 优先，恒定生成保证重试幂等。 */
  private outRequestNo(input: RefundInput | QueryRefundInput): string {
    if (input.refundId && /^[A-Za-z0-9_-]{1,64}$/.test(input.refundId)) {
      return input.refundId;
    }
    const seed = input.idempotencyKey ?? input.refundId ?? input.providerTradeId;
    return `rf_${createHash("sha256").update(`alipay:${seed}`).digest("hex").slice(0, 32)}`;
  }

  override async refund(input: RefundInput): Promise<RefundResult> {
    const real = this.real;
    if (!real) return super.refund(input);
    this.assertCny(input.currency);
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw badRequest("支付宝退款金额必须为正整数（分）");
    }
    const outRequestNo = this.outRequestNo(input);
    const ref = this.tradeRef(input.providerTradeId, input.outTradeNo);
    try {
      const result = await real.client.refund({
        ...ref,
        refundAmountMinor: input.amountMinor,
        outRequestNo,
        refundReason: input.reason?.slice(0, 256),
      });
      if (result.fundChange === "Y") {
        return { providerRefundId: outRequestNo, status: "SUCCEEDED", simulated: false, integrationMode: "REAL" };
      }
      // fund_change=N：本次无资金变化（多为同 out_request_no 重复请求），
      // 立即查退款确认此前是否已成功，避免误标失败或重复退款。
      const queried = await this.queryRefund({
        providerTradeId: input.providerTradeId,
        providerRefundId: outRequestNo,
        refundId: input.refundId,
        idempotencyKey: input.idempotencyKey,
        outTradeNo: input.outTradeNo,
      });
      return {
        providerRefundId: outRequestNo,
        status: queried.status === "SUCCEEDED" ? "SUCCEEDED" : "PROCESSING",
        simulated: false,
        integrationMode: "REAL",
      };
    } catch (error) {
      if (error instanceof AlipayApiError && !this.isRetryableApiError(error)) {
        return {
          providerRefundId: outRequestNo,
          status: "FAILED",
          simulated: false,
          integrationMode: "REAL",
          failureCode: error.subCode || error.code || "ALIPAY_REFUND_FAILED",
          failureMessage: error.subMsg || error.message,
        };
      }
      // 系统错误、验签失败与网络超时：退款结果未知，抛 504 让退款单
      // 落 UNKNOWN 靠查退款对账，绝不误标失败释放额度后重复退款。
      throw new AppError(
        504,
        "ALIPAY_REFUND_UNKNOWN",
        "支付宝退款结果未知，请查退款对账",
        { providerRefundId: outRequestNo },
      );
    }
  }

  override async queryRefund(input: QueryRefundInput): Promise<RefundResult> {
    const real = this.real;
    if (!real) return super.queryRefund(input);
    const outRequestNo = input.providerRefundId ?? this.outRequestNo(input);
    try {
      const result = await real.client.refundQuery({
        ...this.tradeRef(input.providerTradeId, input.outTradeNo),
        outRequestNo,
      });
      return {
        providerRefundId: outRequestNo,
        // REFUND_SUCCESS 为成功；为空表示处理中或未成功，只能继续对账，
        // 不能据此判失败（官方口径）。
        status: result.refundStatus === "REFUND_SUCCESS" ? "SUCCEEDED" : "PROCESSING",
        simulated: false,
        integrationMode: "REAL",
      };
    } catch {
      return {
        providerRefundId: outRequestNo,
        status: "UNKNOWN",
        simulated: false,
        integrationMode: "REAL",
      };
    }
  }

  private isRetryableApiError(error: AlipayApiError): boolean {
    return error.code === "20000" || /SYSTEM_ERROR|SERVICE_UNAVAILABLE/.test(error.subCode);
  }

  private mapCreateError(error: unknown, paymentId: string): unknown {
    if (error instanceof AppError) return error;
    if (error instanceof AlipayApiError && !this.isRetryableApiError(error)) {
      return new AppError(
        502,
        "ALIPAY_CREATE_FAILED",
        `支付宝下单被网关拒绝：${error.subMsg || error.message}`,
        { alipayCode: error.code, subCode: error.subCode },
      );
    }
    // 系统错误、验签失败与网络超时：网关可能已受理，支付单保持
    // PENDING 靠查单/异步通知对账，不误标失败。
    return new AppError(504, "ALIPAY_CREATE_UNKNOWN", "支付宝下单结果未知，请查单对账", {
      providerTradeId: paymentId,
    });
  }

  override verifyWebhook(
    payload: PaymentWebhookPayload,
    signature: string,
    timestamp: string,
  ): boolean {
    // 官方模式不接受内部 HMAC 回调；入账只走支付宝异步通知验签
    // （POST /v1/payments/alipay/notify），防模拟签名冒充真实到账。
    if (this.real) return false;
    return super.verifyWebhook(payload, signature, timestamp);
  }

  override parseCallback(
    payload: PaymentWebhookPayload,
    signature: string,
    timestamp: string,
  ): PaymentWebhookPayload | null {
    if (this.real) return null;
    return super.parseCallback(payload, signature, timestamp);
  }

  override signCallback(payload: PaymentWebhookPayload, timestamp: string): string {
    if (this.real) {
      throw new AppError(501, "ALIPAY_CALLBACK_SIGN_NOT_SUPPORTED", "支付宝官方模式不生成模拟回调签名");
    }
    return super.signCallback(payload, timestamp);
  }
}

export class WechatPayPaymentAdapter extends SimulatedGatewayAdapter {
  readonly type = "WECHAT_PAY" as const;
  constructor(options: SimulatedAdapterOptions = {}) {
    super(options);
    this.finalizeIntegration();
  }
}

/**
 * 易支付：不同服务商的字段、签名和回调格式并不统一。
 * 未取得具体服务商文档与测试凭据前真实模式保持 BLOCKED；
 * 非生产环境可走统一模拟接口验证状态机（不虚构服务商协议）。
 */
export class EpayPaymentAdapter extends SimulatedGatewayAdapter {
  readonly type = "EPAY" as const;
  constructor(options: SimulatedAdapterOptions = {}) {
    super(options);
    this.finalizeIntegration();
  }
}


export interface LlxPayAdapterOptions {
  config?: unknown;
  merchantId?: string | null;
  /** API secret 明文（由 encryptedSecret 解密）。 */
  secret?: string;
  /** env LLXP_API_BASE_URL 默认地址（config.apiBaseUrl 优先）。 */
  defaultBaseUrl?: string | null;
  fetch?: LlxPayFetch;
}

/**
 * LLX Pay 商户订单号：订单号 + "." + 支付单唯一后缀，通知/查单可
 * 反查支付单。分隔符用 "."（订单号与支付单 id 均不含 "."），
 * 避免 id 内含 "-" 时反查切分错误。
 */
export function llxPayOutTradeNo(orderNo: string, paymentId: string): string {
  return `${orderNo}.${paymentId}`;
}

export function parseLlxPayOutTradeNo(
  outTradeNo: string,
): { orderNo: string; paymentId: string } | null {
  const index = outTradeNo.lastIndexOf(".");
  if (index <= 0 || index === outTradeNo.length - 1) return null;
  return {
    orderNo: outTradeNo.slice(0, index),
    paymentId: outTradeNo.slice(index + 1),
  };
}

/**
 * LLX Pay 适配器（独立支付中心标准 API，HMAC 签名）。
 * - 商户订单号 out_trade_no = 订单号-支付单id，存 providerTradeId；
 *   LLX Pay 订单号 order_no 存 Payment.llxPayOrderNo；
 * - mode=TEST 走测试通道（test_pay_url，不产生真实资金，
 *   simulated=true）；mode=PROD 必须返回真实 pay_url，测试通道
 *   结果一律拒绝，防正式模式误收测试单；反之亦然；
 * - 通知入账只走 POST /v1/payments/llx-pay/notify 验签路径，
 *   本适配器 verifyWebhook 恒 false，防内部模拟签名冒充到账；
 * - 退款 out_refund_no 由本地退款单 id 确定性生成，重复提交幂等；
 *   LLX Pay 无退款通知，状态以查退款对账为准。
 */
export class LlxPayPaymentAdapter implements PaymentAdapter {
  readonly type = "LLX_PAY" as const;
  readonly integration: PaymentIntegrationInfo;
  readonly llxConfig: LlxPayProviderConfig;
  private readonly client: LlxPayClient;

  constructor(options: LlxPayAdapterOptions = {}) {
    const { parsed, missing, complete } = llxPayConfigMissing({
      config: options.config,
      merchantId: options.merchantId,
      hasSecret: Boolean(options.secret),
      defaultBaseUrl: options.defaultBaseUrl,
    });
    if (!complete) {
      throw new AppError(
        501,
        "LLX_PAY_CONFIG_INCOMPLETE",
        `LLX Pay 配置不完整，禁止启用：缺少或不合法 ${missing.join("、")}。`,
      );
    }
    this.llxConfig = parsed;
    this.integration = integrationInfoFor("LLX_PAY", options.config, "production", {
      merchantId: options.merchantId,
      hasSecret: true,
      llxpApiBaseUrl: options.defaultBaseUrl,
    });
    this.client = new LlxPayClient({
      baseUrl: parsed.apiBaseUrl,
      credentialId: parsed.credentialId!,
      secret: options.secret!,
      fetch: options.fetch,
    });
  }

  get mode(): LlxPayMode {
    return this.llxConfig.mode;
  }

  private assertCny(currency: string): void {
    if (currency !== "CNY") {
      throw new AppError(400, "LLX_PAY_CURRENCY_NOT_SUPPORTED", "LLX Pay 仅支持 CNY 订单");
    }
  }

  private absoluteCheckoutUrl(url: string): string {
    if (/^https?:\/\//i.test(url)) return url;
    return `${this.llxConfig.apiBaseUrl}${url.startsWith("/") ? "" : "/"}${url}`;
  }

  async createPayment(input: CreatePaymentInput): Promise<CreatePaymentResult> {
    this.assertCny(input.currency);
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw badRequest("LLX Pay 下单金额必须为正整数（分）");
    }
    const outTradeNo = llxPayOutTradeNo(input.orderNo, input.paymentId);
    if (outTradeNo.length > 64) {
      throw badRequest("LLX Pay 商户订单号超过 64 字符");
    }
    const payType = input.method === "wxpay" || input.method === "wechat" ? "wxpay" : "alipay";
    let created;
    try {
      created = await this.client.createPayment({
        outTradeNo,
        subject: (input.subject ?? `订单 ${input.orderNo}`).slice(0, 256),
        amountFen: input.amountMinor,
        payType,
        notifyUrl: input.notifyUrl,
        returnUrl: input.returnUrl,
      });
    } catch (error) {
      throw this.mapError(error, outTradeNo, "下单");
    }
    const dispatch = created.dispatch ?? {};
    const isTestDispatch = Boolean(dispatch.test_pay_url) || created.channel_code === "TEST";
    if (this.mode === "TEST" && !dispatch.test_pay_url) {
      throw new AppError(
        502,
        "LLX_PAY_CHANNEL_MISMATCH",
        "LLX Pay 测试模式未返回测试收银台地址，拒绝按真实渠道收款",
        { providerTradeId: outTradeNo },
      );
    }
    if (this.mode === "PROD" && (isTestDispatch || !dispatch.pay_url)) {
      throw new AppError(
        502,
        "LLX_PAY_CHANNEL_MISMATCH",
        "LLX Pay 正式模式返回测试通道或缺少支付地址，拒绝收款（请确认支付中心已启用自有收款码渠道）",
        { providerTradeId: outTradeNo },
      );
    }
    const checkoutUrl = this.absoluteCheckoutUrl(
      (this.mode === "TEST" ? dispatch.test_pay_url : dispatch.pay_url)!,
    );
    return {
      providerTradeId: outTradeNo,
      providerOrderNo: created.order_no,
      checkoutUrl,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      simulated: this.mode === "TEST",
      integrationMode: this.mode === "TEST" ? "SIMULATED" : "REAL",
      llxPayMode: this.mode,
    };
  }

  verifyWebhook(): boolean {
    return false;
  }

  parseCallback(): PaymentWebhookPayload | null {
    return null;
  }

  async queryPayment(providerTradeId: string): Promise<QueryPaymentResult> {
    const base = {
      providerTradeId,
      simulated: this.mode === "TEST",
      integrationMode: (this.mode === "TEST" ? "SIMULATED" : "REAL") as IntegrationMode,
    };
    try {
      const result = await this.client.queryPayment(providerTradeId);
      const status =
        result.status === "PAID" || result.status === "PART_REFUNDED" || result.status === "REFUNDED"
          ? "PAID"
          : result.status === "CREATED" || result.status === "PAYING"
            ? "PENDING"
            : result.status === "CLOSED" || result.status === "EXPIRED" || result.status === "FAILED"
              ? "CLOSED"
              : "UNKNOWN";
      return {
        ...base,
        status,
        amountMinor: result.amount_fen,
        currency: "CNY",
        providerOrderNo: result.order_no,
        channelCode: result.channel_code ?? null,
      };
    } catch (error) {
      if (error instanceof LlxPayApiError && error.status === 404) {
        return { ...base, status: "UNKNOWN", notFound: true };
      }
      // 查单失败不据此改动本地账务，靠通知与再次查单对账收敛。
      return { ...base, status: "UNKNOWN" };
    }
  }

  /** 关单（对账超时处置）：仅 CREATED/PAYING 可关，已支付返回冲突。 */
  async closePayment(
    providerTradeId: string,
  ): Promise<{ closed: boolean; status?: string }> {
    try {
      const result = await this.client.closePayment(providerTradeId);
      return { closed: true, status: result.status };
    } catch (error) {
      if (error instanceof LlxPayApiError && (error.status === 404 || error.status === 409)) {
        return { closed: false };
      }
      throw this.mapError(error, providerTradeId, "关单");
    }
  }

  private outRefundNo(input: RefundInput | QueryRefundInput): string {
    const providerRefundId = "providerRefundId" in input ? input.providerRefundId : null;
    if (providerRefundId && /^[A-Za-z0-9_-]{1,64}$/.test(providerRefundId)) {
      return providerRefundId;
    }
    if (input.refundId && /^[A-Za-z0-9_-]{1,60}$/.test(input.refundId)) {
      return `rf-${input.refundId}`;
    }
    const seed = input.idempotencyKey ?? input.refundId ?? input.providerTradeId;
    return `rf-${createHash("sha256").update(`llx-pay:${seed}`).digest("hex").slice(0, 32)}`;
  }

  /**
   * 自有收款码渠道退款为人工登记：支付中心受理后停在
   * MANUAL_PENDING/CREATED/PENDING，管理员在收款账户人工退回并在
   * LLX Pay 后台登记后才转 SUCCESS。映射为 PENDING（待人工处理）
   * 并标注 manualPending，绝不冒充已到账；查退款对账收敛终态。
   */
  private refundOutcome(result: { status: string; notice?: string }): {
    status: RefundResult["status"];
    notice?: string;
    manualPending?: boolean;
  } {
    if (result.status === "SUCCESS") return { status: "SUCCEEDED" };
    if (result.status === "FAILED") return { status: "FAILED" };
    if (["CREATED", "PENDING", "MANUAL_PENDING", "WAITING_MANUAL"].includes(result.status)) {
      return {
        status: "PENDING",
        manualPending: true,
        notice:
          result.notice ??
          "自有收款码退款待人工登记：请在收款账户人工退回后到 LLX Pay 后台登记，登记成功后系统自动同步退款状态",
      };
    }
    return { status: "PROCESSING", notice: result.notice };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    this.assertCny(input.currency);
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw badRequest("LLX Pay 退款金额必须为正整数（分）");
    }
    const outRefundNo = this.outRefundNo(input);
    try {
      const result = await this.client.refund({
        outTradeNo: input.providerTradeId,
        outRefundNo,
        amountFen: input.amountMinor,
        reason: input.reason?.slice(0, 256),
      });
      return {
        providerRefundId: outRefundNo,
        ...this.refundOutcome(result),
        simulated: this.mode === "TEST",
        integrationMode: this.mode === "TEST" ? "SIMULATED" : "REAL",
      };
    } catch (error) {
      if (
        error instanceof LlxPayApiError &&
        [400, 404, 409, 422].includes(error.status)
      ) {
        return {
          providerRefundId: outRefundNo,
          status: "FAILED",
          simulated: this.mode === "TEST",
          integrationMode: this.mode === "TEST" ? "SIMULATED" : "REAL",
          failureCode: `LLX_PAY_${error.status}`,
          failureMessage: error.message,
        };
      }
      // 网络/5xx：退款可能已受理，抛 504 落 UNKNOWN 查退款对账，
      // 绝不误标失败释放额度后重复退款。
      throw new AppError(504, "LLX_PAY_REFUND_UNKNOWN", "LLX Pay 退款结果未知，请查退款对账", {
        providerRefundId: outRefundNo,
      });
    }
  }

  async queryRefund(input: QueryRefundInput): Promise<RefundResult> {
    const outRefundNo = this.outRefundNo(input);
    const base = {
      providerRefundId: outRefundNo,
      simulated: this.mode === "TEST",
      integrationMode: (this.mode === "TEST" ? "SIMULATED" : "REAL") as IntegrationMode,
    };
    try {
      const result = await this.client.queryRefund(outRefundNo);
      return { ...base, ...this.refundOutcome(result) };
    } catch {
      return { ...base, status: "UNKNOWN" };
    }
  }

  /** 连接测试：/health + 签名查一个不存在订单验证凭证（404=凭证有效）。 */
  async testConnection(): Promise<{ ok: boolean; latencyMs: number; message: string }> {
    const started = Date.now();
    try {
      await this.client.health();
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        message: `LLX Pay 健康检查失败：${error instanceof Error ? error.message : "网络异常"}`,
      };
    }
    try {
      await this.client.queryPayment(`llx-store-probe-${randomBytes(6).toString("hex")}`);
      return { ok: true, latencyMs: Date.now() - started, message: "连接与凭证正常" };
    } catch (error) {
      if (error instanceof LlxPayApiError && error.status === 404) {
        return { ok: true, latencyMs: Date.now() - started, message: "连接与凭证正常" };
      }
      if (error instanceof LlxPayApiError && (error.status === 401 || error.status === 403)) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          message: `LLX Pay 凭证验证失败：${error.message}`,
        };
      }
      return {
        ok: false,
        latencyMs: Date.now() - started,
        message: `LLX Pay 签名查单失败：${error instanceof Error ? error.message : "网络异常"}`,
      };
    }
  }

  private mapError(error: unknown, providerTradeId: string, action: string): unknown {
    if (error instanceof AppError) return error;
    if (error instanceof LlxPayApiError && error.status < 500) {
      return new AppError(502, "LLX_PAY_CREATE_FAILED", `LLX Pay ${action}被拒绝：${error.message}`, {
        providerTradeId,
        llxPayStatus: error.status,
      });
    }
    // 网络超时/5xx：支付中心可能已受理，支付单保持 PENDING
    // 靠查单/通知对账，不误标失败。
    return new AppError(504, "LLX_PAY_CREATE_UNKNOWN", `LLX Pay ${action}结果未知，请查单对账`, {
      providerTradeId,
    });
  }
}

export function simulatedAdapterFor(
  type: SimulatedChannel,
  options: SimulatedAdapterOptions,
): SimulatedGatewayAdapter {
  if (type === "ALIPAY") return new AlipayPaymentAdapter(options);
  if (type === "WECHAT_PAY") return new WechatPayPaymentAdapter(options);
  return new EpayPaymentAdapter(options);
}

export interface ProviderConfigLike {
  type: PaymentProviderType;
  config: unknown;
  encryptedSecret: string | null;
  merchantId: string | null;
}

export interface AdapterFactoryConfig {
  nodeEnv: string;
  mockPaymentSecret?: string;
  dataEncryptionKeyring: EncryptionKeyring;
  /** 支付宝官方模式注入 fetch（测试/出站治理）；缺省直连支付宝网关。 */
  alipayFetch?: AlipayFetch;
  alipayNow?: () => Date;
  /** LLX Pay 出站 fetch（测试注入）；缺省全局 fetch。 */
  llxPayFetch?: LlxPayFetch;
  /** LLX Pay 默认支付中心地址（env LLXP_API_BASE_URL）。 */
  llxpApiBaseUrl?: string;
}

/**
 * 由后台网关配置构造适配器（支付路由与退款服务共用同一工厂，
 * 避免两处口径漂移）。密钥只从加密配置解密，不回退任何主密钥。
 */
export function adapterForProviderConfig(
  provider: ProviderConfigLike,
  config: AdapterFactoryConfig,
): PaymentAdapter {
  const cfg = providerConfigRecord(provider.config);
  if (provider.type === "ALIPAY") {
    const info = integrationInfoFor(provider.type, provider.config, config.nodeEnv, {
      merchantId: provider.merchantId,
      hasSecret: Boolean(provider.encryptedSecret),
    });
    if (info.mode === "REAL") {
      // encryptedSecret 解密结果即应用私钥；构造时再校验私钥可解析，
      // 配置被改坏时下单前明确失败，不产生半可用适配器。
      const privateKey = provider.encryptedSecret
        ? decryptSecret(provider.encryptedSecret, config.dataEncryptionKeyring, "payment-provider-secret")
        : "";
      return new AlipayPaymentAdapter({
        real: true,
        config: provider.config,
        privateKey,
        merchantId: provider.merchantId,
        nodeEnv: config.nodeEnv,
        fetch: config.alipayFetch,
        now: config.alipayNow,
      });
    }
    if (!info.simulated) {
      const blocked = new AlipayPaymentAdapter({ merchantId: provider.merchantId });
      blocked.setIntegration(info);
      return blocked;
    }
    const secret = provider.encryptedSecret
      ? decryptSecret(provider.encryptedSecret, config.dataEncryptionKeyring, "payment-provider-secret")
      : "";
    const scenario = SIMULATED_SCENARIOS.includes(cfg.simulatedScenario as SimulatedScenario)
      ? (cfg.simulatedScenario as SimulatedScenario)
      : "normal";
    return new AlipayPaymentAdapter({
      simulated: true,
      secret,
      merchantId: provider.merchantId,
      scenario,
    });
  }
  if (isSimulatedChannel(provider.type)) {
    const info = integrationInfoFor(provider.type, provider.config, config.nodeEnv);
    if (!info.simulated) {
      return simulatedAdapterFor(provider.type, { simulated: false, merchantId: provider.merchantId });
    }
    const secret = provider.encryptedSecret
      ? decryptSecret(provider.encryptedSecret, config.dataEncryptionKeyring, "payment-provider-secret")
      : "";
    const scenario = SIMULATED_SCENARIOS.includes(cfg.simulatedScenario as SimulatedScenario)
      ? (cfg.simulatedScenario as SimulatedScenario)
      : "normal";
    return simulatedAdapterFor(provider.type, {
      simulated: true,
      secret,
      merchantId: provider.merchantId,
      scenario,
    });
  }
  if (provider.type === "LLX_PAY") {
    const secret = provider.encryptedSecret
      ? decryptSecret(provider.encryptedSecret, config.dataEncryptionKeyring, "payment-provider-secret")
      : "";
    return new LlxPayPaymentAdapter({
      config: provider.config,
      merchantId: provider.merchantId,
      secret,
      defaultBaseUrl: config.llxpApiBaseUrl,
      fetch: config.llxPayFetch,
    });
  }
  if (provider.type === "QR_CODE") {
    return new QrCodePaymentAdapter(typeof cfg.qrCodeUrl === "string" ? cfg.qrCodeUrl : "");
  }
  const secret = provider.encryptedSecret
    ? decryptSecret(provider.encryptedSecret, config.dataEncryptionKeyring, "payment-provider-secret")
    : config.mockPaymentSecret;
  if (!secret) {
    throw new AppError(501, "MOCK_PAYMENT_NOT_CONFIGURED", "Mock 支付未配置 MOCK_PAYMENT_SECRET");
  }
  return new MockPaymentAdapter(secret);
}

/**
 * 易支付常见 MD5 签名工具（历史保留）：仅为参数排序/拼接的通用工具，
 * 不同服务商规则不一，未经服务商文档确认不得用于真实下单或验签。
 */
export function epayMd5Signature(params: Record<string, string>, secret: string): string {
  const canonical = Object.entries(params)
    .filter(([key, value]) => key !== "sign" && key !== "sign_type" && value !== "")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  return createHash("md5").update(`${canonical}${secret}`).digest("hex");
}
