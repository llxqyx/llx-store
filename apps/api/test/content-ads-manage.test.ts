import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import { createFakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 内容与广告完整处理回归（内存假 Prisma）：
 * 已发布内容可编辑保存/下线/再上线/删除，广告可编辑/上下线/删除；
 * 跨店与无权限不可操作；后台保存走同源相对路径避免 CORS Failed to fetch。
 */
const baseConfig: ApiConfig = {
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
};

const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  while (openApps.length) await openApps.pop()?.close();
});

const TOKENS = { ownerA: "token-content-owner-a-00000001", ownerB: "token-content-owner-b-00000001", customer: "token-content-customer-000001" } as const;

async function harness() {
  const fake = createFakePrisma();
  const users = [
    ["user-owner-a", "owner-a@example.com", TOKENS.ownerA],
    ["user-owner-b", "owner-b@example.com", TOKENS.ownerB],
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
    { id: "member-a", tenantId: "tenant-a", userId: "user-owner-a", email: "owner-a@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
    { id: "member-b", tenantId: "tenant-b", userId: "user-owner-b", email: "owner-b@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
  ]);
  fake.seed("contentPage", [
    { id: "page-1", tenantId: "tenant-a", slug: "notice", title: "已发布公告", category: "公告", content: "旧内容", status: "PUBLISHED", sortOrder: 0 },
    { id: "page-2", tenantId: "tenant-a", slug: "about", title: "关于", category: "帮助", content: "关于内容", status: "PUBLISHED", sortOrder: 1 },
  ]);
  fake.seed("advertisement", [
    { id: "ad-1", tenantId: "tenant-a", title: "首页广告", placement: "首页", imageUrl: null, linkUrl: "https://example.com", active: true, clicks: 3 },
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
  return { authorization: `Bearer ${token}`, "x-tenant-slug": slug, "x-llx-csrf": "1" };
}

describe("内容与广告编辑删除上下线", () => {
  it("已发布内容可编辑保存、下线、再上线、删除", async () => {
    const { app, fake } = await harness();
    const edited = await app.inject({
      method: "PATCH", url: "/v1/admin/business-center/content-pages/page-1",
      headers: headers(TOKENS.ownerA, "shop-a"),
      payload: { title: "已发布公告（改）", content: "新内容", status: "PUBLISHED", sortOrder: 5 },
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().title).toBe("已发布公告（改）");
    expect(edited.json().content).toBe("新内容");

    const offline = await app.inject({
      method: "PATCH", url: "/v1/admin/business-center/content-pages/page-1",
      headers: headers(TOKENS.ownerA, "shop-a"), payload: { status: "OFFLINE" },
    });
    expect(offline.json().status).toBe("OFFLINE");
    const online = await app.inject({
      method: "PATCH", url: "/v1/admin/business-center/content-pages/page-1",
      headers: headers(TOKENS.ownerA, "shop-a"), payload: { status: "PUBLISHED" },
    });
    expect(online.json().status).toBe("PUBLISHED");

    const dupSlug = await app.inject({
      method: "PATCH", url: "/v1/admin/business-center/content-pages/page-1",
      headers: headers(TOKENS.ownerA, "shop-a"), payload: { slug: "about" },
    });
    expect(dupSlug.statusCode).toBe(409);

    const deleted = await app.inject({
      method: "DELETE", url: "/v1/admin/business-center/content-pages/page-1",
      headers: headers(TOKENS.ownerA, "shop-a"),
    });
    expect(deleted.statusCode).toBe(200);
    expect(fake.tables.contentPage).toHaveLength(1);
  });

  it("广告可编辑保存、上下线、删除，链接可清空", async () => {
    const { app, fake } = await harness();
    const edited = await app.inject({
      method: "PATCH", url: "/v1/admin/business-center/advertisements/ad-1",
      headers: headers(TOKENS.ownerA, "shop-a"),
      payload: { title: "首页广告（改）", placement: "分类页", linkUrl: null },
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().title).toBe("首页广告（改）");
    expect(edited.json().linkUrl).toBeNull();

    const off = await app.inject({
      method: "PATCH", url: "/v1/admin/business-center/advertisements/ad-1/toggle",
      headers: headers(TOKENS.ownerA, "shop-a"), payload: { active: false },
    });
    expect(off.json().active).toBe(false);
    const on = await app.inject({
      method: "PATCH", url: "/v1/admin/business-center/advertisements/ad-1",
      headers: headers(TOKENS.ownerA, "shop-a"), payload: { active: true },
    });
    expect(on.json().active).toBe(true);

    const deleted = await app.inject({
      method: "DELETE", url: "/v1/admin/business-center/advertisements/ad-1",
      headers: headers(TOKENS.ownerA, "shop-a"),
    });
    expect(deleted.statusCode).toBe(200);
    expect(fake.tables.advertisement).toHaveLength(0);
  });

  it("跨店管理员与普通客户不能编辑/删除本店内容广告", async () => {
    const { app } = await harness();
    for (const [token, slug, expected] of [
      [TOKENS.ownerB, "shop-b", 404],
      [TOKENS.customer, "shop-a", 403],
    ] as const) {
      const patch = await app.inject({
        method: "PATCH", url: "/v1/admin/business-center/content-pages/page-1",
        headers: headers(token, slug), payload: { title: "越权" },
      });
      expect(patch.statusCode).toBe(expected);
      const del = await app.inject({
        method: "DELETE", url: "/v1/admin/business-center/advertisements/ad-1",
        headers: headers(token, slug),
      });
      expect(del.statusCode).toBe(expected);
    }
    const anon = await app.inject({
      method: "PATCH", url: "/v1/admin/business-center/content-pages/page-1",
      headers: { "x-tenant-slug": "shop-a" }, payload: { title: "未登录" },
    });
    expect(anon.statusCode).toBe(401);
  });

  it("CORS 预检放行正式域名 PATCH/DELETE，后台保存走同源相对路径", async () => {
    const { app } = await harness();
    const preflight = await app.inject({
      method: "OPTIONS", url: "/v1/admin/business-center/content-pages/page-1",
      headers: {
        origin: "https://shop.example.com",
        "access-control-request-method": "PATCH",
        "access-control-request-headers": "content-type,x-tenant-slug,x-llx-csrf,authorization",
      },
    });
    expect(preflight.statusCode).toBeLessThan(300);
    expect(preflight.headers["access-control-allow-origin"]).toBe("https://shop.example.com");
    expect(String(preflight.headers["access-control-allow-methods"])).toContain("PATCH");
    expect(String(preflight.headers["access-control-allow-methods"])).toContain("DELETE");

    const admin = readFileSync(
      join(process.cwd(), "..", "admin", "app", "components", "admin-console.tsx"), "utf8",
    );
    expect(admin).toContain("function apiBase()");
    expect(admin).toContain("saveContentPage");
    expect(admin).toContain("contentPageAction");
    expect(admin).toContain("saveAdvertisement");
    expect(admin).toContain("deleteAdvertisement");
    expect(admin).not.toContain("`${apiUrl}${path}`");
  });
});
