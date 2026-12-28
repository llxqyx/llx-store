import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import { encryptSecret } from "../src/secret.js";
import { createFakePrisma, type FakePrisma } from "./helpers/fake-prisma.js";
import { testKeyring, testSecretFields } from "./helpers/test-config.js";

/**
 * 支付宝官方模式路由测试：支付方式下发与下单地址派生。
 * 本地 RSA 密钥 + 假 Prisma，不访问沙箱/正式网关。
 */

const APP_ID = "2021000000000001";
const SELLER_ID = "2088000000000001";
const ACCESS_TOKEN = "order-access-token-0123456789";

function rsaKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}
const appKeys = rsaKeyPair();
const alipayKeys = rsaKeyPair();

const config: ApiConfig = {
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
};

const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  while (openApps.length) await openApps.pop()?.close();
});

async function harness(providerConfig: Record<string, unknown>, encryptedSecret: string | null) {
  const fake: FakePrisma = createFakePrisma();
  const future = new Date(Date.now() + 30 * 60 * 1000);
  fake.seed("tenant", [
    { id: "tenant-1", slug: "shop-a", name: "店铺A", status: "ACTIVE", mode: "INDEPENDENT", defaultCurrency: "CNY", timezone: "Asia/Shanghai" },
  ]);
  fake.seed("paymentProviderConfig", [
    {
      id: "provider-alipay", tenantId: "tenant-1", code: "alipay", name: "支付宝",
      type: "ALIPAY", enabled: true, merchantId: SELLER_ID, encryptedSecret,
      config: providerConfig,
    },
  ]);
  fake.seed("order", [
    {
      id: "order-1", tenantId: "tenant-1", orderNo: "LLX-ORDER-1",
      email: "buyer@example.com", status: "PENDING_PAYMENT",
      totalMinor: 1234, currency: "CNY", userId: null,
      accessTokenHash: hashToken(ACCESS_TOKEN),
      expiresAt: future, pointsEarned: 0,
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

function completeConfig(extra: Record<string, unknown> = {}) {
  return {
    integrationMode: "REAL",
    appId: APP_ID,
    alipayPublicKey: alipayKeys.publicKey,
    sellerId: SELLER_ID,
    ...extra,
  };
}

const headers = { host: "shop.example.com", "x-tenant-slug": "shop-a" };

describe("支付宝官方模式路由", () => {
  it("支付方式下发 REAL/沙箱/产品，不泄露配置与密钥", async () => {
    const { app } = await harness(
      completeConfig(),
      encryptSecret(appKeys.privateKey, testKeyring(), "payment-provider-secret"),
    );
    const response = await app.inject({ method: "GET", url: "/v1/payment-methods", headers });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { items: Array<Record<string, unknown>> };
    const alipay = body.items.find((item) => item.code === "alipay");
    expect(alipay).toMatchObject({
      integrationMode: "REAL",
      simulated: false,
      realIntegration: "CONFIGURED",
      alipayProduct: "page",
      alipayEnvironment: "sandbox",
    });
    expect(JSON.stringify(body)).not.toContain(APP_ID);
    expect(JSON.stringify(body)).not.toContain("alipayPublicKey");
  });

  it("配置不完整的 REAL 网关不对客户展示", async () => {
    const { app } = await harness({ integrationMode: "REAL" }, null);
    const response = await app.inject({ method: "GET", url: "/v1/payment-methods", headers });
    const body = response.json() as { items: Array<Record<string, unknown>> };
    expect(body.items.find((item) => item.code === "alipay")).toBeUndefined();
  });

  it("下单派生店铺域名通知/返回地址，out_trade_no=Payment.id", async () => {
    const { app, fake } = await harness(
      completeConfig(),
      encryptSecret(appKeys.privateKey, testKeyring(), "payment-provider-secret"),
    );
    const response = await app.inject({
      method: "POST",
      url: "/v1/orders/LLX-ORDER-1/payments",
      headers: { ...headers, "idempotency-key": "alipay-pay-key-1" },
      payload: { providerCode: "alipay", accessToken: ACCESS_TOKEN },
    });
    expect(response.statusCode).toBe(201);
    const body = response.json() as Record<string, unknown>;
    expect(body).toMatchObject({
      simulated: false, integrationMode: "REAL", product: "page", environment: "sandbox",
    });
    const checkout = new URL(String(body.checkoutUrl));
    expect(checkout.hostname).toContain("alipaydev.com");
    expect(checkout.searchParams.get("notify_url")).toBe(
      "http://shop.example.com/v1/payments/alipay/notify",
    );
    expect(checkout.searchParams.get("return_url")).toBe(
      "http://shop.example.com/orders/LLX-ORDER-1",
    );
    const biz = JSON.parse(checkout.searchParams.get("biz_content") ?? "{}");
    expect(biz.out_trade_no).toBe(body.id);
    expect(biz.total_amount).toBe("12.34");
    expect(fake.tables.payment[0].providerTradeId).toBe(body.id);

    // 同幂等键回放同一支付单，不重复下单。
    const replay = await app.inject({
      method: "POST",
      url: "/v1/orders/LLX-ORDER-1/payments",
      headers: { ...headers, "idempotency-key": "alipay-pay-key-1" },
      payload: { providerCode: "alipay", accessToken: ACCESS_TOKEN },
    });
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as Record<string, unknown>).id).toBe(body.id);
    expect(fake.tables.payment).toHaveLength(1);
  });

  it("外部 returnUrl 域名不属于店铺时拒绝下单", async () => {
    const { app, fake } = await harness(
      completeConfig(),
      encryptSecret(appKeys.privateKey, testKeyring(), "payment-provider-secret"),
    );
    const response = await app.inject({
      method: "POST",
      url: "/v1/orders/LLX-ORDER-1/payments",
      headers: { ...headers, "idempotency-key": "alipay-pay-key-2" },
      payload: {
        providerCode: "alipay",
        accessToken: ACCESS_TOKEN,
        returnUrl: "https://evil.example.net/return",
      },
    });
    expect(response.statusCode).toBe(400);
    expect(fake.tables.payment).toHaveLength(0);
  });
});
