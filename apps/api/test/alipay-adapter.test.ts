import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  adapterForProviderConfig,
  AlipayPaymentAdapter,
  assertProviderEnableAllowed,
  EpayPaymentAdapter,
  integrationInfoFor,
  parseAlipayProviderConfig,
  WechatPayPaymentAdapter,
} from "../src/payment-adapters.js";
import {
  ALIPAY_GATEWAY_PRODUCTION,
  ALIPAY_GATEWAY_SANDBOX,
  type AlipayFetch,
} from "../src/payment/alipay/client.js";
import { signContent, verifyParams } from "../src/payment/alipay/sign.js";
import { encryptSecret } from "../src/secret.js";
import { testKeyring } from "./helpers/test-config.js";

/**
 * 支付宝官方模式适配器测试：本地生成 RSA 密钥对 + 注入假 fetch，
 * 不访问沙箱或正式网关，不涉及任何真实凭据。沙箱真实联调状态
 * 见 docs/支付宝沙箱测试报告.md（无凭据，未联调）。
 */

function rsaKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  return {
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

const appKeys = rsaKeyPair();
const alipayKeys = rsaKeyPair();
const APP_ID = "2021000000000001";
const SELLER_ID = "2088000000000001";
const SIM_SECRET = "simulated-signing-secret-0123456789abcdef";

function realConfig(extra: Record<string, unknown> = {}) {
  return {
    integrationMode: "REAL",
    appId: APP_ID,
    alipayPublicKey: alipayKeys.publicKey,
    sellerId: SELLER_ID,
    ...extra,
  };
}

function signedResponse(method: string, node: Record<string, unknown>) {
  const nodeJson = JSON.stringify(node);
  const sign = signContent(nodeJson, alipayKeys.privateKey);
  const key = `${method.replace(/\./g, "_")}_response`;
  return { status: 200, text: async () => `{"${key}":${nodeJson},"sign":"${sign}"}` };
}

interface CapturedCall {
  url: string;
  params: URLSearchParams;
}

function fakeFetch(
  handler: (method: string, biz: Record<string, unknown>) => Record<string, unknown>,
  calls: CapturedCall[] = [],
): AlipayFetch {
  return async (url, init) => {
    const params = new URLSearchParams(init.body);
    calls.push({ url, params });
    const method = params.get("method") ?? "";
    const biz = JSON.parse(params.get("biz_content") ?? "{}") as Record<string, unknown>;
    return signedResponse(method, handler(method, biz));
  };
}

function realAdapter(extra: Record<string, unknown> = {}, fetchImpl?: AlipayFetch, nodeEnv = "test") {
  return new AlipayPaymentAdapter({
    real: true,
    config: realConfig(extra),
    privateKey: appKeys.privateKey,
    merchantId: SELLER_ID,
    nodeEnv,
    fetch: fetchImpl,
    now: () => new Date("2026-12-28T03:38:49Z"),
  });
}

const payInput = {
  tenantId: "tenant-1",
  orderId: "order-1",
  orderNo: "LLX-ORDER-1",
  paymentId: "payment-1",
  amountMinor: 1234,
  currency: "CNY",
  notifyUrl: "https://shop.example.com/v1/payments/alipay/notify",
  returnUrl: "https://shop.example.com/orders/LLX-ORDER-1",
};

describe("支付宝官方模式配置与启用规则", () => {
  it("默认沙箱 + 默认电脑网站产品，配置完整才 REAL", () => {
    const parsed = parseAlipayProviderConfig(realConfig(), null);
    expect(parsed.environment).toBe("sandbox");
    expect(parsed.product).toBe("page");
    expect(parsed.missing).toEqual([]);

    const info = integrationInfoFor("ALIPAY", realConfig(), "test", { hasSecret: true });
    expect(info).toMatchObject({
      mode: "REAL",
      realIntegration: "CONFIGURED",
      simulated: false,
      environment: "sandbox",
      product: "page",
      configComplete: true,
    });

    // 无私钥 / 缺字段一律 BLOCKED 并列明缺失项。
    const noSecret = integrationInfoFor("ALIPAY", realConfig(), "test", { hasSecret: false });
    expect(noSecret.mode).toBe("BLOCKED");
    expect(noSecret.missingConfig?.join()).toContain("应用私钥");
    const incomplete = integrationInfoFor(
      "ALIPAY",
      { integrationMode: "REAL", environment: "production" },
      "production",
      { hasSecret: true },
    );
    expect(incomplete.mode).toBe("BLOCKED");
    expect(incomplete.missingConfig?.join()).toContain("appId");
    expect(incomplete.missingConfig?.join()).toContain("sellerId");
  });

  it("生产启用规则：完整才允许、默认沙箱、正式网关仅生产环境", () => {
    // 生产环境 + 完整沙箱配置：允许（不产生真实资金）。
    expect(() =>
      assertProviderEnableAllowed({
        type: "ALIPAY", enabled: true, config: realConfig(), nodeEnv: "production",
        hasSecret: true, secret: appKeys.privateKey,
      }),
    ).not.toThrow();
    // 生产环境 + 完整正式配置：允许。
    expect(() =>
      assertProviderEnableAllowed({
        type: "ALIPAY", enabled: true, config: realConfig({ environment: "production" }),
        nodeEnv: "production", hasSecret: true, secret: appKeys.privateKey,
      }),
    ).not.toThrow();
    // 非生产 + 正式网关：拒绝，防误连真实资金。
    expect(() =>
      assertProviderEnableAllowed({
        type: "ALIPAY", enabled: true, config: realConfig({ environment: "production" }),
        nodeEnv: "test", hasSecret: true, secret: appKeys.privateKey,
      }),
    ).toThrowError(expect.objectContaining({ code: "ALIPAY_PRODUCTION_GATEWAY_FORBIDDEN" }));
    // 配置不完整 / 私钥不合法：拒绝并列明。
    expect(() =>
      assertProviderEnableAllowed({
        type: "ALIPAY", enabled: true, config: { integrationMode: "REAL" },
        nodeEnv: "production", hasSecret: false,
      }),
    ).toThrowError(expect.objectContaining({ code: "ALIPAY_CONFIG_INCOMPLETE" }));
    expect(() =>
      assertProviderEnableAllowed({
        type: "ALIPAY", enabled: true, config: realConfig(),
        nodeEnv: "production", hasSecret: true, secret: "not-a-private-key",
      }),
    ).toThrowError(expect.objectContaining({ code: "ALIPAY_CONFIG_INCOMPLETE" }));
    // 停用保存不完整配置不受限制（供填写资料）。
    expect(() =>
      assertProviderEnableAllowed({
        type: "ALIPAY", enabled: false, config: { integrationMode: "REAL" },
        nodeEnv: "production", hasSecret: false,
      }),
    ).not.toThrow();
  });

  it("模拟模式与微信/易支付口径不变", () => {
    expect(integrationInfoFor("ALIPAY", { integrationMode: "SIMULATED" }, "production").mode).toBe("BLOCKED");
    expect(integrationInfoFor("ALIPAY", { integrationMode: "SIMULATED" }, "test").mode).toBe("SIMULATED");
    expect(integrationInfoFor("EPAY", { integrationMode: "REAL" }, "production").mode).toBe("BLOCKED");
    expect(integrationInfoFor("WECHAT_PAY", { integrationMode: "REAL" }, "production").mode).toBe("BLOCKED");
    expect(() =>
      assertProviderEnableAllowed({
        type: "EPAY", enabled: true, config: { integrationMode: "REAL" },
        nodeEnv: "production", hasSecret: true,
      }),
    ).toThrowError(expect.objectContaining({ code: "REAL_INTEGRATION_BLOCKED" }));
    expect(new EpayPaymentAdapter().integration.mode).toBe("BLOCKED");
    expect(new WechatPayPaymentAdapter().integration.mode).toBe("BLOCKED");
    expect(new AlipayPaymentAdapter().integration.mode).toBe("BLOCKED");
  });

  it("配置字段格式校验：appId/sellerId/公钥/环境/产品", () => {
    const bad = parseAlipayProviderConfig(
      realConfig({
        appId: "abc",
        sellerId: "123",
        alipayPublicKey: "not-a-key",
        environment: "staging",
        product: "app",
      }),
      null,
    );
    expect(bad.missing.length).toBe(5);
    // sellerId 可由 merchantId 兜底；产品官方代码别名可识别。
    const aliased = parseAlipayProviderConfig(
      { appId: APP_ID, alipayPublicKey: alipayKeys.publicKey, product: "QUICK_WAP_WAY" },
      SELLER_ID,
    );
    expect(aliased.missing).toEqual([]);
    expect(aliased.product).toBe("wap");
    expect(aliased.sellerId).toBe(SELLER_ID);
  });
});

describe("支付宝官方模式下单", () => {
  it("电脑网站：沙箱网关跳转 URL，签名可验，out_trade_no=Payment.id", async () => {
    const adapter = realAdapter();
    expect(adapter.integration).toMatchObject({ mode: "REAL", environment: "sandbox", product: "page" });
    const result = await adapter.createPayment(payInput);
    expect(result).toMatchObject({
      providerTradeId: "payment-1",
      simulated: false,
      integrationMode: "REAL",
      product: "page",
      environment: "sandbox",
    });
    const url = new URL(result.checkoutUrl);
    expect(`${url.origin}${url.pathname}`).toBe(ALIPAY_GATEWAY_SANDBOX);
    const params = Object.fromEntries(url.searchParams);
    expect(params.method).toBe("alipay.trade.page.pay");
    expect(params.app_id).toBe(APP_ID);
    expect(params.notify_url).toBe(payInput.notifyUrl);
    const biz = JSON.parse(params.biz_content);
    expect(biz).toMatchObject({
      out_trade_no: "payment-1",
      total_amount: "12.34",
      product_code: "FAST_INSTANT_TRADE_PAY",
    });
    expect(verifyParams(params, appKeys.publicKey)).toBe(true);
  });

  it("手机网站：wap 产品与 QUICK_WAP_WAY", async () => {
    const adapter = realAdapter({ product: "wap" });
    const result = await adapter.createPayment(payInput);
    const url = new URL(result.checkoutUrl);
    const params = Object.fromEntries(url.searchParams);
    expect(params.method).toBe("alipay.trade.wap.pay");
    expect(JSON.parse(params.biz_content).product_code).toBe("QUICK_WAP_WAY");
    expect(result.product).toBe("wap");
  });

  it("当面付预下单：服务端请求签名、响应验签、返回二维码码串", async () => {
    const calls: CapturedCall[] = [];
    const adapter = realAdapter(
      { product: "precreate" },
      fakeFetch(() => ({
        code: "10000", msg: "Success", out_trade_no: "payment-1",
        qr_code: "https://qr.alipay.com/bax00000test",
      }), calls),
    );
    const result = await adapter.createPayment(payInput);
    expect(result.qrCode).toBe("https://qr.alipay.com/bax00000test");
    expect(result.checkoutUrl).toBe(result.qrCode);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(ALIPAY_GATEWAY_SANDBOX);
    const params = Object.fromEntries(calls[0].params);
    expect(params.method).toBe("alipay.trade.precreate");
    expect(verifyParams(params, appKeys.publicKey)).toBe(true);
  });

  it("正式环境走正式网关；非 CNY / 无通知地址明确拒绝", async () => {
    const prod = realAdapter({ environment: "production" }, undefined, "production");
    const result = await prod.createPayment(payInput);
    expect(result.checkoutUrl.startsWith(ALIPAY_GATEWAY_PRODUCTION)).toBe(true);
    expect(result.environment).toBe("production");

    await expect(realAdapter().createPayment({ ...payInput, currency: "USD" }))
      .rejects.toMatchObject({ code: "ALIPAY_CURRENCY_NOT_SUPPORTED" });
    await expect(realAdapter().createPayment({ ...payInput, notifyUrl: "/v1/payments/webhooks/x" }))
      .rejects.toMatchObject({ code: "ALIPAY_NOTIFY_URL_NOT_CONFIGURED" });
    await expect(
      realAdapter({ environment: "production" }, undefined, "production")
        .createPayment({ ...payInput, notifyUrl: "http://shop.example.com/v1/payments/alipay/notify" }),
    ).rejects.toMatchObject({ code: "ALIPAY_NOTIFY_URL_NOT_CONFIGURED" });
  });

  it("预下单网关拒绝 502、超时/验签失败 504 未知", async () => {
    const rejected = realAdapter(
      { product: "precreate" },
      fakeFetch(() => ({ code: "40004", msg: "Business Failed", sub_code: "ACQ.INVALID_PARAMETER", sub_msg: "参数错误" })),
    );
    await expect(rejected.createPayment(payInput))
      .rejects.toMatchObject({ statusCode: 502, code: "ALIPAY_CREATE_FAILED" });

    const timeout = realAdapter(
      { product: "precreate" },
      async () => { throw new Error("network timeout"); },
    );
    await expect(timeout.createPayment(payInput))
      .rejects.toMatchObject({ statusCode: 504, code: "ALIPAY_CREATE_UNKNOWN" });

    const tampered = realAdapter(
      { product: "precreate" },
      async () => ({
        status: 200,
        text: async () => JSON.stringify({
          alipay_trade_precreate_response: { code: "10000", qr_code: "https://qr.alipay.com/fake" },
          sign: signContent("other", alipayKeys.privateKey),
        }),
      }),
    );
    await expect(tampered.createPayment(payInput))
      .rejects.toMatchObject({ statusCode: 504, code: "ALIPAY_CREATE_UNKNOWN" });
  });
});

describe("支付宝官方模式查单/退款/查退款", () => {
  it("查单状态映射与金额解析，out_trade_no 定位", async () => {
    const calls: CapturedCall[] = [];
    const adapter = realAdapter({}, fakeFetch(() => ({
      code: "10000", msg: "Success", trade_no: "2026122822000000000001",
      out_trade_no: "payment-1", trade_status: "TRADE_SUCCESS", total_amount: "12.34",
    }), calls));
    const queried = await adapter.queryPayment("payment-1", { outTradeNo: "payment-1" });
    expect(queried).toMatchObject({
      status: "PAID", amountMinor: 1234, currency: "CNY",
      providerTradeId: "2026122822000000000001", simulated: false, integrationMode: "REAL",
    });
    expect(JSON.parse(calls[0].params.get("biz_content") ?? "{}")).toEqual({ out_trade_no: "payment-1" });

    for (const [tradeStatus, expected] of [
      ["WAIT_BUYER_PAY", "PENDING"],
      ["TRADE_FINISHED", "PAID"],
      ["TRADE_CLOSED", "CLOSED"],
    ] as const) {
      const item = realAdapter({}, fakeFetch(() => ({
        code: "10000", trade_no: "2026122822000000000001", out_trade_no: "payment-1",
        trade_status: tradeStatus, total_amount: "12.34",
      })));
      expect((await item.queryPayment("payment-1")).status).toBe(expected);
    }

    const missing = realAdapter({}, fakeFetch(() => ({
      code: "40004", sub_code: "ACQ.TRADE_NOT_EXIST", sub_msg: "交易不存在",
    })));
    expect((await missing.queryPayment("payment-1")).status).toBe("UNKNOWN");
  });

  it("退款 fund_change=Y 成功，out_request_no=退款单 id 恒定", async () => {
    const calls: CapturedCall[] = [];
    const adapter = realAdapter({}, fakeFetch(() => ({
      code: "10000", msg: "Success", trade_no: "2026122822000000000001",
      out_trade_no: "payment-1", fund_change: "Y", refund_fee: "4.00",
    }), calls));
    const refund = await adapter.refund({
      providerTradeId: "2026122822000000000001",
      amountMinor: 400, currency: "CNY", refundId: "refund-1",
      idempotencyKey: "refund-key-1", outTradeNo: "payment-1", reason: "客户退款",
    });
    expect(refund).toMatchObject({
      providerRefundId: "refund-1", status: "SUCCEEDED", simulated: false, integrationMode: "REAL",
    });
    const biz = JSON.parse(calls[0].params.get("biz_content") ?? "{}");
    expect(biz).toMatchObject({
      out_trade_no: "payment-1", refund_amount: "4.00", out_request_no: "refund-1",
    });
    expect(calls[0].params.get("method")).toBe("alipay.trade.refund");
  });

  it("退款 fund_change=N 查退款确认；查退款空状态为处理中", async () => {
    const adapter = realAdapter({}, fakeFetch((method) =>
      method === "alipay.trade.refund"
        ? { code: "10000", trade_no: "2026122822000000000001", out_trade_no: "payment-1", fund_change: "N" }
        : {
            code: "10000", trade_no: "2026122822000000000001", out_trade_no: "payment-1",
            out_request_no: "refund-1", refund_status: "REFUND_SUCCESS",
            total_amount: "12.34", refund_amount: "4.00",
          },
    ));
    const refund = await adapter.refund({
      providerTradeId: "2026122822000000000001", amountMinor: 400, currency: "CNY",
      refundId: "refund-1", outTradeNo: "payment-1",
    });
    expect(refund.status).toBe("SUCCEEDED");

    const processing = realAdapter({}, fakeFetch(() => ({
      code: "10000", trade_no: "2026122822000000000001", out_trade_no: "payment-1",
      out_request_no: "refund-1", total_amount: "12.34", refund_amount: "4.00",
    })));
    expect((await processing.queryRefund({
      providerTradeId: "2026122822000000000001", providerRefundId: "refund-1", outTradeNo: "payment-1",
    })).status).toBe("PROCESSING");
  });

  it("退款业务拒绝落 FAILED，系统/网络错误抛 504 未知", async () => {
    const rejected = realAdapter({}, fakeFetch(() => ({
      code: "40004", sub_code: "ACQ.REFUND_AMT_NOT_EQUAL_TOTAL", sub_msg: "退款金额超限",
    })));
    const failed = await rejected.refund({
      providerTradeId: "2026122822000000000001", amountMinor: 99999, currency: "CNY",
      refundId: "refund-2", outTradeNo: "payment-1",
    });
    expect(failed).toMatchObject({ status: "FAILED", failureCode: "ACQ.REFUND_AMT_NOT_EQUAL_TOTAL" });

    const systemError = realAdapter({}, fakeFetch(() => ({
      code: "20000", sub_code: "ACQ.SYSTEM_ERROR", sub_msg: "系统错误",
    })));
    await expect(systemError.refund({
      providerTradeId: "2026122822000000000001", amountMinor: 100, currency: "CNY",
      refundId: "refund-3", outTradeNo: "payment-1",
    })).rejects.toMatchObject({ statusCode: 504, code: "ALIPAY_REFUND_UNKNOWN" });

    const network = realAdapter({}, async () => { throw new Error("socket hang up"); });
    await expect(network.refund({
      providerTradeId: "2026122822000000000001", amountMinor: 100, currency: "CNY",
      refundId: "refund-4", outTradeNo: "payment-1",
    })).rejects.toMatchObject({ statusCode: 504, code: "ALIPAY_REFUND_UNKNOWN" });
    expect((await network.queryRefund({
      providerTradeId: "2026122822000000000001", providerRefundId: "refund-4", outTradeNo: "payment-1",
    })).status).toBe("UNKNOWN");
  });

  it("官方模式拒绝内部模拟回调签名", () => {
    const adapter = realAdapter();
    const payload = {
      eventId: "evt-1", eventType: "payment.succeeded" as const, orderNo: "LLX-ORDER-1",
      paymentId: "payment-1", providerTradeId: "payment-1", amountMinor: 1234,
      currency: "CNY", occurredAt: new Date().toISOString(),
    };
    const timestamp = String(Math.floor(Date.now() / 1000));
    expect(adapter.verifyWebhook(payload, "00".repeat(32), timestamp)).toBe(false);
    expect(adapter.parseCallback(payload, "00".repeat(32), timestamp)).toBeNull();
    expect(() => adapter.signCallback(payload, timestamp))
      .toThrowError(expect.objectContaining({ code: "ALIPAY_CALLBACK_SIGN_NOT_SUPPORTED" }));
  });
});

describe("适配器工厂：官方/模拟/易支付兼容", () => {
  const factoryConfig = { nodeEnv: "test", dataEncryptionKeyring: testKeyring() };

  it("REAL 配置完整时解密私钥构造官方适配器", async () => {
    const adapter = adapterForProviderConfig(
      {
        type: "ALIPAY", config: realConfig({ product: "wap" }), merchantId: SELLER_ID,
        encryptedSecret: encryptSecret(appKeys.privateKey, testKeyring(), "payment-provider-secret"),
      },
      factoryConfig,
    );
    expect(adapter.integration).toMatchObject({ mode: "REAL", environment: "sandbox", product: "wap" });
    const result = await adapter.createPayment(payInput);
    expect(result.checkoutUrl.startsWith(ALIPAY_GATEWAY_SANDBOX)).toBe(true);
  });

  it("REAL 配置不完整时 BLOCKED 且列明缺失", async () => {
    const adapter = adapterForProviderConfig(
      {
        type: "ALIPAY", config: { integrationMode: "REAL" }, merchantId: null,
        encryptedSecret: null,
      },
      factoryConfig,
    );
    expect(adapter.integration.mode).toBe("BLOCKED");
    expect(adapter.integration.missingConfig?.length).toBeGreaterThan(0);
    await expect(adapter.createPayment(payInput))
      .rejects.toMatchObject({ statusCode: 501, code: "REAL_INTEGRATION_BLOCKED" });
  });

  it("支付宝模拟与易支付模拟仍走原流程", async () => {
    for (const type of ["ALIPAY", "EPAY"] as const) {
      const adapter = adapterForProviderConfig(
        {
          type, config: { integrationMode: "SIMULATED" }, merchantId: "sim-merchant",
          encryptedSecret: encryptSecret(SIM_SECRET, testKeyring(), "payment-provider-secret"),
        },
        factoryConfig,
      );
      expect(adapter.integration.mode).toBe("SIMULATED");
      const created = await adapter.createPayment({ ...payInput, paymentId: `pay-${type}` });
      expect(created.simulated).toBe(true);
      expect(created.providerTradeId).toContain("sim_");
    }
  });
});
