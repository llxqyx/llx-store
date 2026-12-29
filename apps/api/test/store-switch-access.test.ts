import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import { isBranchTenant, storeSwitchAccess, tenantKind } from "../src/store-access.js";
import { createFakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 后台切换店铺回归：待开通（PENDING）店铺点“切换到此店”不得进入经营
 * 后台，必须明确提示待开通/只读查看/总部处理；总部非成员不得越权
 * 进入下级后台；非成员非总部不泄露店铺存在性。内存假 Prisma，
 * 不连接真实数据库，不触碰生产环境。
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

const TOKENS = {
  pendingOwner: "token-pending-owner-00000000001",
  activeOwner: "token-active-owner-000000000001",
  platform: "token-platform-switch-000000001",
  stranger: "token-stranger-switch-000000001",
} as const;

const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  while (openApps.length) await openApps.pop()?.close();
});

async function harness() {
  const fake = createFakePrisma();
  const users = [
    ["user-pending-owner", "pending-owner@example.com", TOKENS.pendingOwner],
    ["user-active-owner", "active-owner@example.com", TOKENS.activeOwner],
    ["user-platform", "platform@example.com", TOKENS.platform],
    ["user-stranger", "stranger@example.com", TOKENS.stranger],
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
  fake.seed("platformAdmin", [
    { id: "pa-1", userId: "user-platform", role: "SUPER_ADMIN", status: "ACTIVE" },
  ]);
  fake.seed("tenant", [
    { id: "tenant-pending", slug: "shanshui", name: "山水集团", mode: "RESELLER", status: "PENDING", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-pending/", depth: 0, description: null, avatarUrl: null, inviteCode: null },
    { id: "tenant-active", slug: "active-shop", name: "已开通店", mode: "INDEPENDENT", status: "ACTIVE", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-active/", depth: 0, description: null, avatarUrl: null, inviteCode: null },
    { id: "tenant-suspended", slug: "suspended-shop", name: "已停用店", mode: "INDEPENDENT", status: "SUSPENDED", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-suspended/", depth: 0, description: null, avatarUrl: null, inviteCode: null },
    { id: "tenant-main", slug: "main-shop", name: "主站店", mode: "INDEPENDENT", status: "ACTIVE", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-main/", depth: 0, description: null, avatarUrl: null, inviteCode: null },
  ]);
  fake.seed("tenantMember", [
    { id: "m-pending", tenantId: "tenant-pending", userId: "user-pending-owner", email: "pending-owner@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
    { id: "m-active", tenantId: "tenant-active", userId: "user-active-owner", email: "active-owner@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
    { id: "m-suspended", tenantId: "tenant-suspended", userId: "user-active-owner", email: "active-owner@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
    { id: "m-main", tenantId: "tenant-main", userId: "user-active-owner", email: "active-owner@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
  ]);
  fake.seed("storeSubscription", []);
  fake.seed("tenantDomain", [
    { id: "domain-main", tenantId: "tenant-main", hostname: "shop.example.com", verified: true, verificationStatus: "VERIFIED", domainStatus: "ACTIVE", domainType: "CUSTOM", isPrimary: true, expiresAt: null, frozenAt: null, unboundAt: null, redirectToDomainId: null },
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

function headers(token: string, slug?: string) {
  return {
    authorization: `Bearer ${token}`,
    ...(slug ? { "x-tenant-slug": slug } : {}),
  };
}

describe("切换店铺访问判定（纯逻辑）", () => {
  it("PENDING 成员/总部均不可切换，只读并提示待开通与总部处理", () => {
    const member = storeSwitchAccess({ status: "PENDING", isMember: true, isPlatformAdmin: false });
    expect(member).toMatchObject({ switchable: false, mode: "READ_ONLY", reasonCode: "STORE_PENDING_ACTIVATION", headquartersManageable: false });
    expect(member.message).toContain("待开通");
    expect(member.message).toContain("只读查看");
    expect(member.message).toContain("平台管理");
    const hq = storeSwitchAccess({ status: "PENDING", isMember: false, isPlatformAdmin: true });
    expect(hq).toMatchObject({ switchable: false, mode: "READ_ONLY", headquartersManageable: true });
  });

  it("ACTIVE 成员可切换；总部非成员只读防越权；SUSPENDED 不可切换", () => {
    expect(storeSwitchAccess({ status: "ACTIVE", isMember: true, isPlatformAdmin: false }))
      .toMatchObject({ switchable: true, mode: "MANAGE" });
    expect(storeSwitchAccess({ status: "ACTIVE", isMember: false, isPlatformAdmin: true }))
      .toMatchObject({ switchable: false, mode: "READ_ONLY", reasonCode: "HQ_READ_ONLY" });
    expect(storeSwitchAccess({ status: "SUSPENDED", isMember: true, isPlatformAdmin: false }))
      .toMatchObject({ switchable: false, mode: "READ_ONLY", reasonCode: "STORE_SUSPENDED" });
    expect(storeSwitchAccess({ status: "ACTIVE", isMember: false, isPlatformAdmin: false }))
      .toMatchObject({ switchable: false, mode: "UNAVAILABLE" });
  });
});

describe("店铺类型判定（商家/分站/主站分离）", () => {
  it("商家独立店铺不是分站，主站不计分站，真分站才计", () => {
    // 商家入驻生成的独立店铺：有上级、无订阅，但挂 Merchant.shopTenantId。
    expect(tenantKind({ isMerchantShop: true, parentTenantId: "tenant-main", hasSubscription: false })).toBe("MERCHANT");
    expect(isBranchTenant({ isMerchantShop: true, parentTenantId: "tenant-main" })).toBe(false);
    // 主站：无上级无订阅。
    expect(tenantKind({ isMerchantShop: false, parentTenantId: null, hasSubscription: false })).toBe("MAIN");
    // 真分站：付款开通有订阅（可无上级），或非商家下级店铺。
    expect(tenantKind({ parentTenantId: null, hasSubscription: true })).toBe("BRANCH");
    expect(tenantKind({ parentTenantId: "tenant-main", hasSubscription: false })).toBe("BRANCH");
  });
});

describe("切换店铺接口（防越权）", () => {
  it("PENDING 店主切换校验：不可切换 + 待开通明确提示", async () => {
    const { app } = await harness();
    const res = await app.inject({
      method: "GET", url: "/v1/admin/store-switch-check?slug=shanshui",
      headers: headers(TOKENS.pendingOwner),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.store).toMatchObject({ slug: "shanshui", name: "山水集团", status: "PENDING" });
    expect(body.access).toMatchObject({ switchable: false, mode: "READ_ONLY", reasonCode: "STORE_PENDING_ACTIVATION" });
    expect(body.access.message).toContain("待开通");
  });

  it("PENDING 总部切换校验：不可切换进入，但总部可管理状态", async () => {
    const { app } = await harness();
    const res = await app.inject({
      method: "GET", url: "/v1/admin/store-switch-check?slug=shanshui",
      headers: headers(TOKENS.platform),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().access).toMatchObject({
      switchable: false, mode: "READ_ONLY", headquartersManageable: true,
    });
  });

  it("ACTIVE 成员可切换；总部非成员不可越权进入下级后台", async () => {
    const { app } = await harness();
    const owner = await app.inject({
      method: "GET", url: "/v1/admin/store-switch-check?slug=active-shop",
      headers: headers(TOKENS.activeOwner),
    });
    expect(owner.statusCode).toBe(200);
    expect(owner.json().access).toMatchObject({ switchable: true, mode: "MANAGE" });

    const hq = await app.inject({
      method: "GET", url: "/v1/admin/store-switch-check?slug=active-shop",
      headers: headers(TOKENS.platform),
    });
    expect(hq.statusCode).toBe(200);
    expect(hq.json().access).toMatchObject({ switchable: false, reasonCode: "HQ_READ_ONLY" });
  });

  it("非成员非总部校验他店：通用 404 不泄露店名/状态", async () => {
    const { app } = await harness();
    for (const slug of ["shanshui", "active-shop", "no-such-shop"]) {
      const res = await app.inject({
        method: "GET", url: `/v1/admin/store-switch-check?slug=${slug}`,
        headers: headers(TOKENS.stranger),
      });
      expect(res.statusCode, slug).toBe(404);
      expect(res.body).not.toContain("山水集团");
      expect(res.body).not.toContain("PENDING");
    }
    const anon = await app.inject({ method: "GET", url: "/v1/admin/store-switch-check?slug=shanshui" });
    expect(anon.statusCode).toBe(401);
  });

  it("已切换到 PENDING 店铺时 admin/me 返回待开通提示而非误报不存在，且不下发经营权限", async () => {
    const { app } = await harness();
    const owner = await app.inject({
      method: "GET", url: "/v1/admin/me", headers: headers(TOKENS.pendingOwner, "shanshui"),
    });
    expect(owner.statusCode).toBe(200);
    const body = owner.json();
    expect(body.tenant).toBeNull();
    expect(body.tenantMember).toBeNull();
    expect(body.unavailableStore).toMatchObject({ slug: "shanshui", status: "PENDING", memberRole: "OWNER" });
    expect(body.unavailableStore.access.message).toContain("待开通");

    const stranger = await app.inject({
      method: "GET", url: "/v1/admin/me", headers: headers(TOKENS.stranger, "shanshui"),
    });
    expect(stranger.statusCode).toBe(404);
    expect(stranger.body).not.toContain("山水集团");
  });

  it("PENDING 店铺经营接口仍拒绝（不因提示放宽隔离）", async () => {
    const { app } = await harness();
    const res = await app.inject({
      method: "GET", url: "/v1/admin/products", headers: headers(TOKENS.pendingOwner, "shanshui"),
    });
    expect(res.statusCode).toBe(404);
  });

  it("my/stores 与 platform/tenants 附带 access，PENDING 店铺对总部可见可处理", async () => {
    const { app } = await harness();
    const mine = await app.inject({
      method: "GET", url: "/v1/commercial/my/stores", headers: headers(TOKENS.pendingOwner),
    });
    expect(mine.statusCode).toBe(200);
    const pending = mine.json().stores.find((store: { slug: string }) => store.slug === "shanshui");
    expect(pending.access).toMatchObject({ switchable: false, reasonCode: "STORE_PENDING_ACTIVATION" });

    const platform = await app.inject({
      method: "GET", url: "/v1/platform/tenants", headers: headers(TOKENS.platform),
    });
    expect(platform.statusCode).toBe(200);
    const items = platform.json().items;
    const pendingItem = items.find((item: { slug: string }) => item.slug === "shanshui");
    expect(pendingItem).toBeTruthy();
    expect(pendingItem.access).toMatchObject({ switchable: false, headquartersManageable: true });
    const activeItem = items.find((item: { slug: string }) => item.slug === "active-shop");
    expect(activeItem.access).toMatchObject({ switchable: false, reasonCode: "HQ_READ_ONLY" });
  });

  it("生产域名下成员切换到另一 ACTIVE 店铺：接口作用于目标店铺", async () => {
    const { app } = await harness();
    // Host 是主站店域名，切换标识指向成员所属的另一家 ACTIVE 店铺。
    const res = await app.inject({
      method: "GET", url: "/v1/admin/me",
      headers: { ...headers(TOKENS.activeOwner, "active-shop"), host: "shop.example.com" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().tenant).toMatchObject({ slug: "active-shop", name: "已开通店", status: "ACTIVE" });
    expect(res.json().tenantMember).toMatchObject({ role: "OWNER" });
  });

  it("非成员/总部凭切换标识不能进入他店：仍解析域名店铺或拒绝", async () => {
    const { app } = await harness();
    const stranger = await app.inject({
      method: "GET", url: "/v1/admin/me",
      headers: { ...headers(TOKENS.stranger, "active-shop"), host: "shop.example.com" },
    });
    expect(stranger.statusCode).toBe(403);
    expect(stranger.body).not.toContain("已开通店");
    const hq = await app.inject({
      method: "GET", url: "/v1/admin/me",
      headers: { ...headers(TOKENS.platform, "active-shop"), host: "shop.example.com" },
    });
    expect(hq.statusCode).toBe(200);
    expect(hq.json().tenant).toMatchObject({ slug: "main-shop" });
  });
});
