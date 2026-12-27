import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import { createFakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 商家与分站分开开通回归（内存假 Prisma，不连真实库、不触生产）：
 * - 商家 = 平台店铺内入驻经营，未命中违禁词自动通过，生成商家域名
 *   （.example.net）与独立后台子租户，无套餐订阅/分站申请；
 * - 分站 = 独立租户 + 域名（.example.com）+ 套餐 + 后台，只走商业中心；
 * - 商家数据按所在店铺 + 本人隔离，不跨店、不看他人。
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
  customer: "token-merchant-customer-00000001",
  other: "token-merchant-other-0000000001",
  ownerA: "token-merchant-owner-a-000000001",
  ownerB: "token-merchant-owner-b-000000001",
} as const;

async function harness() {
  const fake = createFakePrisma();
  const users = [
    ["user-customer", "customer@example.com", TOKENS.customer],
    ["user-other", "other@example.com", TOKENS.other],
    ["user-owner-a", "owner-a@example.com", TOKENS.ownerA],
    ["user-owner-b", "owner-b@example.com", TOKENS.ownerB],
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
    { id: "member-a", tenantId: "tenant-a", userId: "user-owner-a", email: "owner-a@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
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

function headers(token: string, slug: string) {
  return { authorization: `Bearer ${token}`, "x-tenant-slug": slug };
}

const merchantBody = {
  name: "甲商家", contactName: "张三", contactEmail: "merchant@example.com", businessScope: "数码配件",
};

describe("商家与分站分离", () => {
  it("商家入驻未命中违禁词自动通过，生成商家域名与独立后台，不产生套餐/分站申请", async () => {
    const { app, fake } = await harness();
    const before = {
      tenant: fake.tables.tenant?.length ?? 0,
      tenantDomain: fake.tables.tenantDomain?.length ?? 0,
      storeSubscription: fake.tables.storeSubscription?.length ?? 0,
      storeApplication: fake.tables.storeApplication?.length ?? 0,
    };
    const res = await app.inject({
      method: "POST", url: "/v1/merchant-applications",
      headers: headers(TOKENS.customer, "shop-a"), payload: merchantBody,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().scope).toBe("MERCHANT_IN_PLATFORM");
    expect(res.json().status).toBe("APPROVED");
    expect(res.json().reviewMode).toBe("AUTO");
    expect(res.json().hostname).toMatch(/\.example\.online$/);
    expect(fake.tables.merchantApplication).toHaveLength(1);
    // 独立后台子租户 + 商家域名各新增一个
    expect(fake.tables.tenant).toHaveLength(before.tenant + 1);
    expect(fake.tables.tenantDomain ?? []).toHaveLength(before.tenantDomain + 1);
    expect(fake.tables.storeSubscription ?? []).toHaveLength(before.storeSubscription);
    expect(fake.tables.storeApplication ?? []).toHaveLength(before.storeApplication);
  });

  it("同一账号同店重复商家申请返回 409，换店申请互不影响", async () => {
    const { app } = await harness();
    const first = await app.inject({
      method: "POST", url: "/v1/merchant-applications",
      headers: headers(TOKENS.customer, "shop-a"), payload: merchantBody,
    });
    expect(first.statusCode).toBe(201);
    const dup = await app.inject({
      method: "POST", url: "/v1/merchant-applications",
      headers: headers(TOKENS.customer, "shop-a"), payload: merchantBody,
    });
    expect(dup.statusCode).toBe(409);
    const otherStore = await app.inject({
      method: "POST", url: "/v1/merchant-applications",
      headers: headers(TOKENS.customer, "shop-b"), payload: merchantBody,
    });
    expect(otherStore.statusCode).toBe(201);
  });

  it("本人商家申请只看自己本店，他人/他店不可见", async () => {
    const { app } = await harness();
    await app.inject({
      method: "POST", url: "/v1/merchant-applications",
      headers: headers(TOKENS.customer, "shop-a"), payload: merchantBody,
    });
    const mine = await app.inject({
      method: "GET", url: "/v1/merchant-applications/mine",
      headers: headers(TOKENS.customer, "shop-a"),
    });
    expect(mine.statusCode).toBe(200);
    expect(mine.json().items).toHaveLength(1);
    expect(mine.json().items[0].scope).toBe("MERCHANT_IN_PLATFORM");
    const otherUser = await app.inject({
      method: "GET", url: "/v1/merchant-applications/mine",
      headers: headers(TOKENS.other, "shop-a"),
    });
    expect(otherUser.json().items).toEqual([]);
    const otherStore = await app.inject({
      method: "GET", url: "/v1/merchant-applications/mine",
      headers: headers(TOKENS.customer, "shop-b"),
    });
    expect(otherStore.json().items).toEqual([]);
    const anon = await app.inject({ method: "GET", url: "/v1/merchant-applications/mine", headers: { "x-tenant-slug": "shop-a" } });
    expect(anon.statusCode).toBe(401);
  });

  it("商家自动通过生成独立后台但不开通分站套餐；他店管理员不能审核本店商家", async () => {
    const { app, fake } = await harness();
    const created = await app.inject({
      method: "POST", url: "/v1/merchant-applications",
      headers: headers(TOKENS.customer, "shop-a"), payload: merchantBody,
    });
    const id = created.json().id as string;
    const crossStore = await app.inject({
      method: "PATCH", url: `/v1/admin/business-center/merchant-applications/${id}`,
      headers: headers(TOKENS.ownerB, "shop-b"), payload: { status: "APPROVED" },
    });
    expect(crossStore.statusCode).toBe(404);
    const customerReview = await app.inject({
      method: "PATCH", url: `/v1/admin/business-center/merchant-applications/${id}`,
      headers: headers(TOKENS.customer, "shop-a"), payload: { status: "APPROVED" },
    });
    expect(customerReview.statusCode).toBe(403);
    const approved = await app.inject({
      method: "PATCH", url: `/v1/admin/business-center/merchant-applications/${id}`,
      headers: headers(TOKENS.ownerA, "shop-a"), payload: { status: "APPROVED" },
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json().status).toBe("APPROVED");
    expect(approved.json().scope).toBe("MERCHANT_IN_PLATFORM");
    // 商家独立后台子租户/域名/店主成员已生成，但无分站套餐与分站申请
    expect(fake.tables.tenant).toHaveLength(3);
    expect(fake.tables.tenantDomain ?? []).toHaveLength(1);
    expect(fake.tables.tenantDomain[0].hostname).toMatch(/\.example\.online$/);
    expect(fake.tables.storeSubscription ?? []).toHaveLength(0);
    expect(fake.tables.storeApplication ?? []).toHaveLength(0);
    expect(fake.tables.tenantMember).toHaveLength(3);
  });

  it("后台菜单：分站组收拢开通/套餐/域名，商家组只含入驻审核，供应商/推广员不混入商家组", () => {
    const source = readFileSync(
      join(process.cwd(), "..", "admin", "app", "components", "admin-console.tsx"),
      "utf8",
    );
    const groupBlock = (id: string) => {
      const start = source.indexOf(`{ id: "${id}", label:`);
      expect(start, `nav group ${id}`).toBeGreaterThan(-1);
      const end = source.indexOf("\n  ]},", start);
      return source.slice(start, end);
    };
    const branches = groupBlock("branches");
    for (const item of ["tenants", "applications", "subscriptions", "domains", "descendants"]) {
      expect(branches, `branches contains ${item}`).toContain(`id: "${item}"`);
    }
    const merchants = groupBlock("merchants");
    expect(merchants).toContain('id: "merchant-review"');
    for (const item of ["suppliers", "procurement", "referrals", "applications", "subscriptions", "domains"]) {
      expect(merchants, `merchants excludes ${item}`).not.toContain(`id: "${item}"`);
    }
    expect(source).not.toContain('label: "开店申请查看"');
    expect(source).not.toContain('id: "plans", label: "套餐订阅"');
  });

  it("前台双入口文案分离：商家入驻与我的分站互不替代", () => {
    const account = readFileSync(
      join(process.cwd(), "..", "storefront", "app", "account", "page.tsx"),
      "utf8",
    );
    expect(account).toContain('label: "商家工作台"');
    expect(account).toContain('description: "入驻、商品、订单与结算提现"');
    expect(account).toContain('label: "我的分站"');
    // 商家工作台已独立为 /merchant-admin 个人后台，不再嵌在客户中心。
    expect(account).toContain("/merchant-admin");
    const merchant = readFileSync(
      join(process.cwd(), "..", "storefront", "app", "merchant-admin", "merchant-shell.tsx"),
      "utf8",
    );
    expect(merchant).toContain("example.net");
    expect(merchant).toContain("命中违禁词时转人工审核");
    expect(merchant).toContain("/v1/merchant-applications");
    expect(merchant).not.toContain("store-applications");
  });
});
