import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { AppError, badRequest } from "./errors.js";
import { decryptSecret, type EncryptionKeyring } from "./secret.js";

/**
 * 支付适配器统一接口（第三阶段）。
 *
 * 渠道：MOCK（测试）、QR_CODE（码支付，人工核对到账）、EPAY（易支付）、
 * ALIPAY（支付宝）、WECHAT_PAY（微信支付）。五者共用同一接口：
 * 下单 createPayment、查单 queryPayment、回调验签/解析
 * verifyWebhook/parseCallback、退款 refund、查退款 queryRefund。
 *
 * 真实联调状态（BLOCKED 标记，禁止把模拟说成真实支付）：
 * - 支付宝 / 微信支付 / 易支付的真实协议均未联调：没有官方文档版本确认、
 *   沙箱/生产商户号、证书与密钥、回调地址白名单等资料，真实模式一律
 *   返回 501 REAL_INTEGRATION_BLOCKED，不虚构任何一家服务商的协议字段。
 * - 三者仅提供「模拟模式」：配置 integrationMode="SIMULATED" 且非生产
 *   环境时，用本系统内部的 HMAC-SHA256 模拟签名（与支付宝 RSA2、微信
 *   支付 API v3、易支付各服务商签名均无关）跑通下单/查询/回调/退款的
 *   状态机与幂等逻辑。模拟网关状态只存在于本进程内存，重启即失，
 *   不产生任何真实资金变动，生产环境强制禁用。
 * - 码支付为人工核对到账（MANUAL_CONFIRMATION），无自动回调，
 *   verifyWebhook 恒为 false，不伪装自动支付。
 */

export type PaymentProviderType = "MOCK" | "EPAY" | "QR_CODE" | "ALIPAY" | "WECHAT_PAY";
export type SimulatedChannel = "EPAY" | "ALIPAY" | "WECHAT_PAY";

export const PAYMENT_PROVIDER_TYPES: PaymentProviderType[] = [
  "MOCK",
  "EPAY",
  "QR_CODE",
  "ALIPAY",
  "WECHAT_PAY",
];

export const SIMULATED_CHANNELS: SimulatedChannel[] = ["EPAY", "ALIPAY", "WECHAT_PAY"];

export type IntegrationMode = "SIMULATED" | "MANUAL" | "BLOCKED";

export interface PaymentIntegrationInfo {
  /** 当前适配器实际运行模式。 */
  mode: IntegrationMode;
  /** 真实资金联调状态：BLOCKED 表示未取得资料、未联调，禁止启用真实收款。 */
  realIntegration: "BLOCKED" | "MANUAL_CONFIRMATION" | "NOT_APPLICABLE";
  simulated: boolean;
  blockedReason?: string;
  requiredForRealIntegration: string[];
}

