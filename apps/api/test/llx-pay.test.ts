import { createHash, createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import {
  provisionScanLlxPay,
  provisionTenantLlxPay,
  reconcileLlxPayPayments,
} from "../src/llx-pay-service.js";
import {
  integrationInfoFor,
  LlxPayPaymentAdapter,
} from "../src/payment-adapters.js";
import { verifyLlxPayNotify } from "../src/payment/llx-pay/client.js";
import { encryptSecret } from "../src/secret.js";
import { createFakePrisma, type FakePrisma } from "./helpers/fake-prisma.js";
import { testKeyring, testSecretFields } from "./helpers/test-config.js";

/**
 * LLX Pay 对接测试：本地 mock 支付中心（独立实现 HMAC 验签，
 * 不连生产 pay.llxqy.me）+ 假 Prisma。
 * 覆盖签名/验签、通知幂等、金额/商户不符拒绝、TEST 隔离、
 * 退款、provision 幂等与退避、payment-methods 展示规则、对账。
 */

const ACCESS_TOKEN = "order-access-token-0123456789abcdef";
const OWNER_TOKEN = "owner-session-token-0123456789abcdef";
const API_SECRET = "llxp-test-secret-0123456789abcdef";
const CREDENTIAL_ID = "llxp_cred_test_1";
const MERCHANT_ID = "42";
const PAY_BASE = "https://pay.example.test";

function hmac(secret: string, method: string, path: string, ts: string, nonce: string, body: string) {
  const canonical = [method, path, ts, nonce, createHash("sha256").update(body).digest("hex")].join("\n");
  return createHmac("sha256", secret).update(canonical).digest("hex");
}

interface MockPay {
  fetch: typeof fetch;
  calls: Array<{ method: string; path: string; body: Record<string, unknown> }>;
  orders: Map<string, { orderNo: string; amountFen: number; status: string }>;
  provisionCount: number;
  failProvision: boolean;
  /** TEST 测试通道 / OWN_QR 自有收款码正式渠道。 */
  channel: "TEST" | "OWN_QR";
  refundStatus: string;
  queryRefundStatus: string;
}

function createMockPay(): MockPay {
  const mock: MockPay = {
    calls: [],
    orders: new Map(),
    provisionCount: 0,
    failProvision: false,
    channel: "TEST",
    refundStatus: "SUCCESS",
    queryRefundStatus: "SUCCESS",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const bodyText = typeof init?.body === "string" ? init.body : "";
      const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
      mock.calls.push({ method, path: url.pathname, body });
      const json = (status: number, data: unknown, msg = "success") =>
        new Response(JSON.stringify({ code: status === 200 ? 0 : status, msg, data }), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (url.pathname === "/health") return json(200, { status: "UP", version: "1.0.0" });
      if (url.pathname === "/provision/merchants") {
        mock.provisionCount += 1;
        const headers = new Headers(init?.headers);
        if (mock.failProvision || headers.get("x-llxp-provision-token") !== "provision-token-test") {
          return json(401, null, "自动开通凭证无效");
        }
        if (body.external_ref === "llx-store-tenant:tenant-existing") {
          return json(200, {
            merchant_id: MERCHANT_ID, merchant_no: "MTEST1", credential_id: CREDENTIAL_ID,
            api_secret: null, epay_key: null, created: false,
          });
        }
        return json(200, {
          merchant_id: MERCHANT_ID, merchant_no: "MTEST1", credential_id: CREDENTIAL_ID,
          api_secret: API_SECRET, epay_key: "epay-key-test", created: true,
        });
      }
      // 标准 API：独立验签
      const headers = new Headers(init?.headers);
      const ts = headers.get("x-llxp-timestamp") ?? "";
      const nonce = headers.get("x-llxp-nonce") ?? "";
      const sign = headers.get("x-llxp-sign") ?? "";
      if (headers.get("x-llxp-credential") !== CREDENTIAL_ID) return json(401, null, "凭证不存在");
      if (sign !== hmac(API_SECRET, method, url.pathname, ts, nonce, bodyText)) {
        return json(401, null, "签名验证失败");
      }
      if (method === "POST" && url.pathname === "/api/v1/payments") {
        const outTradeNo = String(body.out_trade_no);
        const existing = mock.orders.get(outTradeNo);
        if (existing) {
          return json(200, {
            order_no: existing.orderNo, out_trade_no: outTradeNo, status: existing.status,
            amount_fen: existing.amountFen, channel_code: "TEST", duplicated: true, dispatch: null,
          });
        }
        const orderNo = `LLXP${mock.orders.size + 1}`;
        mock.orders.set(outTradeNo, { orderNo, amountFen: Number(body.amount_fen), status: "PAYING" });
        return json(200, {
          order_no: orderNo, out_trade_no: outTradeNo, status: "PAYING",
          amount_fen: Number(body.amount_fen), channel_code: mock.channel, duplicated: false,
          dispatch: mock.channel === "TEST"
            ? { type: "test", test_pay_url: `/pay/test/${orderNo}` }
            : { type: "own_qr", pay_url: `/pay/cashier/${orderNo}` },
        });
      }
      const queryMatch = /^\/api\/v1\/payments\/(.+)$/.exec(url.pathname);
      if (method === "GET" && queryMatch) {
        const outTradeNo = decodeURIComponent(queryMatch[1]);
        const order = mock.orders.get(outTradeNo);
        if (!order) return json(404, null, "订单不存在");
        return json(200, {
          order_no: order.orderNo, out_trade_no: outTradeNo, status: order.status,
          amount_fen: order.amountFen, channel_code: mock.channel, paid_at: null, upstream_trade_no: null,
        });
      }
      const closeMatch = /^\/api\/v1\/payments\/(.+)\/close$/.exec(url.pathname);
      if (method === "POST" && closeMatch) {
        const order = mock.orders.get(decodeURIComponent(closeMatch[1]));
        if (!order || order.status !== "PAYING") return json(409, null, "订单不存在或状态不可关闭");
        order.status = "CLOSED";
        return json(200, { order_no: order.orderNo, status: "CLOSED" });
      }
      if (method === "POST" && url.pathname === "/api/v1/refunds") {
        return json(200, { refund_no: "LLXR1", status: mock.refundStatus });
      }
      const refundMatch = /^\/api\/v1\/refunds\/(.+)$/.exec(url.pathname);
      if (method === "GET" && refundMatch) {
        return json(200, { refund_no: "LLXR1", status: mock.queryRefundStatus, amount_fen: 1234 });
      }
      return json(404, null, "not found");
    },
  };
  return mock;
}

function makeConfig(mock: MockPay): ApiConfig {
  return {
    nodeEnv: "test",
    host: "127.0.0.1",
    port: 4000,
    databaseUrl: "postgresql://llx:password@localhost:5432/llx_store",
    ...testSecretFields(),
    corsOrigins: ["http://localhost:3000"],
    allowDevTenantHeader: true,
    exposeDevAuthTokens: true,
    sessionTtlDays: 30,
    cookieSecure: false,
    trustProxy: false,
    logLevel: "silent",
    emailMock: true,
    smtpPort: 587,
    smtpSecure: false,
    publicStorefrontUrl: "https://shop.example.com",
    requireAdminMfa: false,
    webauthnRpId: "localhost",
    webauthnRpName: "LLX Store",
    webauthnOrigin: "http://localhost:3300",
    storageMock: true,
    s3Region: "auto",
    s3ForcePathStyle: false,
    localStorageDir: "./storage-test",
    publicApiUrl: "http://localhost:4000",
    domainSystemSuffix: "example.com",
    llxpApiBaseUrl: PAY_BASE,
    llxpProvisionToken: "provision-token-test",
    llxPayFetch: mock.fetch,
  };
}

const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  while (openApps.length) await openApps.pop()?.close();
});

