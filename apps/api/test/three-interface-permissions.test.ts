import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import { createFakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 三界面（客户前台 / 分站后台 / 总部平台）路由权限回归。
 * 全部使用内存假 Prisma 与开发租户 Header 模拟 Host 解析，
 * 不连接真实数据库，不触碰生产环境。
 * 生产环境租户由已验证域名解析（resolveTenant），Header 仅开发可用。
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
  customer: "token-customer-0000000000000001",
  otherCustomer: "token-customer-0000000000000002",
  ownerA: "token-owner-a-00000000000000001",
  ownerB: "token-owner-b-00000000000000001",
  platform: "token-platform-0000000000000001",
  platformSupport: "token-platform-support-00000001",
} as const;

async function harness(options: { requireAdminMfa?: boolean } = {}) {
  const fake = createFakePrisma();
  const users = [
    ["user-customer", "customer@example.com", TOKENS.customer],
    ["user-other", "other@example.com", TOKENS.otherCustomer],
    ["user-owner-a", "owner-a@example.com", TOKENS.ownerA],
    ["user-owner-b", "owner-b@example.com", TOKENS.ownerB],
    ["user-platform", "platform@example.com", TOKENS.platform],
    ["user-platform-support", "support@example.com", TOKENS.platformSupport],
  ] as const;
  fake.seed(
    "user",
    users.map(([id, email]) => ({
      id,
      email,
      passwordHash: null,
      displayName: id,
      status: "ACTIVE",
      emailVerifiedAt: new Date(),
      mfaEnabled: false,
      lastLoginAt: null,
    })),
  );
  fake.seed(
    "session",
    users.map(([id, , token]) => ({
      id: `session-${id}`,
      userId: id,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + 86_400_000),
      revokedAt: null,
      lastSeenAt: new Date(),
      ipHash: null,
      userAgent: "vitest",
    })),
  );
  fake.seed("platformAdmin", [
    { id: "pa-1", userId: "user-platform", role: "SUPER_ADMIN", status: "ACTIVE" },
    { id: "pa-2", userId: "user-platform-support", role: "SUPPORT", status: "ACTIVE" },
  ]);
  fake.seed("tenant", [
    {
      id: "tenant-a", slug: "shop-a", name: "甲店", mode: "INDEPENDENT", status: "ACTIVE",
      defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-a/", depth: 0,
    },
    {
      id: "tenant-b", slug: "shop-b", name: "乙店", mode: "INDEPENDENT", status: "ACTIVE",
      defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-b/", depth: 0,
    },
  ]);
  fake.seed("tenantMember", [
    { id: "member-a", tenantId: "tenant-a", userId: "user-owner-a", email: "owner-a@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
    { id: "member-b", tenantId: "tenant-b", userId: "user-owner-b", email: "owner-b@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
  ]);
  fake.seed("tenantDomain", [
    {
      id: "domain-a", tenantId: "tenant-a", hostname: "shop-a.example.com", domainType: "SYSTEM_SUBDOMAIN",
      verified: true, verificationToken: null, verificationTokenHash: null, verificationStatus: "VERIFIED",
      domainStatus: "ACTIVE", isPrimary: true, sslStatus: "VALID",
    },
  ]);
  fake.seed("warehouse", [
    { id: "warehouse-a", tenantId: "tenant-a", name: "甲仓", active: true },
    { id: "warehouse-b", tenantId: "tenant-b", name: "乙仓", active: true },
  ]);
  fake.seed("product", [
    {
      id: "product-a", tenantId: "tenant-a", categoryId: null, sku: "A-1", slug: "a-1", name: "甲商品",
      kind: "PHYSICAL", fulfillmentMode: "MANUAL", status: "ACTIVE", priceMinor: 1000, currency: "CNY",
      stock: 10, reservedStock: 0,
    },
    {
      id: "product-b", tenantId: "tenant-b", categoryId: null, sku: "B-1", slug: "b-1", name: "乙商品",
      kind: "PHYSICAL", fulfillmentMode: "MANUAL", status: "ACTIVE", priceMinor: 1000, currency: "CNY",
      stock: 10, reservedStock: 0,
    },
  ]);
  fake.seed("tenantCustomer", [
    { id: "tc-a-customer", tenantId: "tenant-a", userId: "user-customer", displayName: "客户", lastSeenAt: new Date() },
  ]);
  fake.seed("order", [
    {
      id: "order-a-1", tenantId: "tenant-a", tenantCustomerId: "tc-a-customer", userId: "user-customer",
      orderNo: "LLX-A-1", email: "customer@example.com", status: "PAID", totalMinor: 1000,
      subtotalMinor: 1000, currency: "CNY", accessTokenHash: null, idempotencyKey: "idem-a-1",
      requestHash: "hash-a-1", expiresAt: null, paidAt: new Date(),
    },
    {
      id: "order-b-1", tenantId: "tenant-b", tenantCustomerId: null, userId: null,
      orderNo: "LLX-B-1", email: "b@example.com", status: "PAID", totalMinor: 1000,
      subtotalMinor: 1000, currency: "CNY", accessTokenHash: null, idempotencyKey: "idem-b-1",
      requestHash: "hash-b-1", expiresAt: null, paidAt: new Date(),
    },
  ]);
  fake.seed("storeSubscription", [
    {
      id: "sub-a", tenantId: "tenant-a", planCode: "basic", cycle: "MONTHLY", status: "ACTIVE",
      autoRenew: false, currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
    },
    {
      id: "sub-b", tenantId: "tenant-b", planCode: "basic", cycle: "MONTHLY", status: "ACTIVE",
      autoRenew: false, currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
    },
  ]);

  const app = await buildApp({
    config: { ...baseConfig, requireAdminMfa: options.requireAdminMfa ?? false },
    prisma: fake.prisma,
    checkDatabase: async () => undefined,
    checkRedisConnection: async () => undefined,
  });
  openApps.push(app);
  return { app, fake };
}

function headers(token?: string, slug?: string) {
  return {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(slug ? { "x-tenant-slug": slug } : {}),
  };
}

describe("三界面路由权限：普通客户", () => {
  it("客户不能访问总部/平台与分站后台接口", async () => {
    const { app } = await harness();
    const cases: Array<[string, string, string | undefined, unknown?]> = [
      ["GET", "/v1/platform/tenants", undefined],
      ["POST", "/v1/platform/tenants", undefined, { slug: "x-shop", name: "x", mode: "INDEPENDENT" }],
      ["GET", "/v1/commercial/platform/overview", undefined],
      ["PUT", "/v1/commercial/platform/plans/basic", undefined, { name: "x" }],
      ["GET", "/v1/domain-center?scope=platform", undefined],
      ["GET", "/v1/domain-center/policy", undefined],
      ["GET", "/v1/admin/me", "shop-a"],
      // 个人设置属后台账号本人分类，普通客户同样 403。
      ["GET", "/v1/admin/profile", "shop-a"],
      ["PATCH", "/v1/admin/profile", "shop-a", { displayName: "客户" }],
      ["GET", "/v1/admin/orders", "shop-a"],
      ["GET", "/v1/admin/products", "shop-a"],
      ["GET", "/v1/domain-center", "shop-a"],
      ["GET", "/v1/reseller/orders", "shop-a"],
      ["POST", "/v1/admin/catalog/central", "shop-a", {}],
      ["PATCH", "/v1/admin/withdrawals/w-1", "shop-a", { status: "APPROVED" }],
      ["PATCH", "/v1/commercial/my/stores/tenant-a/subscription", undefined, { autoRenew: true }],
    ];
    for (const [method, url, slug, payload] of cases) {
      const res = await app.inject({ method: method as never, url, headers: headers(TOKENS.customer, slug), payload: payload as never });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    }
  });

  it("未登录访问平台/后台接口返回 401", async () => {
    const { app } = await harness();
    for (const url of ["/v1/platform/tenants", "/v1/commercial/platform/overview"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(401);
    }
    const res = await app.inject({ method: "GET", url: "/v1/admin/orders", headers: headers(undefined, "shop-a") });
    expect(res.statusCode).toBe(401);
    const profile = await app.inject({ method: "GET", url: "/v1/admin/profile", headers: headers(undefined, "shop-a") });
    expect(profile.statusCode).toBe(401);
  });

  it("客户只能看到自己在本分站的订单，他人订单与他店数据不可见", async () => {
    const { app } = await harness();
    const own = await app.inject({ method: "GET", url: "/v1/orders/LLX-A-1", headers: headers(TOKENS.customer, "shop-a") });
    expect(own.statusCode).toBe(200);
    const other = await app.inject({ method: "GET", url: "/v1/orders/LLX-A-1", headers: headers(TOKENS.otherCustomer, "shop-a") });
    expect(other.statusCode).toBe(403);
    const crossStore = await app.inject({ method: "GET", url: "/v1/orders/LLX-A-1", headers: headers(TOKENS.customer, "shop-b") });
    expect(crossStore.statusCode).toBe(404);
    const listB = await app.inject({ method: "GET", url: "/v1/customer/orders", headers: headers(TOKENS.customer, "shop-b") });
    expect(listB.statusCode).toBe(200);
    expect(listB.json().items).toEqual([]);
  });

  it("客户浏览记录/收藏店铺不能引用他店商品或不存在的店铺", async () => {
    const { app } = await harness();
    const browse = await app.inject({
      method: "POST", url: "/v1/browse-history", headers: headers(TOKENS.customer, "shop-a"),
      payload: { productId: "product-b" },
    });
    expect(browse.statusCode).toBe(404);
    const favorite = await app.inject({
      method: "POST", url: "/v1/store-favorites/toggle", headers: headers(TOKENS.customer, "shop-a"),
      payload: { storeTenantId: "tenant-not-exist" },
    });
    expect(favorite.statusCode).toBe(404);
  });
});

describe("三界面路由权限：分站店主", () => {
  it("店主可管理本店，不能进他店后台，也不能进总部接口", async () => {
    const { app } = await harness();
    const own = await app.inject({ method: "GET", url: "/v1/admin/orders", headers: headers(TOKENS.ownerA, "shop-a") });
    expect(own.statusCode).toBe(200);
    const otherStore = await app.inject({ method: "GET", url: "/v1/admin/orders", headers: headers(TOKENS.ownerA, "shop-b") });
    expect(otherStore.statusCode).toBe(403);
    const otherMe = await app.inject({ method: "GET", url: "/v1/admin/me", headers: headers(TOKENS.ownerA, "shop-b") });
    expect(otherMe.statusCode).toBe(403);
    // 个人设置：本店成员本人可访问，同一账号在非成员店铺 403。
    const ownProfile = await app.inject({ method: "GET", url: "/v1/admin/profile", headers: headers(TOKENS.ownerA, "shop-a") });
    expect(ownProfile.statusCode).toBe(200);
    const otherProfile = await app.inject({ method: "GET", url: "/v1/admin/profile", headers: headers(TOKENS.ownerA, "shop-b") });
    expect(otherProfile.statusCode).toBe(403);
    for (const url of ["/v1/platform/tenants", "/v1/commercial/platform/overview", "/v1/domain-center?scope=platform", "/v1/domain-center/policy"]) {
      const res = await app.inject({ method: "GET", url, headers: headers(TOKENS.ownerA, "shop-a") });
      expect(res.statusCode, url).toBe(403);
    }
    const domainOther = await app.inject({ method: "GET", url: "/v1/domain-center?tenantId=tenant-b", headers: headers(TOKENS.ownerA, "shop-a") });
    expect(domainOther.statusCode).toBe(403);
    const domainOwn = await app.inject({ method: "GET", url: "/v1/domain-center", headers: headers(TOKENS.ownerA, "shop-a") });
    expect(domainOwn.statusCode).toBe(200);
  });

  it("店主订阅只能操作本店，他店订阅与下级统计被拒绝", async () => {
    const { app } = await harness();
    const own = await app.inject({
      method: "PATCH", url: "/v1/commercial/my/stores/tenant-a/subscription",
      headers: headers(TOKENS.ownerA), payload: { autoRenew: true },
    });
    expect(own.statusCode).toBe(200);
    const other = await app.inject({
      method: "PATCH", url: "/v1/commercial/my/stores/tenant-b/subscription",
      headers: headers(TOKENS.ownerA), payload: { autoRenew: true },
    });
    expect(other.statusCode).toBe(403);
    const subtree = await app.inject({
      method: "GET", url: "/v1/commercial/my/stores/tenant-b/subtree-stats",
      headers: headers(TOKENS.ownerA),
    });
    expect(subtree.statusCode).toBe(403);
  });

  it("店主不能用他店仓库/商品 ID 在本店建批次、调拨、库存调整、采购单、盘点", async () => {
    const { app } = await harness();
    const cases: Array<[string, unknown]> = [
      ["/v1/admin/enterprise-center/batches", { warehouseId: "warehouse-b", productId: "product-b", batchNo: "B1", quantity: 1 }],
      ["/v1/admin/enterprise-center/transfers", { fromWarehouseId: "warehouse-b", toWarehouseId: "warehouse-a", productId: "product-a", quantity: 1 }],
      ["/v1/admin/enterprise-center/transfers", { fromWarehouseId: "warehouse-a", toWarehouseId: "warehouse-b", productId: "product-a", quantity: 1 }],
      ["/v1/admin/next-center/inventory-adjustments", { warehouseId: "warehouse-b", productId: "product-b", type: "INBOUND", quantity: 1 }],
      ["/v1/admin/operations-center/purchase-orders", { supplierName: "s", productName: "p", quantity: 1, unitCostMinor: 1, productId: "product-b" }],
      ["/v1/admin/operations-center/purchase-orders", { supplierName: "s", productName: "p", quantity: 1, unitCostMinor: 1, warehouseId: "warehouse-b" }],
      ["/v1/admin/enterprise-center/stocktake", { apply: true, items: [{ warehouseId: "warehouse-b", productId: "product-b", countedQuantity: 1 }] }],
      ["/v1/admin/operations-center/fund-splits", { orderNo: "LLX-B-1", orderId: "order-b-1", merchantName: "m", totalMinor: 1000 }],
    ];
    for (const [url, payload] of cases) {
      const res = await app.inject({ method: "POST", url, headers: headers(TOKENS.ownerA, "shop-a"), payload: payload as never });
      expect(res.statusCode, url).toBe(404);
    }
  });
});

describe("三界面路由权限：总部", () => {
  it("总部管理员可管理平台/商业/域名，不能绕过隔离进分站后台", async () => {
    const { app } = await harness();
    for (const url of ["/v1/platform/tenants", "/v1/commercial/platform/overview", "/v1/domain-center?scope=platform", "/v1/domain-center/policy"]) {
      const res = await app.inject({ method: "GET", url, headers: headers(TOKENS.platform, "shop-a") });
      expect(res.statusCode, url).toBe(200);
    }
    const me = await app.inject({ method: "GET", url: "/v1/admin/me", headers: headers(TOKENS.platform, "shop-a") });
    expect(me.statusCode).toBe(200);
    expect(me.json().tenantMember).toBeNull();
    // 个人设置例外分类：总部管理员可维护本人资料（不接受 userId，
    // 不能改他人），这不等于可进入分站后台经营接口（见下条 403）。
    const profile = await app.inject({ method: "GET", url: "/v1/admin/profile", headers: headers(TOKENS.platform, "shop-a") });
    expect(profile.statusCode).toBe(200);
    // 总部管理走平台接口；分站后台仍要求该店成员身份，避免绕过店铺数据隔离。
    const branchAdmin = await app.inject({ method: "GET", url: "/v1/admin/orders", headers: headers(TOKENS.platform, "shop-a") });
    expect(branchAdmin.statusCode).toBe(403);
  });

  it("总部只读角色可读域名与商业总览，不能写策略/套餐/冻结", async () => {
    const { app } = await harness();
    const domainTenantScope = await app.inject({ method: "GET", url: "/v1/domain-center", headers: headers(TOKENS.platformSupport, "shop-a") });
    expect(domainTenantScope.statusCode).toBe(200);
    const overview = await app.inject({ method: "GET", url: "/v1/commercial/platform/overview", headers: headers(TOKENS.platformSupport) });
    expect(overview.statusCode).toBe(200);
    const policy = await app.inject({
      method: "PUT", url: "/v1/domain-center/policy", headers: headers(TOKENS.platformSupport, "shop-a"),
      payload: { allowCustomDomains: false },
    });
    expect(policy.statusCode).toBe(403);
    const plan = await app.inject({
      method: "PUT", url: "/v1/commercial/platform/plans/basic", headers: headers(TOKENS.platformSupport),
      payload: { name: "x" },
    });
    expect(plan.statusCode).toBe(403);
    const freeze = await app.inject({
      method: "POST", url: "/v1/domain-center/domain-a/freeze", headers: headers(TOKENS.platformSupport, "shop-a"),
      payload: {},
    });
    expect(freeze.statusCode).toBe(403);
  });
});

describe("三界面路由权限：管理员 MFA 门禁", () => {
  it("未启用 MFA 的店主/总部被拦在全部管理入口，普通客户前台不受影响", async () => {
    const { app } = await harness({ requireAdminMfa: true });
    const ownerOrders = await app.inject({ method: "GET", url: "/v1/admin/orders", headers: headers(TOKENS.ownerA, "shop-a") });
    expect(ownerOrders.statusCode).toBe(403);
    expect(ownerOrders.json().error.code).toBe("ADMIN_MFA_SETUP_REQUIRED");
    const reseller = await app.inject({ method: "GET", url: "/v1/reseller/orders", headers: headers(TOKENS.ownerA, "shop-a") });
    expect(reseller.statusCode).toBe(403);
    expect(reseller.json().error.code).toBe("ADMIN_MFA_SETUP_REQUIRED");
    // 无当前店铺 Host 时，按路径中的目标店铺成员身份判定。
    const subscription = await app.inject({
      method: "PATCH", url: "/v1/commercial/my/stores/tenant-a/subscription",
      headers: headers(TOKENS.ownerA), payload: { autoRenew: true },
    });
    expect(subscription.statusCode).toBe(403);
    expect(subscription.json().error.code).toBe("ADMIN_MFA_SETUP_REQUIRED");
    const platform = await app.inject({ method: "GET", url: "/v1/platform/tenants", headers: headers(TOKENS.platform) });
    expect(platform.statusCode).toBe(403);
    expect(platform.json().error.code).toBe("ADMIN_MFA_SETUP_REQUIRED");
    const customer = await app.inject({ method: "GET", url: "/v1/customer/orders", headers: headers(TOKENS.customer, "shop-a") });
    expect(customer.statusCode).toBe(200);
  });
});

describe("三界面路由权限：静态守卫扫描", () => {
  it("全部后台/平台/域名/分销路由都带后端守卫，MFA 钩子在路由注册前", () => {
    const srcDir = join(process.cwd(), "src");
    const files = [
      join(srcDir, "app.ts"),
      ...readdirSync(join(srcDir, "routes")).filter((name) => name.endsWith(".ts")).map((name) => join(srcDir, "routes", name)),
    ];
    const protectedPrefixes = [
      "/v1/admin/", "/v1/platform/", "/v1/commercial/platform/",
      "/v1/domain-center", "/v1/reseller/", "/v1/catalog/central",
    ];
    const guardTokens = [
      "requireTenantPermission", "requirePlatformPermission", "requirePlatform(",
      "admin(req", "actor(req", "没有该店铺的管理权限",
      // 个人设置五条 /v1/admin/profile* 的专用守卫：仅总部平台管理员或
      // 当前店铺 ACTIVE 成员（任意角色）本人，普通客户/非本店成员 403。
      // 分类为「后台账号本人」，不走店铺业务权限，也不放宽到客户前台。
      "requireAdminProfile(req",
      // 切换店铺校验 /v1/admin/store-switch-check 的专用守卫：登录后仅
      // 目标店铺 ACTIVE 成员或总部可得判定，非成员非总部通用 404
      // 不泄露存在性；待开通/总部非成员只读判定见 store-switch-access 测试。
      "if (!member && !auth.platformAdmin)",
      // 易支付结算/代付审核助手 reviewSettle/reviewTransfer 内部
      // 首行 await requirePlatform(req, true)，路由段只调用助手。
      "reviewSettle(req", "reviewTransfer(req",
    ];
    const unguarded: string[] = [];
    let protectedCount = 0;
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      // create(...) 助手型路由：守卫在助手定义内。
      const createHelperGuarded = (() => {
        const index = text.indexOf("const create");
        if (index < 0) return false;
        const helper = text.slice(index, index + 900);
        return guardTokens.some((token) => helper.includes(token));
      })();
      const starts: Array<{ index: number; method: string; path: string }> = [];
      for (const match of text.matchAll(/\b(?:app|fastify)\.(get|post|put|patch|delete)\s*\(\s*["']([^"']+)["']/g)) {
        starts.push({ index: match.index, method: match[1], path: match[2] });
      }
      for (const match of text.matchAll(/\bcreate\s*\(\s*["'](\/v1\/[^"']+)["']/g)) {
        starts.push({ index: match.index, method: "create", path: match[1] });
      }
      starts.sort((a, b) => a.index - b.index);
      starts.forEach((route, i) => {
        if (!protectedPrefixes.some((prefix) => route.path.startsWith(prefix))) return;
        protectedCount += 1;
        if (route.method === "create" && createHelperGuarded) return;
        const segment = text.slice(route.index, starts[i + 1]?.index ?? text.length);
        if (!guardTokens.some((token) => segment.includes(token))) {
          unguarded.push(`${file} ${route.method} ${route.path}`);
        }
      });
    }
    expect(protectedCount).toBeGreaterThan(150);
    expect(unguarded).toEqual([]);

    // requireAdminProfile 不是空登记：其定义必须真实校验登录、总部身份
    // 与当前店铺 ACTIVE 成员身份，且两者皆无时 403。若日后弱化该守卫，
    // 本断言先失败，避免静态词表把无校验的同名函数误认作守卫。
    const profileText = readFileSync(join(srcDir, "routes", "profile.ts"), "utf8");
    const helperStart = profileText.indexOf("async function requireAdminProfile");
    expect(helperStart).toBeGreaterThan(-1);
    const helper = profileText.slice(helperStart, profileText.indexOf("function accountView", helperStart));
    expect(helper).toContain("await requireUser(req, prisma)");
    expect(helper).toContain('status: "ACTIVE"');
    expect(helper).toContain("if (!auth.platformAdmin && !tenantRole)");
    expect(helper).toContain("403");
    // 五条 profile 路由逐条调用该守卫（GET/PATCH/头像声明/完成/移除）。
    expect(profileText.match(/await requireAdminProfile\(req\)/g)).toHaveLength(5);

    const appText = readFileSync(join(srcDir, "app.ts"), "utf8");
    const hookIndex = appText.indexOf('app.addHook("preHandler"');
    const firstRouteIndex = appText.indexOf("registerCatalogRoutes(app");
    expect(hookIndex).toBeGreaterThan(-1);
    expect(firstRouteIndex).toBeGreaterThan(-1);
    // Fastify 钩子只作用于其后注册的路由，MFA 门禁必须在全部业务路由之前注册。
    expect(hookIndex).toBeLessThan(firstRouteIndex);
  });
});