const REAL_INTEGRATION_REQUIREMENTS: Record<SimulatedChannel, string[]> = {
  ALIPAY: [
    "支付宝开放平台应用 APPID 与签约产品（电脑网站/手机网站/当面付）确认",
    "应用私钥、支付宝公钥或证书（RSA2）及沙箱环境凭据",
    "官方接口文档版本：下单、查单、退款、查退款、异步通知字段与验签规则",
    "公网 HTTPS 回调地址与沙箱下单/回调/退款到账联调记录",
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
};

export function isSimulatedChannel(type: string): type is SimulatedChannel {
  return (SIMULATED_CHANNELS as string[]).includes(type);
}

/** 网关配置 JSON 中与适配器相关的字段（其余字段原样保留在配置里）。 */
export interface ProviderAdapterConfig {
  integrationMode?: unknown;
  simulatedScenario?: unknown;
  qrCodeUrl?: unknown;
  [key: string]: unknown;
}

export function providerConfigRecord(config: unknown): ProviderAdapterConfig {
  return config && typeof config === "object" && !Array.isArray(config)
    ? (config as ProviderAdapterConfig)
    : {};
}

/**
 * 由网关类型 + 配置 + 环境推导集成状态。生产环境下支付宝/微信/易支付
 * 恒为 BLOCKED（模拟模式被强制关闭），与适配器实际行为一致，
 * 供后台列表、支付方式列表与报告统一引用，避免各处口径漂移。
 */
export function integrationInfoFor(
  type: PaymentProviderType,
  config: unknown,
  nodeEnv: string,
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
  const simulated = cfg.integrationMode === "SIMULATED" && nodeEnv !== "production";
  return {
    mode: simulated ? "SIMULATED" : "BLOCKED",
    realIntegration: "BLOCKED",
    simulated,
    blockedReason: `${CHANNEL_LABEL[type]}真实联调未完成（BLOCKED）：未取得官方文档、商户凭据与沙箱联调记录，禁止真实收款；当前仅支持非生产环境的内部模拟签名流程。`,
    requiredForRealIntegration: REAL_INTEGRATION_REQUIREMENTS[type],
  };
}

/**
 * 启用网关前的统一校验（后台新建/修改共用）：
 * - MOCK 生产禁止启用（既有口径）；
 * - 支付宝/微信/易支付生产禁止启用；非生产启用必须显式选择模拟模式
 *   并已配置模拟签名密钥，否则明确拒绝而不是启用后下单才失败。
 */
export function assertProviderEnableAllowed(input: {
  type: PaymentProviderType;
  enabled: boolean;
  config: unknown;
  nodeEnv: string;
  hasSecret: boolean;
}): void {
  if (!input.enabled) return;
  if (input.type === "MOCK" && input.nodeEnv === "production") {
    throw badRequest("生产环境不能启用 Mock 支付");
  }
  if (!isSimulatedChannel(input.type)) return;
  const label = CHANNEL_LABEL[input.type];
  if (input.nodeEnv === "production") {
    throw new AppError(
      400,
      "REAL_INTEGRATION_BLOCKED",
      `${label}真实联调未完成（BLOCKED），生产环境禁止启用；取得官方文档、商户凭据并完成沙箱联调后另行评审上线。`,
    );
  }
  const cfg = providerConfigRecord(input.config);
  if (cfg.integrationMode !== "SIMULATED") {
    throw new AppError(
      400,
      "REAL_INTEGRATION_BLOCKED",
      `${label}真实联调未完成（BLOCKED）；如需在非生产环境验证流程，请将配置 integrationMode 设为 SIMULATED（内部模拟签名，不产生真实资金）。`,
    );
  }
  if (!input.hasSecret) {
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
}

export interface CreatePaymentResult {
  providerTradeId: string;
  checkoutUrl: string;
  expiresAt: Date;
  simulated: boolean;
  integrationMode: IntegrationMode;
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
}

export interface RefundInput {
  providerTradeId: string;
  amountMinor: number;
  currency: string;
  reason?: string;
  /** 本地退款单 id 与退款幂等键：网关侧防重复提交的依据。 */
  refundId?: string;
  idempotencyKey?: string;
}

export interface RefundResult {
  providerRefundId: string | null;
  status: "SUCCEEDED" | "PROCESSING" | "PENDING" | "FAILED" | "UNKNOWN";
  simulated: boolean;
  integrationMode: IntegrationMode;
  failureCode?: string;
  failureMessage?: string;
}

export interface QueryRefundInput {
  providerTradeId: string;
  providerRefundId?: string | null;
  refundId?: string;
  idempotencyKey?: string;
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
  queryPayment(providerTradeId: string): Promise<QueryPaymentResult>;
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

  protected get label(): string {
    return CHANNEL_LABEL[this.type];
  }

  protected assertSimulated(): void {
    if (!this.integration.simulated) {
      throw new AppError(
        501,
        "REAL_INTEGRATION_BLOCKED",
        `${this.label}真实联调未完成（BLOCKED）：请先取得官方文档、商户凭据并完成沙箱联调；非生产环境可启用 integrationMode=SIMULATED 的内部模拟流程。`,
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

export class AlipayPaymentAdapter extends SimulatedGatewayAdapter {
  readonly type = "ALIPAY" as const;
  constructor(options: SimulatedAdapterOptions = {}) {
    super(options);
    this.finalizeIntegration();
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