interface Harness {
  app: Awaited<ReturnType<typeof buildApp>>;
  fake: FakePrisma;
  config: ApiConfig;
  mock: MockPay;
}

async function harness(options: {
  mode?: "TEST" | "PROD";
  enabled?: boolean;
  complete?: boolean;
  withProvider?: boolean;
} = {}): Promise<Harness> {
  const mock = createMockPay();
  const config = makeConfig(mock);
  const fake = createFakePrisma();
  const future = new Date(Date.now() + 30 * 60 * 1000);
  fake.seed("user", [
    { id: "user-owner", email: "owner@example.com", passwordHash: null, displayName: "店主", status: "ACTIVE", emailVerifiedAt: new Date(), mfaEnabled: false, lastLoginAt: null },
  ]);
  fake.seed("session", [
    { id: "session-owner", userId: "user-owner", tokenHash: hashToken(OWNER_TOKEN), expiresAt: new Date(Date.now() + 86_400_000), revokedAt: null, lastSeenAt: new Date(), ipHash: null, userAgent: "vitest" },
  ]);
  fake.seed("tenant", [
    { id: "tenant-1", slug: "shop-a", name: "店铺A", status: "ACTIVE", mode: "INDEPENDENT", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-1/", depth: 0 },
  ]);
  fake.seed("tenantMember", [
    { id: "member-owner", tenantId: "tenant-1", userId: "user-owner", email: "owner@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
  ]);
  if (options.withProvider !== false) {
    fake.seed("paymentProviderConfig", [
      {
        id: "provider-llx-pay", tenantId: "tenant-1", code: "llx-pay", name: "LLX Pay",
        type: "LLX_PAY", enabled: options.enabled ?? true, merchantId: MERCHANT_ID,
        encryptedSecret: options.complete === false
          ? null
          : encryptSecret(API_SECRET, testKeyring(), "payment-provider-secret"),
        config: options.complete === false
          ? { apiBaseUrl: PAY_BASE, mode: options.mode ?? "TEST" }
          : {
              apiBaseUrl: PAY_BASE, credentialId: CREDENTIAL_ID,
              llxMerchantId: MERCHANT_ID, mode: options.mode ?? "TEST",
            },
      },
    ]);
  }
  fake.seed("order", [
    {
      id: "order-1", tenantId: "tenant-1", orderNo: "LLXORDER1",
      email: "buyer@example.com", status: "PENDING_PAYMENT",
      totalMinor: 1234, currency: "CNY", userId: null, tenantCustomerId: null,
      accessTokenHash: hashToken(ACCESS_TOKEN), idempotencyKey: "order-key-1",
      requestHash: "hash-1", expiresAt: future, pointsEarned: 0,
    },
  ]);
  const app = await buildApp({
    config,
    prisma: fake.prisma,
    checkDatabase: async () => undefined,
    checkRedisConnection: async () => undefined,
  });
  openApps.push(app);
  return { app, fake, config, mock };
}

const headers = { host: "shop.example.com", "x-tenant-slug": "shop-a" };
const adminHeaders = { ...headers, authorization: `Bearer ${OWNER_TOKEN}` };

async function createPayment(h: Harness) {
  const response = await h.app.inject({
    method: "POST",
    url: "/v1/orders/LLXORDER1/payments",
    headers: { ...headers, "idempotency-key": "llx-pay-key-1" },
    payload: { providerCode: "llx-pay", accessToken: ACCESS_TOKEN },
  });
  return response;
}

function notifyRequest(h: Harness, overrides: Record<string, unknown> = {}, signSecret = API_SECRET) {
  const payment = h.fake.tables.payment[0];
  const payload = {
    event: "PAY_SUCCESS",
    order_no: payment.llxPayOrderNo ?? "LLXP1",
    out_trade_no: payment.providerTradeId,
    merchant_id: MERCHANT_ID,
    amount_fen: 1234,
    status: "PAID",
    paid_at: new Date().toISOString(),
    ...overrides,
  };
  const rawBody = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const sign = hmac(signSecret, "POST", "/v1/payments/llx-pay/notify", ts, String(payload.order_no), rawBody);
  return h.app.inject({
    method: "POST",
    url: "/v1/payments/llx-pay/notify",
    headers: {
      ...headers,
      "content-type": "application/json",
      "x-llxp-timestamp": ts,
      "x-llxp-sign": sign,
    },
    payload: rawBody,
  });
}

describe("LLX Pay 签名与配置口径", () => {
  it("通知验签拒绝篡改、过期与变形签名", () => {
    const payload = { event: "PAY_SUCCESS", order_no: "LLXP1", amount_fen: 100 };
    const rawBody = JSON.stringify(payload);
    const ts = "1766583000";
    const sign = hmac(API_SECRET, "POST", "/v1/payments/llx-pay/notify", ts, "LLXP1", rawBody);
    const base = {
      secret: API_SECRET, path: "/v1/payments/llx-pay/notify",
      timestamp: ts, rawBody, orderNo: "LLXP1", now: Number(ts) * 1000,
    };
    expect(verifyLlxPayNotify({ ...base, signature: sign })).toBe(true);
    expect(verifyLlxPayNotify({ ...base, signature: sign, rawBody: rawBody.replace("100", "1") })).toBe(false);
    expect(verifyLlxPayNotify({ ...base, signature: `${sign}zz` })).toBe(false);
    expect(verifyLlxPayNotify({ ...base, signature: sign, now: Number(ts) * 1000 + 301_000 })).toBe(false);
  });

  it("integrationInfoFor：TEST 模拟、PROD 正式、配置不完整 BLOCKED", () => {
    const complete = { credentialId: CREDENTIAL_ID, llxMerchantId: MERCHANT_ID, mode: "TEST" };
    expect(integrationInfoFor("LLX_PAY", complete, "production", { hasSecret: true }))
      .toMatchObject({ mode: "SIMULATED", simulated: true, llxPayMode: "TEST" });
    expect(integrationInfoFor("LLX_PAY", { ...complete, mode: "PROD" }, "production", { hasSecret: true }))
      .toMatchObject({ mode: "REAL", simulated: false, llxPayMode: "PROD" });
    expect(integrationInfoFor("LLX_PAY", { mode: "TEST" }, "production", { hasSecret: false }))
      .toMatchObject({ mode: "BLOCKED", llxPayMode: "TEST" });
  });

  it("PROD 模式返回测试通道时适配器拒绝收款", async () => {
    const mock = createMockPay();
    const adapter = new LlxPayPaymentAdapter({
      config: { apiBaseUrl: PAY_BASE, credentialId: CREDENTIAL_ID, llxMerchantId: MERCHANT_ID, mode: "PROD" },
      secret: API_SECRET,
      fetch: mock.fetch,
    });
    await expect(adapter.createPayment({
      tenantId: "tenant-1", orderId: "order-1", orderNo: "LLXORDER1", paymentId: "pay-1",
      amountMinor: 100, currency: "CNY", notifyUrl: "https://shop.example.com/v1/payments/llx-pay/notify",
    })).rejects.toMatchObject({ code: "LLX_PAY_CHANNEL_MISMATCH" });
    await expect(adapter.createPayment({
      tenantId: "tenant-1", orderId: "order-1", orderNo: "LLXORDER1", paymentId: "pay-2",
      amountMinor: 100, currency: "USD", notifyUrl: "https://shop.example.com/notify",
    })).rejects.toMatchObject({ code: "LLX_PAY_CURRENCY_NOT_SUPPORTED" });
  });
});

describe("LLX Pay 支付方式与下单", () => {
  it("TEST 模式下发 llxPayMode/simulated，配置不完整或停用不展示", async () => {
    const h = await harness();
    const response = await h.app.inject({ method: "GET", url: "/v1/payment-methods", headers });
    const item = (response.json().items as Array<Record<string, unknown>>)
      .find((row) => row.code === "llx-pay");
    expect(item).toMatchObject({
      type: "LLX_PAY", integrationMode: "SIMULATED", simulated: true, llxPayMode: "TEST",
    });
    expect(JSON.stringify(response.json())).not.toContain(CREDENTIAL_ID);

    const incomplete = await harness({ complete: false });
    const incompleteRes = await incomplete.app.inject({ method: "GET", url: "/v1/payment-methods", headers });
    expect((incompleteRes.json().items as Array<Record<string, unknown>>)
      .find((row) => row.code === "llx-pay")).toBeUndefined();

    const disabled = await harness({ enabled: false });
    const disabledRes = await disabled.app.inject({ method: "GET", url: "/v1/payment-methods", headers });
    expect((disabledRes.json().items as Array<Record<string, unknown>>)
      .find((row) => row.code === "llx-pay")).toBeUndefined();
  });

  it("下单签名调用支付中心，out_trade_no 含支付单后缀，checkoutUrl 为测试收银台", async () => {
    const h = await harness();
    const response = await createPayment(h);
    expect(response.statusCode, response.body).toBe(201);
    const body = response.json();
    expect(body).toMatchObject({ simulated: true, integrationMode: "SIMULATED", llxPayMode: "TEST" });
    expect(body.checkoutUrl).toBe(`${PAY_BASE}/pay/test/LLXP1`);
    expect(body.providerTradeId).toBe(`LLXORDER1.${body.id}`);
    expect(body.llxPayOrderNo).toBe("LLXP1");
    expect(body.method).toBe("llx-pay-test");
    const createCall = h.mock.calls.find((call) => call.path === "/api/v1/payments");
    expect(createCall?.body).toMatchObject({
      out_trade_no: `LLXORDER1.${body.id}`,
      amount_fen: 1234,
      pay_type: "alipay",
      notify_url: "http://shop.example.com/v1/payments/llx-pay/notify",
      return_url: "http://shop.example.com/orders/LLXORDER1",
    });
  });
});

describe("LLX Pay 通知入账", () => {
  it("TEST 通知只置支付单 PAID，订单/账本隔离，重复通知幂等 200", async () => {
    const h = await harness();
    await createPayment(h);
    const first = await notifyRequest(h);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.body).toBe("success");
    expect(h.fake.tables.payment[0]).toMatchObject({ status: "PAID", method: "llx-pay-test" });
    expect(h.fake.tables.order[0].status).toBe("PENDING_PAYMENT");
    expect((h.fake.tables.outboxEvent ?? []).filter((row) => row.eventType === "order.paid")).toHaveLength(0);
    expect(h.fake.tables.llxPayNotifyEvent).toHaveLength(1);
    expect(h.fake.tables.llxPayNotifyEvent[0]).toMatchObject({ status: "PROCESSED", attempts: 1 });

    const duplicate = await notifyRequest(h);
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.body).toBe("success");
    expect(h.fake.tables.llxPayNotifyEvent).toHaveLength(1);
    expect(h.fake.tables.llxPayNotifyEvent[0].attempts).toBe(2);
    expect(h.fake.tables.order[0].status).toBe("PENDING_PAYMENT");
  });

  it("金额/商户不符与坏签名拒绝且不入账", async () => {
    const h = await harness();
    await createPayment(h);
    const badSign = await notifyRequest(h, {}, "wrong-secret-0123456789abcdef");
    expect(badSign.statusCode).toBe(401);
    expect(h.fake.tables.payment[0].status).toBe("PENDING");

    const amountMismatch = await notifyRequest(h, { amount_fen: 1, order_no: "LLXP-AMOUNT" });
    expect(amountMismatch.statusCode).toBe(400);
    expect(h.fake.tables.payment[0].status).toBe("PENDING");

    const merchantMismatch = await notifyRequest(h, { merchant_id: "999", order_no: "LLXP-MERCHANT" });
    expect(merchantMismatch.statusCode).toBe(400);
    expect(h.fake.tables.payment[0].status).toBe("PENDING");
    expect(h.fake.tables.order[0].status).toBe("PENDING_PAYMENT");
  });

  it("PROD 通知完整入账：订单 PAID + outbox 只一次", async () => {
    const h = await harness({ mode: "PROD" });
    // PROD 下单走真实 pay_url：mock 支付中心只回测试通道，故直接种支付单验通知路径。
    h.fake.seed("payment", [
      {
        id: "payment-prod", tenantId: "tenant-1", orderId: "order-1",
        providerConfigId: "provider-llx-pay", provider: "llx-pay", method: "alipay",
        providerTradeId: "LLXORDER1.payment-prod", llxPayOrderNo: "LLXP-PROD",
        amountMinor: 1234, refundedMinor: 0, currency: "CNY", status: "PENDING",
        idempotencyKey: "pay-prod-key", expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      },
    ]);
    const first = await notifyRequest(h);
    expect(first.statusCode, first.body).toBe(200);
    expect(h.fake.tables.payment[0].status).toBe("PAID");
    expect(h.fake.tables.order[0].status).toBe("PAID");
    expect((h.fake.tables.outboxEvent ?? []).filter((row) => row.eventType === "order.paid")).toHaveLength(1);
    const duplicate = await notifyRequest(h);
    expect(duplicate.statusCode).toBe(200);
    expect((h.fake.tables.outboxEvent ?? []).filter((row) => row.eventType === "order.paid")).toHaveLength(1);
  });
});

