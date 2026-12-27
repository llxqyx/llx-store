import { testKeyring, testSecretFields } from "./helpers/test-config.js";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type { ApiConfig } from "../src/config.js";
import {
  signWebhookPayload,
  type PaymentWebhookPayload,
} from "../src/payment-adapters.js";
import { encryptSecret } from "../src/secret.js";
import { createFakePrisma, type FakePrisma } from "./helpers/fake-prisma.js";

/**
 * 支付回调拒绝审计集成测试：真实 Fastify 路由 + 内存假 Prisma。
 * 假 Prisma 的回调式事务抛错时按快照整体回滚，因此能证明拒绝审计
 * 是在主事务之外的独立事务中持久化的（否则审计行会随回滚消失）。
 */

const APP_SECRET = "12345678901234567890123456789012";
const PROVIDER_SECRET = "provider-secret-for-webhook-audit-test-01";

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

async function harness(
  options: { orderExpiresAt?: Date; paymentExpiresAt?: Date } = {},
): Promise<Harness> {
  const fake = createFakePrisma();
  const future = new Date(Date.now() + 30 * 60 * 1000);
  fake.seed("tenant", [
    { id: "tenant-1", slug: "shop-a", name: "店铺A", status: "ACTIVE", mode: "INDEPENDENT", defaultCurrency: "CNY", timezone: "Asia/Shanghai" },
    { id: "tenant-2", slug: "shop-b", name: "店铺B", status: "ACTIVE", mode: "INDEPENDENT", defaultCurrency: "CNY", timezone: "Asia/Shanghai" },
  ]);
  fake.seed("paymentProviderConfig", [
    {
      id: "provider-1", tenantId: "tenant-1", code: "mock", name: "Mock", type: "MOCK",
      enabled: true, merchantId: "merchant-1",
      encryptedSecret: encryptSecret(PROVIDER_SECRET, testKeyring(APP_SECRET), "payment-provider-secret"), config: null,
    },
    {
      id: "provider-2", tenantId: "tenant-2", code: "mock", name: "Mock", type: "MOCK",
      enabled: true, merchantId: "merchant-2",
      encryptedSecret: encryptSecret(PROVIDER_SECRET, testKeyring(APP_SECRET), "payment-provider-secret"), config: null,
    },
  ]);
  fake.seed("order", [
    {
      id: "order-1", tenantId: "tenant-1", orderNo: "LLX-ORDER-1", email: "buyer@example.com",
      status: "PENDING_PAYMENT", totalMinor: 1000, currency: "CNY", userId: null,
      expiresAt: options.orderExpiresAt ?? future, pointsEarned: 0,
    },
    {
      id: "order-2", tenantId: "tenant-2", orderNo: "LLX-ORDER-2", email: "other@example.com",
      status: "PENDING_PAYMENT", totalMinor: 2000, currency: "CNY", userId: null,
      expiresAt: future, pointsEarned: 0,
    },
  ]);
  fake.seed("payment", [
    {
      id: "payment-1", tenantId: "tenant-1", orderId: "order-1", providerConfigId: "provider-1",
      provider: "mock", amountMinor: 1000, refundedMinor: 0, currency: "CNY",
      status: "PENDING", idempotencyKey: "pay-key-1",
      expiresAt: options.paymentExpiresAt ?? future,
    },
    {
      id: "payment-2", tenantId: "tenant-2", orderId: "order-2", providerConfigId: "provider-2",
      provider: "mock", amountMinor: 2000, refundedMinor: 0, currency: "CNY",
      status: "PENDING", idempotencyKey: "pay-key-2", expiresAt: future,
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

function payload(overrides: Partial<PaymentWebhookPayload> = {}): PaymentWebhookPayload {
  return {
    eventId: "evt-1",
    eventType: "payment.succeeded",
    orderNo: "LLX-ORDER-1",
    paymentId: "payment-1",
    providerTradeId: "trade-1",
    amountMinor: 1000,
    currency: "CNY",
    merchantId: "merchant-1",
    occurredAt: new Date().toISOString(),
    ...overrides,
  };
}

function postWebhook(
  h: Harness,
  body: PaymentWebhookPayload,
  options: {
    tenantSlug?: string;
    providerConfigId?: string;
    signature?: string;
    timestamp?: string;
    omitSignature?: boolean;
    secret?: string;
  } = {},
) {
  const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1000));
  const signature =
    options.signature ?? signWebhookPayload(body, options.secret ?? PROVIDER_SECRET, timestamp);
  return h.app.inject({
    method: "POST",
    url: `/v1/payments/webhooks/${options.providerConfigId ?? "provider-1"}`,
    headers: {
      "x-tenant-slug": options.tenantSlug ?? "shop-a",
      ...(options.omitSignature
        ? {}
        : { "x-llx-signature": signature, "x-llx-timestamp": timestamp }),
    },
    payload: body,
  });
}

function accountingSnapshot(fake: FakePrisma) {
  return {
    orderStatus: fake.tables.order?.find((row) => row.id === "order-1")?.status,
    paymentStatus: fake.tables.payment?.find((row) => row.id === "payment-1")?.status,
    outbox: fake.tables.outboxEvent?.length ?? 0,
    orderEvents: fake.tables.orderEvent?.length ?? 0,
    pointEntries: fake.tables.pointEntry?.length ?? 0,
    financeEntries: fake.tables.financeLedgerEntry?.length ?? 0,
  };
}

function expectNoAccounting(fake: FakePrisma) {
  expect(accountingSnapshot(fake)).toEqual({
    orderStatus: "PENDING_PAYMENT",
    paymentStatus: "PENDING",
    outbox: 0,
    orderEvents: 0,
    pointEntries: 0,
    financeEntries: 0,
  });
}

describe("支付回调拒绝独立审计", () => {
  it("无效签名：审计持久化、不改订单状态、审计不含签名与密钥", async () => {
    const h = await harness();
    const body = payload();
    const badSignature = "f".repeat(64);
    const response = await postWebhook(h, body, { signature: badSignature });
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("INVALID_SIGNATURE");

    const events = h.fake.tables.webhookEvent ?? [];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ status: "REJECTED", signatureValid: false, tenantId: "tenant-1" });
    expect(events[0].detail.reason).toBe("INVALID_SIGNATURE");
    expect(h.fake.tables.auditLog).toHaveLength(1);
    const auditText = JSON.stringify({ events, audit: h.fake.tables.auditLog });
    expect(auditText).not.toContain(badSignature);
    expect(auditText).not.toContain(PROVIDER_SECRET);
    expectNoAccounting(h.fake);
  });

  it("无效签名不锁死 eventId：随后真实回调可正常处理且只记一次账", async () => {
    const h = await harness();
    const body = payload();
    const forged = await postWebhook(h, body, { signature: "0".repeat(64) });
    expect(forged.statusCode).toBe(401);

    const genuine = await postWebhook(h, body);
    expect(genuine.statusCode).toBe(200);
    expect(genuine.json()).toMatchObject({ ok: true, status: "PROCESSED" });
    expect(h.fake.tables.webhookEvent).toHaveLength(1);
    expect(h.fake.tables.webhookEvent[0]).toMatchObject({ status: "PROCESSED", signatureValid: true });
    expect(accountingSnapshot(h.fake)).toMatchObject({
      orderStatus: "PAID", paymentStatus: "PAID", outbox: 1, orderEvents: 1,
    });
  });

  it("金额不一致：审计与支付日志持久化，订单不变，重复通知不重复审计行与账务", async () => {
    const h = await harness();
    const body = payload({ amountMinor: 999 });
    const first = await postWebhook(h, body);
    expect(first.statusCode).toBe(400);
    expect(first.json().error.code).toBe("AMOUNT_MISMATCH");

    const second = await postWebhook(h, body);
    expect(second.statusCode).toBe(400);

    const events = h.fake.tables.webhookEvent ?? [];
    expect(events).toHaveLength(1);
    expect(events[0].status).toBe("REJECTED");
    expect(events[0].detail).toMatchObject({
      reason: "AMOUNT_MISMATCH", expectedAmountMinor: 1000, actualAmountMinor: 999, attempts: 2,
    });
    expect(h.fake.tables.paymentLog).toHaveLength(1);
    expect(h.fake.tables.paymentLog[0].event).toBe("webhook.rejected");
    expect(h.fake.tables.auditLog).toHaveLength(1);
    expectNoAccounting(h.fake);
  });

  it("商户号不匹配与缺失商户号均拒绝并审计", async () => {
    const h = await harness();
    const wrong = await postWebhook(h, payload({ eventId: "evt-merchant-1", merchantId: "merchant-x" }));
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error.code).toBe("MERCHANT_MISMATCH");

    const missingBody = payload({ eventId: "evt-merchant-2" });
    delete missingBody.merchantId;
    const missing = await postWebhook(h, missingBody);
    expect(missing.statusCode).toBe(400);

    expect(h.fake.tables.webhookEvent).toHaveLength(2);
    expect(h.fake.tables.webhookEvent.every((row) => row.detail.reason === "MERCHANT_MISMATCH")).toBe(true);
    expectNoAccounting(h.fake);
  });

  it("时间戳过期拒绝并审计为 TIMESTAMP_EXPIRED", async () => {
    const h = await harness();
    const body = payload();
    const staleTimestamp = String(Math.floor(Date.now() / 1000) - 10 * 60);
    const response = await postWebhook(h, body, { timestamp: staleTimestamp });
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("CALLBACK_TIMESTAMP_EXPIRED");
    expect(h.fake.tables.webhookEvent).toHaveLength(1);
    expect(h.fake.tables.webhookEvent[0].detail.reason).toBe("TIMESTAMP_EXPIRED");
    expectNoAccounting(h.fake);
  });

  it("订单已过期：迟到成功回调拒绝审计且不复活订单", async () => {
    const h = await harness({ orderExpiresAt: new Date(Date.now() - 60_000) });
    const response = await postWebhook(h, payload());
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe("ORDER_EXPIRED");
    expect(h.fake.tables.webhookEvent[0].detail).toMatchObject({
      reason: "ORDER_OR_PAYMENT_EXPIRED", orderExpired: true,
    });
    expectNoAccounting(h.fake);
  });

  it("跨租户支付单：本租户查不到即拒绝审计，不影响任一租户订单", async () => {
    const h = await harness();
    // 用店铺A的网关与签名，指向店铺B的支付单/订单。
    const body = payload({ paymentId: "payment-2", orderNo: "LLX-ORDER-2", amountMinor: 2000 });
    const response = await postWebhook(h, body);
    expect(response.statusCode).toBe(404);
    expect(h.fake.tables.webhookEvent).toHaveLength(1);
    expect(h.fake.tables.webhookEvent[0]).toMatchObject({ tenantId: "tenant-1", status: "REJECTED" });
    expect(h.fake.tables.webhookEvent[0].detail.reason).toBe("PAYMENT_NOT_FOUND_OR_CROSS_TENANT");
    expect(h.fake.tables.order.find((row) => row.id === "order-2")?.status).toBe("PENDING_PAYMENT");
    expect(h.fake.tables.payment.find((row) => row.id === "payment-2")?.status).toBe("PENDING");
    expectNoAccounting(h.fake);
  });

  it("跨租户网关 ID 与缺失签名均独立审计", async () => {
    const h = await harness();
    const crossProvider = await postWebhook(h, payload({ eventId: "evt-cross-provider" }), {
      providerConfigId: "provider-2",
    });
    expect(crossProvider.statusCode).toBe(404);

    const noSignature = await postWebhook(h, payload({ eventId: "evt-no-sig" }), {
      omitSignature: true,
    });
    expect(noSignature.statusCode).toBe(401);

    const events = h.fake.tables.webhookEvent ?? [];
    expect(events).toHaveLength(2);
    expect(events.map((row) => row.detail.reason).sort()).toEqual([
      "MISSING_SIGNATURE",
      "PROVIDER_NOT_FOUND_OR_CROSS_TENANT",
    ]);
    expect(events.every((row) => row.status === "REJECTED" && row.tenantId === "tenant-1")).toBe(true);
    expectNoAccounting(h.fake);
  });

  it("成功回调重复通知不重复账务；新 eventId 的重复成功也判 DUPLICATE", async () => {
    const h = await harness();
    const body = payload();
    const first = await postWebhook(h, body);
    expect(first.statusCode).toBe(200);
    const replay = await postWebhook(h, body);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ duplicate: true, status: "PROCESSED" });

    const secondEvent = await postWebhook(h, payload({ eventId: "evt-2" }));
    expect(secondEvent.statusCode).toBe(200);
    expect(secondEvent.json()).toMatchObject({ duplicate: true, status: "DUPLICATE" });

    expect(accountingSnapshot(h.fake)).toMatchObject({
      orderStatus: "PAID", paymentStatus: "PAID", outbox: 1, orderEvents: 1, financeEntries: 0,
    });
    expect(h.fake.tables.paymentLog.filter((row) => row.event === "webhook.payment_succeeded")).toHaveLength(1);
  });

  it("已处理事件被伪造重放：不降级状态、不重复账务、只记尝试", async () => {
    const h = await harness();
    const body = payload();
    expect((await postWebhook(h, body)).statusCode).toBe(200);
    const forged = await postWebhook(h, { ...body, amountMinor: 1 }, { signature: "a".repeat(64) });
    // 伪造重放被拒绝并记录尝试，事件状态不降级、账务不变化。
    expect(forged.statusCode).toBe(401);
    expect(h.fake.tables.webhookEvent[0].detail.attempts).toBeGreaterThanOrEqual(1);
    expect(accountingSnapshot(h.fake)).toMatchObject({ orderStatus: "PAID", outbox: 1, orderEvents: 1 });
    expect(h.fake.tables.webhookEvent).toHaveLength(1);
    expect(h.fake.tables.webhookEvent[0].status).toBe("PROCESSED");
  });
});
