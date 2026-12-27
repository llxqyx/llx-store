import { describe, expect, it } from "vitest";
import type { ApiConfig } from "../src/config.js";
import {
  buildOrderNotification,
  checkNotificationPreference,
  formatMoney,
  processOrderNotificationEvent,
  sendNotification,
} from "../src/notification-service.js";
import { evaluateNotificationPreference } from "../src/profile-preferences.js";
import { createFakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

describe("订单通知订阅者", () => {
  it("生成订单邮件和 Telegram 共用文案", () => {
    const message = buildOrderNotification({
      brandName: "LLX Store 演示店",
      eventType: "order.paid",
      orderNo: "LLX202612240001",
      totalMinor: 3582,
      currency: "CNY",
      status: "PAID",
      storefrontUrl: "http://localhost:3300",
    });
    expect(message.subject).toContain("订单支付成功");
    expect(message.body).toContain("CNY 35.82");
    expect(message.body).toContain("/orders/LLX202612240001");
    expect(formatMoney(100, "USD")).toBe("USD 1.00");
  });
});

const mockConfig = {
  nodeEnv: "test",
  ...testSecretFields(),
  emailMock: true,
  smtpHost: "smtp.example.com",
  emailFrom: "noreply@example.com",
  smtpPort: 587,
  smtpSecure: false,
  publicStorefrontUrl: "http://localhost:3300",
} as unknown as ApiConfig;

function notificationRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "notification-1",
    tenantId: "tenant-1",
    tenantCustomerId: null,
    userId: "user-1",
    pluginId: null,
    channel: "EMAIL",
    category: "ORDER",
    recipient: "user@example.com",
    subject: "订单通知",
    body: "body",
    status: "PENDING",
    attempts: 0,
    nextAttemptAt: null,
    error: null,
    sentAt: null,
    orderId: "order-1",
    dedupeKey: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as never;
}

describe("通知偏好发送端闸门", () => {
  it("分类矩阵：安全恒开，邮件总开关与分类开关分别过滤", () => {
    const allOff = { email: false, order: false, system: false, marketing: false, security: false };
    expect(evaluateNotificationPreference({ prefs: allOff, channel: "EMAIL", category: "SECURITY" }))
      .toMatchObject({ allowed: true, category: "SECURITY" });
    expect(evaluateNotificationPreference({ prefs: allOff, channel: "EMAIL", category: "ORDER" }))
      .toMatchObject({ allowed: false, reason: "EMAIL_DISABLED" });
    expect(evaluateNotificationPreference({
      prefs: { email: true, order: false, system: true, marketing: true },
      channel: "EMAIL", category: "ORDER",
    })).toMatchObject({ allowed: false, reason: "ORDER_DISABLED" });
    expect(evaluateNotificationPreference({
      prefs: { email: true, order: true, system: false, marketing: true },
      channel: "EMAIL", category: "SYSTEM",
    })).toMatchObject({ allowed: false, reason: "SYSTEM_DISABLED" });
    // 营销默认关。
    expect(evaluateNotificationPreference({ prefs: null, channel: "EMAIL", category: "MARKETING" }))
      .toMatchObject({ allowed: false, reason: "MARKETING_DISABLED" });
    // 非邮件渠道不受邮件总开关误伤，但受分类开关约束。
    expect(evaluateNotificationPreference({
      prefs: { email: false, order: true, system: true, marketing: false },
      channel: "TELEGRAM", category: "SYSTEM",
    })).toMatchObject({ allowed: true });
    // 历史行无分类带 orderId 按订单；未知分类按系统。
    expect(evaluateNotificationPreference({
      prefs: { email: true, order: false, system: true, marketing: false },
      channel: "EMAIL", category: "SYSTEM", orderId: "order-1",
    })).toMatchObject({ allowed: false, category: "ORDER", reason: "ORDER_DISABLED" });
    expect(evaluateNotificationPreference({
      prefs: { email: true, order: false, system: true, marketing: false },
      channel: "EMAIL", category: null, orderId: "order-1",
    })).toMatchObject({ allowed: false, category: "ORDER" });
    expect(evaluateNotificationPreference({
      prefs: { email: true, order: true, system: false, marketing: true },
      channel: "EMAIL", category: "WHATEVER",
    })).toMatchObject({ allowed: false, category: "SYSTEM" });
  });

  it("sendNotification 按收件人偏好过滤，安全通知与收件人不匹配时照常发送", async () => {
    const fake = createFakePrisma();
    fake.seed("user", [{
      id: "user-1",
      email: "user@example.com",
      notificationPrefs: { email: false, order: false, system: false, marketing: false },
    }]);
    fake.seed("tenantBrand", [{ id: "brand-1", tenantId: "tenant-1", brandName: "甲店", senderName: null }]);
    fake.seed("plugin", []);

    const suppressed = await sendNotification(fake.prisma, mockConfig, notificationRow());
    expect(suppressed).toMatchObject({ sent: false, suppressed: true, reason: "EMAIL_DISABLED" });

    const security = await sendNotification(
      fake.prisma, mockConfig,
      notificationRow({ category: "SECURITY", orderId: null }),
    );
    expect(security).toMatchObject({ sent: true, category: "SECURITY" });

    // 收件地址不是该用户邮箱时不按其偏好过滤（如管理员邮箱）。
    const otherRecipient = await sendNotification(
      fake.prisma, mockConfig,
      notificationRow({ recipient: "admin@example.com" }),
    );
    expect(otherRecipient.sent).toBe(true);

    // 无 userId 的通知不归属个人偏好。
    const noUser = await checkNotificationPreference(fake.prisma, {
      userId: null, channel: "EMAIL", recipient: "user@example.com", orderId: "order-1", category: "ORDER",
    });
    expect(noUser.suppressed).toBeUndefined();
  });

  it("订单事件：关闭订单/邮件通知不建行不发送，开启时建 ORDER 行并发送", async () => {
    async function run(prefs: Record<string, boolean>) {
      const fake = createFakePrisma();
      fake.seed("user", [{ id: "user-1", email: "user@example.com", notificationPrefs: prefs }]);
      fake.seed("order", [{
        id: "order-1", tenantId: "tenant-1", tenantCustomerId: null, userId: "user-1",
        orderNo: "LLX1", email: "user@example.com", totalMinor: 1000, currency: "CNY", status: "PAID",
      }]);
      fake.seed("tenantBrand", [{ id: "brand-1", tenantId: "tenant-1", brandName: "甲店", senderName: null }]);
      fake.seed("plugin", []);
      fake.seed("orderItem", []);
      fake.seed("delivery", []);
      fake.seed("notification", []);
      const result = await processOrderNotificationEvent(fake.prisma, mockConfig, {
        id: "event-1", tenantId: "tenant-1", aggregateId: "order-1",
        eventType: "order.paid", payload: { orderId: "order-1" },
      });
      return { fake, result };
    }

    const off = await run({ email: true, order: false, system: true, marketing: false });
    expect(off.result).toEqual({ created: 0, sent: 0, skipped: 1 });
    expect(off.fake.tables.notification ?? []).toHaveLength(0);

    const emailOff = await run({ email: false, order: true, system: true, marketing: false });
    expect(emailOff.result).toEqual({ created: 0, sent: 0, skipped: 1 });
    expect(emailOff.fake.tables.notification ?? []).toHaveLength(0);

    const on = await run({ email: true, order: true, system: true, marketing: false });
    expect(on.result).toEqual({ created: 1, sent: 1, skipped: 0 });
    const rows = on.fake.tables.notification ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ category: "ORDER", userId: "user-1", status: "SENT", channel: "EMAIL" });
  });
});
