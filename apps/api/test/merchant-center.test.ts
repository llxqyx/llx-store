import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import { calculateCommission } from "../src/merchant-service.js";
import { createFakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 商家中心回归（内存假 Prisma，不连真实库、不触生产）：
 * 审核建商家、冻结恢复、佣金率、商品归属隔离、工作台商品/订单/发货
 * 备注、结算生成与审核、佣金流水、提现申请与审核、管理员列表详情。
 * 商家≠分站：全程不产生租户/域名/套餐订阅。
 */

const baseConfig: ApiConfig = {
  nodeEnv: "test",
  host: "127.0.0.1",
  port: 4000,
  databaseUrl: "postgresql://llx:password@localhost:5432/llx_store",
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
  domainSystemSuffix: "example.com",
};

const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  while (openApps.length) await openApps.pop()?.close();
});

const TOKENS = {
  owner: "token-merchant-center-owner-00001",
  ownerB: "token-merchant-center-ownerb-0001",
  merchantA: "token-merchant-center-a-000000001",
  merchantB: "token-merchant-center-b-000000001",
  customer: "token-merchant-center-cust-000001",
} as const;

async function harness() {
  const fake = createFakePrisma();
  const users = [
    ["user-owner", "owner@example.com", TOKENS.owner],
    ["user-owner-b", "owner-b@example.com", TOKENS.ownerB],
    ["user-merchant-a", "merchant-a@example.com", TOKENS.merchantA],
    ["user-merchant-b", "merchant-b@example.com", TOKENS.merchantB],
    ["user-customer", "customer@example.com", TOKENS.customer],
  ] as const;
  fake.seed("user", users.map(([id, email]) => ({
    id, email, passwordHash: null, displayName: id, status: "ACTIVE",
    emailVerifiedAt: new Date(), mfaEnabled: false, lastLoginAt: null,
  })));
  fake.seed("session", users.map(([id, , token]) => ({
    id: `session-${id}`, userId: id, tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 86_400_000), revokedAt: null,
    lastSeenAt: new Date(), ipHash: null, userAgent: "vitest",
  })));
  fake.seed("tenant", [
    { id: "tenant-a", slug: "shop-a", name: "甲店", mode: "INDEPENDENT", status: "ACTIVE", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-a/", depth: 0 },
    { id: "tenant-b", slug: "shop-b", name: "乙店", mode: "INDEPENDENT", status: "ACTIVE", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-b/", depth: 0 },
  ]);
  fake.seed("tenantMember", [
    { id: "member-a", tenantId: "tenant-a", userId: "user-owner", email: "owner@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
    { id: "member-b", tenantId: "tenant-b", userId: "user-owner-b", email: "owner-b@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
  ]);
  const app = await buildApp({
    config: baseConfig,
    prisma: fake.prisma,
    checkDatabase: async () => undefined,
    checkRedisConnection: async () => undefined,
  });
  openApps.push(app);
  return { app, fake };
}

function headers(token: string, slug = "shop-a") {
  return { authorization: `Bearer ${token}`, "x-tenant-slug": slug };
}

async function approveMerchant(
  app: Awaited<ReturnType<typeof buildApp>>,
  token: string,
  name: string,
  commissionRateBps?: number,
) {
  const applied = await app.inject({
    method: "POST", url: "/v1/merchant-applications",
    headers: headers(token),
    payload: { name, contactName: "联系人", contactEmail: token === TOKENS.merchantB ? "merchant-b@example.com" : "merchant-a@example.com", businessScope: "数码配件" },
  });
  expect(applied.statusCode).toBe(201);
  const reviewed = await app.inject({
    method: "PATCH", url: `/v1/admin/business-center/merchant-applications/${applied.json().id}`,
    headers: headers(TOKENS.owner),
    payload: { status: "APPROVED", ...(commissionRateBps === undefined ? {} : { commissionRateBps }) },
  });
  expect(reviewed.statusCode).toBe(200);
  return { application: reviewed.json(), merchant: reviewed.json().merchant };
}

async function createProduct(
  app: Awaited<ReturnType<typeof buildApp>>,
  token: string,
  payload: Record<string, unknown>,
) {
  const res = await app.inject({
    method: "POST", url: "/v1/merchant/products", headers: headers(token), payload,
  });
  expect(res.statusCode).toBe(201);
  return res.json();
}

function seedPaidOrder(fake: ReturnType<typeof createFakePrisma>, items: Array<Record<string, unknown>>) {
  fake.seed("order", [{
    id: "order-1", tenantId: "tenant-a", userId: "user-customer", orderNo: "LLX202612270001",
    email: "buyer@example.com", shippingAddress: { recipientName: "买家", addressLine: "示例路 1 号" },
    status: "PAID", subtotalMinor: 99999, discountMinor: 0, shippingMinor: 0, taxMinor: 0,
    totalMinor: 99999, currency: "CNY", idempotencyKey: "merchant-order-1", requestHash: "hash-1",
    paidAt: new Date(),
  }]);
  fake.seed("orderItem", items.map((item, index) => ({
    id: `order-item-${index + 1}`, tenantId: "tenant-a", orderId: "order-1",
    productSku: `SKU-${index + 1}`, productName: `商品${index + 1}`, variantName: null,
    productKind: "PHYSICAL", fulfillmentMode: "MANUAL", ...item,
  })));
}

describe("商家中心", () => {
  it("佣金计算向下取整且校验范围", () => {
    expect(calculateCommission(10005, 1000)).toEqual({
      grossMinor: 10005, commissionRateBps: 1000, commissionMinor: 1000, netMinor: 9005,
    });
    expect(calculateCommission(10000, 0).netMinor).toBe(10000);
    expect(() => calculateCommission(100, 10001)).toThrow();
    expect(() => calculateCommission(-1, 1000)).toThrow();
  });

  it("审核通过建商家并配置佣金率与独立后台，不产生分站套餐；重复审核幂等，已建商家不可拒绝", async () => {
    const { app, fake } = await harness();
    const { application, merchant } = await approveMerchant(app, TOKENS.merchantA, "甲商家", 1500);
    expect(application.status).toBe("APPROVED");
    expect(merchant).toMatchObject({
      tenantId: "tenant-a", userId: "user-merchant-a", status: "ACTIVE",
      commissionRateBps: 1500, scope: "MERCHANT_IN_PLATFORM",
    });
    expect(fake.tables.merchant).toHaveLength(1);
    // 商家独立后台子租户 + .example.net 域名
    expect(fake.tables.tenant).toHaveLength(3);
    expect(fake.tables.tenantDomain ?? []).toHaveLength(1);
    expect(fake.tables.tenantDomain[0].hostname).toMatch(/\.example\.net$/);
    expect(fake.tables.storeSubscription ?? []).toHaveLength(0);
    expect(fake.tables.storeApplication ?? []).toHaveLength(0);

    const again = await app.inject({
      method: "PATCH", url: `/v1/admin/business-center/merchant-applications/${application.id}`,
      headers: headers(TOKENS.owner), payload: { status: "APPROVED" },
    });
    expect(again.statusCode).toBe(200);
    expect(again.json().merchant.id).toBe(merchant.id);
    expect(fake.tables.merchant).toHaveLength(1);

    const reject = await app.inject({
      method: "PATCH", url: `/v1/admin/business-center/merchant-applications/${application.id}`,
      headers: headers(TOKENS.owner), payload: { status: "REJECTED" },
    });
    expect(reject.statusCode).toBe(409);

    const me = await app.inject({ method: "GET", url: "/v1/merchant/me", headers: headers(TOKENS.merchantA) });
    expect(me.statusCode).toBe(200);
    expect(me.json().id).toBe(merchant.id);
    const notMerchant = await app.inject({ method: "GET", url: "/v1/merchant/me", headers: headers(TOKENS.customer) });
    expect(notMerchant.statusCode).toBe(404);
    const crossStore = await app.inject({
      method: "GET", url: "/v1/merchant/me", headers: headers(TOKENS.merchantA, "shop-b"),
    });
    expect(crossStore.statusCode).toBe(404);
  });

  it("商家商品 CRUD/上下架且归属隔离：他人商家与自营商品不可见、不可改归属", async () => {
    const { app, fake } = await harness();
    const { merchant: merchantA } = await approveMerchant(app, TOKENS.merchantA, "甲商家");
    await approveMerchant(app, TOKENS.merchantB, "乙商家");
    fake.seed("product", [{
      id: "product-platform", tenantId: "tenant-a", merchantId: null, categoryId: null,
      sku: "PLATFORM-1", slug: "platform-1", name: "自营商品", description: null,
      kind: "PHYSICAL", fulfillmentMode: "MANUAL", status: "ACTIVE", priceMinor: 5000,
      compareAtPriceMinor: null, currency: "CNY", stock: 10, reservedStock: 0, sortOrder: 0,
    }]);

    const product = await createProduct(app, TOKENS.merchantA, {
      name: "商家商品", priceMinor: 10000, stock: 5, status: "ACTIVE",
    });
    expect(product.merchantId).toBe(merchantA.id);
    expect(product.sku).toMatch(/^MRC-/);

    const injectMerchant = await app.inject({
      method: "POST", url: "/v1/merchant/products", headers: headers(TOKENS.merchantA),
      payload: { name: "越权商品", priceMinor: 100, merchantId: "someone-else" },
    });
    expect(injectMerchant.statusCode).toBe(400);

    const listB = await app.inject({ method: "GET", url: "/v1/merchant/products", headers: headers(TOKENS.merchantB) });
    expect(listB.json().items).toEqual([]);
    for (const token of [TOKENS.merchantB]) {
      const read = await app.inject({ method: "GET", url: `/v1/merchant/products/${product.id}`, headers: headers(token) });
      expect(read.statusCode).toBe(404);
      const patch = await app.inject({
        method: "PATCH", url: `/v1/merchant/products/${product.id}`, headers: headers(token),
        payload: { priceMinor: 1 },
      });
      expect(patch.statusCode).toBe(404);
    }
    const platformRead = await app.inject({
      method: "GET", url: "/v1/merchant/products/product-platform", headers: headers(TOKENS.merchantA),
    });
    expect(platformRead.statusCode).toBe(404);

    const unpublished = await app.inject({
      method: "POST", url: `/v1/merchant/products/${product.id}/unpublish`, headers: headers(TOKENS.merchantA),
    });
    expect(unpublished.json().status).toBe("DRAFT");
    const published = await app.inject({
      method: "POST", url: `/v1/merchant/products/${product.id}/publish`, headers: headers(TOKENS.merchantA),
    });
    expect(published.json().status).toBe("ACTIVE");
    const republish = await app.inject({
      method: "POST", url: `/v1/merchant/products/${product.id}/publish`, headers: headers(TOKENS.merchantA),
    });
    expect(republish.statusCode).toBe(409);

    const updated = await app.inject({
      method: "PATCH", url: `/v1/merchant/products/${product.id}`, headers: headers(TOKENS.merchantA),
      payload: { priceMinor: 12000, stock: 8 },
    });
    expect(updated.json()).toMatchObject({ priceMinor: 12000, stock: 8, merchantId: merchantA.id });
    expect(fake.tables.inventoryLedger?.some((row) => row.reason === "MERCHANT_ADJUSTMENT")).toBe(true);

    // 回归：DELETE 带 content-type: application/json 且空体
    // （前台旧版 api() 无条件带 JSON 头）不得返回 400。
    const removed = await app.inject({
      method: "DELETE", url: `/v1/merchant/products/${product.id}`,
      headers: { ...headers(TOKENS.merchantA), "content-type": "application/json" },
      payload: "",
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toMatchObject({ deleted: true, archived: false });
  });

  it("商家订单只看自有明细与小计，发货备注不改订单状态，他人订单不可备注", async () => {
    const { app, fake } = await harness();
    const { merchant: merchantA } = await approveMerchant(app, TOKENS.merchantA, "甲商家");
    const { merchant: merchantB } = await approveMerchant(app, TOKENS.merchantB, "乙商家");
    const productA = await createProduct(app, TOKENS.merchantA, { name: "甲商品", priceMinor: 10000, stock: 5, status: "ACTIVE" });
    const productB = await createProduct(app, TOKENS.merchantB, { name: "乙商品", priceMinor: 20000, stock: 5, status: "ACTIVE" });
    seedPaidOrder(fake, [
      { productId: productA.id, merchantId: merchantA.id, quantity: 2, unitPriceMinor: 10000, lineTotalMinor: 20000 },
      { productId: productB.id, merchantId: merchantB.id, quantity: 1, unitPriceMinor: 20000, lineTotalMinor: 20000 },
      { productId: "product-platform", merchantId: null, quantity: 1, unitPriceMinor: 59999, lineTotalMinor: 59999 },
    ]);

    const orders = await app.inject({ method: "GET", url: "/v1/merchant/orders", headers: headers(TOKENS.merchantA) });
    expect(orders.statusCode).toBe(200);
    expect(orders.json().total).toBe(1);
    expect(orders.json().items[0].merchantSubtotalMinor).toBe(20000);
    expect(orders.json().items[0].items).toHaveLength(1);
    expect(orders.json().items[0].totalMinor).toBe(20000); // 商家视图 totalMinor 即自有小计

    const note = await app.inject({
      method: "PUT", url: "/v1/merchant/orders/order-1/shipping-note", headers: headers(TOKENS.merchantA),
      payload: { note: "已打包", carrier: "顺丰", trackingNumber: "SF123456" },
    });
    expect(note.statusCode).toBe(200);
    expect(note.json()).toMatchObject({ merchantId: merchantA.id, trackingNumber: "SF123456" });
    expect(fake.tables.order[0].status).toBe("PAID");

    const detail = await app.inject({ method: "GET", url: "/v1/merchant/orders/order-1", headers: headers(TOKENS.merchantA) });
    expect(detail.json().shippingNote.trackingNumber).toBe("SF123456");

    const customerNote = await app.inject({
      method: "PUT", url: "/v1/merchant/orders/order-1/shipping-note", headers: headers(TOKENS.customer),
      payload: { note: "越权" },
    });
    expect(customerNote.statusCode).toBe(404);
  });

  it("结算生成/审核、佣金流水、提现申请与审核全流程，余额不超支且账号脱敏", async () => {
    const { app, fake } = await harness();
    const { merchant } = await approveMerchant(app, TOKENS.merchantA, "甲商家", 1000);
    const product = await createProduct(app, TOKENS.merchantA, { name: "甲商品", priceMinor: 10005, stock: 5, status: "ACTIVE" });
    seedPaidOrder(fake, [
      { productId: product.id, merchantId: merchant.id, quantity: 1, unitPriceMinor: 10005, lineTotalMinor: 10005 },
    ]);

    const overviewBefore = await app.inject({ method: "GET", url: "/v1/merchant/overview", headers: headers(TOKENS.merchantA) });
    expect(overviewBefore.json().orders).toMatchObject({ total: 1, paid: 1, paidGrossMinor: 10005 });
    expect(overviewBefore.json().products).toMatchObject({ total: 1, active: 1 });

    const generated = await app.inject({
      method: "POST", url: `/v1/admin/merchants/${merchant.id}/settlements/generate`,
      headers: headers(TOKENS.owner), payload: {},
    });
    expect(generated.statusCode).toBe(201);
    expect(generated.json().createdCount).toBe(1);
    const settlement = generated.json().created[0];
    expect(settlement).toMatchObject({
      grossMinor: 10005, commissionRateBps: 1000, commissionMinor: 1000,
      netMinor: 9005, status: "PENDING", orderNo: "LLX202612270001",
    });

    const regenerated = await app.inject({
      method: "POST", url: `/v1/admin/merchants/${merchant.id}/settlements/generate`,
      headers: headers(TOKENS.owner), payload: {},
    });
    expect(regenerated.json()).toMatchObject({ createdCount: 0, skippedOrderIds: ["order-1"] });

    const earlyWithdraw = await app.inject({
      method: "POST", url: "/v1/merchant/withdrawals", headers: headers(TOKENS.merchantA),
      payload: { amountMinor: 9005, payoutMethod: "ALIPAY", payoutAccountName: "张三", payoutAccount: "merchant@example.com" },
    });
    expect(earlyWithdraw.statusCode).toBe(400);

    const reviewed = await app.inject({
      method: "PATCH", url: `/v1/admin/merchant-settlements/${settlement.id}`,
      headers: headers(TOKENS.owner), payload: { status: "APPROVED" },
    });
    expect(reviewed.json().status).toBe("APPROVED");
    const reviewedAgain = await app.inject({
      method: "PATCH", url: `/v1/admin/merchant-settlements/${settlement.id}`,
      headers: headers(TOKENS.owner), payload: { status: "REJECTED" },
    });
    expect(reviewedAgain.statusCode).toBe(409);

    const overWithdraw = await app.inject({
      method: "POST", url: "/v1/merchant/withdrawals", headers: headers(TOKENS.merchantA),
      payload: { amountMinor: 9006, payoutMethod: "BANK", payoutAccountName: "张三", payoutAccount: "6222000011112222" },
    });
    expect(overWithdraw.statusCode).toBe(400);

    const withdrawal = await app.inject({
      method: "POST", url: "/v1/merchant/withdrawals", headers: headers(TOKENS.merchantA),
      payload: { amountMinor: 4000, payoutMethod: "BANK", payoutAccountName: "张三", payoutAccount: "6222000011112222" },
    });
    expect(withdrawal.statusCode).toBe(201);
    expect(withdrawal.json().payoutAccountMasked).toBe("****2222");
    expect(withdrawal.json().encryptedPayoutAccount).toBeUndefined();
    expect(JSON.stringify(withdrawal.json())).not.toContain("6222000011112222");
    expect(fake.tables.merchantWithdrawal[0].encryptedPayoutAccount).not.toContain("6222000011112222");

    const second = await app.inject({
      method: "POST", url: "/v1/merchant/withdrawals", headers: headers(TOKENS.merchantA),
      payload: { amountMinor: 5005, payoutMethod: "ALIPAY", payoutAccountName: "张三", payoutAccount: "merchant@example.com" },
    });
    expect(second.statusCode).toBe(201);
    const cancelled = await app.inject({
      method: "POST", url: `/v1/merchant/withdrawals/${second.json().id}/cancel`, headers: headers(TOKENS.merchantA),
    });
    expect(cancelled.json().status).toBe("CANCELLED");

    const payTooEarly = await app.inject({
      method: "PATCH", url: `/v1/admin/merchant-withdrawals/${withdrawal.json().id}`,
      headers: headers(TOKENS.owner), payload: { status: "PAID" },
    });
    expect(payTooEarly.statusCode).toBe(409);
    const approvedWithdrawal = await app.inject({
      method: "PATCH", url: `/v1/admin/merchant-withdrawals/${withdrawal.json().id}`,
      headers: headers(TOKENS.owner), payload: { status: "APPROVED" },
    });
    expect(approvedWithdrawal.json().status).toBe("APPROVED");
    const paid = await app.inject({
      method: "PATCH", url: `/v1/admin/merchant-withdrawals/${withdrawal.json().id}`,
      headers: headers(TOKENS.owner), payload: { status: "PAID" },
    });
    expect(paid.json().status).toBe("PAID");
    expect(paid.json().paidAt).toBeTruthy();

    const ledger = await app.inject({ method: "GET", url: "/v1/merchant/ledger", headers: headers(TOKENS.merchantA) });
    expect(ledger.json().balances[0]).toMatchObject({
      currency: "CNY", approvedNetMinor: 9005, withdrawalPaidMinor: 4000, availableMinor: 5005,
    });
    expect(ledger.json().items.some((item: any) => item.type === "SETTLEMENT" && item.commissionMinor === 1000)).toBe(true);
    expect(ledger.json().items.some((item: any) => item.type === "WITHDRAWAL" && item.amountMinor === -4000)).toBe(true);
  });

  it("冻结下架商品且工作台只读，恢复后自行上架；管理员列表/详情/改佣金率且跨店隔离", async () => {
    const { app } = await harness();
    const { merchant } = await approveMerchant(app, TOKENS.merchantA, "甲商家");
    const product = await createProduct(app, TOKENS.merchantA, { name: "甲商品", priceMinor: 10000, stock: 5, status: "ACTIVE" });

    const list = await app.inject({ method: "GET", url: "/v1/admin/merchants", headers: headers(TOKENS.owner) });
    expect(list.json().items[0]).toMatchObject({ id: merchant.id, productCount: 1 });
    const detail = await app.inject({ method: "GET", url: `/v1/admin/merchants/${merchant.id}`, headers: headers(TOKENS.owner) });
    expect(detail.json().merchant.id).toBe(merchant.id);
    expect(detail.json().products).toHaveLength(1);

    const crossStore = await app.inject({
      method: "GET", url: `/v1/admin/merchants/${merchant.id}`, headers: headers(TOKENS.ownerB, "shop-b"),
    });
    expect(crossStore.statusCode).toBe(404);
    const customerAdmin = await app.inject({ method: "GET", url: "/v1/admin/merchants", headers: headers(TOKENS.customer) });
    expect(customerAdmin.statusCode).toBe(403);

    const patched = await app.inject({
      method: "PATCH", url: `/v1/admin/merchants/${merchant.id}`, headers: headers(TOKENS.owner),
      payload: { commissionRateBps: 2000 },
    });
    expect(patched.json().commissionRateBps).toBe(2000);

    const frozen = await app.inject({
      method: "POST", url: `/v1/admin/merchants/${merchant.id}/freeze`,
      headers: headers(TOKENS.owner), payload: { reason: "资质复核" },
    });
    expect(frozen.json()).toMatchObject({ status: "FROZEN", frozenReason: "资质复核" });
    const frozenProduct = await app.inject({ method: "GET", url: `/v1/merchant/products/${product.id}`, headers: headers(TOKENS.merchantA) });
    expect(frozenProduct.json().status).toBe("DRAFT");
    const frozenWrite = await app.inject({
      method: "POST", url: "/v1/merchant/products", headers: headers(TOKENS.merchantA),
      payload: { name: "冻结期商品", priceMinor: 100 },
    });
    expect(frozenWrite.statusCode).toBe(403);
    const frozenWithdraw = await app.inject({
      method: "POST", url: "/v1/merchant/withdrawals", headers: headers(TOKENS.merchantA),
      payload: { amountMinor: 100, payoutMethod: "ALIPAY", payoutAccountName: "张三", payoutAccount: "a@example.com" },
    });
    expect(frozenWithdraw.statusCode).toBe(403);
    const frozenAgain = await app.inject({
      method: "POST", url: `/v1/admin/merchants/${merchant.id}/freeze`, headers: headers(TOKENS.owner), payload: {},
    });
    expect(frozenAgain.statusCode).toBe(409);

    const unfrozen = await app.inject({
      method: "POST", url: `/v1/admin/merchants/${merchant.id}/unfreeze`, headers: headers(TOKENS.owner), payload: {},
    });
    expect(unfrozen.json().status).toBe("ACTIVE");
    const stillDraft = await app.inject({ method: "GET", url: `/v1/merchant/products/${product.id}`, headers: headers(TOKENS.merchantA) });
    expect(stillDraft.json().status).toBe("DRAFT");
    const republished = await app.inject({
      method: "POST", url: `/v1/merchant/products/${product.id}/publish`, headers: headers(TOKENS.merchantA),
    });
    expect(republished.json().status).toBe("ACTIVE");
  });


  it("商品图片只走商家直传：声明-直传-完成-挂图，链接字段与他人资产被拒绝", async () => {
    const { app, fake } = await harness();
    await approveMerchant(app, TOKENS.merchantA, "甲商家");
    await approveMerchant(app, TOKENS.merchantB, "乙商家");
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
      "base64",
    );
    async function uploadImage(token: string) {
      const created = await app.inject({
        method: "POST", url: "/v1/merchant/uploads", headers: headers(token),
        payload: { filename: "goods.png", contentType: "image/png", sizeBytes: png.length },
      });
      expect(created.statusCode, created.body).toBe(201);
      const { asset, uploadUrl } = created.json();
      const parsedUpload = new URL(uploadUrl, "http://localhost:4000");
      const uploadPath = parsedUpload.pathname + parsedUpload.search;
      const put = await app.inject({
        method: "PUT", url: uploadPath,
        headers: { "content-type": "image/png", "content-length": String(png.length) },
        payload: png,
      });
      expect(put.statusCode, put.body).toBe(200);
      const completed = await app.inject({
        method: "POST", url: `/v1/merchant/uploads/${asset.id}/complete`,
        headers: headers(token), payload: {},
      });
      expect(completed.statusCode, completed.body).toBe(200);
      expect(completed.json().asset.publicUrl).toContain("/v1/storage/public/");
      return completed.json().asset as { id: string; publicUrl: string };
    }

    // 非商家不能声明上传；SVG 声明被拒。
    const customerUpload = await app.inject({
      method: "POST", url: "/v1/merchant/uploads", headers: headers(TOKENS.customer),
      payload: { filename: "x.png", contentType: "image/png", sizeBytes: png.length },
    });
    expect(customerUpload.statusCode).toBe(404);
    const svg = await app.inject({
      method: "POST", url: "/v1/merchant/uploads", headers: headers(TOKENS.merchantA),
      payload: { filename: "x.svg", contentType: "image/svg+xml", sizeBytes: 100 },
    });
    expect(svg.statusCode).toBe(400);

    const image = await uploadImage(TOKENS.merchantA);
    // 他人商家不能完成/挪用该资产。
    const otherComplete = await app.inject({
      method: "POST", url: `/v1/merchant/uploads/${image.id}/complete`,
      headers: headers(TOKENS.merchantB), payload: {},
    });
    expect(otherComplete.statusCode).toBe(404);
    const steal = await app.inject({
      method: "POST", url: "/v1/merchant/products", headers: headers(TOKENS.merchantB),
      payload: { name: "挪图商品", priceMinor: 100, imageAssetIds: [image.id] },
    });
    expect(steal.statusCode).toBe(400);

    // 图片链接字段不再接受。
    const linkField = await app.inject({
      method: "POST", url: "/v1/merchant/products", headers: headers(TOKENS.merchantA),
      payload: { name: "链接图商品", priceMinor: 100, imageUrl: "https://example.com/x.png" },
    });
    expect(linkField.statusCode).toBe(400);

    const product = await createProduct(app, TOKENS.merchantA, {
      name: "直传图商品", priceMinor: 10000, stock: 3, status: "ACTIVE",
      imageAssetIds: [image.id],
    });
    expect(product.images).toHaveLength(1);
    expect(product.images[0]).toMatchObject({ url: image.publicUrl, isPrimary: true });
    expect(fake.tables.productImage).toHaveLength(1);

    const list = await app.inject({
      method: "GET", url: "/v1/merchant/products", headers: headers(TOKENS.merchantA),
    });
    expect(list.json().items[0].images[0].url).toBe(image.publicUrl);

    // 编辑时传空数组清除全部图片。
    const cleared = await app.inject({
      method: "PATCH", url: `/v1/merchant/products/${product.id}`,
      headers: headers(TOKENS.merchantA), payload: { imageAssetIds: [] },
    });
    expect(cleared.statusCode).toBe(200);
    expect(fake.tables.productImage).toHaveLength(0);
  });

  it("商家设置自维护：资料/公告/默认承运商/默认收款，提现可复用且密文不外发", async () => {
    const { app, fake } = await harness();
    const { merchant } = await approveMerchant(app, TOKENS.merchantA, "甲商家", 1000);
    const product = await createProduct(app, TOKENS.merchantA, {
      name: "甲商品", priceMinor: 10000, stock: 2, status: "ACTIVE",
    });
    seedPaidOrder(fake, [
      { productId: product.id, merchantId: merchant.id, quantity: 1, unitPriceMinor: 10000, lineTotalMinor: 10000 },
    ]);

    // 概览富化：7 日趋势、热销、低库存、订单状态分布。
    const overview = await app.inject({
      method: "GET", url: "/v1/merchant/overview", headers: headers(TOKENS.merchantA),
    });
    expect(overview.json().trend).toHaveLength(7);
    expect(overview.json().trend[6]).toMatchObject({ orders: 1, salesMinor: 10000 });
    expect(overview.json().topProducts[0]).toMatchObject({ name: "商品1", quantity: 1, salesMinor: 10000 });
    expect(overview.json().lowStockProducts).toEqual([
      { id: product.id, name: "甲商品", stock: 2 },
    ]);
    expect(overview.json().orderStatusCounts).toMatchObject({ PAID: 1 });

    const saved = await app.inject({
      method: "PATCH", url: "/v1/merchant/settings", headers: headers(TOKENS.merchantA),
      payload: {
        name: "甲商家新名", contactPhone: "13800000000",
        announcement: "本店满百包邮", defaultCarrier: "顺丰速运",
        payout: { method: "BANK", accountName: "张三", account: "6222000011112222" },
      },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({
      name: "甲商家新名", announcement: "本店满百包邮", defaultCarrier: "顺丰速运",
      payoutMethod: "BANK", payoutAccountMasked: "****2222",
    });
    expect(saved.json().encryptedPayoutAccount).toBeUndefined();
    expect(JSON.stringify(saved.json())).not.toContain("6222000011112222");
    expect(fake.tables.merchant[0].encryptedPayoutAccount).not.toContain("6222000011112222");

    // 佣金率/店标链接字段不可经设置接口改动。
    for (const payload of [{ commissionRateBps: 0 }, { logoUrl: "https://example.com/l.png" }]) {
      const forbidden = await app.inject({
        method: "PATCH", url: "/v1/merchant/settings",
        headers: headers(TOKENS.merchantA), payload,
      });
      expect(forbidden.statusCode).toBe(400);
    }

    // 发货未填承运商时落默认承运商。
    const shipped = await app.inject({
      method: "POST", url: "/v1/merchant/orders/order-1/ship",
      headers: headers(TOKENS.merchantA), payload: { trackingNo: "SF999" },
    });
    expect(shipped.json()).toMatchObject({ carrier: "顺丰速运", trackingNo: "SF999" });

    // 结算审核后，提现只填金额即复用默认收款账号。
    const generated = await app.inject({
      method: "POST", url: `/v1/admin/merchants/${merchant.id}/settlements/generate`,
      headers: headers(TOKENS.owner), payload: {},
    });
    await app.inject({
      method: "PATCH", url: `/v1/admin/merchant-settlements/${generated.json().created[0].id}`,
      headers: headers(TOKENS.owner), payload: { status: "APPROVED" },
    });
    const partial = await app.inject({
      method: "POST", url: "/v1/merchant/withdrawals", headers: headers(TOKENS.merchantA),
      payload: { amountMinor: 100, payoutMethod: "ALIPAY" },
    });
    expect(partial.statusCode).toBe(400);
    const withdrawal = await app.inject({
      method: "POST", url: "/v1/merchant/withdrawals", headers: headers(TOKENS.merchantA),
      payload: { amountMinor: 5000 },
    });
    expect(withdrawal.statusCode, withdrawal.body).toBe(201);
    expect(withdrawal.json()).toMatchObject({
      payoutMethod: "BANK", payoutAccountName: "张三", payoutAccountMasked: "****2222",
    });
    expect(JSON.stringify(withdrawal.json())).not.toContain("6222000011112222");

    // 清除默认收款后，只填金额提现被明确拒绝。
    const clearedPayout = await app.inject({
      method: "PATCH", url: "/v1/merchant/settings", headers: headers(TOKENS.merchantA),
      payload: { payout: null },
    });
    expect(clearedPayout.json().payoutAccountMasked).toBeNull();
    const noDefault = await app.inject({
      method: "POST", url: "/v1/merchant/withdrawals", headers: headers(TOKENS.merchantA),
      payload: { amountMinor: 100 },
    });
    expect(noDefault.statusCode).toBe(400);
  });


  it("总部商家详情补齐：统计/商品上下架/域名改前缀/删除商家连商品，无订单可删可重新申请", async () => {
    const { app } = await harness();
    const { merchant } = await approveMerchant(app, TOKENS.merchantA, "详情商家");
    const product = await createProduct(app, TOKENS.merchantA, { name: "详情商品", priceMinor: 5000, stock: 3, status: "ACTIVE" });

    const stats = await app.inject({ method: "GET", url: "/v1/admin/merchants/stats", headers: headers(TOKENS.owner) });
    expect(stats.json()).toMatchObject({ totalMerchants: 1, productCount: 1, onSaleProductCount: 1, merchantsWithDomain: 1 });

    const detail = await app.inject({ method: "GET", url: `/v1/admin/merchants/${merchant.id}`, headers: headers(TOKENS.owner) });
    expect(detail.json().stats).toMatchObject({ productCount: 1, onSaleProductCount: 1 });
    expect(detail.json().domain.hostname).toBe(merchant.hostname);
    expect(detail.json().backendUrl).toContain("/merchant-admin");

    const off = await app.inject({
      method: "POST", url: `/v1/admin/merchants/${merchant.id}/products/${product.id}/status`,
      headers: headers(TOKENS.owner), payload: { status: "DRAFT" },
    });
    expect(off.json().status).toBe("DRAFT");
    const products = await app.inject({ method: "GET", url: `/v1/admin/merchants/${merchant.id}/products?status=DRAFT`, headers: headers(TOKENS.owner) });
    expect(products.json().total).toBe(1);
    const orders = await app.inject({ method: "GET", url: `/v1/admin/merchants/${merchant.id}/orders`, headers: headers(TOKENS.owner) });
    expect(orders.json().total).toBe(0);

    const renamed = await app.inject({
      method: "PATCH", url: `/v1/admin/merchants/${merchant.id}/domain`,
      headers: headers(TOKENS.owner), payload: { prefix: "detail-shop" },
    });
    expect(renamed.json().hostname).toBe("detail-shop.example.net");

    const edited = await app.inject({
      method: "PATCH", url: `/v1/admin/merchants/${merchant.id}`,
      headers: headers(TOKENS.owner), payload: { announcement: "新公告", defaultCarrier: "顺丰" },
    });
    expect(edited.json()).toMatchObject({ announcement: "新公告", defaultCarrier: "顺丰" });

    // 有商品但无订单/结算/提现：连商品一并删除，申请释放可重新申请。
    const removedWithProduct = await app.inject({ method: "DELETE", url: `/v1/admin/merchants/${merchant.id}`, headers: headers(TOKENS.owner) });
    expect(removedWithProduct.statusCode).toBe(200);
    expect(removedWithProduct.json().deleted).toBe(true);
    const goneWithProduct = await app.inject({ method: "GET", url: `/v1/admin/merchants/${merchant.id}`, headers: headers(TOKENS.owner) });
    expect(goneWithProduct.statusCode).toBe(404);

    const { merchant: empty } = await approveMerchant(app, TOKENS.merchantB, "空商家");
    const deleted = await app.inject({ method: "DELETE", url: `/v1/admin/merchants/${empty.id}`, headers: headers(TOKENS.owner) });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json().deleted).toBe(true);
    const gone = await app.inject({ method: "GET", url: `/v1/admin/merchants/${empty.id}`, headers: headers(TOKENS.owner) });
    expect(gone.statusCode).toBe(404);
  });

  it("迁移 52 与 RLS 授权清单登记四张商家表及归属列", () => {
    const root = join(process.cwd(), "..", "..");
    const migration = readFileSync(
      join(root, "apps/api/prisma/migrations/20261227010000_merchant_center/migration.sql"),
      "utf8",
    );
    for (const table of ["Merchant", "MerchantSettlement", "MerchantWithdrawal", "MerchantOrderNote"]) {
      expect(migration).toContain(`'${table}'`);
      expect(migration).toContain(`GRANT SELECT, INSERT, UPDATE ON TABLE "${table}" TO llx_app`);
    }
    expect(migration).toContain("FORCE ROW LEVEL SECURITY");
    expect(migration).toContain('ALTER TABLE "Product" ADD COLUMN "merchantId"');
    expect(migration).toContain('ALTER TABLE "OrderItem" ADD COLUMN "merchantId"');
    const dbInit = readFileSync(join(root, "scripts/db-init.sql"), "utf8");
    for (const table of ["MerchantSettlement", "MerchantWithdrawal"]) {
      expect(dbInit).toContain(`WHEN '${table}' THEN 'SELECT, INSERT, UPDATE'`);
    }
    // 删除空商家（迁移 20261227070000）后 Merchant/MerchantOrderNote 含 DELETE。
    for (const table of ["Merchant", "MerchantOrderNote"]) {
      expect(dbInit).toContain(`WHEN '${table}' THEN 'SELECT, INSERT, UPDATE, DELETE'`);
    }
    const guard = readFileSync(join(root, "scripts/check-rls-access.mjs"), "utf8");
    expect(guard).toContain("MERCHANT_MODELS");
  });
});
