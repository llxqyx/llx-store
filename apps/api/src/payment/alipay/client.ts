import {
  signParams,
  verifyContent,
  type AlipayParams,
} from "./sign.js";
import {
  resolveAlipayCertificates,
  type AlipayCertificateConfig,
  type ResolvedAlipayCertificates,
} from "./cert.js";

export type { AlipayCertificateConfig } from "./cert.js";

/**
 * 支付宝开放平台官方接口客户端（电脑网站支付 / 手机网站支付 /
 * 当面付预下单 / 交易查询 / 退款 / 退款查询）。
 *
 * - 电脑、手机网站支付为页面跳转型接口：本模块只生成带签名的
 *   网关跳转 URL，由调用方重定向用户浏览器，不发起服务端请求。
 * - 预下单、查询、退款、退款查询为服务端接口：以
 *   application/x-www-form-urlencoded POST 网关，并对响应节点
 *   原始 JSON 串做 RSA2 验签后才返回。
 * - 金额入参一律为分（整数），出口转换为支付宝要求的元字符串；
 *   响应金额一律解析回分。禁止用浮点数传递金额。
 * - fetch 可注入，便于单元测试与统一出站 HTTP 治理（代理、日志、
 *   超时策略由注入方决定）。
 * - 环境默认为沙箱；正式环境必须显式传 environment: "production"
 *   或显式传 gateway，避免误连正式网关。
 */

export const ALIPAY_GATEWAY_PRODUCTION =
  "https://openapi.alipay.com/gateway.do";
export const ALIPAY_GATEWAY_SANDBOX =
  "https://openapi-sandbox.dl.alipaydev.com/gateway.do";

export type AlipayEnvironment = "sandbox" | "production";

export function alipayGateway(environment: AlipayEnvironment): string {
  return environment === "production"
    ? ALIPAY_GATEWAY_PRODUCTION
    : ALIPAY_GATEWAY_SANDBOX;
}

/** 分转元字符串，如 1234 -> "12.34"、5 -> "0.05"。 */
export function minorToYuan(minor: number): string {
  if (!Number.isSafeInteger(minor) || minor < 0) {
    throw new Error(`金额（分）必须是非负安全整数，收到：${minor}`);
  }
  const yuan = Math.trunc(minor / 100);
  const fraction = minor % 100;
  return `${yuan}.${String(fraction).padStart(2, "0")}`;
}

/**
 * 元字符串转分，如 "12.34" -> 1234、"12.3" -> 1230、"12" -> 1200。
 * 只接受最多两位小数的非负十进制字符串，拒绝科学计数法、千分位
 * 分隔符与负数；解析全程字符串运算，不经过浮点数。
 */
export function yuanToMinor(yuan: string): number {
  const text = yuan.trim();
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) {
    throw new Error(`金额（元）格式不合法：${yuan}`);
  }
  const minor =
    BigInt(match[1]) * 100n + BigInt((match[2] ?? "").padEnd(2, "0") || "0");
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`金额（元）超出可表示范围：${yuan}`);
  }
  return Number(minor);
}

