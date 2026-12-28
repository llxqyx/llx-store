import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * LLX Pay 标准 API 客户端（独立支付中心，见 llx-pay/docs/API接口文档.md）。
 *
 * 认证：HMAC-SHA256。请求头 x-llxp-credential / x-llxp-timestamp
 * （秒，±300s）/ x-llxp-nonce / x-llxp-sign，签名串为
 * METHOD\nPATH\nTIMESTAMP\nNONCE\nSHA256(body) 的 HMAC hex。
 * 商户由凭证决定，请求中不传 merchant_id。
 * 响应信封 {code:0,msg:"success",data:{...}}，失败 code 为 HTTP 状态码。
 *
 * 支付成功通知（LLX Pay → 商户 notify_url）：POST JSON
 * {event:"PAY_SUCCESS",order_no,out_trade_no,merchant_id,amount_fen,
 * status,paid_at}，头 x-llxp-timestamp / x-llxp-sign（nonce=order_no），
 * 签名串同上（PATH 为 notify_url 的 pathname，body 为原始报文）。
 * 自有收款码渠道客户提交凭证待核验时发 PAY_PROOF_SUBMITTED（同签名），
 * Store 据此提醒管理员去 LLX Pay 后台核验；核验通过后另发 PAY_SUCCESS 入账。
 * LLX Pay 当前不发退款通知，退款状态以查退款对账为准。
 */

export type LlxPayFetch = typeof fetch;

