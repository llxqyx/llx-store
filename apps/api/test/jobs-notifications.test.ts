import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import { processOrderNotificationEvent } from "../src/notification-service.js";
import { createFakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 回归：payment.qr_proof_submitted 处理、存量死信重投/标记处理、
 * 通知中心全部已读/清空、站内消息清空。内存假 Prisma，不连真实库。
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
  smtpHost: "smtp.example.com",
  emailFrom: "noreply@example.com",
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

const OWNER = "token-jobs-owner-00000000000001";
const OPERATOR = "token-jobs-operator-0000000001";
const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  while (openApps.length) await openApps.pop()?.close();
});

async function harness() {
  const fake = createFakePrisma();
  const user = (id: string, email: string) => ({
    id, email, passwordHash: null, displayName: null, avatarUrl: null,
    bio: null, phone: null, locale: "zh-CN", timezone: "Asia/Shanghai",
    notificationPrefs: null, status: "ACTIVE", emailVerifiedAt: new Date(),
    mfaEnabled: false, mfaSecretEncrypted: null, mfaEnabledAt: null,
    lastLoginAt: null, createdAt: new Date(), updatedAt: new Date(),
  });
  fake.seed("user", [user("user-owner", "owner@example.com"), user("user-operator", "op@example.com")]);
  fake.seed("session", [
    { id: "s1", userId: "user-owner", tokenHash: hashToken(OWNER), expiresAt: new Date(Date.now() + 86_400_000), revokedAt: null, lastSeenAt: new Date(), ipHash: null, userAgent: "vitest" },
    { id: "s2", userId: "user-operator", tokenHash: hashToken(OPERATOR), expiresAt: new Date(Date.now() + 86_400_000), revokedAt: null, lastSeenAt: new Date(), ipHash: null, userAgent: "vitest" },
  ]);
  fake.seed("platformAdmin", []);
  fake.seed("tenant", [
    { id: "tenant-a", slug: "shop-a", name: "甲店", mode: "INDEPENDENT", status: "ACTIVE", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-a/", depth: 0 },
    { id: "tenant-b", slug: "shop-b", name: "乙店", mode: "INDEPENDENT", status: "ACTIVE", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-b/", depth: 0 },
  ]);
  fake.seed("tenantMember", [
    { id: "m1", tenantId: "tenant-a", userId: "user-owner", email: "owner@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
    { id: "m2", tenantId: "tenant-a", userId: "user-operator", email: "op@example.com", role: "OPERATOR", status: "ACTIVE", acceptedAt: new Date() },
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

const headers = (token = OWNER) => ({
  authorization: `Bearer ${token}`,
  "x-tenant-slug": "shop-a",
  "content-type": "application/json",
});

describe("扫码付款凭证事件处理", () => {
  it("payment.qr_proof_submitted 生成等待核验通知且不附交付内容", async () => {
    const fake = createFakePrisma();
    fake.seed("user", [{ id: "user-1", email: "buyer@example.com", notificationPrefs: null }]);
    fake.seed("order", [{
      id: "order-1", tenantId: "tenant-a", tenantCustomerId: null, userId: "user-1",
      orderNo: "LLX-QR-1", email: "buyer@example.com", totalMinor: 9900, currency: "CNY", status: "PENDING_PAYMENT",
    }]);
    fake.seed("tenantBrand", [{ id: "brand-1", tenantId: "tenant-a", brandName: "甲店", senderName: null }]);
    fake.seed("plugin", []);
    fake.seed("orderItem", []);
    fake.seed("delivery", []);
    fake.seed("notification", []);
    const result = await processOrderNotificationEvent(fake.prisma, baseConfig, {
      id: "event-qr-1", tenantId: "tenant-a", aggregateId: "order-1",
      eventType: "payment.qr_proof_submitted",
      payload: { orderId: "order-1", orderNo: "LLX-QR-1", paymentId: "pay-1", qrState: "USER_SUBMITTED" },
    });
    expect(result).toEqual({ created: 1, sent: 1, skipped: 0 });
    const rows = fake.tables.notification ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0].subject).toContain("扫码付款凭证已提交");
    expect(rows[0].body).toContain("等待管理员核验到账");
    expect(rows[0].body).not.toContain("卡密");
  });
});

describe("存量死信重投与标记处理", () => {
  it("OPEN 死信可重投（Outbox 重置 PENDING/attempts 清零），重复重投 409", async () => {
    const { app, fake } = await harness();
    fake.seed("outboxEvent", [{
      id: "evt-1", tenantId: "tenant-a", aggregateType: "ORDER", aggregateId: "order-1",
      eventType: "payment.qr_proof_submitted", dedupeKey: "qr-proof:pay-1:2",
      payload: { orderId: "order-1" }, status: "DEAD_LETTER", attempts: 5,
      availableAt: new Date(), claimedAt: null, lockedBy: null, processedAt: null,
      lastError: "未知 Outbox 事件类型", createdAt: new Date(), updatedAt: new Date(),
    }]);
    fake.seed("jobDeadLetter", [{
      id: "dl-1", tenantId: "tenant-a", queueName: "llx-events",
      jobName: "payment.qr_proof_submitted", jobId: "evt-1-5", outboxEventId: "evt-1",
      payload: { orderId: "order-1" }, error: "未知 Outbox 事件类型", attempts: 5,
      status: "OPEN", createdAt: new Date(), updatedAt: new Date(), resolvedAt: null,
    }]);
    fake.seed("auditLog", []);

    const retry = await app.inject({
      method: "POST", url: "/v1/admin/jobs/dead-letters/dl-1/retry",
      headers: headers(), payload: {},
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ id: "dl-1", status: "RETRIED" });
    const event = (fake.tables.outboxEvent ?? [])[0];
    expect(event).toMatchObject({ status: "PENDING", attempts: 0, lastError: null });

    const again = await app.inject({
      method: "POST", url: "/v1/admin/jobs/dead-letters/dl-1/retry",
      headers: headers(), payload: {},
    });
    expect(again.statusCode).toBe(409);
  });

  it("标记处理关闭死信并终结关联 Outbox；无 Outbox 死信拒绝假重投；无权限 403", async () => {
    const { app, fake } = await harness();
    fake.seed("outboxEvent", [{
      id: "evt-2", tenantId: "tenant-a", aggregateType: "ORDER", aggregateId: "order-2",
      eventType: "payment.qr_proof_submitted", dedupeKey: null, payload: {},
      status: "DEAD_LETTER", attempts: 5, availableAt: new Date(), claimedAt: null,
      lockedBy: null, processedAt: null, lastError: "x",
      createdAt: new Date(), updatedAt: new Date(),
    }]);
    fake.seed("jobDeadLetter", [
      { id: "dl-2", tenantId: "tenant-a", queueName: "llx-events", jobName: "payment.qr_proof_submitted", jobId: null, outboxEventId: "evt-2", payload: {}, error: "x", attempts: 5, status: "OPEN", createdAt: new Date(), updatedAt: new Date(), resolvedAt: null },
      { id: "dl-3", tenantId: "tenant-a", queueName: "llx-system", jobName: "maintenance.run", jobId: null, outboxEventId: null, payload: {}, error: "x", attempts: 3, status: "OPEN", createdAt: new Date(), updatedAt: new Date(), resolvedAt: null },
      { id: "dl-other", tenantId: "tenant-b", queueName: "llx-events", jobName: "order.paid", jobId: null, outboxEventId: null, payload: {}, error: "x", attempts: 5, status: "OPEN", createdAt: new Date(), updatedAt: new Date(), resolvedAt: null },
    ]);
    fake.seed("auditLog", []);

    const noOutbox = await app.inject({
      method: "POST", url: "/v1/admin/jobs/dead-letters/dl-3/retry",
      headers: headers(), payload: {},
    });
    expect(noOutbox.statusCode).toBe(400);

    const forbidden = await app.inject({
      method: "POST", url: "/v1/admin/jobs/dead-letters/dl-2/resolve",
      headers: headers(OPERATOR), payload: {},
    });
    expect(forbidden.statusCode).toBe(403);

    const otherTenant = await app.inject({
      method: "POST", url: "/v1/admin/jobs/dead-letters/dl-other/resolve",
      headers: headers(), payload: {},
    });
    expect(otherTenant.statusCode).toBe(404);

    const resolved = await app.inject({
      method: "POST", url: "/v1/admin/jobs/dead-letters/dl-2/resolve",
      headers: headers(), payload: { note: "已人工核对到账" },
    });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json()).toMatchObject({ id: "dl-2", status: "RESOLVED" });
    expect((fake.tables.outboxEvent ?? [])[0]).toMatchObject({ status: "PROCESSED" });

    const again = await app.inject({
      method: "POST", url: "/v1/admin/jobs/dead-letters/dl-2/resolve",
      headers: headers(), payload: {},
    });
    expect(again.statusCode).toBe(409);
  });
});

describe("通知中心全部已读与清空", () => {
  it("全部已读只确认本店 OPEN 告警，清空解决未解决告警，死信/失败通知保留计数", async () => {
    const { app, fake } = await harness();
    const alert = (id: string, tenantId: string, status: string) => ({
      id, tenantId, severity: "ERROR", status, source: "outbox",
      title: id, message: "m", detail: null, createdAt: new Date(),
      updatedAt: new Date(), acknowledgedAt: null, resolvedAt: null,
    });
    fake.seed("jobAlert", [
      alert("a1", "tenant-a", "OPEN"),
      alert("a2", "tenant-a", "OPEN"),
      alert("a3", "tenant-a", "ACKNOWLEDGED"),
      alert("a4", "tenant-a", "RESOLVED"),
      alert("b1", "tenant-b", "OPEN"),
    ]);
    fake.seed("jobDeadLetter", [{
      id: "dl-9", tenantId: "tenant-a", queueName: "llx-events", jobName: "order.paid",
      jobId: null, outboxEventId: null, payload: {}, error: "x", attempts: 5,
      status: "OPEN", createdAt: new Date(), updatedAt: new Date(), resolvedAt: null,
    }]);
    fake.seed("notification", [{
      id: "n1", tenantId: "tenant-a", channel: "EMAIL", recipient: "x@example.com",
      subject: "s", body: "b", status: "FAILED", attempts: 1,
      createdAt: new Date(), updatedAt: new Date(),
    }]);
    fake.seed("auditLog", []);

    const forbidden = await app.inject({
      method: "POST", url: "/v1/admin/jobs/notifications/read-all",
      headers: headers(OPERATOR), payload: {},
    });
    expect(forbidden.statusCode).toBe(403);

    const readAll = await app.inject({
      method: "POST", url: "/v1/admin/jobs/notifications/read-all",
      headers: headers(), payload: {},
    });
    expect(readAll.statusCode).toBe(200);
    expect(readAll.json()).toEqual({
      alertsAcknowledged: 2,
      remaining: { openDeadLetters: 1, failedNotifications: 1 },
    });
    const byId = Object.fromEntries((fake.tables.jobAlert ?? []).map((row) => [row.id, row.status]));
    expect(byId).toEqual({
      a1: "ACKNOWLEDGED", a2: "ACKNOWLEDGED", a3: "ACKNOWLEDGED",
      a4: "RESOLVED", b1: "OPEN",
    });

    const clear = await app.inject({
      method: "POST", url: "/v1/admin/jobs/notifications/clear",
      headers: headers(), payload: {},
    });
    expect(clear.statusCode).toBe(200);
    expect(clear.json()).toEqual({
      alertsResolved: 3,
      remaining: { openDeadLetters: 1, failedNotifications: 1 },
    });
    const after = Object.fromEntries((fake.tables.jobAlert ?? []).map((row) => [row.id, row.status]));
    expect(after).toEqual({
      a1: "RESOLVED", a2: "RESOLVED", a3: "RESOLVED", a4: "RESOLVED", b1: "OPEN",
    });
    // 死信与失败通知未被清空隐藏。
    expect(fake.tables.jobDeadLetter ?? []).toHaveLength(1);
    expect(fake.tables.notification ?? []).toHaveLength(1);
  });

  it("站内消息清空只删本人在本店的消息", async () => {
    const { app, fake } = await harness();
    const msg = (id: string, tenantId: string, userId: string | null, email: string) => ({
      id, tenantId, userId, email, category: "系统通知", title: id,
      content: "c", readAt: null, createdAt: new Date(),
    });
    fake.seed("userMessage", [
      msg("m-own", "tenant-a", "user-owner", "owner@example.com"),
      msg("m-email", "tenant-a", null, "owner@example.com"),
      msg("m-other", "tenant-a", "user-operator", "op@example.com"),
      msg("m-other-tenant", "tenant-b", "user-owner", "owner@example.com"),
    ]);
    const readAll = await app.inject({
      method: "POST", url: "/v1/messages/read-all", headers: headers(), payload: {},
    });
    expect(readAll.statusCode).toBe(200);
    expect(readAll.json()).toEqual({ updated: 2 });

    const clear = await app.inject({
      method: "POST", url: "/v1/messages/clear", headers: headers(), payload: {},
    });
    expect(clear.statusCode).toBe(200);
    expect(clear.json()).toEqual({ deleted: 2 });
    expect((fake.tables.userMessage ?? []).map((row) => row.id).sort())
      .toEqual(["m-other", "m-other-tenant"]);
  });
});