/** 支付宝 timestamp 格式：yyyy-MM-dd HH:mm:ss（Asia/Shanghai）。 */
export function formatAlipayTimestamp(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`;
}

/** 注入用 fetch 的最小结构，避免依赖 DOM lib 类型。 */
export interface AlipayFetchResponse {
  status: number;
  text(): Promise<string>;
}
export type AlipayFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
) => Promise<AlipayFetchResponse>;

export interface AlipayClientConfig {
  /** 开放平台应用 app_id。 */
  appId: string;
  /** 应用私钥（PEM 或无头尾 Base64）。 */
  privateKey: string;
  /** 支付宝公钥（PEM 或无头尾 Base64），用于响应与通知验签。证书模式可留空，由支付宝公钥证书提取。 */
  alipayPublicKey?: string;
  /** 证书模式三张证书；提供时请求携带 app_cert_sn / alipay_root_cert_sn。 */
  certificates?: AlipayCertificateConfig;
  /** 默认沙箱；正式环境必须显式指定。gateway 优先于本字段。 */
  environment?: AlipayEnvironment;
  /** 显式网关地址，覆盖 environment。 */
  gateway?: string;
  /** 默认异步通知地址，可被单次调用覆盖。 */
  notifyUrl?: string;
  /** 默认同步跳转地址，可被单次调用覆盖。 */
  returnUrl?: string;
  /** 服务商代商户调用时的 app_auth_token。 */
  appAuthToken?: string;
  /** 注入的 fetch；不传时使用全局 fetch。 */
  fetch?: AlipayFetch;
  /** 注入时钟，便于测试固定 timestamp。 */
  now?: () => Date;
  /** 服务端接口超时（毫秒），默认 15000；传 0 表示不设超时。 */
  timeoutMs?: number;
}

/** 支付宝接口返回的业务错误（code 非 10000 或 error_response）。 */
export class AlipayApiError extends Error {
  readonly code: string;
  readonly subCode: string;
  readonly subMsg: string;
  readonly raw: Record<string, unknown>;

  constructor(raw: Record<string, unknown>) {
    const code = String(raw.code ?? "");
    const subCode = String(raw.sub_code ?? "");
    const subMsg = String(raw.sub_msg ?? raw.msg ?? "");
    super(
      `支付宝接口调用失败 code=${code}` +
        (subCode ? ` sub_code=${subCode}` : "") +
        (subMsg ? ` sub_msg=${subMsg}` : ""),
    );
    this.name = "AlipayApiError";
    this.code = code;
    this.subCode = subCode;
    this.subMsg = subMsg;
    this.raw = raw;
  }
}

/** 响应验签失败或响应结构不合法。 */
export class AlipayResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlipayResponseError";
  }
}

export interface AlipayPayInput {
  /** 商户订单号，同一商户下唯一，最长 64 字符。 */
  outTradeNo: string;
  /** 订单金额（分），必须大于 0。 */
  totalAmountMinor: number;
  /** 订单标题。 */
  subject: string;
  body?: string;
  /** 订单超时时间，如 "30m"、"1d"，口径见官方文档。 */
  timeoutExpress?: string;
  /** 公用回传参数，异步通知原样返回（需自行 URL 编码后传入）。 */
  passbackParams?: string;
  notifyUrl?: string;
  returnUrl?: string;
  /** 透传到 biz_content 的额外官方字段，调用方负责字段合法性。 */
  extraBizContent?: Record<string, unknown>;
}

export interface AlipayWapPayInput extends AlipayPayInput {
  /** 用户付款中途退出返回的地址。 */
  quitUrl?: string;
}

export interface AlipayPrecreateResult {
  outTradeNo: string;
  /** 二维码码串，调用方自行生成二维码图片。 */
  qrCode: string;
  raw: Record<string, unknown>;
}

export type AlipayTradeStatus =
  | "WAIT_BUYER_PAY"
  | "TRADE_CLOSED"
  | "TRADE_SUCCESS"
  | "TRADE_FINISHED"
  | (string & {});

export interface AlipayQueryResult {
  outTradeNo: string;
  tradeNo: string;
  tradeStatus: AlipayTradeStatus;
  totalAmountMinor: number | null;
  buyerLogonId: string;
  sendPayDate: string;
  raw: Record<string, unknown>;
}

export interface AlipayRefundInput {
  outTradeNo?: string;
  tradeNo?: string;
  /** 退款金额（分），必须大于 0。 */
  refundAmountMinor: number;
  /** 退款请求号，同一笔退款重试必须相同（幂等键），最长 64 字符。 */
  outRequestNo: string;
  refundReason?: string;
}

export interface AlipayRefundResult {
  outTradeNo: string;
  tradeNo: string;
  /** Y 表示本次请求发生了资金变化，N 表示未发生（如重复请求）。 */
  fundChange: string;
  refundFeeMinor: number | null;
  gmtRefundPay: string;
  raw: Record<string, unknown>;
}

export interface AlipayRefundQueryResult {
  outTradeNo: string;
  tradeNo: string;
  outRequestNo: string;
  /** REFUND_SUCCESS 表示退款成功；为空表示退款处理中或未成功。 */
  refundStatus: string;
  totalAmountMinor: number | null;
  refundAmountMinor: number | null;
  raw: Record<string, unknown>;
}

function requireText(value: string, field: string): string {
  const text = value?.trim();
  if (!text) throw new Error(`${field} 不能为空`);
  return text;
}

function requirePositiveMinor(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${field} 必须是大于 0 的整数（分），收到：${value}`);
  }
  return value;
}