describe("LLX Pay 退款与对账", () => {
  it("后台退款走 LLX Pay 退款 API，out_refund_no 幂等关联原单", async () => {
    const h = await harness();
    await createPayment(h);
    await notifyRequest(h);
    const paymentId = h.fake.tables.payment[0].id;
    const refund = await h.app.inject({
      method: "POST",
      url: `/v1/admin/payments/${paymentId}/refund`,
      headers: { ...adminHeaders, "idempotency-key": "llx-refund-key-1" },
      payload: { reason: "测试退款" },
    });
    expect(refund.statusCode, refund.body).toBe(201);
    expect(refund.json()).toMatchObject({ status: "SUCCEEDED", amountMinor: 1234 });
    const refundCall = h.mock.calls.find((call) => call.path === "/api/v1/refunds");
    expect(refundCall?.body).toMatchObject({
      out_trade_no: h.fake.tables.payment[0].providerTradeId,
      amount_fen: 1234,
    });
    expect(String(refundCall?.body.out_refund_no)).toMatch(/^rf-/);
    expect(h.fake.tables.payment[0]).toMatchObject({ status: "REFUNDED", refundedMinor: 1234 });
    // TEST 退款不改订单状态（订单本就未支付）。
    expect(h.fake.tables.order[0].status).toBe("PENDING_PAYMENT");
  });

  it("对账扫描查单收敛 PENDING 支付单，重复扫描不重复入账", async () => {
    const h = await harness();
    await createPayment(h);
    const payment = h.fake.tables.payment[0];
    h.mock.orders.get(payment.providerTradeId)!.status = "PAID";
    const tenant = h.fake.tables.tenant[0] as never;
    const first = await reconcileLlxPayPayments(h.fake.prisma, h.config, tenant, { minAgeMs: 0 });
    expect(first).toMatchObject({ scanned: 1, paid: 1, errors: 0 });
    expect(h.fake.tables.payment[0].status).toBe("PAID");
    expect(h.fake.tables.order[0].status).toBe("PENDING_PAYMENT");
    const second = await reconcileLlxPayPayments(h.fake.prisma, h.config, tenant, { minAgeMs: 0 });
    expect(second.scanned).toBe(0);
  });
});

