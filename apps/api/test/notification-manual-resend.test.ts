import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import { notificationSendOutcome } from "../src/notification-service.js";
import { createFakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 手动补发支付成功邮件的偏好口径：收件人关闭邮件/订单通知时，
 * 补发必须标记 SKIPPED 并如实返回 suppressed，绝不假 SENT；
 * 开启时才 SENT。内存假 Prisma + 邮件 Mock，不连真实 SMTP。
 */

const OWNER_TOKEN = "owner-token-0123456789abcdef";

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

const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  while (openApps.length) await openApps.pop()?.close();
});

async function harness(buyerPrefs: Record<string, boolean>) {
  const fake = createFakePrisma();
  fake.seed("user", [
    {
      id: "user-owner", email: "owner@example.com", passwordHash: null,
      displayName: "owner", status: "ACTIVE", emailVerifiedAt: new Date(),
      mfaEnabled: false, lastLoginAt: null, notificationPrefs: null,
    },
    {
      id: "user-buyer", email: "buyer@example.com", passwordHash: null,
      displayName: "buyer", status: "ACTIVE", emailVerifiedAt: new Date(),
      mfaEnabled: false, lastLoginAt: null, notificationPrefs: buyerPrefs,
    },
  ]);
  fake.seed("session", [{
    id: "session-owner", userId: "user-owner", tokenHash: hashToken(OWNER_TOKEN),
    expiresAt: new Date(Date.now() + 86_400_000), revokedAt: null,
    lastSeenAt: new Date(), ipHash: null, userAgent: "vitest",
  }]);
  fake.seed("tenant", [{
    id: "tenant-1", slug: "shop-a", name: "店铺A", mode: "INDEPENDENT",
    status: "ACTIVE", defaultCurrency: "CNY", timezone: "Asia/Shanghai",
    parentTenantId: null, hierarchyPath: "/tenant-1/", depth: 0,
  }]);
  fake.seed("tenantMember", [{
    id: "member-owner", tenantId: "tenant-1", userId: "user-owner",
    email: "owner@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date(),
  }]);
  fake.seed("order", [{
    id: "order-1", tenantId: "tenant-1", orderNo: "LLX-PAID-1",
    email: "buyer@example.com", status: "PAID", totalMinor: 1000,
    currency: "CNY", userId: "user-buyer", tenantCustomerId: null,
    accessTokenHash: hashToken("order-access-token-0123456789"),
    idempotencyKey: "order-key-1", requestHash: "hash-1",
    expiresAt: new Date(Date.now() + 3600_000), pointsEarned: 0,
  }]);
  fake.seed("tenantBrand", [{
    id: "brand-1", tenantId: "tenant-1", brandName: "店铺A", senderName: null,
  }]);
  fake.seed("orderItem", []);
  fake.seed("delivery", []);
  fake.seed("notification", []);
  fake.seed("plugin", []);
  const app = await buildApp({
    config: baseConfig,
    prisma: fake.prisma,
    checkDatabase: async () => undefined,
    checkRedisConnection: async () => undefined,
  });
  openApps.push(app);
  return { app, fake };
}

function resend(app: Awaited<ReturnType<typeof buildApp>>) {
  return app.inject({
    method: "POST",
    url: "/v1/admin/orders/order-1/send-success-email",
    headers: { authorization: `Bearer ${OWNER_TOKEN}`, "x-tenant-slug": "shop-a" },
    payload: {},
  });
}

describe("手动补发支付成功邮件", () => {
  it("结果判定唯一口径：suppressed=SKIPPED、sent=SENT、其余=FAILED", () => {
    expect(notificationSendOutcome({
      sent: false, suppressed: true, category: "ORDER", reason: "ORDER_DISABLED",
    })).toMatchObject({ status: "SKIPPED", suppressed: true });
    expect(notificationSendOutcome({ sent: true, category: "ORDER" }))
      .toMatchObject({ status: "SENT", suppressed: false, error: null });
    expect(notificationSendOutcome({ sent: false, category: "ORDER" }))
      .toMatchObject({ status: "FAILED", suppressed: false });
  });

  it("收件人关闭订单通知：补发标记 SKIPPED、返回 suppressed、不假 SENT", async () => {
    const { app, fake } = await harness({
      email: true, order: false, system: true, marketing: false,
    });
    const res = await resend(app);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      ok: true, email: "buyer@example.com",
      status: "SKIPPED", suppressed: true, reason: "ORDER_DISABLED",
    });
    const rows = fake.tables.notification ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "SKIPPED", category: "ORDER", channel: "EMAIL",
      userId: "user-buyer", orderId: "order-1", sentAt: null, nextAttemptAt: null,
    });
    expect(String(rows[0].error)).toContain("ORDER_DISABLED");
  });

  it("收件人关闭邮件总开关：补发同样 SKIPPED（EMAIL_DISABLED）", async () => {
    const { app, fake } = await harness({
      email: false, order: true, system: true, marketing: false,
    });
    const res = await resend(app);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "SKIPPED", suppressed: true, reason: "EMAIL_DISABLED" });
    expect((fake.tables.notification ?? [])[0]).toMatchObject({ status: "SKIPPED", sentAt: null });
  });

  it("收件人开启通知：补发 SENT 且 sentAt 有值；连续补发 dedupeKey 不冲突", async () => {
    const { app, fake } = await harness({
      email: true, order: true, system: true, marketing: false,
    });
    const first = await resend(app);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ status: "SENT", suppressed: false });
    const second = await resend(app);
    expect(second.statusCode).toBe(200);
    const rows = fake.tables.notification ?? [];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.status).toBe("SENT");
      expect(row.sentAt).toBeInstanceOf(Date);
      expect(row.error).toBeNull();
    }
    expect(rows[0].dedupeKey).not.toBe(rows[1].dedupeKey);
  });
});