export class LlxPayApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function llxPaySha256(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

export function signLlxPayRequest(input: {
  secret: string;
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  body: string;
}): string {
  const canonical = [
    input.method.toUpperCase(),
    input.path,
    input.timestamp,
    input.nonce,
    llxPaySha256(input.body),
  ].join("\n");
  return createHmac("sha256", input.secret).update(canonical).digest("hex");
}

function signatureMatches(expectedHex: string, actualHex: string): boolean {
  // 严格校验十六进制格式，拒绝 "正确签名+zz" 之类变形签名。
  if (!/^[0-9a-f]{64}$/i.test(actualHex)) return false;
  const expected = Buffer.from(expectedHex, "hex");
  const actual = Buffer.from(actualHex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export interface LlxPayNotifyPayload {
  event: string;
  order_no: string;
  out_trade_no: string;
  merchant_id: string | number;
  amount_fen: number;
  status: string;
  paid_at?: string | null;
  /** 渠道代码（如 TEST 测试通道 / 自有收款码渠道）；下发时与支付单创建模式核对。 */
  channel_code?: string | null;
}

/**
 * 通知验签（纯函数，无副作用）：时间戳 ±300s、nonce=order_no、
 * body 必须为原始报文（重序列化可能改变字节导致验签失败）。
 */
export function verifyLlxPayNotify(input: {
  secret: string;
  path: string;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: string;
  orderNo: string;
  now?: number;
}): boolean {
  const { timestamp, signature } = input;
  if (!timestamp || !signature) return false;
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1000);
  if (Math.abs(nowSeconds - Number(timestamp)) > 300) return false;
  const expected = signLlxPayRequest({
    secret: input.secret,
    method: "POST",
    path: input.path,
    timestamp,
    nonce: input.orderNo,
    body: input.rawBody,
  });
  return signatureMatches(expected, signature);
}

export interface LlxPayCreateResult {
  order_no: string;
  out_trade_no: string;
  status: string;
  amount_fen: number;
  channel_code: string | null;
  duplicated?: boolean;
  dispatch: {
    type?: string;
    pay_url?: string;
    test_pay_url?: string;
    notice?: string;
  } | null;
}

export interface LlxPayQueryResult {
  order_no: string;
  out_trade_no: string;
  status: string;
  amount_fen: number;
  channel_code: string | null;
  paid_at: string | null;
  upstream_trade_no: string | null;
}

export interface LlxPayRefundResult {
  refund_no: string;
  status: string;
  amount_fen?: number;
  duplicated?: boolean;
  notice?: string;
}

export interface LlxPayProvisionResult {
  merchant_id: string;
  merchant_no: string;
  credential_id: string | null;
  /** 仅新建时返回一次；已有商户为 null。 */
  api_secret: string | null;
  epay_key: string | null;
  created: boolean;
}

const DEFAULT_TIMEOUT_MS = 10_000;

export class LlxPayClient {
  readonly baseUrl: string;
  private readonly credentialId: string;
  private readonly secret: string;
  private readonly fetchImpl: LlxPayFetch;
  private readonly timeoutMs: number;

  constructor(input: {
    baseUrl: string;
    credentialId: string;
    secret: string;
    fetch?: LlxPayFetch;
    timeoutMs?: number;
  }) {
    this.baseUrl = input.baseUrl.replace(/\/$/, "");
    this.credentialId = input.credentialId;
    this.secret = input.secret;
    this.fetchImpl = input.fetch ?? fetch;
    this.timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private async call<T>(method: string, path: string, payload?: unknown): Promise<T> {
    const body = payload === undefined ? "" : JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(8).toString("hex");
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-llxp-credential": this.credentialId,
        "x-llxp-timestamp": timestamp,
        "x-llxp-nonce": nonce,
        "x-llxp-sign": signLlxPayRequest({
          secret: this.secret, method, path, timestamp, nonce, body,
        }),
      },
      body: body || undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const json = (await response.json().catch(() => null)) as
      | { code?: number; msg?: string; data?: T }
      | null;
    if (!response.ok || !json || json.code !== 0) {
      throw new LlxPayApiError(
        response.status,
        json?.msg || `LLX Pay HTTP ${response.status}`,
      );
    }
    return json.data as T;
  }

  async health(): Promise<{ status?: string; version?: string }> {
    const response = await this.fetchImpl(`${this.baseUrl}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const json = (await response.json().catch(() => null)) as
      | { code?: number; msg?: string; data?: { status?: string; version?: string } }
      | null;
    if (!response.ok || !json || json.code !== 0) {
      throw new LlxPayApiError(response.status, json?.msg || `LLX Pay HTTP ${response.status}`);
    }
    return json.data ?? {};
  }

  createPayment(input: {
    outTradeNo: string;
    subject: string;
    amountFen: number;
    payType: "alipay" | "wxpay";
    notifyUrl: string;
    returnUrl?: string;
  }): Promise<LlxPayCreateResult> {
    return this.call<LlxPayCreateResult>("POST", "/api/v1/payments", {
      out_trade_no: input.outTradeNo,
      subject: input.subject,
      amount_fen: input.amountFen,
      pay_type: input.payType,
      notify_url: input.notifyUrl,
      return_url: input.returnUrl,
    });
  }

  queryPayment(outTradeNo: string): Promise<LlxPayQueryResult> {
    return this.call<LlxPayQueryResult>(
      "GET",
      `/api/v1/payments/${encodeURIComponent(outTradeNo)}`,
    );
  }

  closePayment(outTradeNo: string): Promise<{ order_no: string; status: string }> {
    return this.call("POST", `/api/v1/payments/${encodeURIComponent(outTradeNo)}/close`, {});
  }

  refund(input: {
    outTradeNo: string;
    outRefundNo: string;
    amountFen: number;
    reason?: string;
  }): Promise<LlxPayRefundResult> {
    return this.call<LlxPayRefundResult>("POST", "/api/v1/refunds", {
      out_trade_no: input.outTradeNo,
      out_refund_no: input.outRefundNo,
      amount_fen: input.amountFen,
      reason: input.reason,
    });
  }

  queryRefund(outRefundNo: string): Promise<LlxPayRefundResult> {
    return this.call<LlxPayRefundResult>(
      "GET",
      `/api/v1/refunds/${encodeURIComponent(outRefundNo)}`,
    );
  }
}

/**
 * 商户自动开通（服务接口）：POST /provision/merchants，头
 * x-llxp-provision-token。external_ref 幂等；已有商户 api_secret
 * 为 null（密钥只在新建时返回一次）。
 */
export async function provisionLlxPayMerchant(input: {
  baseUrl: string;
  provisionToken: string;
  externalRef: string;
  name: string;
  parentExternalRef?: string | null;
  merchantType?: "HEADQUARTERS" | "BRANCH" | "MERCHANT";
  fetch?: LlxPayFetch;
  timeoutMs?: number;
}): Promise<LlxPayProvisionResult> {
  const baseUrl = input.baseUrl.replace(/\/$/, "");
  const fetchImpl = input.fetch ?? fetch;
  const response = await fetchImpl(`${baseUrl}/provision/merchants`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-llxp-provision-token": input.provisionToken,
    },
    body: JSON.stringify({
      external_ref: input.externalRef,
      name: input.name,
      parent_external_ref: input.parentExternalRef ?? undefined,
      merchant_type: input.merchantType,
    }),
    signal: AbortSignal.timeout(input.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  const json = (await response.json().catch(() => null)) as
    | { code?: number; msg?: string; data?: LlxPayProvisionResult }
    | null;
  if (!response.ok || !json || json.code !== 0 || !json.data) {
    throw new LlxPayApiError(
      response.status,
      json?.msg || `LLX Pay HTTP ${response.status}`,
    );
  }
  return json.data;
}
