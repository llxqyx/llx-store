import type { PrismaClient } from "@prisma/client";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type { ApiConfig } from "../src/config.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 商家商品展示隔离：主站（llxjt）前台只展示自营商品（merchantId 为空），
 * 商家商品只在带 merchantId 的商家店铺上下文展示；详情无上下文 404。
 */

const config: ApiConfig = {
  nodeEnv: "test",
  host: "127.0.0.1",
  port: 4000,
  databaseUrl: "postgresql://llx:password@localhost:5432/llx_store",
  redisUrl: "redis://localhost:6379",
  ...testSecretFields(),
  corsOrigins: ["http://localhost:3000"],
  allowDevTenantHeader: true,
  exposeDevAuthTokens: false,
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
  domainSystemSuffix: "llxqy.icu",
};

const tenant = {
  id: "tenant-llxjt",
  slug: "llxjt",
  name: "林惜集团",
  mode: "INDEPENDENT",
  status: "ACTIVE",
  defaultCurrency: "CNY",
  timezone: "Asia/Shanghai",
  createdAt: new Date(),
  updatedAt: new Date(),
};

const merchants = [
  { id: "merchant-1", tenantId: tenant.id, name: "甲商家", businessScope: "数码", status: "ACTIVE", contactEmail: "a@example.com", contactPhone: "13800000000", createdAt: new Date() },
  { id: "merchant-2", tenantId: tenant.id, name: "乙商家", businessScope: null, status: "ACTIVE", contactEmail: "b@example.com", contactPhone: null, createdAt: new Date() },
  { id: "merchant-frozen", tenantId: tenant.id, name: "冻结商家", businessScope: null, status: "FROZEN", contactEmail: "c@example.com", contactPhone: null, createdAt: new Date() },
];

function product(id: string, slug: string, merchantId: string | null) {
  return {
    id,
    tenantId: tenant.id,
    merchantId,
    merchant: merchantId
      ? { id: merchantId, name: merchants.find((m) => m.id === merchantId)?.name ?? merchantId }
      : null,
    categoryId: null,
    category: null,
    sku: slug.toUpperCase(),
    slug,
    name: slug,
    description: null,
    kind: "PHYSICAL",
    fulfillmentMode: "MANUAL",
    status: "ACTIVE",
    priceMinor: 1000,
    compareAtPriceMinor: null,
    currency: "CNY",
    stock: 5,
    reservedStock: 0,
    sortOrder: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    images: [],
    variants: [],
  };
}

const products = [
  product("p-main", "main-product", null),
  product("p-m1", "merchant-one-product", "merchant-1"),
  product("p-m2", "merchant-two-product", "merchant-2"),
];

const categoryCountWheres: unknown[] = [];

function createFakePrisma() {
  const tx = {
    $executeRaw: async () => 1,
    merchant: {
      findFirst: async ({ where, select }: any) => {
        const row =
          merchants.find(
            (m) => m.id === where.id && m.tenantId === where.tenantId && m.status === where.status,
          ) ?? null;
        if (!row || !select) return row;
        return Object.fromEntries(
          Object.keys(select).filter((key) => select[key]).map((key) => [key, (row as any)[key]]),
        );
      },
    },
    product: {
      count: async ({ where }: any) =>
        products.filter(
          (p) => p.tenantId === where.tenantId && p.status === where.status && p.merchantId === where.merchantId,
        ).length,
      findMany: async ({ where }: any) =>
        products.filter(
          (p) => p.tenantId === where.tenantId && p.status === where.status && p.merchantId === where.merchantId,
        ),
      findFirst: async ({ where }: any) =>
        products.find(
          (p) =>
            p.tenantId === where.tenantId &&
            p.slug === where.slug &&
            p.status === where.status &&
            p.merchantId === where.merchantId,
        ) ?? null,
    },
    category: {
      findMany: async ({ select }: any) => {
        categoryCountWheres.push(select._count.select.products.where);
        return [];
      },
    },
    exchangeRate: { findUnique: async () => null },
  };
  return {
    tenantDomain: { findUnique: async () => null },
    tenant: { findUnique: async () => tenant },
    $transaction: async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
    $queryRaw: async () => [{ "?column?": 1 }],
  } as unknown as PrismaClient;
}

describe("商家商品展示隔离", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
    categoryCountWheres.length = 0;
  });

  async function start() {
    app = await buildApp({
      config,
      prisma: createFakePrisma(),
      checkDatabase: async () => undefined,
      checkRedisConnection: async () => undefined,
    });
    return app;
  }

  const headers = { "x-tenant-slug": "llxjt" };

  it("主站商品列表只返回自营商品，分类计数只算自营", async () => {
    const instance = await start();
    const list = await instance.inject({ method: "GET", url: "/v1/products", headers });
    expect(list.statusCode).toBe(200);
    expect(list.json().items.map((item: any) => item.slug)).toEqual(["main-product"]);
    expect(list.json().pagination.total).toBe(1);

    const categories = await instance.inject({ method: "GET", url: "/v1/categories", headers });
    expect(categories.statusCode).toBe(200);
    expect(categoryCountWheres).toEqual([{ status: "ACTIVE", merchantId: null }]);
  });

  it("商家店铺上下文只返回该商家商品", async () => {
    const instance = await start();
    const list = await instance.inject({
      method: "GET",
      url: "/v1/products?merchantId=merchant-1",
      headers,
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().items.map((item: any) => item.slug)).toEqual(["merchant-one-product"]);
    expect(list.json().items[0].merchant).toEqual({ id: "merchant-1", name: "甲商家" });

    const categories = await instance.inject({
      method: "GET",
      url: "/v1/categories?merchantId=merchant-1",
      headers,
    });
    expect(categories.statusCode).toBe(200);
    expect(categoryCountWheres).toEqual([{ status: "ACTIVE", merchantId: "merchant-1" }]);
  });

  it("商家商品详情必须带对应商家上下文", async () => {
    const instance = await start();
    const noContext = await instance.inject({
      method: "GET",
      url: "/v1/products/merchant-one-product",
      headers,
    });
    expect(noContext.statusCode).toBe(404);

    const wrongMerchant = await instance.inject({
      method: "GET",
      url: "/v1/products/merchant-one-product?merchantId=merchant-2",
      headers,
    });
    expect(wrongMerchant.statusCode).toBe(404);

    const ownShop = await instance.inject({
      method: "GET",
      url: "/v1/products/merchant-one-product?merchantId=merchant-1",
      headers,
    });
    expect(ownShop.statusCode).toBe(200);
    expect(ownShop.json().slug).toBe("merchant-one-product");

    const mainProduct = await instance.inject({
      method: "GET",
      url: "/v1/products/main-product",
      headers,
    });
    expect(mainProduct.statusCode).toBe(200);
  });

  it("商家店铺页接口只给展示字段，冻结/不存在商家 404", async () => {
    const instance = await start();
    const shop = await instance.inject({ method: "GET", url: "/v1/merchants/merchant-1", headers });
    expect(shop.statusCode).toBe(200);
    expect(shop.json()).toMatchObject({ id: "merchant-1", name: "甲商家", productCount: 1 });
    expect(shop.json().contactEmail).toBeUndefined();
    expect(shop.json().contactPhone).toBeUndefined();

    for (const url of [
      "/v1/merchants/merchant-frozen",
      "/v1/merchants/not-exist",
      "/v1/products?merchantId=merchant-frozen",
      "/v1/products?merchantId=not-exist",
    ]) {
      const response = await instance.inject({ method: "GET", url, headers });
      expect(response.statusCode, url).toBe(404);
    }
  });
});