function parseOptionalMinor(value: unknown): number | null {
  if (typeof value !== "string" || !value) return null;
  try {
    return yuanToMinor(value);
  } catch {
    return null;
  }
}

/**
 * 从响应原文中截取某个顶层键对应的原始 JSON 值字符串。
 * 响应验签必须使用支付宝返回的原始串，重新序列化会因字段顺序、
 * 转义差异导致验签失败，故此处按 JSON 结构扫描截取，不做解析重组。
 */
export function extractRawJsonValue(body: string, key: string): string | null {
  const keyToken = `"${key}"`;
  const keyIndex = body.indexOf(keyToken);
  if (keyIndex < 0) return null;
  let index = keyIndex + keyToken.length;
  while (index < body.length && /\s/.test(body[index])) index += 1;
  if (body[index] !== ":") return null;
  index += 1;
  while (index < body.length && /\s/.test(body[index])) index += 1;
  const start = index;
  const first = body[index];
  if (first === '"') {
    index += 1;
    while (index < body.length) {
      if (body[index] === "\\") index += 2;
      else if (body[index] === '"') return body.slice(start, index + 1);
      else index += 1;
    }
    return null;
  }
  if (first !== "{" && first !== "[") {
    // 数字、布尔、null：读到分隔符为止。
    while (index < body.length && !/[\s,}]/.test(body[index])) index += 1;
    return body.slice(start, index) || null;
  }
  let depth = 0;
  let inString = false;
  while (index < body.length) {
    const char = body[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) return body.slice(start, index + 1);
    }
    index += 1;
  }
  return null;
}

export class AlipayClient {
  readonly gateway: string;
  private readonly config: AlipayClientConfig;
  private readonly fetchImpl: AlipayFetch;
  private readonly certificates: ResolvedAlipayCertificates | null;
  private readonly verifyPublicKey: string;

  constructor(config: AlipayClientConfig) {
    requireText(config.appId, "appId");
    requireText(config.privateKey, "privateKey");
    this.certificates = config.certificates
      ? resolveAlipayCertificates(config.certificates)
      : null;
    this.verifyPublicKey =
      this.certificates?.alipayPublicKey ??
      requireText(config.alipayPublicKey ?? "", "alipayPublicKey");
    this.config = config;
    this.gateway =
      config.gateway ?? alipayGateway(config.environment ?? "sandbox");
    const injected = config.fetch;
    this.fetchImpl =
      injected ??
      ((url, init) =>
        globalThis.fetch(url, init) as Promise<AlipayFetchResponse>);
  }

  /**
   * 组装公共请求参数并签名。返回的参数集合即提交给网关的全部
   * 参数（含 sign），供跳转 URL 拼装与服务端 POST 共用。
   */
  buildSignedParams(
    method: string,
    bizContent: Record<string, unknown>,
    options: { notifyUrl?: string; returnUrl?: string } = {},
  ): Record<string, string> {
    const params: AlipayParams = {
      app_id: this.config.appId,
      method,
      format: "JSON",
      charset: "utf-8",
      sign_type: "RSA2",
      timestamp: formatAlipayTimestamp(
        this.config.now ? this.config.now() : new Date(),
      ),
      version: "1.0",
      biz_content: JSON.stringify(bizContent),
    };
    const notifyUrl = options.notifyUrl ?? this.config.notifyUrl;
    const returnUrl = options.returnUrl ?? this.config.returnUrl;
    if (notifyUrl) params.notify_url = notifyUrl;
    if (returnUrl) params.return_url = returnUrl;
    if (this.config.appAuthToken) {
      params.app_auth_token = this.config.appAuthToken;
    }
    if (this.certificates) {
      params.app_cert_sn = this.certificates.appCertSn;
      params.alipay_root_cert_sn = this.certificates.alipayRootCertSn;
    }
    params.sign = signParams(params, this.config.privateKey);
    return params as Record<string, string>;
  }

  private buildRedirectUrl(
    method: string,
    bizContent: Record<string, unknown>,
    options: { notifyUrl?: string; returnUrl?: string },
  ): string {
    const params = this.buildSignedParams(method, bizContent, options);
    return `${this.gateway}?${new URLSearchParams(params).toString()}`;
  }

