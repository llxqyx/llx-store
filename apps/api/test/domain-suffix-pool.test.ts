import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import {
  assertSuffixChangeKeepsEnabled,
  buildDomainPoolConfig,
  evaluateWildcardDns,
  normalizeSuffixOptions,
  selectSystemDomainSuffix,
} from "../src/domain-service.js";
import { createFakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 域名池：总部增删改可选后缀、客户选择提交校验、先付款后开通分配、
 * 自动解析只生成配置与检测（不改 DNS）、头像/品牌图片只接受直传资产。
 * 全部内存假 Prisma，不连接真实数据库，不触碰生产。
 */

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
  domainCnameTarget: "ingress.example.com",
};

const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  while (openApps.length) await openApps.pop()?.close();
});

const CUSTOMER = "token-pool-customer-000000000001";
const PLATFORM = "token-pool-platform-000000000001";
const OWNER = "token-pool-owner-0000000000000001";

async function harness() {
  const fake = createFakePrisma();
  const users = [
    ["user-customer", "customer@example.com", CUSTOMER],
    ["user-platform", "platform@example.com", PLATFORM],
    ["user-owner", "owner@example.com", OWNER],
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
  fake.seed("tenant", [{
    id: "tenant-a", slug: "shop-a", name: "甲店", mode: "INDEPENDENT", status: "ACTIVE",
    defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null,
    hierarchyPath: "/tenant-a/", depth: 0,
  }]);
  fake.seed("tenantMember", [{
    id: "member-a", tenantId: "tenant-a", userId: "user-owner",
    email: "owner@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date(),
  }]);
  fake.seed("systemDomainSuffix", [
    { id: "sfx-1", suffix: "example.com", enabled: true, isDefault: true, sortOrder: 0, createdAt: new Date(), updatedAt: new Date() },
    { id: "sfx-2", suffix: "shops.example.com", enabled: true, isDefault: false, sortOrder: 1, createdAt: new Date(), updatedAt: new Date() },
    { id: "sfx-3", suffix: "off.example.com", enabled: false, isDefault: false, sortOrder: 2, createdAt: new Date(), updatedAt: new Date() },
  ]);
  fake.seed("domainPolicy", [{
    id: 1, systemDomainSuffix: "example.com", allowSystemSubdomain: true,
    allowCustomDomains: true, allowExternalDomains: true, requireReview: true,
    maxDomainsPerTenant: 10, maxCustomDomainsPerTenant: 5, reservedWords: [],
    verificationTokenTtlHours: 72, sslExpiryWarningDays: 30,
    domainExpiryWarningDays: 30, redirectOldDomains: true,
  }]);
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

describe("域名池纯逻辑", () => {
  it("默认 example.com、去重排序、至多一个默认", () => {
    expect(normalizeSuffixOptions([], null)).toEqual([
      { suffix: "example.com", purpose: "BRANCH", enabled: true, isDefault: true, sortOrder: 0 },
    ]);
    const list = normalizeSuffixOptions([
      { suffix: "B.example.com", enabled: true, isDefault: true, sortOrder: 2 },
      { suffix: "a.example.com", enabled: true, isDefault: true, sortOrder: 1 },
      { suffix: "a.example.com", enabled: false, isDefault: false, sortOrder: 0 },
      { suffix: "bad_suffix", enabled: true, isDefault: false, sortOrder: 3 },
    ]);
    expect(list.map((item) => item.suffix)).toEqual(["a.example.com", "b.example.com"]);
    expect(list.filter((item) => item.isDefault)).toHaveLength(1);
  });

  it("客户未选走默认，停用/伪造后缀提交拒绝", () => {
    const rows = [
      { suffix: "example.com", enabled: true, isDefault: true, sortOrder: 0 },
      { suffix: "shops.example.com", enabled: true, isDefault: false, sortOrder: 1 },
      { suffix: "off.example.com", enabled: false, isDefault: false, sortOrder: 2 },
    ];
    expect(selectSystemDomainSuffix(undefined, rows)).toBe("example.com");
    expect(selectSystemDomainSuffix("SHOPS.example.com", rows)).toBe("shops.example.com");
    expect(() => selectSystemDomainSuffix("off.example.com", rows)).toThrow("不在可选列表");
    expect(() => selectSystemDomainSuffix("evil.example.com", rows)).toThrow("不在可选列表");
    expect(() => selectSystemDomainSuffix("not a domain", rows)).toThrow("格式不正确");
  });

  it("至少保留一个启用后缀", () => {
    const rows = [{ id: "1", suffix: "example.com", enabled: true, isDefault: true }];
    expect(() => assertSuffixChangeKeepsEnabled(rows, { deleteId: "1" })).toThrow("至少保留一个");
    expect(() => assertSuffixChangeKeepsEnabled(rows, { disableId: "1" })).toThrow("至少保留一个");
  });

  it("前缀+所选后缀自动生成配置，泛解析/证书明确 BLOCKED", () => {
    const generated = buildDomainPoolConfig({
      prefix: "abc", suffix: "shops.example.com", cnameTarget: "ingress.example.com",
    });
    expect(generated.hostname).toBe("abc.shops.example.com");
    expect(generated.allocation).toBe("AFTER_PAYMENT_CONFIRMED");
    expect(generated.records[0]).toMatchObject({ type: "CNAME", host: "*.shops.example.com", value: "ingress.example.com" });
    expect(generated.reverseProxy).toContain("server_name abc.shops.example.com *.shops.example.com");
    expect(generated.blocked.join("\n")).toContain("BLOCKED");
    const noTarget = buildDomainPoolConfig({ prefix: "abc", suffix: "example.com" });
    expect(noTarget.records[0].value).toBeNull();
    expect(noTarget.blocked[0]).toContain("DOMAIN_CNAME_TARGET");
  });

  it("泛解析检测判定：OK/不一致/未找到/未配置", () => {
    const base = { probeHostname: "llx-probe-x.example.com", cnameTarget: "ingress.example.com" };
    expect(evaluateWildcardDns({ ...base, cnameRecords: ["ingress.example.com."] }).status).toBe("OK");
    expect(evaluateWildcardDns({ ...base, cnameRecords: ["other.example.com"] }).status).toBe("MISMATCH");
    expect(evaluateWildcardDns({ ...base, cnameRecords: null, errorCode: "ENOTFOUND" }).status).toBe("NOT_FOUND");
    expect(evaluateWildcardDns({ probeHostname: base.probeHostname, cnameRecords: null }).status).toBe("NOT_CONFIGURED");
  });
});

describe("域名池接口（假 Prisma）", () => {
  it("总部增删改后缀，客户只能看启用列表", async () => {
    const { app } = await harness();
    const customerList = await app.inject({
      method: "GET", url: "/v1/commercial/domain-suffixes", headers: headers(CUSTOMER),
    });
    expect(customerList.statusCode).toBe(200);
    expect(customerList.json().suffixes.map((item: { suffix: string }) => item.suffix))
      .toEqual(["example.com", "shops.example.com"]);
    expect(customerList.json().allocationNote).toContain("先付款");
    expect(customerList.json().allocationNote).toContain("BLOCKED");

    const forbidden = await app.inject({
      method: "POST", url: "/v1/domain-center/system-suffixes",
      headers: headers(CUSTOMER), payload: { suffix: "new.example.com" },
    });
    expect(forbidden.statusCode).toBe(403);

    const created = await app.inject({
      method: "POST", url: "/v1/domain-center/system-suffixes",
      headers: headers(PLATFORM), payload: { suffix: "New.Example.com", isDefault: true },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().suffix).toMatchObject({ suffix: "new.example.com", enabled: true, isDefault: true });
    // 两池各一个默认（分站 new.example.com + 商家 example.net）
    expect(created.json().suffixes.filter((item: { isDefault: boolean }) => item.isDefault)).toHaveLength(2);
    expect(created.json().suffixes.filter((item: { isDefault: boolean; purpose: string }) => item.isDefault && item.purpose === "BRANCH")).toHaveLength(1);

    const duplicate = await app.inject({
      method: "POST", url: "/v1/domain-center/system-suffixes",
      headers: headers(PLATFORM), payload: { suffix: "new.example.com" },
    });
    expect(duplicate.statusCode).toBe(409);

    const createdId = created.json().suffix.id as string;
    const disabled = await app.inject({
      method: "PATCH", url: `/v1/domain-center/system-suffixes/${createdId}`,
      headers: headers(PLATFORM), payload: { enabled: false, sortOrder: 9 },
    });
    expect(disabled.statusCode).toBe(200);
    // 停用默认后自动把排序最前的启用项设为默认。
    expect(disabled.json().suffixes.find((item: { isDefault: boolean }) => item.isDefault).suffix)
      .toBe("example.com");

    const removed = await app.inject({
      method: "DELETE", url: `/v1/domain-center/system-suffixes/${createdId}`,
      headers: headers(PLATFORM),
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().suffixes.map((item: { suffix: string }) => item.suffix))
      .not.toContain("new.example.com");
  });

  it("客户选后缀申请：先生成付款订单，确认付款后才开通分配域名", async () => {
    const { app, fake } = await harness();
    fake.seed("userAvatarAsset", [{
      id: "avatar-1", userId: "user-customer", status: "READY",
      objectKey: "avatars/user-customer/a.png", originalName: "a.png",
      contentType: "image/png", sizeBytes: 10,
      publicUrl: "http://localhost:4000/v1/storage/public-avatar/avatar-1",
    }]);

    const rejectedSuffix = await app.inject({
      method: "POST", url: "/v1/commercial/applications", headers: headers(CUSTOMER),
      payload: {
        storeName: "测试分站", prefix: "abc", domainSuffix: "off.example.com",
        planCode: "basic", billingCycle: "MONTHLY", idempotencyKey: "pool-test-key-0001",
      },
    });
    expect(rejectedSuffix.statusCode).toBe(400);

    const linkAvatar = await app.inject({
      method: "POST", url: "/v1/commercial/applications", headers: headers(CUSTOMER),
      payload: {
        storeName: "测试分站", prefix: "abc", domainSuffix: "shops.example.com",
        avatarUrl: "https://example.com/avatar.png",
        planCode: "basic", billingCycle: "MONTHLY", idempotencyKey: "pool-test-key-0002",
      },
    });
    expect(linkAvatar.statusCode).toBe(400);

    const applied = await app.inject({
      method: "POST", url: "/v1/commercial/applications", headers: headers(CUSTOMER),
      payload: {
        storeName: "测试分站", prefix: "abc", domainSuffix: "shops.example.com",
        avatarAssetId: "avatar-1",
        planCode: "basic", billingCycle: "MONTHLY", idempotencyKey: "pool-test-key-0003",
      },
    });
    expect(applied.statusCode).toBe(201);
    const body = applied.json();
    expect(body.application.hostname).toBe("abc.shops.example.com");
    expect(body.application.domainSuffix).toBe("shops.example.com");
    expect(body.application.avatarAssetId).toBe("avatar-1");
    expect(body.application.status).toBe("PENDING_PAYMENT");
    expect(body.domainConfig.hostname).toBe("abc.shops.example.com");
    expect(body.domainConfig.allocation).toBe("AFTER_PAYMENT_CONFIRMED");
    // 付款前不建店、不分配域名。
    expect(fake.tables.tenantDomain ?? []).toHaveLength(0);
    expect((fake.tables.tenant ?? []).some((row) => row.slug === "abc")).toBe(false);

    const confirmed = await app.inject({
      method: "POST",
      url: `/v1/commercial/platform/subscription-orders/${body.order.id}/confirm-payment`,
      headers: headers(PLATFORM), payload: {},
    });
    expect(confirmed.statusCode).toBe(200);
    const domain = (fake.tables.tenantDomain ?? []).find(
      (row) => row.hostname === "abc.shops.example.com",
    );
    expect(domain).toMatchObject({ domainType: "SYSTEM_SUBDOMAIN", domainStatus: "ACTIVE", isPrimary: true });
    const tenant = (fake.tables.tenant ?? []).find((row) => row.id === domain!.tenantId);
    expect(tenant!.avatarUrl).toContain("public-avatar/avatar-1");
  });

  it("品牌图片只接受本店直传资产，链接字段拒绝", async () => {
    const { app, fake } = await harness();
    fake.seed("storageAsset", [{
      id: "brand-img-1", tenantId: "tenant-a", kind: "IMAGE", visibility: "PUBLIC",
      status: "READY", objectKey: "tenant-a/logo.png", originalName: "logo.png",
      contentType: "image/png", sizeBytes: 10,
      publicUrl: "http://localhost:4000/v1/storage/public/brand-img-1",
      createdById: "user-owner",
    }]);
    const link = await app.inject({
      method: "PUT", url: "/v1/admin/brand", headers: headers(OWNER, "shop-a"),
      payload: { brandName: "甲店", logoUrl: "https://example.com/logo.png" },
    });
    expect(link.statusCode).toBe(400);

    const saved = await app.inject({
      method: "PUT", url: "/v1/admin/brand", headers: headers(OWNER, "shop-a"),
      payload: { brandName: "甲店", logoAssetId: "brand-img-1" },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().logoUrl).toContain("brand-img-1");

    const otherTenantAsset = await app.inject({
      method: "PUT", url: "/v1/admin/brand", headers: headers(OWNER, "shop-a"),
      payload: { brandName: "甲店", logoAssetId: "missing-asset" },
    });
    expect(otherTenantAsset.statusCode).toBe(400);
  });
});

describe("前后台静态守卫", () => {
  const root = join(process.cwd(), "..", "..");
  it("客户中心专业排面 + 后缀选择 + 头像直传，无图片链接字段", () => {
    const account = readFileSync(join(root, "apps/storefront/app/account/page.tsx"), "utf8");
    const stores = readFileSync(join(root, "apps/storefront/app/account/my-stores-section.tsx"), "utf8");
    const admin = readFileSync(join(root, "apps/admin/app/components/admin-console.tsx"), "utf8");
    const domainAdmin = readFileSync(join(root, "apps/admin/app/components/domain-center.tsx"), "utf8");
    expect(account).toContain("account-overview");
    expect(account).toContain("account-menu-group");
    expect(stores).toContain("选择域名后缀");
    expect(stores).toContain("/v1/commercial/my/store-avatar/uploads");
    expect(stores).toContain('type="file"');
    expect(stores).not.toContain("头像链接");
    expect(admin).not.toContain("Logo 链接");
    expect(admin).not.toContain("customBackgroundImageUrl");
    expect(admin).toContain("/v1/admin/brand/images/uploads");
    expect(domainAdmin).toContain("域名后缀池（分站 / 商家）");
    expect(domainAdmin).toContain("example.net");
    expect(domainAdmin).toContain("生成配置并检测解析");
  });

  it("前向迁移 seed 默认后缀且不改历史迁移", () => {
    const migration = readFileSync(
      join(root, "apps/api/prisma/migrations/20261226110000_domain_suffix_options_avatar_upload/migration.sql"),
      "utf8",
    );
    expect(migration).toContain('"SystemDomainSuffix"');
    expect(migration).toContain("example.com");
    expect(migration).toContain('"domainSuffix"');
    expect(migration).toContain('"avatarAssetId"');
  });
});
