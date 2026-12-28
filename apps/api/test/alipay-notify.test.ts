import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type { ApiConfig } from "../src/config.js";
import { buildSignContent, signContent } from "../src/payment/alipay/sign.js";
import { createFakePrisma, type FakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 支付宝官方异步通知路由集成测试：真实 Fastify 路由 + 内存假 Prisma，
 * 本地生成 RSA 密钥对模拟支付宝签名（私钥签名、公钥配置进网关）。
 * 假 Prisma 不模拟 RLS/真实锁，隔离口径见 fake-prisma.ts 头注释。
 */

const APP_SECRET = "alipay-notify-test-secret-0123456789abcdef";
const APP_ID = "2021000000000001";
const SELLER_ID = "2088000000000001";

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const config: ApiConfig = {
  nodeEnv: "test",
  host: "127.0.0.1",
  port: 4000,
  databaseUrl: "postgresql://llx:password@localhost:5432/llx_store",
  ...testSecretFields(APP_SECRET),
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
  publicStorefrontUrl: "http://localhost:3300",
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
};

interface Harness {
  app: Awaited<ReturnType<typeof buildApp>>;
  fake: FakePrisma;
}

const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  while (openApps.length) await openApps.pop()?.close();
});

async function harness(): Promise<Harness> {
  const fake = createFakePrisma();
  const future = new Date(Date.now() + 30 * 60 * 1000);
  fake.seed("tenant", [
    { id: "tenant-1", slug: "shop-a", name: "店铺A", status: "ACTIVE", mode: "INDEPENDENT", defaultCurrency: "CNY", timezone: "Asia/Shanghai" },
  ]);
  fake.seed("paymentProviderConfig", [
    {
      id: "provider-alipay", tenantId: "tenant-1", code: "alipay", name: "支付宝",
      type: "ALIPAY", enabled: true, merchantId: SELLER_ID, encryptedSecret: null,
      config: { appId: APP_ID, sellerId: SELLER_ID, alipayPublicKey: publicKey },
    },
  ]);
  fake.seed("order", [
    {
      id: "order-1", tenantId: "tenant-1", orderNo: "LLX-ORDER-1",
      email: "buyer@example.com", status: "PENDING_PAYMENT",
      totalMinor: 1234, currency: "CNY", userId: null,
      expiresAt: future, pointsEarned: 0,
    },
  ]);
  fake.seed("payment", [
    {
      id: "payment-1", tenantId: "tenant-1", orderId: "order-1",
      providerConfigId: "provider-alipay", provider: "alipay",
      // 下单阶段 providerTradeId 存 out_trade_no（Payment.id），
      // 通知入账后才被 trade_no 覆盖，不得误判 TRADE_NO_MISMATCH。
      providerTradeId: "payment-1",
      amountMinor: 1234, refundedMinor: 0, currency: "CNY",
      status: "PENDING", idempotencyKey: "pay-key-1", expiresAt: future,
    },
  ]);
  const app = await buildApp({
    config,
    prisma: fake.prisma,
    checkDatabase: async () => undefined,
    checkRedisConnection: async () => undefined,
  });
  openApps.push(app);
  return { app, fake };
}

function notifyParams(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    notify_time: "2026-12-28 12:00:00",
    notify_type: "trade_status_sync",
    notify_id: "notify-1",
    app_id: APP_ID,
    charset: "utf-8",
    version: "1.0",
    sign_type: "RSA2",
    trade_no: "2026122822000000000001",
    out_trade_no: "payment-1",
    trade_status: "TRADE_SUCCESS",
    total_amount: "12.34",
    seller_id: SELLER_ID,
    buyer_id: "2088000000000002",
    gmt_payment: "2026-12-28 12:00:01",
    ...overrides,
  };
}

function signedBody(params: Record<string, string>): string {
  const sign = signContent(
    buildSignContent(params, { excludeSignType: true }),
    privateKey,
  );
  return new URLSearchParams({ ...params, sign }).toString();
}