  /** 电脑网站支付 alipay.trade.page.pay 跳转 URL。 */
  buildPagePayUrl(input: AlipayPayInput): string {
    return this.buildRedirectUrl(
      "alipay.trade.page.pay",
      this.payBizContent(input, "FAST_INSTANT_TRADE_PAY"),
      { notifyUrl: input.notifyUrl, returnUrl: input.returnUrl },
    );
  }

  /** 手机网站支付 alipay.trade.wap.pay 跳转 URL。 */
  buildWapPayUrl(input: AlipayWapPayInput): string {
    const bizContent = this.payBizContent(input, "QUICK_WAP_WAY");
    if (input.quitUrl) bizContent.quit_url = input.quitUrl;
    return this.buildRedirectUrl("alipay.trade.wap.pay", bizContent, {
      notifyUrl: input.notifyUrl,
      returnUrl: input.returnUrl,
    });
  }

  private payBizContent(
    input: AlipayPayInput,
    productCode: string,
  ): Record<string, unknown> {
    const bizContent: Record<string, unknown> = {
      ...input.extraBizContent,
      out_trade_no: requireText(input.outTradeNo, "outTradeNo"),
      total_amount: minorToYuan(
        requirePositiveMinor(input.totalAmountMinor, "totalAmountMinor"),
      ),
      subject: requireText(input.subject, "subject"),
      product_code: productCode,
    };
    if (input.body) bizContent.body = input.body;
    if (input.timeoutExpress) {
      bizContent.timeout_express = input.timeoutExpress;
    }
    if (input.passbackParams) {
      bizContent.passback_params = input.passbackParams;
    }
    return bizContent;
  }

  /** 当面付预下单 alipay.trade.precreate，返回二维码码串。 */
  async precreate(input: AlipayPayInput): Promise<AlipayPrecreateResult> {
    const bizContent: Record<string, unknown> = {
      ...input.extraBizContent,
      out_trade_no: requireText(input.outTradeNo, "outTradeNo"),
      total_amount: minorToYuan(
        requirePositiveMinor(input.totalAmountMinor, "totalAmountMinor"),
      ),
      subject: requireText(input.subject, "subject"),
    };
    if (input.body) bizContent.body = input.body;
    if (input.timeoutExpress) {
      bizContent.timeout_express = input.timeoutExpress;
    }
    const raw = await this.execute("alipay.trade.precreate", bizContent, {
      notifyUrl: input.notifyUrl,
    });
    return {
      outTradeNo: String(raw.out_trade_no ?? input.outTradeNo),
      qrCode: String(raw.qr_code ?? ""),
      raw,
    };
  }

  /** 交易查询 alipay.trade.query，outTradeNo 与 tradeNo 至少传一个。 */
  async query(input: {
    outTradeNo?: string;
    tradeNo?: string;
  }): Promise<AlipayQueryResult> {
    const bizContent = this.tradeRefBizContent(input);
    const raw = await this.execute("alipay.trade.query", bizContent);
    return {
      outTradeNo: String(raw.out_trade_no ?? ""),
      tradeNo: String(raw.trade_no ?? ""),
      tradeStatus: String(raw.trade_status ?? ""),
      totalAmountMinor: parseOptionalMinor(raw.total_amount),
      buyerLogonId: String(raw.buyer_logon_id ?? ""),
      sendPayDate: String(raw.send_pay_date ?? ""),
      raw,
    };
  }

  /** 统一收单交易退款 alipay.trade.refund。 */
  async refund(input: AlipayRefundInput): Promise<AlipayRefundResult> {
    const bizContent: Record<string, unknown> = {
      ...this.tradeRefBizContent(input),
      refund_amount: minorToYuan(
        requirePositiveMinor(input.refundAmountMinor, "refundAmountMinor"),
      ),
      out_request_no: requireText(input.outRequestNo, "outRequestNo"),
    };
    if (input.refundReason) bizContent.refund_reason = input.refundReason;
    const raw = await this.execute("alipay.trade.refund", bizContent);
    return {
      outTradeNo: String(raw.out_trade_no ?? ""),
      tradeNo: String(raw.trade_no ?? ""),
      fundChange: String(raw.fund_change ?? ""),
      refundFeeMinor: parseOptionalMinor(raw.refund_fee),
      gmtRefundPay: String(raw.gmt_refund_pay ?? ""),
      raw,
    };
  }

