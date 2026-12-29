import type { Notification, PrismaClient } from "@prisma/client";
import type { ApiConfig } from "./config.js";
import { withTenantTransaction } from "./db.js";
import { AppError } from "./errors.js";
import { ADMIN_NOTIFY_CHANNELS, adminNotifyEventsOf, sendAdminWebhook } from "./admin-notify.js";
import { decryptSecret } from "./secret.js";
import { decodeDeliveryContent } from "./fulfillment-service.js";
import { sendEmail } from "./email-service.js";
import { resolveUnifiedMail } from "./mail-service.js";
import {
  evaluateNotificationPreference,
  type NotificationCategory,
  type NotificationSuppressionReason,
} from "./profile-preferences.js";

export { sendEmail } from "./email-service.js";

export const orderNotificationEvents = [
  "order.created",
  "order.paid",
  "order.processing",
  "order.fulfilled",
  "order.cancelled",
  "order.expired",
  "order.refunded",
  "order.partially_refunded",
] as const;

const eventTitles: Record<string, string> = {
  "order.created": "订单已创建",
  "order.paid": "订单支付成功",
  "order.processing": "订单处理中",
  "order.fulfilled": "订单已交付",
  "order.cancelled": "订单已取消",
  "order.expired": "订单已过期",
  "order.refunded": "订单已退款",
  "order.partially_refunded": "订单部分退款",
  "payment.succeeded": "支付成功",
  "payment.qr_proof_submitted": "扫码付款凭证已提交",
};

/** 除订单状态事件外、同样生成客户/管理员通知的支付事件。 */
export const paymentNotificationEvents = [
  "payment.succeeded",
  // 客户提交扫码付款凭证：客户收到「等待核验」，管理员通知渠道
  // （企业微信/飞书/钉钉/邮箱）收到提醒去后台核对到账。
  "payment.qr_proof_submitted",
] as const;

export function formatMoney(totalMinor: number, currency: string): string {
  return `${currency} ${(totalMinor / 100).toFixed(2)}`;
}

export function buildOrderNotification(input: {
  brandName: string;
  eventType: string;
  orderNo: string;
  totalMinor: number;
  currency: string;
  status: string;
  storefrontUrl: string;
}): { subject: string; body: string } {
  const title = eventTitles[input.eventType] ?? "订单状态更新";
  const subject = `【${input.brandName}】${title}：${input.orderNo}`;
  const body = [
    `${input.brandName} 订单通知`,
    "",
    `状态：${title}`,
    `订单号：${input.orderNo}`,
    `金额：${formatMoney(input.totalMinor, input.currency)}`,
    `当前状态：${input.status}`,
    "",
    `查看订单：${input.storefrontUrl}/orders/${encodeURIComponent(input.orderNo)}`,
  ].join("\n");
  return { subject, body };
}

export interface SendNotificationResult {
  sent: boolean;
  category: NotificationCategory;
  /** 被个人偏好过滤时为 true；调用方应标记 SKIPPED 而不是 SENT/FAILED。 */
  suppressed?: boolean;
  reason?: NotificationSuppressionReason;
}

/**
 * 发送结果落库口径（唯一判定，自动事件/维护重试/手动补发共用）：
 * 只有 sent=true 才是 SENT；被偏好过滤（suppressed）一律 SKIPPED，
 * 绝不冒充已发送；其余未发送按 FAILED 处理等待重试。
 */
export function notificationSendOutcome(result: SendNotificationResult): {
  status: "SENT" | "SKIPPED" | "FAILED";
  suppressed: boolean;
  error: string | null;
} {
  if (result.suppressed) {
    return {
      status: "SKIPPED",
      suppressed: true,
      error: `个人通知偏好已关闭（${result.reason ?? result.category}）`,
    };
  }
  if (result.sent) return { status: "SENT", suppressed: false, error: null };
  return { status: "FAILED", suppressed: false, error: "通知未发送" };
}

/**
 * 发送前偏好判定：只对明确归属某用户的通知生效。
 * - EMAIL 还要求收件地址与该用户邮箱一致，避免把发给管理员/他人的
 *   邮件误按订单客户的偏好过滤；
 * - 无 userId 的系统/测试通知不归属个人，不做个人过滤；
 * - SECURITY 分类恒开（见 profile-preferences）。
 */
