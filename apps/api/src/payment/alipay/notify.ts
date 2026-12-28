import { yuanToMinor } from "./client.js";
import { verifyParams } from "./sign.js";

/**
 * 支付宝异步通知（notify_url）解析与核对。
 *
 * 官方要求商户收到通知后依次核对：签名、app_id 是否为本应用、
 * seller_id 是否为本商户、out_trade_no 是否为本系统订单、
 * total_amount 是否与订单金额一致、trade_status 是否为成功状态。
 * 全部通过后才可发货/入账，并向支付宝返回纯文本 "success"；
 * 任一不通过返回 "fail"，支付宝会按策略重试通知。
 *
 * 验签口径与请求签名不同：通知验签排除 sign 与 sign_type，
 * 其余参数按字典序拼接后用支付宝公钥做 RSA2 验签。
 */

/** 通知处理成功时回给支付宝的纯文本。 */
export const ALIPAY_NOTIFY_SUCCESS = "success";
/** 通知处理失败时回给支付宝的纯文本（支付宝将重试）。 */
export const ALIPAY_NOTIFY_FAILURE = "fail";

/** 默认视为支付成功、可入账的交易状态。 */
export const ALIPAY_PAID_TRADE_STATUSES = [
  "TRADE_SUCCESS",
  "TRADE_FINISHED",
] as const;

export type AlipayNotifyParams = Record<string, string>;

/**
 * 解析异步通知参数。接受原始 form-urlencoded 请求体字符串、
 * URLSearchParams，或已解析的参数对象（如框架解析后的 body）。
 * 同一参数重复出现视为异常并抛错，避免参数污染绕过核对。
 */
export function parseAlipayNotify(
  body: string | URLSearchParams | Record<string, unknown>,
): AlipayNotifyParams {
  const params: AlipayNotifyParams = {};
  const put = (name: string, value: string) => {
    if (name in params) {
      throw new Error(`支付宝异步通知参数重复：${name}`);
    }
    params[name] = value;
  };
  if (typeof body === "string" || body instanceof URLSearchParams) {
    const search =
      typeof body === "string" ? new URLSearchParams(body) : body;
    for (const [name, value] of search) put(name, value);
    return params;
  }
  for (const [name, value] of Object.entries(body)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      if (value.length !== 1) {
        throw new Error(`支付宝异步通知参数重复：${name}`);
      }
      put(name, String(value[0]));
    } else {
      put(name, String(value));
    }
  }
  return params;
}

/** 仅做通知验签（含 sign_type 必须为 RSA2 的检查）。 */
export function verifyAlipayNotify(
  params: AlipayNotifyParams,
  alipayPublicKey: string,
): boolean {
  if (params.sign_type !== "RSA2") return false;
  return verifyParams(params, alipayPublicKey, { excludeSignType: true });
}

export interface AlipayNotifyExpectation {
  /** 本应用 app_id，必须与通知一致。 */
  appId: string;
  /** 本商户 seller_id（2088 开头 PID）；配置后必须与通知一致。 */
  sellerId?: string;
  /** 本系统订单号，必须与通知 out_trade_no 一致。 */
  outTradeNo: string;
  /** 订单应付金额（分），必须与通知 total_amount 一致。 */
  totalAmountMinor: number;
  /** 视为支付成功的状态，默认 TRADE_SUCCESS / TRADE_FINISHED。 */
  acceptedTradeStatuses?: readonly string[];
}

export type AlipayNotifyErrorCode =
  | "INVALID_SIGN_TYPE"
  | "INVALID_SIGNATURE"
  | "APP_ID_MISMATCH"
  | "SELLER_ID_MISMATCH"
  | "OUT_TRADE_NO_MISMATCH"
  | "AMOUNT_INVALID"
  | "AMOUNT_MISMATCH"
  | "TRADE_STATUS_NOT_ACCEPTED";

export interface AlipayNotifyCheckResult {
  /** 签名与全部业务核对是否通过。 */
  ok: boolean;
  /** 未通过的核对项代码，ok 为 true 时为空数组。 */
  errors: AlipayNotifyErrorCode[];
  /** ok 且交易状态为支付成功时为 true，可据此入账。 */
  paid: boolean;
  appId: string;
  sellerId: string;
  outTradeNo: string;
  tradeNo: string;
  tradeStatus: string;
  /** 通知金额（分）；金额字段不合法时为 null。 */
  totalAmountMinor: number | null;
  /** 通知唯一 ID，可用于幂等去重。 */
  notifyId: string;
  params: AlipayNotifyParams;
}

/**
 * 通知全量核对：验签 + app_id / seller_id / 订单号 / 金额 /
 * 交易状态。业务不一致不抛异常，逐项记入 errors，
 * 调用方据 ok / paid 决定入账与应答文本。
 */
export function checkAlipayNotify(
  params: AlipayNotifyParams,
  expectation: AlipayNotifyExpectation,
  alipayPublicKey: string,
): AlipayNotifyCheckResult {
  const errors: AlipayNotifyErrorCode[] = [];

  if (params.sign_type !== "RSA2") {
    errors.push("INVALID_SIGN_TYPE");
  } else if (
    !verifyParams(params, alipayPublicKey, { excludeSignType: true })
  ) {
    errors.push("INVALID_SIGNATURE");
  }

  if (!params.app_id || params.app_id !== expectation.appId) {
    errors.push("APP_ID_MISMATCH");
  }
  if (
    expectation.sellerId &&
    params.seller_id !== expectation.sellerId
  ) {
    errors.push("SELLER_ID_MISMATCH");
  }
  if (!params.out_trade_no || params.out_trade_no !== expectation.outTradeNo) {
    errors.push("OUT_TRADE_NO_MISMATCH");
  }

  let totalAmountMinor: number | null = null;
  try {
    totalAmountMinor = yuanToMinor(params.total_amount ?? "");
  } catch {
    errors.push("AMOUNT_INVALID");
  }
  if (
    totalAmountMinor !== null &&
    totalAmountMinor !== expectation.totalAmountMinor
  ) {
    errors.push("AMOUNT_MISMATCH");
  }

  const accepted =
    expectation.acceptedTradeStatuses ?? ALIPAY_PAID_TRADE_STATUSES;
  const tradeStatus = params.trade_status ?? "";
  if (!accepted.includes(tradeStatus)) {
    errors.push("TRADE_STATUS_NOT_ACCEPTED");
  }

  const ok = errors.length === 0;
  return {
    ok,
    errors,
    paid: ok && ALIPAY_PAID_TRADE_STATUSES.includes(
      tradeStatus as (typeof ALIPAY_PAID_TRADE_STATUSES)[number],
    ),
    appId: params.app_id ?? "",
    sellerId: params.seller_id ?? "",
    outTradeNo: params.out_trade_no ?? "",
    tradeNo: params.trade_no ?? "",
    tradeStatus,
    totalAmountMinor,
    notifyId: params.notify_id ?? "",
    params,
  };
}
