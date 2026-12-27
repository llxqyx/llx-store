import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import sharp from "sharp";
import { buildApp } from "../src/app.js";
import { hashPassword, hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import { normalizeNotificationPrefs } from "../src/routes/profile.js";
import { createFakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 后台个人设置回归：总部/分站/商家本人可改显示名字等资料，
 * 登录邮箱不可改，普通客户与非本店成员不可访问，
 * 头像只能用本人上传并通过存储校验的资产，变更写审计。
 * 全部使用内存假 Prisma，不连接真实数据库。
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
  platform: "token-profile-platform-000000001",
  ownerA: "token-profile-owner-a-0000000001",
  ownerB: "token-profile-owner-b-0000000001",
  financeReadonly: "token-profile-finance-ro-0000001",
  customer: "token-profile-customer-000000001",
} as const;

const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
const tempDirs: string[] = [];
afterEach(async () => {
  while (openApps.length) await openApps.pop()?.close();
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function harness(configOverrides: Partial<ApiConfig> = {}) {
  const fake = createFakePrisma();
  const users = [
    ["user-platform", "platform@example.com", TOKENS.platform, "总部管理员"],
    ["user-owner-a", "owner-a@example.com", TOKENS.ownerA, null],
    ["user-owner-b", "owner-b@example.com", TOKENS.ownerB, "乙店店主"],
    ["user-finance", "finance@example.com", TOKENS.financeReadonly, "财务小王"],
    ["user-customer", "customer@example.com", TOKENS.customer, "普通客户"],
  ] as const;
  fake.seed(
    "user",
    await Promise.all(
      users.map(async ([id, email, , displayName]) => ({
        id,
        email,
        passwordHash: id === "user-owner-a" ? await hashPassword("CorrectHorse123") : null,
        displayName,
        avatarUrl: null,
        bio: null,
        phone: null,
        locale: "zh-CN",
        timezone: "Asia/Shanghai",
        notificationPrefs: null,
        status: "ACTIVE",
        emailVerifiedAt: new Date(),
        mfaEnabled: false,
        mfaSecretEncrypted: null,
        mfaEnabledAt: null,
        lastLoginAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
    ),
  );
  fake.seed(
    "session",
    users.flatMap(([id, , token]) => [
      {
        id: `session-${id}`,
        userId: id,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + 86_400_000),
        revokedAt: null,
        lastSeenAt: new Date(),
        ipHash: null,
        userAgent: "vitest",
      },
    ]),
  );
  // owner-a 的另一台设备会话：改密码后应被撤销。
  fake.seed("session", [
    {
      id: "session-owner-a-other",
      userId: "user-owner-a",
      tokenHash: hashToken("token-profile-owner-a-other-0001"),
      expiresAt: new Date(Date.now() + 86_400_000),
      revokedAt: null,
      lastSeenAt: new Date(),
      ipHash: null,
      userAgent: "vitest",
    },
  ]);
  fake.seed("platformAdmin", [
    { id: "pa-1", userId: "user-platform", role: "SUPER_ADMIN", status: "ACTIVE" },
  ]);
  fake.seed("tenant", [
    { id: "tenant-a", slug: "shop-a", name: "甲店", mode: "INDEPENDENT", status: "ACTIVE", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-a/", depth: 0 },
    { id: "tenant-b", slug: "shop-b", name: "乙店", mode: "INDEPENDENT", status: "ACTIVE", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-b/", depth: 0 },
  ]);
  fake.seed("tenantMember", [
    { id: "member-a", tenantId: "tenant-a", userId: "user-owner-a", email: "owner-a@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
    { id: "member-b", tenantId: "tenant-b", userId: "user-owner-b", email: "owner-b@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
    { id: "member-finance", tenantId: "tenant-a", userId: "user-finance", email: "finance@example.com", role: "FINANCE_READONLY", status: "ACTIVE", acceptedAt: new Date() },
  ]);
  const localStorageDir = await mkdtemp(path.join(tmpdir(), "llx-profile-avatar-"));
  tempDirs.push(localStorageDir);
  const app = await buildApp({
    config: { ...baseConfig, localStorageDir, ...configOverrides },
    prisma: fake.prisma,
    checkDatabase: async () => undefined,
    checkRedisConnection: async () => undefined,
  });
  openApps.push(app);
  return { app, fake };
}

function headers(token?: string, slug = "shop-a") {
  return {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    "x-tenant-slug": slug,
  };
}

describe("后台个人设置：权限", () => {
  it("未登录 401，普通客户 403，非本店成员 403", async () => {
    const { app } = await harness();
    expect((await app.inject({ method: "GET", url: "/v1/admin/profile", headers: headers() })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: "GET", url: "/v1/admin/profile", headers: headers(TOKENS.customer) })).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: "/v1/admin/profile",
          headers: headers(TOKENS.customer),
          payload: { displayName: "冒充管理员" },
        })
      ).statusCode,
    ).toBe(403);
    // 乙店店主在甲店后台上下文中不是成员，也不是总部管理员。
    expect(
      (await app.inject({ method: "GET", url: "/v1/admin/profile", headers: headers(TOKENS.ownerB, "shop-a") })).statusCode,
    ).toBe(403);
    // 回到自己店铺即可访问。
    const own = await app.inject({ method: "GET", url: "/v1/admin/profile", headers: headers(TOKENS.ownerB, "shop-b") });
    expect(own.statusCode).toBe(200);
    expect(own.json().account.tenantRole).toBe("OWNER");
  });

  it("总部管理员、店主、只读财务均可查看本人设置与默认偏好", async () => {
    const { app } = await harness();
    for (const token of [TOKENS.platform, TOKENS.ownerA, TOKENS.financeReadonly]) {
      const response = await app.inject({ method: "GET", url: "/v1/admin/profile", headers: headers(token) });
      expect(response.statusCode).toBe(200);
      expect(response.json().profile.notificationPrefs).toEqual({
        email: true,
        order: true,
        system: true,
        marketing: false,
        security: true,
      });
      expect(response.json().profile.locale).toBe("zh-CN");
      expect(response.json().profile.timezone).toBe("Asia/Shanghai");
    }
    const platform = await app.inject({ method: "GET", url: "/v1/admin/profile", headers: headers(TOKENS.platform) });
    expect(platform.json().account.platformRole).toBe("SUPER_ADMIN");
    expect(platform.json().account.email).toBe("platform@example.com");
  });
});

describe("后台个人设置：编辑", () => {
  it("本人可自由改名字/简介/手机/语言/时区/通知偏好，审计只记字段名", async () => {
    const { app, fake } = await harness();
    const response = await app.inject({
      method: "PATCH",
      url: "/v1/admin/profile",
      headers: headers(TOKENS.ownerA),
      payload: {
        displayName: "  林小店  ",
        bio: "甲店负责人",
        phone: "+86 138-0000-0000",
        locale: "en-US",
        timezone: "Asia/Tokyo",
        notificationPrefs: { marketing: true, order: false },
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().profile).toMatchObject({
      displayName: "林小店",
      bio: "甲店负责人",
      phone: "+8613800000000",
      locale: "en-US",
      timezone: "Asia/Tokyo",
      notificationPrefs: { email: true, order: false, system: true, marketing: true, security: true },
    });
    expect(response.json().changedFields).toEqual(
      expect.arrayContaining(["displayName", "bio", "phone", "locale", "timezone", "notificationPrefs"]),
    );
    const audits = fake.tables.platformAuditLog ?? [];
    const audit = audits.find((row) => row.action === "admin.profile_updated");
    expect(audit?.actorId).toBe("user-owner-a");
    expect(JSON.stringify(audit?.detail)).not.toContain("13800000000");
    expect(JSON.stringify(audit?.detail)).not.toContain("甲店负责人");
    // 顶栏数据源 /v1/admin/me 同步新名字。
    const me = await app.inject({ method: "GET", url: "/v1/admin/me", headers: headers(TOKENS.ownerA) });
    expect(me.json().user.displayName).toBe("林小店");
    expect(me.json().user.avatarUrl).toBeNull();
    // 语言/时区随 /v1/admin/me 下发，后台导航与日期跨设备一致。
    expect(me.json().user.locale).toBe("en-US");
    expect(me.json().user.timezone).toBe("Asia/Tokyo");
  });

  it("登录邮箱/头像URL/角色等字段不可经个人设置修改，未知字段拒绝", async () => {
    const { app, fake } = await harness();
    for (const payload of [
      { email: "new@example.com" },
      { avatarUrl: "https://evil.example/avatar.png" },
      { role: "SUPER_ADMIN" },
      { userId: "user-platform", displayName: "改他人" },
      { displayName: "   " },
      { locale: "fr-FR" },
      { timezone: "Mars/Olympus" },
      { timezone: "+08:00" },
      { phone: "abc" },
      { notificationPrefs: { security: false } },
      {},
    ]) {
      const response = await app.inject({
        method: "PATCH",
        url: "/v1/admin/profile",
        headers: headers(TOKENS.ownerA),
        payload,
      });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const owner = (fake.tables.user ?? []).find((row) => row.id === "user-owner-a");
    expect(owner?.email).toBe("owner-a@example.com");
    expect(owner?.avatarUrl).toBeNull();
  });

  it("改自己的资料不影响他人；清空简介/手机落 null", async () => {
    const { app, fake } = await harness();
    await app.inject({
      method: "PATCH",
      url: "/v1/admin/profile",
      headers: headers(TOKENS.ownerB, "shop-b"),
      payload: { displayName: "乙店新名字", bio: "", phone: null },
    });
    const users = fake.tables.user ?? [];
    expect(users.find((row) => row.id === "user-owner-b")?.displayName).toBe("乙店新名字");
    expect(users.find((row) => row.id === "user-owner-b")?.bio).toBeNull();
    expect(users.find((row) => row.id === "user-owner-a")?.displayName).toBeNull();
    expect(users.find((row) => row.id === "user-platform")?.displayName).toBe("总部管理员");
  });
});

describe("后台个人设置：头像", () => {
  it("声明阶段拦截非图片与超 5 MB，合法声明创建本人资产", async () => {
    const { app, fake } = await harness();
    const badType = await app.inject({
      method: "POST",
      url: "/v1/admin/profile/avatar/uploads",
      headers: headers(TOKENS.ownerA),
      payload: { filename: "avatar.svg", contentType: "image/svg+xml", sizeBytes: 1024 },
    });
    expect(badType.statusCode).toBe(400);
    const tooLarge = await app.inject({
      method: "POST",
      url: "/v1/admin/profile/avatar/uploads",
      headers: headers(TOKENS.ownerA),
      payload: { filename: "avatar.png", contentType: "image/png", sizeBytes: 6 * 1024 * 1024 },
    });
    expect(tooLarge.statusCode).toBe(400);
    const created = await app.inject({
      method: "POST",
      url: "/v1/admin/profile/avatar/uploads",
      headers: headers(TOKENS.ownerA),
      payload: { filename: "avatar.png", contentType: "image/png", sizeBytes: 2048 },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().uploadUrl).toContain("/v1/storage/mock-upload/");
    const asset = (fake.tables.userAvatarAsset ?? []).find((row) => row.id === created.json().asset.id);
    expect(asset).toMatchObject({ userId: "user-owner-a", status: "PENDING", contentType: "image/png" });
    expect(asset?.objectKey).toContain("users/user-owner-a/avatar/");
    expect(fake.tables.storageAsset ?? []).toHaveLength(0);
  });

  it("只能把本人已校验资产设为头像，移除后顶栏回落首字并写审计", async () => {
    const { app, fake } = await harness();
    fake.seed("storageAsset", [
      { id: "asset-mine", tenantId: "tenant-a", kind: "IMAGE", visibility: "PUBLIC", status: "READY", bucket: "local-storage", objectKey: "tenants/tenant-a/image/mine.png", originalName: "mine.png", contentType: "image/png", sizeBytes: 100, publicUrl: "http://localhost:4000/v1/storage/public/asset-mine", createdById: "user-owner-a" },
      { id: "asset-others", tenantId: "tenant-a", kind: "IMAGE", visibility: "PUBLIC", status: "READY", bucket: "local-storage", objectKey: "tenants/tenant-a/image/others.png", originalName: "others.png", contentType: "image/png", sizeBytes: 100, publicUrl: "http://localhost:4000/v1/storage/public/asset-others", createdById: "user-finance" },
    ]);
    const steal = await app.inject({
      method: "POST",
      url: "/v1/admin/profile/avatar/complete",
      headers: headers(TOKENS.ownerA),
      payload: { assetId: "asset-others" },
    });
    expect(steal.statusCode).toBe(404);
    const done = await app.inject({
      method: "POST",
      url: "/v1/admin/profile/avatar/complete",
      headers: headers(TOKENS.ownerA),
      payload: { assetId: "asset-mine" },
    });
    expect(done.statusCode).toBe(200);
    expect(done.json().profile.avatarUrl).toContain("asset-mine");
    const me = await app.inject({ method: "GET", url: "/v1/admin/me", headers: headers(TOKENS.ownerA) });
    expect(me.json().user.avatarUrl).toContain("asset-mine");

    const removed = await app.inject({ method: "DELETE", url: "/v1/admin/profile/avatar", headers: headers(TOKENS.ownerA) });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().profile.avatarUrl).toBeNull();
    const actions = (fake.tables.platformAuditLog ?? []).map((row) => row.action);
    expect(actions).toContain("admin.profile_avatar_updated");
    expect(actions).toContain("admin.profile_avatar_removed");
  });
});

describe("后台个人设置：改密码入口与偏好规范化", () => {
  it("改密码校验当前密码、撤销其他会话并写审计", async () => {
    const { app, fake } = await harness();
    const wrong = await app.inject({
      method: "POST",
      url: "/v1/auth/change-password",
      headers: headers(TOKENS.ownerA),
      payload: { currentPassword: "WrongHorse123", newPassword: "NewHorse4567" },
    });
    expect(wrong.statusCode).toBe(401);
    const ok = await app.inject({
      method: "POST",
      url: "/v1/auth/change-password",
      headers: headers(TOKENS.ownerA),
      payload: { currentPassword: "CorrectHorse123", newPassword: "NewHorse4567" },
    });
    expect(ok.statusCode).toBe(200);
    const sessions = fake.tables.session ?? [];
    expect(sessions.find((row) => row.id === "session-user-owner-a")?.revokedAt).toBeNull();
    expect(sessions.find((row) => row.id === "session-owner-a-other")?.revokedAt).toBeTruthy();
    const passwordAudit = (fake.tables.platformAuditLog ?? []).find((row) => row.action === "auth.password_changed");
    expect(passwordAudit?.detail).toMatchObject({ via: "change_password", revokedOtherSessions: 1 });
    expect(JSON.stringify(passwordAudit?.detail)).not.toContain("NewHorse4567");
  });

  it("通知偏好存量脏数据回落默认且安全通知恒开", () => {
    expect(normalizeNotificationPrefs(null).security).toBe(true);
    expect(normalizeNotificationPrefs("junk")).toEqual({
      email: true, order: true, system: true, marketing: false, security: true,
    });
    expect(normalizeNotificationPrefs({ email: false, security: false, marketing: "yes" })).toEqual({
      email: false, order: true, system: true, marketing: false, security: true,
    });
  });
});

describe("后台个人设置：总部无店铺与头像安全链路", () => {
  it("总部管理员无店铺上下文可进个人设置、/me 返回 tenant null 并可声明头像", async () => {
    const { app, fake } = await harness();
    const noTenant = headers(TOKENS.platform, "no-such-shop");
    const profile = await app.inject({ method: "GET", url: "/v1/admin/profile", headers: noTenant });
    expect(profile.statusCode).toBe(200);
    expect(profile.json().account.tenant).toBeNull();
    expect(profile.json().account.platformRole).toBe("SUPER_ADMIN");

    const me = await app.inject({ method: "GET", url: "/v1/admin/me", headers: noTenant });
    expect(me.statusCode).toBe(200);
    expect(me.json().tenant).toBeNull();
    expect(me.json().user.locale).toBe("zh-CN");
    expect(me.json().user.timezone).toBe("Asia/Shanghai");

    const created = await app.inject({
      method: "POST",
      url: "/v1/admin/profile/avatar/uploads",
      headers: noTenant,
      payload: { filename: "hq.png", contentType: "image/png", sizeBytes: 2048 },
    });
    expect(created.statusCode).toBe(200);
    const asset = (fake.tables.userAvatarAsset ?? []).find((row) => row.id === created.json().asset.id);
    expect(asset).toMatchObject({ userId: "user-platform", status: "PENDING" });

    // 非总部账号无店铺上下文仍拒绝。
    const customerMe = await app.inject({
      method: "GET",
      url: "/v1/admin/me",
      headers: headers(TOKENS.customer, "no-such-shop"),
    });
    expect(customerMe.statusCode).toBe(404);
  });

  it("五种图片格式可声明，SVG 与超 5 MB 拒绝，恰好 5 MB 可声明", async () => {
    const { app } = await harness();
    for (const [filename, contentType] of [
      ["a.jpg", "image/jpeg"],
      ["a.png", "image/png"],
      ["a.webp", "image/webp"],
      ["a.gif", "image/gif"],
      ["a.avif", "image/avif"],
    ] as const) {
      const response = await app.inject({
        method: "POST",
        url: "/v1/admin/profile/avatar/uploads",
        headers: headers(TOKENS.platform, "no-such-shop"),
        payload: { filename, contentType, sizeBytes: 1024 },
      });
      expect(response.statusCode, contentType).toBe(200);
    }
    const exact = await app.inject({
      method: "POST",
      url: "/v1/admin/profile/avatar/uploads",
      headers: headers(TOKENS.platform, "no-such-shop"),
      payload: { filename: "a.png", contentType: "image/png", sizeBytes: 5 * 1024 * 1024 },
    });
    expect(exact.statusCode).toBe(200);
    for (const payload of [
      { filename: "a.svg", contentType: "image/svg+xml", sizeBytes: 1024 },
      { filename: "a.png", contentType: "image/png", sizeBytes: 5 * 1024 * 1024 + 1 },
      { filename: "a.png", contentType: "image/jpeg", sizeBytes: 1024 },
    ]) {
      const response = await app.inject({
        method: "POST",
        url: "/v1/admin/profile/avatar/uploads",
        headers: headers(TOKENS.platform, "no-such-shop"),
        payload,
      });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
  });

  it("完整上传：魔数校验、重编码剥离 EXIF、公开读取仅 READY、他人资产不可挪用", async () => {
    const { app, fake } = await harness();
    const jpeg = await sharp({
      create: { width: 8, height: 6, channels: 3, background: { r: 20, g: 40, b: 60 } },
    })
      .jpeg()
      .withMetadata({ exif: { IFD0: { ImageDescription: "SECRET-AVATAR-EXIF" } } })
      .toBuffer();
    expect(jpeg.includes("SECRET-AVATAR-EXIF")).toBe(true);

    const created = await app.inject({
      method: "POST",
      url: "/v1/admin/profile/avatar/uploads",
      headers: headers(TOKENS.platform, "no-such-shop"),
      payload: { filename: "hq.jpg", contentType: "image/jpeg", sizeBytes: jpeg.length },
    });
    expect(created.statusCode).toBe(200);
    const assetId = created.json().asset.id as string;
    const uploadUrl = new URL(created.json().uploadUrl as string, "http://localhost:4000");

    // 未完成（PENDING）不可公开读取。
    const pendingPublic = await app.inject({ method: "GET", url: `/v1/storage/public-avatar/${assetId}` });
    expect(pendingPublic.statusCode).toBe(404);

    const uploaded = await app.inject({
      method: "PUT",
      url: `${uploadUrl.pathname}${uploadUrl.search}`,
      headers: { "content-type": "image/jpeg", "content-length": String(jpeg.length) },
      payload: jpeg,
    });
    expect(uploaded.statusCode).toBe(200);

    // 店主不能完成总部的头像资产。
    const steal = await app.inject({
      method: "POST",
      url: "/v1/admin/profile/avatar/complete",
      headers: headers(TOKENS.ownerA),
      payload: { assetId },
    });
    expect(steal.statusCode).toBe(404);

    const done = await app.inject({
      method: "POST",
      url: "/v1/admin/profile/avatar/complete",
      headers: headers(TOKENS.platform, "no-such-shop"),
      payload: { assetId },
    });
    expect(done.statusCode).toBe(200);
    expect(done.json().profile.avatarUrl).toContain(`/v1/storage/public-avatar/${assetId}`);
    const asset = (fake.tables.userAvatarAsset ?? []).find((row) => row.id === assetId);
    expect(asset?.status).toBe("READY");
    expect(asset?.sha256).toBeTruthy();

    const publicRead = await app.inject({ method: "GET", url: `/v1/storage/public-avatar/${assetId}` });
    expect(publicRead.statusCode).toBe(200);
    expect(publicRead.headers["content-type"]).toContain("image/jpeg");
    expect(publicRead.headers["x-content-type-options"]).toBe("nosniff");
    expect(publicRead.rawPayload.includes("SECRET-AVATAR-EXIF")).toBe(false);
    expect((await sharp(publicRead.rawPayload).metadata()).exif).toBeUndefined();

    // 移除后旧公开链接失效，资产撤销且对象删除。
    const removed = await app.inject({
      method: "DELETE",
      url: "/v1/admin/profile/avatar",
      headers: headers(TOKENS.platform, "no-such-shop"),
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().profile.avatarUrl).toBeNull();
    expect((fake.tables.userAvatarAsset ?? []).find((row) => row.id === assetId)?.status).toBe("REVOKED");
    const afterRemove = await app.inject({ method: "GET", url: `/v1/storage/public-avatar/${assetId}` });
    expect(afterRemove.statusCode).toBe(404);
  });

  it("SVG 伪装 PNG 在直传魔数校验被拒绝且资产标记 REJECTED", async () => {
    const { app, fake } = await harness();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const created = await app.inject({
      method: "POST",
      url: "/v1/admin/profile/avatar/uploads",
      headers: headers(TOKENS.ownerA),
      payload: { filename: "fake.png", contentType: "image/png", sizeBytes: svg.length },
    });
    const assetId = created.json().asset.id as string;
    const uploadUrl = new URL(created.json().uploadUrl as string, "http://localhost:4000");
    const uploaded = await app.inject({
      method: "PUT",
      url: `${uploadUrl.pathname}${uploadUrl.search}`,
      headers: { "content-type": "image/png", "content-length": String(svg.length) },
      payload: svg,
    });
    expect(uploaded.statusCode).toBe(400);
    expect((fake.tables.userAvatarAsset ?? []).find((row) => row.id === assetId)?.status).toBe("REJECTED");
    const done = await app.inject({
      method: "POST",
      url: "/v1/admin/profile/avatar/complete",
      headers: headers(TOKENS.ownerA),
      payload: { assetId },
    });
    expect(done.statusCode).toBe(400);
    const owner = (fake.tables.user ?? []).find((row) => row.id === "user-owner-a");
    expect(owner?.avatarUrl).toBeNull();
  });

  it("扫描未配置时头像重编码放行并标记未扫描", async () => {
    const { app, fake } = await harness({ uploadScanRequired: true, clamavHost: undefined });
    const png = await sharp({
      create: { width: 4, height: 4, channels: 3, background: { r: 1, g: 2, b: 3 } },
    }).png().toBuffer();
    const created = await app.inject({
      method: "POST",
      url: "/v1/admin/profile/avatar/uploads",
      headers: headers(TOKENS.platform, "no-such-shop"),
      payload: { filename: "hq.png", contentType: "image/png", sizeBytes: png.length },
    });
    const assetId = created.json().asset.id as string;
    const uploadUrl = new URL(created.json().uploadUrl as string, "http://localhost:4000");
    const uploaded = await app.inject({
      method: "PUT",
      url: `${uploadUrl.pathname}${uploadUrl.search}`,
      headers: { "content-type": "image/png", "content-length": String(png.length) },
      payload: png,
    });
    expect(uploaded.statusCode).toBe(200);
    const done = await app.inject({
      method: "POST",
      url: "/v1/admin/profile/avatar/complete",
      headers: headers(TOKENS.platform, "no-such-shop"),
      payload: { assetId },
    });
    expect(done.statusCode).toBe(200);
    const assetRow = (fake.tables.userAvatarAsset ?? []).find((row) => row.id === assetId);
    expect(assetRow?.status).toBe("READY");
    expect(assetRow?.scanStatus).toBe("UNSCANNED_REENCODED");
    const platform = (fake.tables.user ?? []).find((row) => row.id === "user-platform");
    expect(platform?.avatarUrl).toBeTruthy();
    const publicRead = await app.inject({ method: "GET", url: `/v1/storage/public-avatar/${assetId}` });
    expect(publicRead.statusCode).toBe(200);
  });

  it("五语与 UTC 时区可持久化", async () => {
    const { app, fake } = await harness();
    for (const locale of ["zh-CN", "zh-TW", "en-US", "ja-JP", "ko-KR"]) {
      const response = await app.inject({
        method: "PATCH",
        url: "/v1/admin/profile",
        headers: headers(TOKENS.ownerA),
        payload: { locale, timezone: "UTC" },
      });
      expect(response.statusCode, locale).toBe(200);
      expect(response.json().profile.locale).toBe(locale);
      expect(response.json().profile.timezone).toBe("UTC");
    }
    const owner = (fake.tables.user ?? []).find((row) => row.id === "user-owner-a");
    expect(owner?.locale).toBe("ko-KR");
    expect(owner?.timezone).toBe("UTC");
  });
});