export async function checkNotificationPreference(
  prisma: PrismaClient,
  notification: Pick<Notification, "userId" | "channel" | "recipient" | "orderId"> & {
    category?: string | null;
  },
): Promise<SendNotificationResult> {
  const category = evaluateNotificationPreference({
    prefs: null,
    channel: notification.channel,
    category: notification.category,
    orderId: notification.orderId,
  }).category;
  if (!notification.userId) return { sent: false, category };
  // 带 orderId 的非邮件通知是发给管理员的订单告警（企业微信等），
  // 不是发给订单客户本人，不按客户偏好过滤；
  // 新创建的此类通知 userId 已置空，此处兼容历史行。
  if (notification.channel.toUpperCase() !== "EMAIL" && notification.orderId) {
    return { sent: false, category };
  }
  const user = await prisma.user.findUnique({
    where: { id: notification.userId },
    select: { email: true, notificationPrefs: true },
  });
  if (!user) return { sent: false, category };
  if (
    notification.channel.toUpperCase() === "EMAIL" &&
    notification.recipient.trim().toLowerCase() !== user.email.trim().toLowerCase()
  ) {
    return { sent: false, category };
  }
  const decision = evaluateNotificationPreference({
    prefs: user.notificationPrefs,
    channel: notification.channel,
    category: notification.category,
    orderId: notification.orderId,
  });
  return {
    sent: false,
    category: decision.category,
    suppressed: !decision.allowed,
    reason: decision.reason,
  };
}

export async function sendNotification(
  prisma: PrismaClient,
  config: ApiConfig,
  notification: Notification,
): Promise<SendNotificationResult> {
  const preference = await checkNotificationPreference(prisma, notification);
  if (preference.suppressed) return preference;
  if (notification.channel === "EMAIL") {
    const unified = await resolveUnifiedMail(prisma, config);
    if (unified.source === "plugin") {
      await sendEmail(unified.config, {
        to: notification.recipient,
        subject: notification.subject ?? "LLX Store 通知",
        text: notification.body,
        fromName: unified.fromName,
      });
      return { sent: true, category: preference.category };
    }
    const [brand, smtpPlugin] = await withTenantTransaction(prisma, notification.tenantId, async (tx) => Promise.all([
      tx.tenantBrand.findUnique({ where: { tenantId: notification.tenantId } }),
      tx.plugin.findFirst({ where: { tenantId: notification.tenantId, code: "smtp", enabled: true } }),
    ]));
    const smtpConfig = (smtpPlugin?.config ?? {}) as Record<string, unknown>;
    const effectiveConfig = smtpPlugin ? {
      ...config,
      smtpHost: String(smtpConfig.host ?? ""),
      smtpPort: Number(smtpConfig.port ?? 465),
      smtpSecure: String(smtpConfig.secure ?? "true") === "true",
      smtpUser: String(smtpConfig.username ?? ""),
      smtpPassword: smtpPlugin.encryptedSecret ? decryptSecret(smtpPlugin.encryptedSecret, config.dataEncryptionKeyring, "plugin-secret") : undefined,
      emailFrom: String(smtpConfig.fromEmail ?? smtpConfig.username ?? ""),
    } : config;
    await sendEmail(effectiveConfig, {
      to: notification.recipient,
      subject: notification.subject ?? "LLX Store 通知",
      text: notification.body,
      fromName: String(smtpConfig.fromName ?? brand?.senderName ?? brand?.brandName ?? "示例商城"),
    });
    return { sent: true, category: preference.category };
  }
  const adminCode = Object.entries(ADMIN_NOTIFY_CHANNELS).find(([, meta]) => meta.channel === notification.channel)?.[0];
  if (adminCode) {
    const plugin = notification.pluginId
      ? await withTenantTransaction(prisma, notification.tenantId, (tx) =>
          tx.plugin.findFirst({ where: { id: notification.pluginId!, tenantId: notification.tenantId } }),
        )
      : null;
    if (!plugin?.enabled) throw new AppError(501, "ADMIN_NOTIFY_NOT_CONFIGURED", "管理员通知渠道未启用");
    if (notification.channel === "ADMIN_EMAIL") {
      const unified = await resolveUnifiedMail(prisma, config);
      if (unified.source === "plugin") {
        await sendEmail(unified.config, {
          to: notification.recipient,
          subject: notification.subject ?? "LLX Store 管理员通知",
          text: notification.body,
          fromName: unified.fromName,
        });
        return { sent: true, category: preference.category };
      }
      const smtpPlugin = await withTenantTransaction(prisma, notification.tenantId, (tx) =>
        tx.plugin.findFirst({ where: { tenantId: notification.tenantId, code: "smtp", enabled: true } }),
      );
      const smtpConfig = (smtpPlugin?.config ?? {}) as Record<string, unknown>;
      const effectiveConfig = smtpPlugin ? {
        ...config,
        smtpHost: String(smtpConfig.host ?? ""),
        smtpPort: Number(smtpConfig.port ?? 465),
        smtpSecure: String(smtpConfig.secure ?? "true") === "true",
        smtpUser: String(smtpConfig.username ?? ""),
        smtpPassword: smtpPlugin.encryptedSecret ? decryptSecret(smtpPlugin.encryptedSecret, config.dataEncryptionKeyring, "plugin-secret") : undefined,
        emailFrom: String(smtpConfig.fromEmail ?? smtpConfig.username ?? ""),
      } : config;
      await sendEmail(effectiveConfig, {
        to: notification.recipient,
        subject: notification.subject ?? "LLX Store 管理员通知",
        text: notification.body,
        fromName: String(smtpConfig.fromName ?? "示例商城"),
      });
      return { sent: true, category: preference.category };
    }
    if (!plugin.encryptedSecret) throw new AppError(501, "ADMIN_NOTIFY_NOT_CONFIGURED", "管理员通知 Webhook 未配置");
    await sendAdminWebhook({
      code: adminCode,
      webhookUrl: decryptSecret(plugin.encryptedSecret, config.dataEncryptionKeyring, "plugin-secret"),
      title: notification.subject ?? "LLX Store 管理员通知",
      body: notification.body,
    });
    return { sent: true, category: preference.category };
  }
  throw new AppError(400, "NOTIFICATION_CHANNEL_UNSUPPORTED", `不支持的通知渠道：${notification.channel}`);
}