  /** 统一收单交易退款查询 alipay.trade.fastpay.refund.query。 */
  async refundQuery(input: {
    outTradeNo?: string;
    tradeNo?: string;
    outRequestNo: string;
  }): Promise<AlipayRefundQueryResult> {
    const bizContent: Record<string, unknown> = {
      ...this.tradeRefBizContent(input),
      out_request_no: requireText(input.outRequestNo, "outRequestNo"),
    };
    const raw = await this.execute(
      "alipay.trade.fastpay.refund.query",
      bizContent,
    );
    return {
      outTradeNo: String(raw.out_trade_no ?? ""),
      tradeNo: String(raw.trade_no ?? ""),
      outRequestNo: String(raw.out_request_no ?? input.outRequestNo),
      refundStatus: String(raw.refund_status ?? ""),
      totalAmountMinor: parseOptionalMinor(raw.total_amount),
      refundAmountMinor: parseOptionalMinor(raw.refund_amount),
      raw,
    };
  }

  private tradeRefBizContent(input: {
    outTradeNo?: string;
    tradeNo?: string;
  }): Record<string, unknown> {
    const bizContent: Record<string, unknown> = {};
    if (input.outTradeNo) bizContent.out_trade_no = input.outTradeNo;
    if (input.tradeNo) bizContent.trade_no = input.tradeNo;
    if (!bizContent.out_trade_no && !bizContent.trade_no) {
      throw new Error("outTradeNo 与 tradeNo 至少传一个");
    }
    return bizContent;
  }

  /**
   * 服务端接口通用执行：签名、POST、响应验签、业务码检查。
   * 返回响应节点对象（如 alipay_trade_query_response 的内容）。
   */
  async execute(
    method: string,
    bizContent: Record<string, unknown>,
    options: { notifyUrl?: string; returnUrl?: string } = {},
  ): Promise<Record<string, unknown>> {
    const params = this.buildSignedParams(method, bizContent, options);
    const timeoutMs = this.config.timeoutMs ?? 15_000;
    const controller =
      timeoutMs > 0 ? new AbortController() : undefined;
    const timer = controller
      ? setTimeout(() => controller.abort(), timeoutMs)
      : undefined;
    let response: AlipayFetchResponse;
    try {
      response = await this.fetchImpl(this.gateway, {
        method: "POST",
        headers: {
          "content-type":
            "application/x-www-form-urlencoded;charset=utf-8",
        },
        body: new URLSearchParams(params).toString(),
        signal: controller?.signal,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
    const body = await response.text();
    if (response.status < 200 || response.status >= 300) {
      throw new AlipayResponseError(
        `支付宝网关 HTTP 状态异常：${response.status}`,
      );
    }
    return this.parseAndVerifyResponse(method, body);
  }

  private parseAndVerifyResponse(
    method: string,
    body: string,
  ): Record<string, unknown> {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(body) as Record<string, unknown>;
    } catch {
      throw new AlipayResponseError("支付宝网关响应不是合法 JSON");
    }
    const responseKey = `${method.replace(/\./g, "_")}_response`;
    const nodeKey =
      responseKey in parsed
        ? responseKey
        : "error_response" in parsed
          ? "error_response"
          : null;
    if (!nodeKey) {
      throw new AlipayResponseError(
        `支付宝网关响应缺少 ${responseKey} 节点`,
      );
    }
    const signature = parsed.sign;
    const rawNode = extractRawJsonValue(body, nodeKey);
    if (typeof signature !== "string" || !signature || !rawNode) {
      throw new AlipayResponseError("支付宝网关响应缺少签名");
    }
    if (
      !verifyContent(rawNode, signature, this.verifyPublicKey)
    ) {
      throw new AlipayResponseError("支付宝网关响应验签失败");
    }
    if (
      this.certificates &&
      typeof parsed.alipay_cert_sn === "string" &&
      parsed.alipay_cert_sn &&
      parsed.alipay_cert_sn !== this.certificates.alipayCertSn
    ) {
      throw new AlipayResponseError(
        "支付宝网关响应 alipay_cert_sn 与配置的支付宝公钥证书不一致",
      );
    }
    const node = parsed[nodeKey] as Record<string, unknown>;
    if (nodeKey === "error_response" || String(node.code ?? "") !== "10000") {
      throw new AlipayApiError(node);
    }
    return node;
  }
}