describe("LLX Pay 商户开通与后台接口", () => {
  it("provision 回填配置默认 TEST 未启用，重复开通幂等不重复调用", async () => {
    const h = await harness({ withProvider: false });
    const tenant = h.fake.tables.tenant[0] as never;
    const first = await provisionTenantLlxPay(h.fake.prisma, h.config, tenant);
    expect(first).toMatchObject({
      ok: true, configured: true, created: true,
      llxMerchantId: MERCHANT_ID, credentialId: CREDENTIAL_ID, mode: "TEST", enabled: false,
    });
    const provider = h.fake.tables.paymentProviderConfig[0];
    expect(provider).toMatchObject({ code: "llx-pay", type: "LLX_PAY", enabled: false, merchantId: MERCHANT_ID });
    expect(provider.config).toMatchObject({ credentialId: CREDENTIAL_ID, llxMerchantId: MERCHANT_ID, mode: "TEST" });
    expect(provider.encryptedSecret).not.toContain(API_SECRET);

    const second = await provisionTenantLlxPay(h.fake.prisma, h.config, tenant);
    expect(second).toMatchObject({ ok: true, created: false });
    expect(h.mock.provisionCount).toBe(1);
  });

  it("provision 扫描失败退避，status 可见失败与下次重试", async () => {
    const h = await harness({ withProvider: false });
    h.mock.failProvision = true;
    const first = await provisionScanLlxPay(h.fake.prisma, h.config);
    expect(first).toMatchObject({ scanned: 1, failed: 1, provisioned: 0 });
    const second = await provisionScanLlxPay(h.fake.prisma, h.config);
    expect(second).toMatchObject({ scanned: 1, skippedBackoff: 1, failed: 0 });
    expect(h.mock.provisionCount).toBe(1);

    const status = await h.app.inject({
      method: "GET", url: "/v1/admin/llx-pay/status", headers: adminHeaders,
    });
    expect(status.statusCode, status.body).toBe(200);
    expect(status.json()).toMatchObject({
      configured: false,
      provision: { lastResult: "FAILED" },
    });
    expect(status.json().provision.nextRetryAt).toBeTruthy();
  });

  it("status 与 test-connection 不回显密钥", async () => {
    const h = await harness();
    await createPayment(h);
    await notifyRequest(h);
    const status = await h.app.inject({
      method: "GET", url: "/v1/admin/llx-pay/status", headers: adminHeaders,
    });
    expect(status.statusCode, status.body).toBe(200);
    expect(status.json()).toMatchObject({
      configured: true, enabled: true, mode: "TEST", llxMerchantId: MERCHANT_ID,
      pendingReconcileCount: 0,
      lastNotifyResult: { status: "PROCESSED", eventType: "PAY_SUCCESS", signatureValid: true },
    });
    expect(status.json().credentialIdMasked).not.toBe(CREDENTIAL_ID);
    expect(JSON.stringify(status.json())).not.toContain(API_SECRET);

    const testConnection = await h.app.inject({
      method: "POST",
      url: "/v1/admin/payment-providers/provider-llx-pay/test-connection",
      headers: adminHeaders,
      payload: {},
    });
    expect(testConnection.statusCode, testConnection.body).toBe(200);
    expect(testConnection.json()).toMatchObject({ ok: true });
    expect(typeof testConnection.json().latencyMs).toBe("number");
    expect(JSON.stringify(testConnection.json())).not.toContain(API_SECRET);
  });
});