export async function processOrderNotificationEvent(
  prisma: PrismaClient,
  config: ApiConfig,
  event: {
    id: string;
    tenantId: string;
    aggregateId: string;
    eventType: string;
    payload: unknown;
  },
): Promise<{ created: number; sent: number; skipped: number }> {
  if (
    !orderNotificationEvents.includes(event.eventType as never) &&
    !paymentNotificationEvents.includes(event.eventType as never)
  ) {
    return { created: 0, sent: 0, skipped: 1 };
  }
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  const orderId =
    typeof payload.orderId === "string" ? payload.orderId : event.aggregateId;
  const data = await withTenantTransaction(prisma, event.tenantId, async (tx) => {
    const order = await tx.order.findFirst({
      where: { id: orderId, tenantId: event.tenantId },
    });
    if (!order) return null;
    const [brand, telegramPlugin, smtpPlugin, items, deliveries] = await Promise.all([
      tx.tenantBrand.findUnique({ where: { tenantId: event.tenantId } }),
      tx.plugin.findMany({ where: { tenantId: event.tenantId, code: { in: Object.keys(ADMIN_NOTIFY_CHANNELS) }, enabled: true } }),
      tx.plugin.findFirst({ where: { tenantId: event.tenantId, code: "smtp" } }),
      tx.orderItem.findMany({ where: { tenantId: event.tenantId, orderId: order.id } }),
      tx.delivery.findMany({ where: { tenantId: event.tenantId, orderId: order.id } }),
    ]);
    return { order, brand, adminPlugins: telegramPlugin, smtpPlugin, items, deliveries };
  });
  if (!data) return { created: 0, sent: 0, skipped: 1 };

  const brandName = data.brand?.brandName ?? "LLX Store";
  const message = buildOrderNotification({
    brandName,
    eventType: event.eventType,
    orderNo: data.order.orderNo,
    totalMinor: data.order.totalMinor,
    currency: data.order.currency,
    status: data.order.status,
    storefrontUrl: config.publicStorefrontUrl,
  });

  const deliveryLines = data.deliveries.flatMap((delivery) => {
    const content = decodeDeliveryContent(delivery.encryptedContent, config) as Record<string, unknown> | null;
    const lines: string[] = [];
    if (Array.isArray(content?.cardKeys)) lines.push(...content.cardKeys.map((key) => `口令/卡密：${String(key)}`));
    if (typeof content?.content === "string") lines.push(`交付内容：${content.content}`);
    return lines;
  });
  if (event.eventType === "payment.qr_proof_submitted") {
    // 凭证提交不等于到账：不附交付内容，明确等待管理员核验。
    message.body += "\n\n付款凭证已提交，等待管理员核验到账；核验通过后订单状态会自动更新，无需重复付款。";
  } else if (deliveryLines.length) {
    message.body += `\n\n${deliveryLines.join("\n")}`;
  }
  if (data.items.length) message.body += `\n\n商品：${data.items.map((item) => `${item.productName} × ${item.quantity}`).join("、")}`;
  const smtpSettings = (data.smtpPlugin?.config ?? {}) as Record<string, unknown>;
  const emailEnabled = data.smtpPlugin?.enabled && String(smtpSettings.sendPaymentSuccessEmail ?? "true") !== "false";
  const candidates: Array<{
    channel: string;
    recipient: string;
    pluginId?: string;
    userId: string | null;
    dedupeKey: string;
    body?: string;
  }> = [];
  let preferenceSkipped = 0;
  if (emailEnabled || (!data.smtpPlugin && config.smtpHost)) {
    // 创建前先按收件人个人偏好过滤：关闭邮件/订单通知时不建行、不发送；
    // 游客订单无 userId，不归属个人偏好，照常发送。
    const preference = await checkNotificationPreference(prisma, {
      userId: data.order.userId,
      channel: "EMAIL",
      recipient: data.order.email,
      orderId: data.order.id,
      category: "ORDER",
    });
    if (preference.suppressed) {
      preferenceSkipped += 1;
    } else {
      candidates.push({
        channel: "EMAIL",
        recipient: data.order.email,
        userId: data.order.userId,
        dedupeKey: `${event.id}:EMAIL:${data.order.email.toLowerCase()}`,
      });
    }
  }
  // 管理员通知与用户通知分开：只按管理员自设渠道与事件发送，
  // 不附交付内容（卡密只发给客户本人）。
  for (const plugin of data.adminPlugins) {
    if (!adminNotifyEventsOf(plugin.config).includes(event.eventType)) continue;
    const meta = ADMIN_NOTIFY_CHANNELS[plugin.code as keyof typeof ADMIN_NOTIFY_CHANNELS];
    if (!meta) continue;
    const cfg = (plugin.config ?? {}) as Record<string, unknown>;
    const recipients = plugin.code === "notify-admin-email"
      ? String(cfg.recipients ?? "").split(/[,;\s]+/).map((x) => x.trim()).filter((x) => x.includes("@"))
      : [plugin.code];
    for (const recipient of recipients) {
      candidates.push({
        channel: meta.channel,
        recipient,
        userId: null,
        pluginId: plugin.id,
        dedupeKey: `${event.id}:${meta.channel}:${recipient}`,
        body: buildOrderNotification({
          brandName, eventType: event.eventType, orderNo: data.order.orderNo,
          totalMinor: data.order.totalMinor, currency: data.order.currency,
          status: data.order.status, storefrontUrl: config.publicStorefrontUrl,
        }).body,
      });
    }
  }

  let created = 0;
  let sent = 0;
  let skipped = preferenceSkipped;
  for (const candidate of candidates) {
    const existing = await withTenantTransaction(prisma, event.tenantId, (tx) =>
      tx.notification.findUnique({ where: { dedupeKey: candidate.dedupeKey } }),
    );
    if (existing?.status === "SENT") {
      skipped += 1;
      continue;
    }
    const notification =
      existing ??
      (await withTenantTransaction(prisma, event.tenantId, (tx) =>
        tx.notification.create({
          data: {
            tenantId: event.tenantId,
            tenantCustomerId: data.order.tenantCustomerId,
            userId: candidate.userId,
            pluginId: candidate.pluginId,
            orderId: data.order.id,
            channel: candidate.channel,
            category: "ORDER",
            recipient: candidate.recipient,
            subject: message.subject,
            body: candidate.body ?? message.body,
            dedupeKey: candidate.dedupeKey,
          },
        }),
      ));
    if (!existing) created += 1;
    try {
      const result = await sendNotification(prisma, config, notification);
      const outcome = notificationSendOutcome(result);
      if (outcome.suppressed) {
        // 已建行后偏好被关闭（或历史行重试）：标记 SKIPPED，不重试、不冒充已发送。
        await withTenantTransaction(prisma, event.tenantId, (tx) =>
          tx.notification.update({
            where: { id: notification.id },
            data: {
              status: outcome.status,
              error: outcome.error,
              nextAttemptAt: null,
            },
          }),
        );
        skipped += 1;
        continue;
      }
      await withTenantTransaction(prisma, event.tenantId, (tx) =>
        tx.notification.update({
          where: { id: notification.id },
          data: {
            status: outcome.status,
            attempts: notification.attempts + 1,
            sentAt: outcome.status === "SENT" ? new Date() : null,
            error: outcome.error,
            nextAttemptAt: outcome.status === "FAILED" ? new Date(Date.now() + 5 * 60 * 1000) : null,
          },
        }),
      );
      if (outcome.status === "SENT") sent += 1;
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      await withTenantTransaction(prisma, event.tenantId, (tx) =>
        tx.notification.update({
          where: { id: notification.id },
          data: {
            status: "FAILED",
            attempts: notification.attempts + 1,
            error: messageText.slice(0, 2000),
            nextAttemptAt: new Date(Date.now() + 5 * 60 * 1000),
          },
        }),
      );
      // Notification failure is retried by maintenance; it should not lose the order event.
    }
  }
  return { created, sent, skipped };
}