async function postNotify(app: Harness["app"], body: string) {
  return app.inject({
    method: "POST",
    url: "/v1/payments/alipay/notify",
    headers: {
      "content-type": "application/x-www-form-urlencoded;charset=utf-8",
      "x-tenant-slug": "shop-a",
    },
    payload: body,
  });
}

describe("支付宝官方异步通知", () => {
  it("验签核对通过后置 PAID、写事件与 outbox，应答 success", async () => {
    const { app, fake } = await harness();
    const response = await postNotify(app, signedBody(notifyParams()));
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("success");

    const payment = fake.tables.payment[0];
    expect(payment.status).toBe("PAID");
    expect(payment.providerTradeId).toBe("2026122822000000000001");
    expect(payment.alipayAppId).toBe(APP_ID);
    expect(payment.alipaySellerId).toBe(SELLER_ID);
    expect(payment.alipayBuyerId).toBe("2088000000000002");
    expect(fake.tables.order[0].status).toBe("PAID");

    const events = fake.tables.alipayNotifyEvent;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      notifyId: "notify-1",
      status: "PROCESSED",
      signatureValid: true,
      totalAmountMinor: 1234,
      paymentId: "payment-1",
    });
    expect(
      fake.tables.outboxEvent.filter((row) => row.eventType === "order.paid"),
    ).toHaveLength(1);
    expect(
      fake.tables.paymentLog.some((row) => row.event === "alipay.notify_succeeded"),
    ).toBe(true);
  });

  it("同一 notify_id 重复通知幂等：success、attempts 递增、不重复入账", async () => {
    const { app, fake } = await harness();
    const body = signedBody(notifyParams());
    expect((await postNotify(app, body)).body).toBe("success");
    const again = await postNotify(app, body);
    expect(again.statusCode).toBe(200);
    expect(again.body).toBe("success");
    expect(fake.tables.alipayNotifyEvent).toHaveLength(1);
    expect(fake.tables.alipayNotifyEvent[0].attempts).toBe(2);
    expect(
      fake.tables.outboxEvent.filter((row) => row.eventType === "order.paid"),
    ).toHaveLength(1);
    expect(fake.tables.orderEvent).toHaveLength(1);
  });

  it("新 notify_id 的 TRADE_FINISHED 重复入账通知按 DUPLICATE 确认", async () => {
    const { app, fake } = await harness();
    await postNotify(app, signedBody(notifyParams()));
    const response = await postNotify(
      app,
      signedBody(notifyParams({ notify_id: "notify-2", trade_status: "TRADE_FINISHED" })),
    );
    expect(response.body).toBe("success");
    const duplicate = fake.tables.alipayNotifyEvent.find(
      (row) => row.notifyId === "notify-2",
    );
    expect(duplicate?.status).toBe("DUPLICATE");
    expect(
      fake.tables.outboxEvent.filter((row) => row.eventType === "order.paid"),
    ).toHaveLength(1);
  });

  it("签名无效拒绝且不锁死 notify_id，真实通知随后可接管入账", async () => {
    const { app, fake } = await harness();
    const forged = new URLSearchParams({
      ...notifyParams(),
      sign: Buffer.from("forged-signature").toString("base64"),
    }).toString();
    const rejected = await postNotify(app, forged);
    expect(rejected.statusCode).toBe(401);
    expect(rejected.body).toBe("fail");
    expect(fake.tables.payment[0].status).toBe("PENDING");
    expect(fake.tables.alipayNotifyEvent[0]).toMatchObject({
      status: "REJECTED",
      signatureValid: false,
    });

    const real = await postNotify(app, signedBody(notifyParams()));
    expect(real.body).toBe("success");
    expect(fake.tables.payment[0].status).toBe("PAID");
    expect(fake.tables.alipayNotifyEvent).toHaveLength(1);
    expect(fake.tables.alipayNotifyEvent[0]).toMatchObject({
      status: "PROCESSED",
      signatureValid: true,
      attempts: 2,
    });
  });

  it("金额不一致为已验签终态拒绝，重放仍 fail 且不入账", async () => {
    const { app, fake } = await harness();
    const body = signedBody(notifyParams({ total_amount: "99.99" }));
    const response = await postNotify(app, body);
    expect(response.statusCode).toBe(400);
    expect(response.body).toBe("fail");
    expect(fake.tables.payment[0].status).toBe("PENDING");
    expect(fake.tables.alipayNotifyEvent[0]).toMatchObject({
      status: "REJECTED",
      signatureValid: true,
    });
    const replay = await postNotify(app, body);
    expect(replay.body).toBe("fail");
    expect(fake.tables.alipayNotifyEvent[0].attempts).toBe(2);
    expect(fake.tables.order[0].status).toBe("PENDING_PAYMENT");
  });

  it("app_id / seller_id 不匹配拒绝", async () => {
    const { app, fake } = await harness();
    const wrongApp = await postNotify(
      app,
      signedBody(notifyParams({ app_id: "2021000000009999" })),
    );
    expect(wrongApp.body).toBe("fail");
    const wrongSeller = await postNotify(
      app,
      signedBody(notifyParams({ notify_id: "notify-2", seller_id: "2088000000009999" })),
    );
    expect(wrongSeller.body).toBe("fail");
    expect(fake.tables.payment[0].status).toBe("PENDING");
    expect(fake.tables.alipayNotifyEvent).toHaveLength(2);
  });

  it("WAIT_BUYER_PAY 确认收悉不入账，后续成功通知入账；TRADE_CLOSED 置 FAILED", async () => {
    const { app, fake } = await harness();
    const waiting = await postNotify(
      app,
      signedBody(notifyParams({ trade_status: "WAIT_BUYER_PAY" })),
    );
    expect(waiting.body).toBe("success");
    expect(fake.tables.payment[0].status).toBe("PENDING");

    const paid = await postNotify(
      app,
      signedBody(notifyParams({ notify_id: "notify-2" })),
    );
    expect(paid.body).toBe("success");
    expect(fake.tables.payment[0].status).toBe("PAID");

    const second = await harness();
    const closed = await postNotify(
      second.app,
      signedBody(notifyParams({ trade_status: "TRADE_CLOSED" })),
    );
    expect(closed.body).toBe("success");
    expect(second.fake.tables.payment[0].status).toBe("FAILED");
    expect(second.fake.tables.payment[0].failureCode).toBe("ALIPAY_TRADE_CLOSED");
    expect(second.fake.tables.order[0].status).toBe("PENDING_PAYMENT");
  });

  it("out_trade_no 为订单号时兼容定位支付单", async () => {
    const { app, fake } = await harness();
    const response = await postNotify(
      app,
      signedBody(notifyParams({ out_trade_no: "LLX-ORDER-1" })),
    );
    expect(response.body).toBe("success");
    expect(fake.tables.payment[0].status).toBe("PAID");
  });

  it("支付单不存在与缺 notify_id 分别 fail 并留审计/不建事件", async () => {
    const { app, fake } = await harness();
    const missing = await postNotify(
      app,
      signedBody(notifyParams({ out_trade_no: "payment-unknown" })),
    );
    expect(missing.statusCode).toBe(404);
    expect(missing.body).toBe("fail");
    expect(fake.tables.alipayNotifyEvent[0]).toMatchObject({
      status: "REJECTED",
      signatureValid: true,
      paymentId: null,
    });

    const noNotifyId = notifyParams({ notify_id: "notify-2" });
    delete noNotifyId.notify_id;
    const response = await postNotify(app, signedBody(noNotifyId));
    expect(response.statusCode).toBe(400);
    expect(response.body).toBe("fail");
    expect(fake.tables.alipayNotifyEvent).toHaveLength(1);
  });

  it("重复参数（参数污染）直接 fail，不入账不建事件", async () => {
    const { app, fake } = await harness();
    const body = `${signedBody(notifyParams())}&total_amount=0.01`;
    const response = await postNotify(app, body);
    expect(response.statusCode).toBe(400);
    expect(response.body).toBe("fail");
    expect(fake.tables.payment[0].status).toBe("PENDING");
    expect(fake.tables.alipayNotifyEvent ?? []).toHaveLength(0);
  });
});
