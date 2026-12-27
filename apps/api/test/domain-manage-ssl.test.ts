import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import {
  planDomainDelete,
  summarizeStoreOpening,
  type DomainLike,
} from "../src/domain-service.js";
import {
  checkDomainSslActual,
  evaluateCertificatePem,
} from "../src/domain-ssl-service.js";
import { createFakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 分站域名管理改造：可编辑、可删除、显示下级开通/到期状态、
 * 客户申请分站开通后自动 SSL 以泛证书实际状态为准（不虚报）。
 * 全部内存假 Prisma + 测试证书夹具，不连接真实数据库/生产。
 */

const fullchainPem = readFileSync(
  new URL("./fixtures/wildcard-fullchain.pem", import.meta.url), "utf8",
);
const selfSignedPem = readFileSync(
  new URL("./fixtures/wildcard-selfsigned.pem", import.meta.url), "utf8",
);

const config: ApiConfig = {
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
  domainMerchantSuffix: "example.net",
  domainCnameTarget: "ingress.example.com",
  wildcardSslReady: true,
};

const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  while (openApps.length) await openApps.pop()?.close();
});

const PLATFORM = "token-domain-manage-platform-0001";
const OWNER = "token-domain-manage-owner-0000001";
const CUSTOMER = "token-domain-manage-customer-001";

const DAY = 86_400_000;
const now = new Date();

function domainRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "domain-1",
    tenantId: "tenant-main",
    hostname: "main.example.org",
    domainType: "CUSTOM",
    verified: true,
    verificationToken: null,
    verificationTokenHash: null,
    verificationTokenExpiresAt: null,
    verificationStatus: "VERIFIED",
    domainStatus: "ACTIVE",
    isPrimary: true,
    verificationMethod: "DNS_TXT",
    verifiedAt: now,
    activatedAt: now,
    expiresAt: null,
    lastCheckedAt: null,
    lastDnsStatus: "OK",
    lastDnsCheckedAt: now,
    lastDnsDetail: null,
    sslStatus: "VALID",
    sslExpiresAt: new Date(now.getTime() + 90 * DAY),
    sslIssuer: "Let's Encrypt",
    sslLastCheckedAt: now,
    lastSslDetail: null,
    seoTitle: null,
    seoDescription: null,
    seoKeywords: null,
    faviconUrl: null,
    shareImageUrl: null,
    notFoundTitle: null,
    notFoundBody: null,
    redirectToDomainId: null,
    redirectStatusCode: 301,
    requestedByUserId: null,
    reviewedByUserId: null,
    reviewedAt: null,
    reviewNote: null,
    frozenAt: null,
    frozenReason: null,
    unboundAt: null,
    transferToTenantId: null,
    transferStatus: "NONE",
    transferRequestedAt: null,
    transferReviewedByUserId: null,
    transferReviewedAt: null,
    transferNote: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function harness() {
  const fake = createFakePrisma();
  const users = [
    ["user-platform", "platform@example.com", PLATFORM],
    ["user-owner", "owner@example.com", OWNER],
    ["user-customer", "customer@example.com", CUSTOMER],
  ] as const;
  fake.seed("user", users.map(([id, email]) => ({
    id, email, passwordHash: null, displayName: id, status: "ACTIVE",
    emailVerifiedAt: new Date(), mfaEnabled: false, lastLoginAt: null,
  })));
  fake.seed("session", users.map(([id, , token]) => ({
    id: `session-${id}`, userId: id, tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + DAY), revokedAt: null,
    lastSeenAt: new Date(), ipHash: null, userAgent: "vitest",
  })));
  fake.seed("platformAdmin", [
    { id: "pa-1", userId: "user-platform", role: "SUPER_ADMIN", status: "ACTIVE" },
  ]);
  fake.seed("tenant", [
    {
      id: "tenant-main", slug: "main", name: "示例商城", mode: "INDEPENDENT",
      status: "ACTIVE", parentTenantId: null, hierarchyPath: "/tenant-main/",
      depth: 0, defaultCurrency: "CNY", timezone: "Asia/Shanghai",
      createdAt: new Date(now.getTime() - 90 * DAY),
    },
    {
      id: "tenant-branch", slug: "branch-a", name: "甲分站", mode: "RESELLER",
      status: "ACTIVE", parentTenantId: "tenant-main",
      hierarchyPath: "/tenant-main/tenant-branch/", depth: 1,
      defaultCurrency: "CNY", timezone: "Asia/Shanghai",
      createdAt: new Date(now.getTime() - 20 * DAY),
    },
    {
      id: "tenant-expired", slug: "branch-old", name: "过期分站", mode: "RESELLER",
      status: "SUSPENDED", parentTenantId: "tenant-main",
      hierarchyPath: "/tenant-main/tenant-expired/", depth: 1,
      defaultCurrency: "CNY", timezone: "Asia/Shanghai",
      createdAt: new Date(now.getTime() - 400 * DAY),
    },
  ]);
  fake.seed("storeSubscription", [
    {
      id: "sub-branch", tenantId: "tenant-branch", planCode: "basic",
      cycle: "MONTHLY", status: "ACTIVE",
      currentPeriodStart: new Date(now.getTime() - 20 * DAY),
      currentPeriodEnd: new Date(now.getTime() + 10 * DAY),
      graceEndsAt: null, autoRenew: false,
    },
    {
      id: "sub-expired", tenantId: "tenant-expired", planCode: "basic",
      cycle: "MONTHLY", status: "SUSPENDED",
      currentPeriodStart: new Date(now.getTime() - 60 * DAY),
      currentPeriodEnd: new Date(now.getTime() - 30 * DAY),
      graceEndsAt: new Date(now.getTime() - 23 * DAY), autoRenew: false,
    },
  ]);
  fake.seed("tenantMember", [{
    id: "member-main", tenantId: "tenant-main", userId: "user-owner",
    email: "owner@example.com", role: "OWNER", status: "ACTIVE",
    acceptedAt: new Date(),
  }]);
  fake.seed("systemDomainSuffix", [
    { id: "sfx-1", suffix: "example.com", purpose: "BRANCH", enabled: true, isDefault: true, sortOrder: 0, createdAt: now, updatedAt: now },
    { id: "sfx-2", suffix: "shops.example.com", purpose: "BRANCH", enabled: true, isDefault: false, sortOrder: 1, createdAt: now, updatedAt: now },
    { id: "sfx-3", suffix: "example.net", purpose: "MERCHANT", enabled: true, isDefault: true, sortOrder: 0, createdAt: now, updatedAt: now },
  ]);
  fake.seed("domainPolicy", [{
    id: 1, systemDomainSuffix: "example.com", allowSystemSubdomain: true,
    allowCustomDomains: true, allowExternalDomains: true, requireReview: false,
    maxDomainsPerTenant: 10, maxCustomDomainsPerTenant: 5, reservedWords: [],
    verificationTokenTtlHours: 72, sslExpiryWarningDays: 30,
    domainExpiryWarningDays: 30, redirectOldDomains: true,
  }]);
  fake.seed("tenantDomain", [
    domainRow(),
    domainRow({
      id: "domain-branch", tenantId: "tenant-branch",
      hostname: "branch-a.example.com", domainType: "SYSTEM_SUBDOMAIN",
      sslStatus: "PENDING", sslIssuer: null, sslExpiresAt: null,
    }),
    domainRow({
      id: "domain-branch-2", tenantId: "tenant-branch",
      hostname: "branch-a2.example.com", isPrimary: false,
    }),
    domainRow({
      id: "domain-expired", tenantId: "tenant-expired",
      hostname: "branch-old.example.com", domainType: "SYSTEM_SUBDOMAIN",
    }),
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

describe("泛证书实际状态判定（不虚报）", () => {
  it("CA 签发泛证书文件真实覆盖子域名才 VALID，并给出签发者与到期", () => {
    const result = evaluateCertificatePem({ hostname: "abc.example.com", pem: fullchainPem });
    expect(result.status).toBe("VALID");
    expect(result.ok).toBe(true);
    expect(result.sslIssuer).toContain("LLX Test CA");
    expect(result.sslExpiresAt).toBeInstanceOf(Date);
    expect(result.subjectAltName).toContain("*.example.com");
  });

  it("证书不覆盖该后缀时明确 INVALID，不冒充已生效", () => {
    const result = evaluateCertificatePem({ hostname: "abc.example.net", pem: fullchainPem });
    expect(result.status).toBe("INVALID");
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("不覆盖");
  });

  it("自签泛证书不记 VALID", () => {
    const result = evaluateCertificatePem({ hostname: "abc.example.com", pem: selfSignedPem });
    expect(result.status).toBe("INVALID");
    expect(result.detail).toContain("自签");
  });

  it("声明已就绪但 TLS 实测失败且无证书文件：PENDING 并写明以实测为准", async () => {
    const result = await checkDomainSslActual("abc.example.com", {
      declaredReady: true,
      tlsProbe: async () => ({
        certificate: null, authorized: false, authorizationError: null,
        error: "ECONNREFUSED", blocked: false,
      }),
    });
    expect(result.status).toBe("PENDING");
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("实测未通过");
  });

  it("TLS 连不上但证书文件实测覆盖：VALID 且注明来源与重载提示", async () => {
    const result = await checkDomainSslActual("abc.example.com", {
      declaredReady: true,
      certPath: "/etc/letsencrypt/live/example.com/fullchain.pem",
      tlsProbe: async () => ({
        certificate: null, authorized: false, authorizationError: null,
        error: "ECONNREFUSED", blocked: false,
      }),
      readCertFile: async () => fullchainPem,
    });
    expect(result.status).toBe("VALID");
    expect(result.source).toBe("cert-file");
    expect(result.detail).toContain("证书文件实测");
  });

  it("证书文件不存在：PENDING 并写明读取失败，不虚报", async () => {
    const result = await checkDomainSslActual("abc.example.com", {
      declaredReady: true,
      certPath: "/etc/letsencrypt/live/example.com/fullchain.pem",
      tlsProbe: async () => ({
        certificate: null, authorized: false, authorizationError: null,
        error: "ENOTFOUND", blocked: false,
      }),
      readCertFile: async () => {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      },
    });
    expect(result.status).toBe("PENDING");
    expect(result.detail).toContain("ENOENT");
  });
});

describe("下级开通到期状态与删除计划纯逻辑", () => {
  it("主站无订阅、临近到期、宽限、已过期分别如实判定", () => {
    expect(summarizeStoreOpening({ tenantStatus: "ACTIVE" }).state).toBe("MAIN");
    const expiring = summarizeStoreOpening({
      tenantStatus: "ACTIVE", parentTenantId: "t-main",
      subscription: {
        planCode: "basic", cycle: "MONTHLY", status: "ACTIVE",
        currentPeriodStart: new Date(now.getTime() - 20 * DAY),
        currentPeriodEnd: new Date(now.getTime() + 10 * DAY),
      },
    });
    expect(expiring.state).toBe("EXPIRING_SOON");
    expect(expiring.daysRemaining).toBe(10);
    const grace = summarizeStoreOpening({
      tenantStatus: "ACTIVE", parentTenantId: "t-main",
      subscription: {
        planCode: "basic", cycle: "MONTHLY", status: "ACTIVE",
        currentPeriodStart: new Date(now.getTime() - 32 * DAY),
        currentPeriodEnd: new Date(now.getTime() - 2 * DAY),
      },
    });
    expect(grace.state).toBe("GRACE");
    const expired = summarizeStoreOpening({
      tenantStatus: "SUSPENDED", parentTenantId: "t-main",
      subscription: {
        planCode: "basic", cycle: "MONTHLY", status: "SUSPENDED",
        currentPeriodStart: new Date(now.getTime() - 60 * DAY),
        currentPeriodEnd: new Date(now.getTime() - 30 * DAY),
        graceEndsAt: new Date(now.getTime() - 23 * DAY),
      },
    });
    expect(expired.state).toBe("EXPIRED");
  });

  it("删除计划：转移待审核拒绝、唯一主域名需 force、有候选自动提升", () => {
    const base = {
      tenantId: "t1", domainType: "CUSTOM" as const,
      verificationStatus: "VERIFIED" as const, domainStatus: "ACTIVE" as const,
      verified: true, verifiedAt: now, activatedAt: now, expiresAt: null,
      sslStatus: "VALID" as const, sslExpiresAt: null, lastDnsStatus: "OK" as const,
      redirectToDomainId: null, redirectStatusCode: 301,
      transferStatus: "NONE" as const, transferToTenantId: null,
      createdAt: now, updatedAt: now,
    };
    const primary: DomainLike = { ...base, id: "d1", hostname: "a.example.com", isPrimary: true };
    const sibling: DomainLike = { ...base, id: "d2", hostname: "b.example.com", isPrimary: false };
    expect(planDomainDelete([primary, sibling], "d1").promoteDomainId).toBe("d2");
    expect(() => planDomainDelete([primary], "d1")).toThrow(/唯一可用/);
    expect(planDomainDelete([primary], "d1", { force: true }).wasPrimary).toBe(true);
    expect(() => planDomainDelete(
      [{ ...primary, transferStatus: "PENDING" as const }], "d1", { force: true },
    )).toThrow(/转移/);
  });
});

describe("域名管理接口：列表状态 / 编辑 / 删除", () => {
  it("总部列表显示下级开通到期状态、统计与策略", async () => {
    const { app } = await harness();
    const response = await app.inject({
      method: "GET", url: "/v1/domain-center?scope=platform",
      headers: headers(PLATFORM),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.isPlatformAdmin).toBe(true);
    expect(body.stats.total).toBe(4);
    expect(body.policy.systemDomainSuffix).toBe("example.com");
    const branch = body.stores.find((store: any) => store.slug === "branch-a");
    expect(branch).toMatchObject({
      kind: "BRANCH", state: "EXPIRING_SOON", planCode: "basic",
      parentSlug: "main", primaryHostname: "branch-a.example.com",
    });
    expect(branch.openedAt).toBeTruthy();
    expect(branch.expiresAt).toBeTruthy();
    const expired = body.stores.find((store: any) => store.slug === "branch-old");
    expect(expired.state).toBe("EXPIRED");
    const main = body.stores.find((store: any) => store.slug === "main");
    expect(main.state).toBe("MAIN");
    const item = body.items.find((row: any) => row.hostname === "branch-a.example.com");
    expect(item.store.state).toBe("EXPIRING_SOON");
    expect(item.status).toBe("ACTIVE");
  });

  it("编辑系统子域名改名后激活并自动实测 SSL（无真实泛证书不虚报 VALID）", async () => {
    const { app, fake } = await harness();
    const response = await app.inject({
      method: "PATCH", url: "/v1/domain-center/domain-branch",
      headers: headers(PLATFORM),
      payload: { hostname: "branch-a-new.shops.example.com" },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.domain.hostname).toBe("branch-a-new.shops.example.com");
    expect(body.domain.domainStatus).toBe("ACTIVE");
    expect(body.ssl.ok).toBe(false);
    expect(body.domain.sslStatus).not.toBe("VALID");
    expect(body.ssl.detail).toBeTruthy();
    const stored = fake.tables.tenantDomain.find((row) => row.id === "domain-branch");
    expect(stored?.lastSslDetail?.note).toBeTruthy();
  });

  it("编辑为自有域名回到待验证并签发 TXT 令牌、取消主域名", async () => {
    const { app } = await harness();
    const response = await app.inject({
      method: "PATCH", url: "/v1/domain-center/domain-branch",
      headers: headers(PLATFORM),
      payload: { hostname: "shop.branch-a.example.org", domainType: "CUSTOM" },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.domain.domainStatus).toBe("PENDING_DNS");
    expect(body.domain.verificationStatus).toBe("PENDING");
    expect(body.domain.isPrimary).toBe(false);
    expect(body.dnsRecord.type).toBe("TXT");
    expect(body.domain.verificationTokenHash).toBeUndefined();
  });

  it("编辑拒绝占用域名与保留词", async () => {
    const { app } = await harness();
    const taken = await app.inject({
      method: "PATCH", url: "/v1/domain-center/domain-branch",
      headers: headers(PLATFORM),
      payload: { hostname: "main.example.org", domainType: "CUSTOM" },
    });
    expect(taken.statusCode).toBe(409);
    const reserved = await app.inject({
      method: "PATCH", url: "/v1/domain-center/domain-branch",
      headers: headers(PLATFORM),
      payload: { hostname: "admin.example.com" },
    });
    expect(reserved.statusCode).toBe(400);
  });

  it("删除非主域名连同事件与监控记录一并清除", async () => {
    const { app, fake } = await harness();
    fake.seed("domainEvent", [{
      id: "event-1", tenantId: "tenant-branch", domainId: "domain-branch-2",
      eventType: "REQUESTED", actorType: "USER", actorId: "user-owner",
      createdAt: now,
    }]);
    fake.seed("domainMonitorConfig", [{
      id: "monitor-1", tenantId: "tenant-branch", domainId: "domain-branch-2",
      enabled: true, createdAt: now, updatedAt: now,
    }]);
    const response = await app.inject({
      method: "DELETE", url: "/v1/domain-center/domain-branch-2",
      headers: headers(PLATFORM),
      payload: { confirmHostname: "branch-a2.example.com" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ deleted: true, hostname: "branch-a2.example.com" });
    expect(fake.tables.tenantDomain.some((row) => row.id === "domain-branch-2")).toBe(false);
    expect((fake.tables.domainEvent ?? []).some((row) => row.domainId === "domain-branch-2")).toBe(false);
    expect((fake.tables.domainMonitorConfig ?? []).some((row) => row.domainId === "domain-branch-2")).toBe(false);
  });

  it("删除主域名自动提升候选；唯一主域名普通删除拒绝、总部 force 可删", async () => {
    const { app, fake } = await harness();
    const promoted = await app.inject({
      method: "DELETE", url: "/v1/domain-center/domain-branch",
      headers: headers(PLATFORM), payload: {},
    });
    expect(promoted.statusCode).toBe(200);
    expect(promoted.json().promotedDomainId).toBe("domain-branch-2");
    expect(fake.tables.tenantDomain.find((row) => row.id === "domain-branch-2")?.isPrimary).toBe(true);

    const refused = await app.inject({
      method: "DELETE", url: "/v1/domain-center/domain-1",
      headers: headers(OWNER, "main"), payload: {},
    });
    expect(refused.statusCode).toBe(400);

    const ownerForce = await app.inject({
      method: "DELETE", url: "/v1/domain-center/domain-1",
      headers: headers(OWNER, "main"), payload: { force: true },
    });
    expect(ownerForce.statusCode).toBe(403);

    const forced = await app.inject({
      method: "DELETE", url: "/v1/domain-center/domain-1",
      headers: headers(PLATFORM), payload: { force: true },
    });
    expect(forced.statusCode).toBe(200);
    expect(fake.tables.tenantDomain.some((row) => row.id === "domain-1")).toBe(false);
  });

  it("批量删除逐项报告成功失败", async () => {
    const { app, fake } = await harness();
    const response = await app.inject({
      method: "POST", url: "/v1/domain-center/bulk",
      headers: headers(PLATFORM),
      payload: { action: "DELETE", ids: ["domain-branch-2", "domain-expired"], force: true },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.succeeded).toBe(2);
    expect(body.failed).toBe(0);
    expect(fake.tables.tenantDomain).toHaveLength(2);
  });
});

describe("客户申请分站开通自动 SSL", () => {
  it("付款确认开通后自动实测：声明已就绪但无真实泛证书时记 PENDING 不虚报", async () => {
    const { app, fake } = await harness();
    const applied = await app.inject({
      method: "POST", url: "/v1/commercial/applications",
      headers: headers(CUSTOMER),
      payload: {
        storeName: "自动SSL分站", prefix: "autossl",
        domainSuffix: "shops.example.com",
        planCode: "basic", billingCycle: "MONTHLY",
        idempotencyKey: "domain-manage-ssl-key-0001",
      },
    });
    expect(applied.statusCode).toBe(201);
    const orderId = applied.json().order.id;
    const confirmed = await app.inject({
      method: "POST",
      url: `/v1/commercial/platform/subscription-orders/${orderId}/confirm-payment`,
      headers: headers(PLATFORM), payload: {},
    });
    expect(confirmed.statusCode).toBe(200);
    const body = confirmed.json();
    expect(body.shop.hostname).toBe("autossl.shops.example.com");
    expect(body.shop.sslStatus).toBe("PENDING");
    expect(body.shop.sslDetail).toContain("实测");
    const domain = fake.tables.tenantDomain.find(
      (row) => row.hostname === "autossl.shops.example.com",
    );
    expect(domain?.sslStatus).toBe("PENDING");
    expect(domain?.sslIssuer).toBeNull();
    expect(domain?.lastSslDetail?.note).toContain("实测");
    expect((fake.tables.domainEvent ?? []).some(
      (row) => row.domainId === domain?.id && row.eventType === "SSL_AUTO_CHECKED",
    )).toBe(true);
  });
});

describe("后台域名页静态守卫", () => {
  it("域名页含编辑/删除/下级开通到期/检测结果区，监控页含状态卡", () => {
    const root = join(process.cwd(), "..", "..");
    const domainAdmin = readFileSync(
      join(root, "apps/admin/app/components/domain-center.tsx"), "utf8",
    );
    const monitor = readFileSync(
      join(root, "apps/admin/app/components/domain-monitor.tsx"), "utf8",
    );
    expect(domainAdmin).toContain("下级分站开通与到期");
    expect(domainAdmin).toContain("编辑域名");
    expect(domainAdmin).toContain("删除域名");
    expect(domainAdmin).toContain("泛域名证书实际状态");
    expect(monitor).toContain("monitor-check-grid");
  });
});
