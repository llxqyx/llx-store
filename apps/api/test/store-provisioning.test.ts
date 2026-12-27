import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken, verifyPassword } from "../src/auth.js";
import { planFeaturesWithDefaults } from "../src/commercial-service.js";
import type { ApiConfig } from "../src/config.js";
import { createFakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 分站自助开通：申请时填站名/SEO/后台账号密码，付款确认后自动建店、
 * 分配系统域名并写入 SEO、管理员建号为店主；主/分店后台按套餐分离。
 */
const config: ApiConfig = {
  nodeEnv: "test",
  host: "127.0.0.1",
  port: 4000,
  databaseUrl: "postgresql://llx:password@localhost:5432/llx_store",
  ...testSecretFields(),
  corsOrigins: ["https://shop.example.com"],
  allowDevTenantHeader: true,
  exposeDevAuthTokens: false,
  sessionTtlDays: 30,
  cookieSecure: false,
  trustProxy: false,
  logLevel: "silent",
  emailMock: true,
  smtpPort: 587,
  smtpSecure: false,
  publicStorefrontUrl: "https://shop.example.com",
  requireAdminMfa: false,
  webauthnRpId: "shop.example.com",
  webauthnRpName: "LLX Store",
  webauthnOrigin: "https://shop.example.com",
  storageMock: true,
  s3Region: "auto",
  s3ForcePathStyle: false,
  localStorageDir: "./storage-test",
  publicApiUrl: "https://shop.example.com",
  domainSystemSuffix: "example.com",
  wildcardSslReady: false,
};

const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  while (openApps.length) await openApps.pop()?.close();
});

const CUSTOMER = "token-prov-customer-0000000001";
const PLATFORM = "token-prov-platform-0000000001";

async function harness() {
  const fake = createFakePrisma();
  const users = [
    ["user-customer", "customer@example.com", CUSTOMER],
    ["user-platform", "platform@example.com", PLATFORM],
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
  const app = await buildApp({
    config,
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
    "x-llx-csrf": "1",
    ...(slug ? { "x-tenant-slug": slug } : {}),
  };
}

describe("分站自助开通与套餐后台", () => {
  it("申请填 SEO 与后台账号，付款确认后自动建店并可登录分站后台", async () => {
    const { app, fake } = await harness();
    const applied = await app.inject({
      method: "POST", url: "/v1/commercial/applications",
      headers: headers(CUSTOMER),
      payload: {
        storeName: "青禾优选", prefix: "qinghe", planCode: "pro", billingCycle: "MONTHLY",
        intro: "日用百货", seoTitle: "青禾优选官网", seoDescription: "青禾优选，日用百货",
        seoKeywords: "百货,日用", adminEmail: "boss@qinghe.example.com",
        adminPassword: "qinghe-admin-2026", idempotencyKey: "prov-test-key-0001",
      },
    });
    expect(applied.statusCode).toBe(201);
    const application = applied.json().application;
    const order = applied.json().order;
    expect(application.hostname).toBe("qinghe.example.com");
    // 密码与哈希永不回显
    expect(JSON.stringify(applied.json())).not.toContain("qinghe-admin-2026");
    expect(application.adminPasswordHash).toBeUndefined();
    const stored = fake.tables.storeApplication[0];
    expect(stored.adminPasswordHash).toContain("$argon2id$");

    const confirmed = await app.inject({
      method: "POST", url: `/v1/commercial/platform/subscription-orders/${order.id}/confirm-payment`,
      headers: headers(PLATFORM), payload: { provider: "MANUAL" },
    });
    expect(confirmed.statusCode).toBe(200);
    const tenantId = confirmed.json().tenantId;
    expect(tenantId).toBeTruthy();

    const tenant = fake.tables.tenant.find((t) => t.id === tenantId)!;
    expect(tenant.name).toBe("青禾优选");
    const domain = fake.tables.tenantDomain.find((d) => d.tenantId === tenantId)!;
    expect(domain.hostname).toBe("qinghe.example.com");
    expect(domain.seoTitle).toBe("青禾优选官网");
    expect(domain.seoDescription).toBe("青禾优选，日用百货");
    expect(domain.seoKeywords).toBe("百货,日用");
    // 泛域名证书未就绪时 SSL 记待配置，不虚构已签发
    expect(domain.sslStatus).toBe("PENDING");

    const adminUser = fake.tables.user.find((u) => u.email === "boss@qinghe.example.com")!;
    expect(adminUser).toBeTruthy();
    expect(await verifyPassword(adminUser.passwordHash, "qinghe-admin-2026")).toBe(true);
    const members = fake.tables.tenantMember.filter((m) => m.tenantId === tenantId);
    expect(members.find((m) => m.userId === adminUser.id)?.role).toBe("OWNER");
    expect(members.find((m) => m.userId === "user-customer")?.role).toBe("ADMIN");
    // 开通后申请记录清空密码哈希
    expect(fake.tables.storeApplication[0].adminPasswordHash).toBeNull();
    expect(fake.tables.storeSubscription[0].planCode).toBe("pro");
  });

  it("管理员邮箱与密码不成对、邮箱已被注册时拒绝", async () => {
    const { app } = await harness();
    const unpaired = await app.inject({
      method: "POST", url: "/v1/commercial/applications",
      headers: headers(CUSTOMER),
      payload: {
        storeName: "甲店", prefix: "jiadian", planCode: "basic", billingCycle: "MONTHLY",
        adminEmail: "a@example.com", idempotencyKey: "prov-test-key-0002",
      },
    });
    expect(unpaired.statusCode).toBe(400);
    const taken = await app.inject({
      method: "POST", url: "/v1/commercial/applications",
      headers: headers(CUSTOMER),
      payload: {
        storeName: "甲店", prefix: "jiadian", planCode: "basic", billingCycle: "MONTHLY",
        adminEmail: "platform@example.com", adminPassword: "jiadian-admin-2026",
        idempotencyKey: "prov-test-key-0003",
      },
    });
    expect(taken.statusCode).toBe(409);
  });

  it("套餐功能补齐与后台菜单分离口径", () => {
    const basic = planFeaturesWithDefaults("basic", { maxProducts: 100 });
    expect(basic.marketing).toBe(false);
    expect(basic.contentAds).toBe(true);
    const pro = planFeaturesWithDefaults("pro", {});
    expect(pro.marketing).toBe(true);
    expect(pro.enterpriseCenter).toBe(false);
    const enterprise = planFeaturesWithDefaults("enterprise", { marketing: false });
    expect(enterprise.marketing).toBe(false); // 总部改过的以存量为准
    expect(enterprise.apiAccess).toBe(true);

    const admin = readFileSync(
      join(process.cwd(), "..", "admin", "app", "components", "admin-console.tsx"), "utf8",
    );
    expect(admin).toContain("visibleNavGroups");
    expect(admin).toContain("HQ_ONLY_NAV");
    expect(admin).toContain("分站后台");
  });
});
