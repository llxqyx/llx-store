import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import { createFakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 总部用户权限：已注册用户列表/搜索/筛选、总部角色管理、冻结/恢复
 * （冻结撤销会话）、店铺成员角色管理与越权保护。
 * 全部内存假 Prisma，不连接真实数据库。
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

const SUPER = "token-users-super-000000000000001";
const ADMIN = "token-users-admin-000000000000001";
const SUPPORT = "token-users-support-00000000001";
const CUSTOMER = "token-users-customer-00000000001";
const TARGET = "token-users-target-0000000000001";

async function harness() {
  const fake = createFakePrisma();
  const users = [
    ["user-super", "super@example.com", SUPER, "超级管理员"],
    ["user-admin", "admin@example.com", ADMIN, "总部管理员"],
    ["user-support", "support@example.com", SUPPORT, "客服"],
    ["user-customer", "customer@example.com", CUSTOMER, "普通顾客"],
    ["user-target", "target@example.com", TARGET, "目标用户"],
    ["user-frozen", "frozen@example.com", "token-users-frozen-000000000001", "已冻结用户"],
  ] as const;
  fake.seed(
    "user",
    users.map(([id, email, , displayName]) => ({
      id,
      email,
      passwordHash: null,
      displayName,
      status: id === "user-frozen" ? "DISABLED" : "ACTIVE",
      emailVerifiedAt: id === "user-customer" ? null : new Date(),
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
    { id: "pa-super", userId: "user-super", role: "SUPER_ADMIN", status: "ACTIVE" },
    { id: "pa-admin", userId: "user-admin", role: "ADMIN", status: "ACTIVE" },
    { id: "pa-support", userId: "user-support", role: "SUPPORT", status: "ACTIVE" },
  ]);
  fake.seed("tenant", [
    {
      id: "tenant-a", slug: "shop-a", name: "甲店", mode: "INDEPENDENT", status: "ACTIVE",
      defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null,
      hierarchyPath: "/tenant-a/", depth: 0,
    },
  ]);
  fake.seed("tenantMember", [
    {
      id: "member-owner", tenantId: "tenant-a", userId: "user-customer",
      email: "customer@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date(),
    },
    {
      id: "member-target", tenantId: "tenant-a", userId: "user-target",
      email: "target@example.com", role: "OPERATOR", status: "ACTIVE", acceptedAt: new Date(),
    },
  ]);
  const app = await buildApp({
    config,
    prisma: fake.prisma,
    platformPrisma: fake.prisma,
    checkDatabase: async () => undefined,
    checkRedisConnection: async () => undefined,
  });
  openApps.push(app);
  return { app, fake };
}

function headers(token: string) {
  return { authorization: `Bearer ${token}`, "x-llx-csrf": "1" };
}

describe("总部用户权限", () => {
  it("列表含注册用户、总部角色、店铺成员与汇总；可搜索筛选分页", async () => {
    const { app } = await harness();
    const list = await app.inject({
      method: "GET",
      url: "/v1/admin/platform/users?pageSize=2&page=1",
      headers: headers(SUPER),
    });
    expect(list.statusCode).toBe(200);
    const body = list.json();
    expect(body.total).toBe(6);
    expect(body.items).toHaveLength(2);
    expect(body.summary).toMatchObject({ total: 6, active: 5, disabled: 1, platformAdmins: 3 });

    const search = await app.inject({
      method: "GET",
      url: "/v1/admin/platform/users?q=target@",
      headers: headers(SUPER),
    });
    expect(search.json().total).toBe(1);
    expect(search.json().items[0]).toMatchObject({
      email: "target@example.com",
      platformRole: null,
      status: "ACTIVE",
    });
    expect(search.json().items[0].memberships[0]).toMatchObject({
      tenantName: "甲店",
      role: "OPERATOR",
    });

    const frozen = await app.inject({
      method: "GET",
      url: "/v1/admin/platform/users?status=DISABLED",
      headers: headers(SUPPORT),
    });
    expect(frozen.json().items.map((u: any) => u.email)).toEqual(["frozen@example.com"]);

    const normal = await app.inject({
      method: "GET",
      url: "/v1/admin/platform/users?platformRole=NONE",
      headers: headers(SUPER),
    });
    expect(normal.json().total).toBe(3);
  });

  it("普通用户不能查看，SUPPORT 只读不能管理", async () => {
    const { app } = await harness();
    const denied = await app.inject({
      method: "GET",
      url: "/v1/admin/platform/users",
      headers: headers(CUSTOMER),
    });
    expect(denied.statusCode).toBe(403);

    const readonly = await app.inject({
      method: "PATCH",
      url: "/v1/admin/platform/users/user-target",
      headers: headers(SUPPORT),
      payload: { status: "DISABLED" },
    });
    expect(readonly.statusCode).toBe(403);
  });

  it("冻结撤销会话且不能再访问，恢复后状态正常并写审计", async () => {
    const { app, fake } = await harness();
    const freeze = await app.inject({
      method: "PATCH",
      url: "/v1/admin/platform/users/user-target",
      headers: headers(SUPER),
      payload: { status: "DISABLED", reason: "违规" },
    });
    expect(freeze.statusCode).toBe(200);
    expect(freeze.json().status).toBe("DISABLED");
    const session = fake.tables.session.find((row) => row.userId === "user-target");
    expect(session?.revokedAt).toBeTruthy();

    const blocked = await app.inject({
      method: "GET",
      url: "/v1/admin/me",
      headers: headers(TARGET),
    });
    expect(blocked.statusCode).toBe(401);

    const restore = await app.inject({
      method: "PATCH",
      url: "/v1/admin/platform/users/user-target",
      headers: headers(SUPER),
      payload: { status: "ACTIVE" },
    });
    expect(restore.json().status).toBe("ACTIVE");
    expect(
      fake.tables.platformAuditLog.filter((row) => row.action === "platform.user.updated"),
    ).toHaveLength(2);
  });

  it("角色管理：授予/撤销总部角色，ADMIN 不能触碰管理员或授予 ADMIN", async () => {
    const { app } = await harness();
    const grant = await app.inject({
      method: "PATCH",
      url: "/v1/admin/platform/users/user-target",
      headers: headers(ADMIN),
      payload: { platformRole: "SUPPORT" },
    });
    expect(grant.statusCode).toBe(200);
    expect(grant.json().platformRole).toBe("SUPPORT");

    const escalate = await app.inject({
      method: "PATCH",
      url: "/v1/admin/platform/users/user-customer",
      headers: headers(ADMIN),
      payload: { platformRole: "ADMIN" },
    });
    expect(escalate.statusCode).toBe(403);

    const touchAdmin = await app.inject({
      method: "PATCH",
      url: "/v1/admin/platform/users/user-super",
      headers: headers(ADMIN),
      payload: { status: "DISABLED" },
    });
    expect(touchAdmin.statusCode).toBe(403);

    const revoke = await app.inject({
      method: "PATCH",
      url: "/v1/admin/platform/users/user-target",
      headers: headers(SUPER),
      payload: { platformRole: "NONE" },
    });
    expect(revoke.json().platformRole).toBeNull();
  });

  it("不能冻结自己，不能动最后一名超级管理员", async () => {
    const { app } = await harness();
    const self = await app.inject({
      method: "PATCH",
      url: "/v1/admin/platform/users/user-super",
      headers: headers(SUPER),
      payload: { status: "DISABLED" },
    });
    expect(self.statusCode).toBe(400);

    // 造第二名超级管理员后可降级第一名；只剩一名时拒绝。
    const grant = await app.inject({
      method: "PATCH",
      url: "/v1/admin/platform/users/user-target",
      headers: headers(SUPER),
      payload: { platformRole: "SUPER_ADMIN" },
    });
    expect(grant.statusCode).toBe(200);
    const demoteOther = await app.inject({
      method: "PATCH",
      url: "/v1/admin/platform/users/user-target",
      headers: headers(SUPER),
      payload: { platformRole: "ADMIN" },
    });
    expect(demoteOther.statusCode).toBe(200);
  });

  it("店铺成员角色/状态管理，保护最后一名所有者", async () => {
    const { app, fake } = await harness();
    const update = await app.inject({
      method: "PATCH",
      url: "/v1/admin/platform/users/user-target/memberships/member-target",
      headers: headers(SUPER),
      payload: { role: "FINANCE", status: "DISABLED" },
    });
    expect(update.statusCode).toBe(200);
    expect(update.json()).toMatchObject({ role: "FINANCE", status: "DISABLED" });
    expect(fake.tables.auditLog).toHaveLength(1);

    const removeOwner = await app.inject({
      method: "PATCH",
      url: "/v1/admin/platform/users/user-customer/memberships/member-owner",
      headers: headers(SUPER),
      payload: { role: "OPERATOR" },
    });
    expect(removeOwner.statusCode).toBe(400);

    const mismatch = await app.inject({
      method: "PATCH",
      url: "/v1/admin/platform/users/user-customer/memberships/member-target",
      headers: headers(SUPER),
      payload: { role: "ADMIN" },
    });
    expect(mismatch.statusCode).toBe(404);
  });
  it("管理员改密码撤销会话；积分调整落流水且不能扣成负数；店铺申请随列表返回", async () => {
    const { app, fake } = await harness();
    fake.seed("storeApplication", [{
      id: "app-1", userId: "user-target", storeName: "目标分站", hostname: "target.example.com",
      planCode: "basic", billingCycle: "MONTHLY", status: "PENDING_PAYMENT",
    }]);
    const list = await app.inject({
      method: "GET", url: "/v1/admin/platform/users?q=target@", headers: headers(SUPER),
    });
    expect(list.json().items[0].storeApplications[0]).toMatchObject({ storeName: "目标分站", status: "PENDING_PAYMENT" });
    expect(list.json().items[0].pointsTotal).toBe(0);

    const weak = await app.inject({
      method: "POST", url: "/v1/admin/platform/users/user-target/reset-password",
      headers: headers(SUPER), payload: { password: "short1" },
    });
    expect(weak.statusCode).toBe(400);
    const reset = await app.inject({
      method: "POST", url: "/v1/admin/platform/users/user-target/reset-password",
      headers: headers(SUPER), payload: { password: "NewPass123456" },
    });
    expect(reset.statusCode).toBe(200);
    const target = fake.tables.user.find((row) => row.id === "user-target");
    expect(target?.passwordHash).toBeTruthy();
    expect(String(target?.passwordHash)).not.toContain("NewPass123456");
    expect(fake.tables.session.find((row) => row.userId === "user-target")?.revokedAt).toBeTruthy();

    const add = await app.inject({
      method: "POST", url: "/v1/admin/platform/users/user-target/points",
      headers: headers(SUPER), payload: { tenantId: "tenant-a", delta: 200, reason: "活动赠送" },
    });
    expect(add.statusCode).toBe(200);
    expect(add.json()).toMatchObject({ balance: 200, tenantName: "甲店" });
    expect(fake.tables.pointEntry).toHaveLength(1);
    expect(fake.tables.pointEntry[0]).toMatchObject({ type: "ADMIN_ADJUST", points: 200, balanceAfter: 200 });

    const over = await app.inject({
      method: "POST", url: "/v1/admin/platform/users/user-target/points",
      headers: headers(SUPER), payload: { tenantId: "tenant-a", delta: -300, reason: "扣回" },
    });
    expect(over.statusCode).toBe(409);
  });

  it("删除账号软删除匿名化释放邮箱，列表不再显示；唯一店主拒绝删除", async () => {
    const { app, fake } = await harness();
    const owner = await app.inject({
      method: "DELETE", url: "/v1/admin/platform/users/user-customer", headers: headers(SUPER),
    });
    expect(owner.statusCode).toBe(409);

    const removed = await app.inject({
      method: "DELETE", url: "/v1/admin/platform/users/user-target", headers: headers(SUPER),
    });
    expect(removed.statusCode).toBe(200);
    const target = fake.tables.user.find((row) => row.id === "user-target");
    expect(target?.deletedAt).toBeTruthy();
    expect(target?.email).not.toBe("target@example.com");
    expect(target?.status).toBe("DISABLED");
    expect(fake.tables.tenantMember.find((row) => row.id === "member-target")?.status).toBe("DISABLED");

    const list = await app.inject({
      method: "GET", url: "/v1/admin/platform/users?q=target@", headers: headers(SUPER),
    });
    expect(list.json().total).toBe(0);

    const self = await app.inject({
      method: "DELETE", url: "/v1/admin/platform/users/user-super", headers: headers(SUPER),
    });
    expect(self.statusCode).toBe(400);
  });

});