describe("LLX Pay 自有收款码 PROD 启用准备", () => {
  it("PROD 自有收款码下单返回收银台 pay_url，非模拟、method 非测试标记", async () => {
    const h = await harness({ mode: "PROD" });
    h.mock.channel = "OWN_QR";
    const response = await createPayment(h);
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json()).toMatchObject({
      simulated: false, integrationMode: "REAL", llxPayMode: "PROD", method: "alipay",
    });
    expect(response.json().checkoutUrl).toBe(`${PAY_BASE}/pay/cashier/LLXP1`);
    const methods = await h.app.inject({ method: "GET", url: "/v1/payment-methods", headers });
    expect((methods.json().items as Array<Record<string, unknown>>)
      .find((row) => row.code === "llx-pay"))
      .toMatchObject({ integrationMode: "REAL", simulated: false, llxPayMode: "PROD" });
  });

  it("模式按支付单锁定：TEST 单在网关切 PROD 后迟到通知仍隔离不入账", async () => {
    const h = await harness();
    await createPayment(h);
    h.fake.tables.paymentProviderConfig[0].config = {
      apiBaseUrl: PAY_BASE, credentialId: CREDENTIAL_ID, llxMerchantId: MERCHANT_ID, mode: "PROD",
    };
    const notify = await notifyRequest(h);
    expect(notify.statusCode, notify.body).toBe(200);
    expect(h.fake.tables.payment[0]).toMatchObject({ status: "PAID", method: "llx-pay-test" });
    expect(h.fake.tables.order[0].status).toBe("PENDING_PAYMENT");
    expect((h.fake.tables.outboxEvent ?? []).filter((row) => row.eventType === "order.paid")).toHaveLength(0);
  });

  it("模式按支付单锁定：PROD 单在网关切回 TEST 后通知仍完整入账", async () => {
    const h = await harness({ mode: "TEST" });
    h.fake.seed("payment", [
      {
        id: "payment-prod2", tenantId: "tenant-1", orderId: "order-1",
        providerConfigId: "provider-llx-pay", provider: "llx-pay", method: "alipay",
        providerTradeId: "LLXORDER1.payment-prod2", llxPayOrderNo: "LLXP-PROD2",
        amountMinor: 1234, refundedMinor: 0, currency: "CNY", status: "PENDING",
        idempotencyKey: "pay-prod2-key", expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      },
    ]);
    const notify = await notifyRequest(h, { channel_code: "OWN_QR" });
    expect(notify.statusCode, notify.body).toBe(200);
    expect(h.fake.tables.order[0].status).toBe("PAID");
  });

  it("PROD 单收到 TEST 通道通知拒绝入账", async () => {
    const h = await harness({ mode: "PROD" });
    h.fake.seed("payment", [
      {
        id: "payment-prod3", tenantId: "tenant-1", orderId: "order-1",
        providerConfigId: "provider-llx-pay", provider: "llx-pay", method: "alipay",
        providerTradeId: "LLXORDER1.payment-prod3", llxPayOrderNo: "LLXP-PROD3",
        amountMinor: 1234, refundedMinor: 0, currency: "CNY", status: "PENDING",
        idempotencyKey: "pay-prod3-key", expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      },
    ]);
    const notify = await notifyRequest(h, { channel_code: "TEST" });
    expect(notify.statusCode).toBe(400);
    expect(h.fake.tables.payment[0].status).toBe("PENDING");
    expect(h.fake.tables.order[0].status).toBe("PENDING_PAYMENT");
  });

  it("待核验通知只提醒不入账，重复不重复提醒，核验通过后支付成功只入账一次", async () => {
    const h = await harness({ mode: "PROD" });
    h.mock.channel = "OWN_QR";
    await createPayment(h);
    const proof = await notifyRequest(h, {
      event: "PAY_PROOF_SUBMITTED", status: "PAYING", channel_code: "OWN_QR",
    });
    expect(proof.statusCode, proof.body).toBe(200);
    expect(h.fake.tables.payment[0].status).toBe("PENDING");
    expect(h.fake.tables.order[0].status).toBe("PENDING_PAYMENT");
    const proofEvents = () => (h.fake.tables.outboxEvent ?? [])
      .filter((row) => row.eventType === "payment.qr_proof_submitted");
    expect(proofEvents()).toHaveLength(1);
    expect(proofEvents()[0].dedupeKey).toContain("llx-pay-proof:");

    const duplicate = await notifyRequest(h, {
      event: "PAY_PROOF_SUBMITTED", status: "PAYING", channel_code: "OWN_QR",
    });
    expect(duplicate.statusCode).toBe(200);
    expect(proofEvents()).toHaveLength(1);

    const paid = await notifyRequest(h, { channel_code: "OWN_QR" });
    expect(paid.statusCode, paid.body).toBe(200);
    expect(h.fake.tables.order[0].status).toBe("PAID");
    expect((h.fake.tables.outboxEvent ?? []).filter((row) => row.eventType === "order.paid")).toHaveLength(1);
    // 已支付后再来待核验通知不再提醒。
    const lateProof = await notifyRequest(h, {
      event: "PAY_PENDING_REVIEW", status: "PAYING", channel_code: "OWN_QR",
    });
    expect(lateProof.statusCode).toBe(200);
    expect(proofEvents()).toHaveLength(1);
  });

  it("自有收款码退款待人工登记：受理停 PENDING 不冒充到账，登记后查退款收敛", async () => {
    const h = await harness({ mode: "PROD" });
    h.mock.channel = "OWN_QR";
    h.mock.refundStatus = "MANUAL_PENDING";
    h.mock.queryRefundStatus = "MANUAL_PENDING";
    await createPayment(h);
    await notifyRequest(h, { channel_code: "OWN_QR" });
    expect(h.fake.tables.order[0].status).toBe("PAID");
    const paymentId = h.fake.tables.payment[0].id;
    const refund = await h.app.inject({
      method: "POST",
      url: `/v1/admin/payments/${paymentId}/refund`,
      headers: { ...adminHeaders, "idempotency-key": "llx-refund-manual-1" },
      payload: { reason: "自有码退款" },
    });
    expect(refund.statusCode, refund.body).toBe(201);
    expect(refund.json()).toMatchObject({ status: "PENDING", amountMinor: 1234 });
    expect(h.fake.tables.payment[0].status).toBe("PAID");
    expect(h.fake.tables.order[0].status).toBe("PAID");
    const logs = (h.fake.tables.paymentLog ?? []).filter(
      (row) => row.event === "refund.pending",
    );
    expect(logs.some((row) => String(row.message).includes("人工登记"))).toBe(true);

    h.mock.queryRefundStatus = "SUCCESS";
    const sync = await h.app.inject({
      method: "POST",
      url: `/v1/admin/refunds/${refund.json().id}/sync`,
      headers: adminHeaders,
      payload: {},
    });
    expect(sync.statusCode, sync.body).toBe(200);
    expect(sync.json().refund).toMatchObject({ status: "SUCCEEDED" });
    expect(h.fake.tables.payment[0]).toMatchObject({ status: "REFUNDED", refundedMinor: 1234 });
  });
});

