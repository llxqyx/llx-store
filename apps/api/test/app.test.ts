import { testSecretFields } from "./helpers/test-config.js";
import type { PrismaClient } from "@prisma/client";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type { ApiConfig } from "../src/config.js";

const config: ApiConfig = {
  nodeEnv: "test",
  host: "127.0.0.1",
  port: 4000,
  databaseUrl: "postgresql://llx:password@localhost:5432/llx_store",
  redisUrl: "redis://localhost:6379",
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
  publicStorefrontUrl: "http://localhost:3300",
  requireAdminMfa: true,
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

const tenant = {
  id: "tenant-1",
  slug: "demo",
  name: "Demo Store",
  mode: "INDEPENDENT",
  status: "ACTIVE",
  defaultCurrency: "CNY",
  timezone: "Asia/Shanghai",
  createdAt: new Date(),
  updatedAt: new Date(),
};

function createFakePrisma() {
  const product = {
    id: "product-1",
    tenantId: tenant.id,
    categoryId: null,
    sku: "CARD-001",
    slug: "card-001",
    name: "激活码",
    description: null,
    kind: "CARD_KEY",
    fulfillmentMode: "AUTO",
    status: "ACTIVE",
    priceMinor: 1990,
    compareAtPriceMinor: null,
    currency: "CNY",
    stock: 10,
    reservedStock: 2,
    createdAt: new Date(),
    updatedAt: new Date(),
    category: null,
    images: [],
    variants: [],
  };

  const tx = {
    $executeRaw: async () => 1,
    product: {
      findMany: async () => [product],
      count: async () => 1,
    },
    order: {
      findUnique: async () => null,
      create: async ({ data }: any) => ({
        id: "order-1",
        orderNo: data.orderNo,
        status: data.status,
        totalMinor: data.totalMinor,
        currency: data.currency,
        expiresAt: data.expiresAt,
      }),
    },
    inventoryLedger: { create: async () => ({ id: "ledger-1" }) },
    orderEvent: { create: async () => ({ id: "order-event-1" }) },
    outboxEvent: { create: async () => ({ id: "event-1" }) },
  };

  return {
    tenantDomain: { findUnique: async () => null },
    tenant: { findUnique: async () => tenant },
    $transaction: async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
    $queryRaw: async () => [{ "?column?": 1 }],
  } as unknown as PrismaClient;
}

describe("API 基础路由", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("健康检查不依赖数据库", async () => {
    app = await buildApp({
      config,
      prisma: createFakePrisma(),
      checkDatabase: async () => undefined,
      checkRedisConnection: async () => undefined,
    });
    const response = await app.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true, version: "1.2.0" });
  });

  it("就绪检查报告数据库和 Redis 状态", async () => {
    app = await buildApp({
      config,
      prisma: createFakePrisma(),
      checkDatabase: async () => undefined,
      checkRedisConnection: async () => undefined,
    });
    const response = await app.inject({ method: "GET", url: "/ready" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ok: true,
      checks: { database: "ok", redis: "ok" },
    });
  });

  it("开发租户 Header 可以读取商品并计算可用库存", async () => {
    app = await buildApp({
      config,
      prisma: createFakePrisma(),
      checkDatabase: async () => undefined,
      checkRedisConnection: async () => undefined,
    });
    const response = await app.inject({
      method: "GET",
      url: "/v1/products",
      headers: { "x-tenant-slug": "demo" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().items[0]).toMatchObject({
      sku: "CARD-001",
      availableStock: 8,
    });
  });

  it("创建订单必须提供 Idempotency-Key", async () => {
    app = await buildApp({
      config,
      prisma: createFakePrisma(),
      checkDatabase: async () => undefined,
      checkRedisConnection: async () => undefined,
    });
    const response = await app.inject({
      method: "POST",
      url: "/v1/orders",
      headers: { "x-tenant-slug": "demo" },
      payload: {
        email: "buyer@example.com",
        items: [{ productId: "product-1", quantity: 1 }],
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("BAD_REQUEST");
  });

  it("使用幂等键创建待支付订单", async () => {
    app = await buildApp({
      config,
      prisma: createFakePrisma(),
      checkDatabase: async () => undefined,
      checkRedisConnection: async () => undefined,
    });
    const response = await app.inject({
      method: "POST",
      url: "/v1/orders",
      headers: {
        "x-tenant-slug": "demo",
        "idempotency-key": "test-order-0001",
      },
      payload: {
        email: "buyer@example.com",
        items: [
          { productId: "product-1", quantity: 1 },
          { productId: "product-1", quantity: 2 },
        ],
      },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      status: "PENDING_PAYMENT",
      totalMinor: 5970,
      currency: "CNY",
    });
  });
});
