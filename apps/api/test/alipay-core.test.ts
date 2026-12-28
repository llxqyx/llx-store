import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ALIPAY_GATEWAY_PRODUCTION,
  ALIPAY_GATEWAY_SANDBOX,
  AlipayApiError,
  AlipayClient,
  AlipayResponseError,
  formatAlipayTimestamp,
  minorToYuan,
  yuanToMinor,
  type AlipayFetch,
} from "../src/payment/alipay/client.js";
import {
  checkAlipayNotify,
  parseAlipayNotify,
  verifyAlipayNotify,
  type AlipayNotifyParams,
} from "../src/payment/alipay/notify.js";
import {
  buildSignContent,
  signContent,
  signParams,
  verifyContent,
  verifyParams,
} from "../src/payment/alipay/sign.js";

/**
 * 支付宝官方核心模块单元测试。
 * 全部使用本地生成的 RSA 密钥对与注入的假 fetch，
 * 不访问沙箱或正式网关，不涉及任何真实凭据。
 */

function rsaKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  return {
    privateKey: privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString(),
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

/** 应用（商户）密钥对：请求签名用私钥，验签用公钥。 */
const appKeys = rsaKeyPair();
/** 支付宝密钥对：模拟支付宝响应/通知签名，客户端只持有公钥。 */
const alipayKeys = rsaKeyPair();

const APP_ID = "2021000000000001";
const SELLER_ID = "2088000000000001";

function makeClient(fetchImpl?: AlipayFetch, extra = {}) {
  return new AlipayClient({
    appId: APP_ID,
    privateKey: appKeys.privateKey,
    alipayPublicKey: alipayKeys.publicKey,
    notifyUrl: "https://example.com/api/payments/alipay/notify",
    returnUrl: "https://example.com/orders/return",
    now: () => new Date("2026-12-28T03:38:49Z"),
    fetch: fetchImpl,
    ...extra,
  });
}

/** 按支付宝响应格式组装带签名的响应原文（签名对象为节点原始 JSON）。 */
function signedResponse(method: string, node: Record<string, unknown>) {
  const nodeJson = JSON.stringify(node);
  const sign = signContent(nodeJson, alipayKeys.privateKey);
  const key = `${method.replace(/\./g, "_")}_response`;
  return `{"${key}":${nodeJson},"sign":"${sign}"}`;
}

describe("RSA2 签名与验签", () => {
  it("待签名串按字典序拼接，排除 sign 与空值，请求口径保留 sign_type", () => {
    const content = buildSignContent({
      method: "alipay.trade.page.pay",
      app_id: APP_ID,
      sign_type: "RSA2",
      sign: "should-be-excluded",
      empty: "",
      missing: undefined,
      charset: "utf-8",
    });
    expect(content).toBe(
      `app_id=${APP_ID}&charset=utf-8&method=alipay.trade.page.pay&sign_type=RSA2`,
    );
  });

  it("通知口径同时排除 sign_type", () => {
    const content = buildSignContent(
      { app_id: APP_ID, sign_type: "RSA2", sign: "x", trade_no: "T1" },
      { excludeSignType: true },
    );
    expect(content).toBe(`app_id=${APP_ID}&trade_no=T1`);
  });

  it("签名后可验签，篡改任一参数或签名本身均验签失败", () => {
    const params = {
      app_id: APP_ID,
      method: "alipay.trade.query",
      sign_type: "RSA2",
      biz_content: JSON.stringify({ out_trade_no: "ORDER-1" }),
    };
    const sign = signParams(params, appKeys.privateKey);
    expect(verifyParams({ ...params, sign }, appKeys.publicKey)).toBe(true);

    const tampered = {
      ...params,
      biz_content: JSON.stringify({ out_trade_no: "ORDER-2" }),
      sign,
    };
    expect(verifyParams(tampered, appKeys.publicKey)).toBe(false);

    const flipped = (sign[0] === "A" ? "B" : "A") + sign.slice(1);
    expect(verifyParams({ ...params, sign: flipped }, appKeys.publicKey)).toBe(
      false,
    );
    expect(verifyParams({ ...params, sign: "not-base64!!" }, appKeys.publicKey)).toBe(
      false,
    );
    expect(verifyParams(params, appKeys.publicKey)).toBe(false);
  });

  it("用另一把公钥验签失败", () => {
    const sign = signContent("app_id=1", appKeys.privateKey);
    expect(verifyContent("app_id=1", sign, appKeys.publicKey)).toBe(true);
    expect(verifyContent("app_id=1", sign, alipayKeys.publicKey)).toBe(false);
    expect(verifyContent("app_id=2", sign, appKeys.publicKey)).toBe(false);
  });

  it("接受开放平台导出的无 PEM 头尾 Base64 密钥", () => {
    const strip = (pem: string) =>
      pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
    const sign = signContent("hello", strip(appKeys.privateKey));
    expect(verifyContent("hello", sign, strip(appKeys.publicKey))).toBe(true);
  });
});

describe("金额分元转换", () => {
  it("分转元", () => {
    expect(minorToYuan(0)).toBe("0.00");
    expect(minorToYuan(5)).toBe("0.05");
    expect(minorToYuan(50)).toBe("0.50");
    expect(minorToYuan(100)).toBe("1.00");
    expect(minorToYuan(1234)).toBe("12.34");
    expect(minorToYuan(100000000)).toBe("1000000.00");
  });

  it("元转分", () => {
    expect(yuanToMinor("0.00")).toBe(0);
    expect(yuanToMinor("0.05")).toBe(5);
    expect(yuanToMinor("12.3")).toBe(1230);
    expect(yuanToMinor("12.34")).toBe(1234);
    expect(yuanToMinor("12")).toBe(1200);
    expect(yuanToMinor(" 1000000.00 ")).toBe(100000000);
  });

  it("往返一致", () => {
    for (const minor of [0, 1, 99, 100, 101, 999999, 123456789]) {
      expect(yuanToMinor(minorToYuan(minor))).toBe(minor);
    }
  });

  it("拒绝非法金额", () => {
    for (const bad of ["", "abc", "-1.00", "1.234", "1,000.00", "1e3", ".5"]) {
      expect(() => yuanToMinor(bad)).toThrow();
    }
    expect(() => minorToYuan(-1)).toThrow();
    expect(() => minorToYuan(1.5)).toThrow();
    expect(() => minorToYuan(Number.NaN)).toThrow();
  });
});

describe("网关与时间戳", () => {
  it("默认沙箱网关，正式网关必须显式指定", () => {
    expect(makeClient().gateway).toBe(ALIPAY_GATEWAY_SANDBOX);
    expect(makeClient(undefined, { environment: "production" }).gateway).toBe(
      ALIPAY_GATEWAY_PRODUCTION,
    );
    expect(ALIPAY_GATEWAY_PRODUCTION).toBe(
      "https://openapi.alipay.com/gateway.do",
    );
    expect(ALIPAY_GATEWAY_SANDBOX).toBe(
      "https://openapi-sandbox.dl.alipaydev.com/gateway.do",
    );
  });

  it("timestamp 为 Asia/Shanghai 的 yyyy-MM-dd HH:mm:ss", () => {
    expect(formatAlipayTimestamp(new Date("2026-12-28T03:38:49Z"))).toBe(
      "2026-12-28 11:38:49",
    );
  });
});

describe("电脑/手机网站支付跳转 URL", () => {
  it("page.pay URL 参数完整且签名可验", () => {
    const url = new URL(
      makeClient().buildPagePayUrl({
        outTradeNo: "ORDER-1001",
        totalAmountMinor: 1234,
        subject: "测试商品",
      }),
    );
    expect(`${url.origin}${url.pathname}`).toBe(ALIPAY_GATEWAY_SANDBOX);
    const params = Object.fromEntries(url.searchParams);
    expect(params.app_id).toBe(APP_ID);
    expect(params.method).toBe("alipay.trade.page.pay");
    expect(params.sign_type).toBe("RSA2");
    expect(params.charset).toBe("utf-8");
    expect(params.version).toBe("1.0");
    expect(params.timestamp).toBe("2026-12-28 11:38:49");
    expect(params.notify_url).toBe(
      "https://example.com/api/payments/alipay/notify",
    );
    const biz = JSON.parse(params.biz_content);
    expect(biz).toMatchObject({
      out_trade_no: "ORDER-1001",
      total_amount: "12.34",
      subject: "测试商品",
      product_code: "FAST_INSTANT_TRADE_PAY",
    });
    expect(verifyParams(params, appKeys.publicKey)).toBe(true);
  });

  it("wap.pay 使用 QUICK_WAP_WAY 并带 quit_url", () => {
    const url = new URL(
      makeClient().buildWapPayUrl({
        outTradeNo: "ORDER-1002",
        totalAmountMinor: 500,
        subject: "手机订单",
        quitUrl: "https://example.com/orders",
      }),
    );
    const params = Object.fromEntries(url.searchParams);
    expect(params.method).toBe("alipay.trade.wap.pay");
    const biz = JSON.parse(params.biz_content);
    expect(biz.product_code).toBe("QUICK_WAP_WAY");
    expect(biz.total_amount).toBe("5.00");
    expect(biz.quit_url).toBe("https://example.com/orders");
    expect(verifyParams(params, appKeys.publicKey)).toBe(true);
  });

  it("金额或订单号不合法时拒绝组装", () => {
    const client = makeClient();
    expect(() =>
      client.buildPagePayUrl({
        outTradeNo: "ORDER-1",
        totalAmountMinor: 0,
        subject: "x",
      }),
    ).toThrow();
    expect(() =>
      client.buildPagePayUrl({
        outTradeNo: " ",
        totalAmountMinor: 100,
        subject: "x",
      }),
    ).toThrow();
  });
});

describe("服务端接口（注入 fetch）", () => {
  function captureFetch(responseBody: string, status = 200) {
    const calls: Array<{ url: string; body: string }> = [];
    const fetchImpl: AlipayFetch = async (url, init) => {
      calls.push({ url, body: init.body });
      return { status, text: async () => responseBody };
    };
    return { calls, fetchImpl };
  }

  it("precreate 请求签名正确，响应验签后返回二维码码串", async () => {
    const { calls, fetchImpl } = captureFetch(
      signedResponse("alipay.trade.precreate", {
        code: "10000",
        msg: "Success",
        out_trade_no: "ORDER-2001",
        qr_code: "https://qr.alipay.com/bax00000",
      }),
    );
    const result = await makeClient(fetchImpl).precreate({
      outTradeNo: "ORDER-2001",
      totalAmountMinor: 9900,
      subject: "当面付订单",
    });
    expect(result.qrCode).toBe("https://qr.alipay.com/bax00000");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(ALIPAY_GATEWAY_SANDBOX);
    const params = Object.fromEntries(new URLSearchParams(calls[0].body));
    expect(params.method).toBe("alipay.trade.precreate");
    expect(JSON.parse(params.biz_content)).toMatchObject({
      out_trade_no: "ORDER-2001",
      total_amount: "99.00",
    });
    expect(verifyParams(params, appKeys.publicKey)).toBe(true);
  });

  it("query 解析交易状态与金额", async () => {
    const { fetchImpl } = captureFetch(
      signedResponse("alipay.trade.query", {
        code: "10000",
        msg: "Success",
        out_trade_no: "ORDER-2001",
        trade_no: "2026122822001000000001",
        trade_status: "TRADE_SUCCESS",
        total_amount: "99.00",
        buyer_logon_id: "buy***@example.com",
        send_pay_date: "2026-12-28 11:40:00",
      }),
    );
    const result = await makeClient(fetchImpl).query({
      outTradeNo: "ORDER-2001",
    });
    expect(result.tradeStatus).toBe("TRADE_SUCCESS");
    expect(result.totalAmountMinor).toBe(9900);
    expect(result.tradeNo).toBe("2026122822001000000001");
  });

  it("refund 与 refundQuery 金额口径正确", async () => {
    const refundCapture = captureFetch(
      signedResponse("alipay.trade.refund", {
        code: "10000",
        msg: "Success",
        out_trade_no: "ORDER-2001",
        trade_no: "2026122822001000000001",
        fund_change: "Y",
        refund_fee: "20.50",
        gmt_refund_pay: "2026-12-28 12:00:00",
      }),
    );
    const refund = await makeClient(refundCapture.fetchImpl).refund({
      outTradeNo: "ORDER-2001",
      refundAmountMinor: 2050,
      outRequestNo: "REFUND-1",
      refundReason: "用户申请退款",
    });
    expect(refund.fundChange).toBe("Y");
    expect(refund.refundFeeMinor).toBe(2050);
    const refundParams = Object.fromEntries(
      new URLSearchParams(refundCapture.calls[0].body),
    );
    expect(refundParams.method).toBe("alipay.trade.refund");
    expect(JSON.parse(refundParams.biz_content)).toMatchObject({
      refund_amount: "20.50",
      out_request_no: "REFUND-1",
    });

    const queryCapture = captureFetch(
      signedResponse("alipay.trade.fastpay.refund.query", {
        code: "10000",
        msg: "Success",
        out_trade_no: "ORDER-2001",
        trade_no: "2026122822001000000001",
        out_request_no: "REFUND-1",
        refund_status: "REFUND_SUCCESS",
        total_amount: "99.00",
        refund_amount: "20.50",
      }),
    );
    const refundQuery = await makeClient(queryCapture.fetchImpl).refundQuery({
      outTradeNo: "ORDER-2001",
      outRequestNo: "REFUND-1",
    });
    expect(refundQuery.refundStatus).toBe("REFUND_SUCCESS");
    expect(refundQuery.refundAmountMinor).toBe(2050);
    expect(refundQuery.totalAmountMinor).toBe(9900);
    const queryParams = Object.fromEntries(
      new URLSearchParams(queryCapture.calls[0].body),
    );
    expect(queryParams.method).toBe("alipay.trade.fastpay.refund.query");
  });

  it("响应被篡改时验签失败并抛错", async () => {
    const body = signedResponse("alipay.trade.query", {
      code: "10000",
      msg: "Success",
      out_trade_no: "ORDER-2001",
      trade_status: "WAIT_BUYER_PAY",
      total_amount: "99.00",
    }).replace("WAIT_BUYER_PAY", "TRADE_SUCCESS");
    const { fetchImpl } = captureFetch(body);
    await expect(
      makeClient(fetchImpl).query({ outTradeNo: "ORDER-2001" }),
    ).rejects.toBeInstanceOf(AlipayResponseError);
  });

  it("业务错误码抛 AlipayApiError 并带 sub_code", async () => {
    const { fetchImpl } = captureFetch(
      signedResponse("alipay.trade.query", {
        code: "40004",
        msg: "Business Failed",
        sub_code: "ACQ.TRADE_NOT_EXIST",
        sub_msg: "交易不存在",
      }),
    );
    const error = await makeClient(fetchImpl)
      .query({ outTradeNo: "ORDER-NONE" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AlipayApiError);
    expect((error as AlipayApiError).code).toBe("40004");
    expect((error as AlipayApiError).subCode).toBe("ACQ.TRADE_NOT_EXIST");
  });

  it("query/refund 缺少订单标识时拒绝调用", async () => {
    const { calls, fetchImpl } = captureFetch("{}");
    const client = makeClient(fetchImpl);
    await expect(client.query({})).rejects.toThrow();
    await expect(
      client.refund({ refundAmountMinor: 100, outRequestNo: "R1" }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe("异步通知解析与核对", () => {
  const expectation = {
    appId: APP_ID,
    sellerId: SELLER_ID,
    outTradeNo: "ORDER-3001",
    totalAmountMinor: 1234,
  };

  function buildNotify(
    overrides: Partial<AlipayNotifyParams> = {},
  ): AlipayNotifyParams {
    const params: AlipayNotifyParams = {
      notify_time: "2026-12-28 11:41:00",
      notify_type: "trade_status_sync",
      notify_id: "2026122800000000001",
      app_id: APP_ID,
      charset: "utf-8",
      version: "1.0",
      sign_type: "RSA2",
      trade_no: "2026122822001000000002",
      out_trade_no: "ORDER-3001",
      seller_id: SELLER_ID,
      buyer_id: "2088000000000002",
      trade_status: "TRADE_SUCCESS",
      total_amount: "12.34",
      receipt_amount: "12.34",
      subject: "测试商品",
      gmt_create: "2026-12-28 11:38:49",
      gmt_payment: "2026-12-28 11:40:59",
      ...overrides,
    };
    params.sign = signContent(
      buildSignContent(params, { excludeSignType: true }),
      alipayKeys.privateKey,
    );
    return params;
  }

  it("合法通知核对通过且 paid 为 true", () => {
    const params = buildNotify();
    expect(verifyAlipayNotify(params, alipayKeys.publicKey)).toBe(true);
    const result = checkAlipayNotify(params, expectation, alipayKeys.publicKey);
    expect(result.ok).toBe(true);
    expect(result.paid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.totalAmountMinor).toBe(1234);
    expect(result.tradeNo).toBe("2026122822001000000002");
  });

  it("TRADE_FINISHED 同样视为支付成功", () => {
    const result = checkAlipayNotify(
      buildNotify({ trade_status: "TRADE_FINISHED" }),
      expectation,
      alipayKeys.publicKey,
    );
    expect(result.ok).toBe(true);
    expect(result.paid).toBe(true);
  });

  it("篡改金额但不重签名：验签失败", () => {
    const params = { ...buildNotify(), total_amount: "0.01" };
    const result = checkAlipayNotify(params, expectation, alipayKeys.publicKey);
    expect(result.ok).toBe(false);
    expect(result.paid).toBe(false);
    expect(result.errors).toContain("INVALID_SIGNATURE");
    expect(result.errors).toContain("AMOUNT_MISMATCH");
  });

  it("app_id 不一致（重签名后单独核对）", () => {
    const result = checkAlipayNotify(
      buildNotify({ app_id: "2021000000009999" }),
      expectation,
      alipayKeys.publicKey,
    );
    expect(result.errors).toEqual(["APP_ID_MISMATCH"]);
    expect(result.paid).toBe(false);
  });

  it("seller_id 不一致", () => {
    const result = checkAlipayNotify(
      buildNotify({ seller_id: "2088000000009999" }),
      expectation,
      alipayKeys.publicKey,
    );
    expect(result.errors).toEqual(["SELLER_ID_MISMATCH"]);
  });

  it("订单号不一致", () => {
    const result = checkAlipayNotify(
      buildNotify({ out_trade_no: "ORDER-OTHER" }),
      expectation,
      alipayKeys.publicKey,
    );
    expect(result.errors).toEqual(["OUT_TRADE_NO_MISMATCH"]);
  });

  it("金额不一致", () => {
    const result = checkAlipayNotify(
      buildNotify({ total_amount: "12.35" }),
      expectation,
      alipayKeys.publicKey,
    );
    expect(result.errors).toEqual(["AMOUNT_MISMATCH"]);
    expect(result.totalAmountMinor).toBe(1235);
  });

  it("金额格式不合法", () => {
    const result = checkAlipayNotify(
      buildNotify({ total_amount: "12.345" }),
      expectation,
      alipayKeys.publicKey,
    );
    expect(result.errors).toEqual(["AMOUNT_INVALID"]);
    expect(result.totalAmountMinor).toBeNull();
  });

  it("WAIT_BUYER_PAY / TRADE_CLOSED 不视为支付成功", () => {
    for (const status of ["WAIT_BUYER_PAY", "TRADE_CLOSED"]) {
      const result = checkAlipayNotify(
        buildNotify({ trade_status: status }),
        expectation,
        alipayKeys.publicKey,
      );
      expect(result.errors).toEqual(["TRADE_STATUS_NOT_ACCEPTED"]);
      expect(result.paid).toBe(false);
    }
  });

  it("sign_type 非 RSA2 直接拒绝", () => {
    const params = { ...buildNotify(), sign_type: "RSA" };
    expect(verifyAlipayNotify(params, alipayKeys.publicKey)).toBe(false);
    const result = checkAlipayNotify(params, expectation, alipayKeys.publicKey);
    expect(result.errors).toContain("INVALID_SIGN_TYPE");
  });

  it("解析 form-urlencoded 原始请求体并完成核对", () => {
    const params = buildNotify();
    const body = new URLSearchParams(params).toString();
    const parsed = parseAlipayNotify(body);
    expect(parsed).toEqual(params);
    expect(
      checkAlipayNotify(parsed, expectation, alipayKeys.publicKey).paid,
    ).toBe(true);
  });

  it("重复参数拒绝解析", () => {
    expect(() =>
      parseAlipayNotify("app_id=1&app_id=2&sign=x"),
    ).toThrow(/重复/);
    expect(() => parseAlipayNotify({ app_id: ["1", "2"] })).toThrow(/重复/);
  });
});