describe("商家/分站收款人隔离", () => {
  it("商家子租户不单独开通 LLX Pay，扫描跳过且不调用支付中心", async () => {
    const h = await harness();
    h.fake.seed("tenant", [
      { id: "tenant-shop", slug: "merchant-shop", name: "商家小窝", status: "ACTIVE", mode: "INDEPENDENT", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: "tenant-1", hierarchyPath: "/tenant-1/tenant-shop/", depth: 1 },
    ]);
    h.fake.seed("merchant", [
      { id: "merchant-1", tenantId: "tenant-1", userId: "user-owner", name: "商家小窝", contactName: "店主", contactEmail: "owner@example.com", status: "ACTIVE", commissionRateBps: 1000, shopTenantId: "tenant-shop", hostname: "merchant-shop.example.net" },
    ]);
    const scan = await provisionScanLlxPay(h.fake.prisma, h.config);
    expect(scan.skippedMerchantShop).toBe(1);
    expect(h.mock.provisionCount).toBe(0);
    const shopTenant = h.fake.tables.tenant.find((row: any) => row.id === "tenant-shop") as never;
    const direct = await provisionTenantLlxPay(h.fake.prisma, h.config, shopTenant);
    expect(direct).toMatchObject({ ok: false, reason: "MERCHANT_SHOP_USES_PLATFORM" });
    expect(h.mock.provisionCount).toBe(0);
    expect(h.fake.tables.paymentProviderConfig.filter((row: any) => row.tenantId === "tenant-shop")).toHaveLength(0);
  });

  it("分站未配置收款方式时不回落总部收款码", async () => {
    const h = await harness();
    h.fake.seed("paymentProviderConfig", [
      {
        id: "provider-qr-hq", tenantId: "tenant-1", code: "qr-code", name: "码支付",
        type: "QR_CODE", enabled: true, merchantId: null, encryptedSecret: null,
        config: { channels: [{ channel: "ALIPAY", accountName: "平台账户", qrImageUrl: "https://cdn.example.com/qr.png" }] },
      },
    ]);
    h.fake.seed("tenant", [
      { id: "tenant-branch", slug: "branch-a", name: "分站A", status: "ACTIVE", mode: "INDEPENDENT", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: "tenant-1", hierarchyPath: "/tenant-1/tenant-branch/", depth: 1 },
    ]);
    const branchRes = await h.app.inject({
      method: "GET", url: "/v1/payment-methods",
      headers: { host: "branch.example.com", "x-tenant-slug": "branch-a" },
    });
    expect(branchRes.statusCode, branchRes.body).toBe(200);
    const codes = (branchRes.json().items as Array<Record<string, unknown>>).map((row) => row.code);
    expect(codes).not.toContain("qr-code");
    expect(codes).not.toContain("llx-pay");
    expect(JSON.stringify(branchRes.json())).not.toContain("平台账户");
  });

  it("后台订单列表返回码支付待核验标记供确认入口展示", async () => {
    const h = await harness({ withProvider: false });
    h.fake.seed("paymentProviderConfig", [
      {
        id: "provider-qr", tenantId: "tenant-1", code: "qr-code", name: "码支付",
        type: "QR_CODE", enabled: true, merchantId: null, encryptedSecret: null,
        config: { channels: [{ channel: "ALIPAY", accountName: "平台账户", qrImageUrl: "https://cdn.example.com/qr.png" }] },
      },
    ]);
    h.fake.seed("payment", [
      {
        id: "payment-qr-1", tenantId: "tenant-1", orderId: "order-1",
        providerConfigId: "provider-qr", provider: "qr-code", status: "PENDING",
        amountMinor: 1234, refundedMinor: 0, currency: "CNY", method: "qr-code",
        qrState: "USER_SUBMITTED", qrSubmittedAt: new Date(),
        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      },
    ]);
    const response = await h.app.inject({
      method: "GET", url: "/v1/admin/orders?status=PENDING_PAYMENT", headers: adminHeaders,
    });
    expect(response.statusCode, response.body).toBe(200);
    const order = response.json().items[0];
    expect(order.orderNo).toBe("LLXORDER1");
    expect(order.payments[0]).toMatchObject({
      id: "payment-qr-1", providerCode: "qr-code", providerType: "QR_CODE",
      qrState: "USER_SUBMITTED", canReviewQr: true,
    });
  });
});
