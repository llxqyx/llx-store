import type { PrismaClient } from "@prisma/client";
import type { ApiConfig } from "./config.js";
import { withTenantTransaction } from "./db.js";
import { processPaidOrderFulfillment } from "./fulfillment-service.js";
import { expireOrderIfNeeded } from "./order-service.js";
import { notificationSendOutcome, sendNotification } from "./notification-service.js";
import { processResellerOrder } from "./reseller-service.js";
import {
  runAuthAuditRetention,
  type AuthAuditRetentionResult,
} from "./auth-audit-retention.js";

export interface MaintenanceResult {
  tenants: number;
  expiredOrders: number;
  retriedFulfillmentOrders: number;
  expiredMemberships: number;
  expiredEntitlements: number;
  retriedNotifications: number;
  sentNotifications: number;
  /** 被个人偏好过滤、已标记 SKIPPED 的通知数（不计发送成功）。 */
  skippedNotifications: number;
  expiredPointEntries: number;
  authAuditRetention: AuthAuditRetentionResult;
}

export async function runMaintenance(
  prisma: PrismaClient,
  config: ApiConfig,
): Promise<MaintenanceResult> {
  const tenants = await prisma.tenant.findMany({ where: { status: "ACTIVE" } });
  const result: MaintenanceResult = {
    tenants: tenants.length,
    expiredOrders: 0,
    retriedFulfillmentOrders: 0,
    expiredMemberships: 0,
    expiredEntitlements: 0,
    retriedNotifications: 0,
    sentNotifications: 0,
    skippedNotifications: 0,
    expiredPointEntries: 0,
    authAuditRetention: {
      retentionDays: config.authAuditRetentionDays ?? 180,
      archivedAuthAuditEvents: 0,
      deletedAuthAuditEvents: 0,
      authAuditCleanupBatches: 0,
      authAuditCleanupBacklog: false,
      deletedTotpUses: 0,
    },
  };
  const now = new Date();

  for (const tenant of tenants) {
    const expiredOrders = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const orders = await tx.order.findMany({
        where: {
          tenantId: tenant.id,
          status: "PENDING_PAYMENT",
          expiresAt: { lte: now },
        },
        select: { id: true },
        take: 100,
      });
      for (const order of orders) {
        await expireOrderIfNeeded(tx, tenant.id, order.id);
      }
      return orders.length;
    });
    result.expiredOrders += expiredOrders;

    const failedTasks = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.fulfillmentTask.findMany({
        where: {
          tenantId: tenant.id,
          status: "FAILED",
          attempts: { lt: 3 },
        },
        select: { orderId: true },
        distinct: ["orderId"],
        take: 50,
      }),
    );
    for (const task of failedTasks) {
      await processPaidOrderFulfillment(prisma, config, tenant, task.orderId);
      await processResellerOrder(prisma, tenant, task.orderId);
      result.retriedFulfillmentOrders += 1;
    }

    const membershipResult = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const memberships = await tx.membership.updateMany({
        where: { tenantId: tenant.id, status: "ACTIVE", expiresAt: { lte: now } },
        data: { status: "EXPIRED" },
      });
      const entitlements = await tx.entitlement.updateMany({
        where: { tenantId: tenant.id, status: "ACTIVE", expiresAt: { lte: now } },
        data: { status: "EXPIRED" },
      });
      return { memberships: memberships.count, entitlements: entitlements.count };
    });
    result.expiredMemberships += membershipResult.memberships;
    result.expiredEntitlements += membershipResult.entitlements;

    result.expiredPointEntries += await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const entries = await tx.pointEntry.findMany({
        where: { tenantId: tenant.id, points: { gt: 0 }, expiresAt: { lte: now }, expiredAt: null },
        take: 100,
      });
      for (const entry of entries) {
        const account = await tx.pointAccount.findUnique({ where: { id: entry.pointAccountId } });
        if (!account) continue;
        const deduct = Math.min(entry.points, Math.max(account.balance, 0));
        if (deduct > 0) {
          await tx.pointAccount.update({ where: { id: account.id }, data: { balance: account.balance - deduct } });
          await tx.pointEntry.create({
            data: {
              tenantId: tenant.id,
              pointAccountId: account.id,
              userId: entry.userId,
              type: "POINTS_EXPIRED",
              points: -deduct,
              balanceAfter: account.balance - deduct,
              description: "积分到期自动扣除",
              dedupeKey: `points-expired:${entry.id}`,
            },
          });
        }
        await tx.pointEntry.update({ where: { id: entry.id }, data: { expiredAt: now } });
      }
      return entries.length;
    });

    const notifications = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.notification.findMany({
        where: {
          tenantId: tenant.id,
          status: { in: ["PENDING", "FAILED"] },
          attempts: { lt: 5 },
          OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
        },
        include: { plugin: true },
        orderBy: { createdAt: "asc" },
        take: 50,
      }),
    );

    for (const notification of notifications) {
      result.retriedNotifications += 1;
      try {
        const sendResult = await sendNotification(prisma, config, notification);
        const outcome = notificationSendOutcome(sendResult);
        if (outcome.suppressed) {
          // 偏好已关闭：标记 SKIPPED 结束重试，不计发送成功。
          await withTenantTransaction(prisma, tenant.id, (tx) =>
            tx.notification.update({
              where: { id: notification.id },
              data: {
                status: outcome.status,
                error: outcome.error,
                nextAttemptAt: null,
              },
            }),
          );
          result.skippedNotifications += 1;
          continue;
        }
        await withTenantTransaction(prisma, tenant.id, (tx) =>
          tx.notification.update({
            where: { id: notification.id },
            data: {
              status: outcome.status,
              attempts: notification.attempts + 1,
              sentAt: outcome.status === "SENT" ? new Date() : null,
              error: outcome.error,
              nextAttemptAt: outcome.status === "FAILED"
                ? new Date(Date.now() + Math.min((notification.attempts + 1) * 5, 60) * 60 * 1000)
                : null,
            },
          }),
        );
        if (outcome.status === "SENT") result.sentNotifications += 1;
      } catch (error) {
        const attempts = notification.attempts + 1;
        await withTenantTransaction(prisma, tenant.id, (tx) =>
          tx.notification.update({
            where: { id: notification.id },
            data: {
              status: "FAILED",
              attempts,
              error: error instanceof Error ? error.message : "通知发送失败",
              nextAttemptAt: new Date(Date.now() + Math.min(attempts * 5, 60) * 60 * 1000),
            },
          }),
        );
      }
    }
  }

  // 登录审计保留/归档清理与租户无关，全局执行一次。
  result.authAuditRetention = await runAuthAuditRetention(prisma, config, now);

  return result;
}
