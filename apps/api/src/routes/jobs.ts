import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { assertCsrf, requireTenantPermission, requireUser, writeTenantAudit } from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { AppError, badRequest, conflict, notFound } from "../errors.js";
import {
  claimOutboxEvents,
  completeOutboxEvent,
  failOutboxEvent,
  recordJobFailure,
} from "../outbox-service.js";
import { resolveTenant } from "../tenant.js";
import { internalSecretMatches } from "../secret.js";
import { processOrderNotificationEvent } from "../notification-service.js";
import { reconcileAllDueRefunds } from "../refund-service.js";
import { provisionScanLlxPay, reconcileAllLlxPayPayments } from "../llx-pay-service.js";

function assertInternal(req: FastifyRequest, config: ApiConfig): void {
  // 仅校验 WORKER_INTERNAL_SECRET：Worker 不持有数据加密等其它密钥，
  // 即使该密钥泄露也不能解密库内密文（仍须轮换并限制内网来源）。
  if (!internalSecretMatches(req.headers["x-llx-internal-secret"], config.workerInternalSecret)) {
    throw new AppError(401, "UNAUTHORIZED", "内部任务接口未授权");
  }
}

export function registerJobRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
  platformPrisma: PrismaClient = prisma,
): void {
  app.post("/internal/outbox/claim", async (req) => {
    assertInternal(req, config);
    const body = z
      .object({
        workerId: z.string().trim().min(1).max(120).default("worker"),
        limit: z.number().int().min(1).max(200).default(50),
      })
      .parse(req.body ?? {});
    const items = await claimOutboxEvents(prisma, body.workerId, body.limit);
    return { items };
  });

  app.post("/internal/outbox/:eventId/process", async (req) => {
    assertInternal(req, config);
    const params = z.object({ eventId: z.string().min(1).max(128) }).parse(req.params);
    const body = z.object({ tenantId: z.string().min(1).max(128) }).parse(req.body);
    const event = await withTenantTransaction(prisma, body.tenantId, (tx) =>
      tx.outboxEvent.findFirst({ where: { id: params.eventId, tenantId: body.tenantId } }),
    );
    if (!event) throw notFound("Outbox 事件不存在");
    const notifications = await processOrderNotificationEvent(prisma, config, event);
    const completed = await completeOutboxEvent(prisma, body.tenantId, params.eventId);
    return { event: completed, notifications };
  });

  app.post("/internal/outbox/:eventId/complete", async (req) => {
    assertInternal(req, config);
    const params = z.object({ eventId: z.string().min(1).max(128) }).parse(req.params);
    const body = z.object({ tenantId: z.string().min(1).max(128) }).parse(req.body);
    return completeOutboxEvent(prisma, body.tenantId, params.eventId);
  });

  app.post("/internal/outbox/:eventId/fail", async (req) => {
    assertInternal(req, config);
    const params = z.object({ eventId: z.string().min(1).max(128) }).parse(req.params);
    const body = z
      .object({
        tenantId: z.string().min(1).max(128),
        error: z.string().min(1).max(2000),
        queueName: z.string().max(120).optional(),
        jobId: z.string().max(200).optional(),
      })
      .parse(req.body);
    return failOutboxEvent(prisma, platformPrisma, config, { eventId: params.eventId, ...body });
  });

  app.post("/internal/jobs/fail", async (req) => {
    assertInternal(req, config);
    const body = z
      .object({
        tenantId: z.string().min(1).max(128).nullable().optional(),
        queueName: z.string().trim().min(1).max(120),
        jobName: z.string().trim().min(1).max(200),
        jobId: z.string().max(200).optional(),
        payload: z.record(z.string(), z.unknown()).optional(),
        error: z.string().min(1).max(2000),
        attempts: z.number().int().nonnegative().optional(),
        deadLetter: z.boolean().default(false),
      })
      .parse(req.body);
    return recordJobFailure(platformPrisma, config, body);
  });

  // Worker 退款对账调度：扫描 nextRetryAt 到期的非终态退款并查网关
  // 收敛（抢占租约/退避/上限见 refund-service.reconcileDueRefunds）。
  // 仅内部密钥可调用；不重提退款、不释放额度。
  app.post("/internal/refunds/reconcile", async (req) => {
    assertInternal(req, config);
    const body = z
      .object({ limitPerTenant: z.number().int().min(1).max(200).default(50) })
      .parse(req.body ?? {});
    return reconcileAllDueRefunds(prisma, config, { limitPerTenant: body.limitPerTenant });
  });

  // Worker LLX Pay 对账调度：扫描 PENDING 超时支付单主动查单，
  // 已支付幂等入账、超时关单（见 llx-pay-service）。仅内部密钥。
  app.post("/internal/llx-pay/reconcile", async (req) => {
    assertInternal(req, config);
    const body = z
      .object({ limitPerTenant: z.number().int().min(1).max(200).default(50) })
      .parse(req.body ?? {});
    return reconcileAllLlxPayPayments(prisma, config, { limitPerTenant: body.limitPerTenant });
  });

  // Worker LLX Pay 商户自动开通扫描：无完整 llx-pay 配置的活跃
  // 租户自动开通（失败退避）；新建分站由本扫描覆盖，商家不单独
  // 建 Pay 商户。仅内部密钥；未配置开通凭证时直接返回零计数。
  app.post("/internal/llx-pay/provision-scan", async (req) => {
    assertInternal(req, config);
    const body = z
      .object({ limit: z.number().int().min(1).max(500).default(100) })
      .parse(req.body ?? {});
    return provisionScanLlxPay(prisma, config, { limit: body.limit });
  });

  app.get("/v1/admin/jobs", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    // 租户管理员只见本店死信/告警；tenantId 为 NULL 的平台行只归
    // llx_platform，不再以 OR tenantId:null 暴露给任一店铺管理员。
    const [outbox, deadLetters, alerts, refundClawbacks, notifications] =
      await withTenantTransaction(prisma, tenant.id, async (tx) => [
        await tx.outboxEvent.findMany({
          where: { tenantId: tenant.id },
          orderBy: { createdAt: "desc" },
          take: 100,
        }),
        await tx.jobDeadLetter.findMany({
          where: { tenantId: tenant.id },
          orderBy: { createdAt: "desc" },
          take: 100,
        }),
        await tx.jobAlert.findMany({
          where: { tenantId: tenant.id },
          orderBy: { createdAt: "desc" },
          take: 100,
        }),
        await tx.refundClawback.findMany({
          where: { tenantId: tenant.id },
          orderBy: { createdAt: "desc" },
          take: 100,
        }),
        await tx.notification.findMany({
          where: { tenantId: tenant.id },
          orderBy: { createdAt: "desc" },
          take: 100,
        }),
      ]);
    return { outbox, deadLetters, alerts, notifications, refundClawbacks };
  });

  // 存量死信重投：仅 OPEN 可重投；关联 Outbox 事件重置为 PENDING
  // 且 attempts 清零，Worker 下一轮 claim 后重新发布（处理已补齐
  // 的事件类型如 payment.qr_proof_submitted 不再再次死信）。
  // 无关联 Outbox 的死信（系统任务镜像）没有可重投的事件载体，
  // 拒绝假装重投，管理员应核查后用 resolve 标记处理。
  app.post("/v1/admin/jobs/dead-letters/:deadLetterId/retry", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ deadLetterId: z.string().min(1).max(128) }).parse(req.params);
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const deadLetter = await tx.jobDeadLetter.findFirst({
        where: { id: params.deadLetterId, tenantId: tenant.id },
      });
      if (!deadLetter) throw notFound("死信记录不存在");
      if (deadLetter.status !== "OPEN") {
        throw conflict(`死信已是 ${deadLetter.status} 状态，不能重复重投`);
      }
      if (!deadLetter.outboxEventId) {
        throw badRequest("该死信没有关联的 Outbox 事件，无法重新投递；请核查后标记处理");
      }
      const event = await tx.outboxEvent.findFirst({
        where: { id: deadLetter.outboxEventId, tenantId: tenant.id },
      });
      if (!event) throw notFound("死信关联的 Outbox 事件不存在");
      await tx.outboxEvent.update({
        where: { id: event.id },
        data: {
          status: "PENDING",
          attempts: 0,
          availableAt: new Date(),
          claimedAt: null,
          lockedBy: null,
          lastError: null,
        },
      });
      return tx.jobDeadLetter.update({
        where: { id: deadLetter.id },
        data: { status: "RETRIED", resolvedAt: new Date() },
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "job_dead_letter.retried", "JobDeadLetter", result.id, {
      jobName: result.jobName,
      outboxEventId: result.outboxEventId,
    });
    return result;
  });

  // 存量死信标记处理：确认无需再投递（已人工处理/事件已无意义）
  // 时关闭死信；关联 Outbox 若仍停在 DEAD_LETTER 一并置 PROCESSED
  // 终态，避免后台长期挂着待处理事件。已重投/已处理的不可重复标记。
  app.post("/v1/admin/jobs/dead-letters/:deadLetterId/resolve", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ deadLetterId: z.string().min(1).max(128) }).parse(req.params);
    const body = z
      .object({ note: z.string().trim().max(500).optional() })
      .parse(req.body ?? {});
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const deadLetter = await tx.jobDeadLetter.findFirst({
        where: { id: params.deadLetterId, tenantId: tenant.id },
      });
      if (!deadLetter) throw notFound("死信记录不存在");
      if (deadLetter.status !== "OPEN") {
        throw conflict(`死信已是 ${deadLetter.status} 状态，不能重复标记处理`);
      }
      if (deadLetter.outboxEventId) {
        const event = await tx.outboxEvent.findFirst({
          where: { id: deadLetter.outboxEventId, tenantId: tenant.id },
        });
        if (event && event.status === "DEAD_LETTER") {
          await tx.outboxEvent.update({
            where: { id: event.id },
            data: {
              status: "PROCESSED",
              processedAt: new Date(),
              claimedAt: null,
              lockedBy: null,
              lastError: body.note ? `管理员标记处理：${body.note}` : "管理员标记处理",
            },
          });
        }
      }
      return tx.jobDeadLetter.update({
        where: { id: deadLetter.id },
        data: { status: "RESOLVED", resolvedAt: new Date() },
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "job_dead_letter.resolved", "JobDeadLetter", result.id, {
      jobName: result.jobName,
      outboxEventId: result.outboxEventId,
      note: body.note ?? null,
    });
    return result;
  });

  // 通知中心「全部已读」：本店未读任务告警（OPEN）批量确认
  // （ACKNOWLEDGED）。死信与失败通知是待处理事项，不因已读被
  // 隐藏，剩余数量如实返回，前端据此提示去系统任务处理。
  app.post("/v1/admin/jobs/notifications/read-all", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const acknowledged = await tx.jobAlert.updateMany({
        where: { tenantId: tenant.id, status: "OPEN" },
        data: { status: "ACKNOWLEDGED", acknowledgedAt: new Date() },
      });
      const [openDeadLetters, failedNotifications] = await Promise.all([
        tx.jobDeadLetter.count({ where: { tenantId: tenant.id, status: "OPEN" } }),
        tx.notification.count({ where: { tenantId: tenant.id, status: "FAILED" } }),
      ]);
      return {
        alertsAcknowledged: acknowledged.count,
        remaining: { openDeadLetters, failedNotifications },
      };
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "job_notifications.read_all", "JobAlert", tenant.id, {
      alertsAcknowledged: result.alertsAcknowledged,
    });
    return result;
  });

  // 通知中心「清空」：本店未解决告警（OPEN/ACKNOWLEDGED）批量
  // 标记解决（RESOLVED），记录保留可查、不物理删除。死信与
  // 失败通知不在清空范围，避免把待处理事项误清掉。
  app.post("/v1/admin/jobs/notifications/clear", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const resolved = await tx.jobAlert.updateMany({
        where: { tenantId: tenant.id, status: { in: ["OPEN", "ACKNOWLEDGED"] } },
        data: { status: "RESOLVED", resolvedAt: new Date() },
      });
      const [openDeadLetters, failedNotifications] = await Promise.all([
        tx.jobDeadLetter.count({ where: { tenantId: tenant.id, status: "OPEN" } }),
        tx.notification.count({ where: { tenantId: tenant.id, status: "FAILED" } }),
      ]);
      return {
        alertsResolved: resolved.count,
        remaining: { openDeadLetters, failedNotifications },
      };
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "job_notifications.cleared", "JobAlert", tenant.id, {
      alertsResolved: result.alertsResolved,
    });
    return result;
  });


  // 系统任务「删除全部记录」：管理员弹窗确认后物理删除本店
  // Outbox、死信、告警与通知记录（租户隔离，审计留痕）。
  // 退款回收是财务记录，不在此删除。待处理 Outbox 一并删除，
  // 未发送的通知将不再发送，前端弹窗已明确提示。
  app.post("/v1/admin/jobs/delete-all", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    z.object({ confirm: z.literal(true) }).parse(req.body ?? {});
    const deleted = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const deadLetters = await tx.jobDeadLetter.deleteMany({ where: { tenantId: tenant.id } });
      const alerts = await tx.jobAlert.deleteMany({ where: { tenantId: tenant.id } });
      const notifications = await tx.notification.deleteMany({ where: { tenantId: tenant.id } });
      const outbox = await tx.outboxEvent.deleteMany({ where: { tenantId: tenant.id } });
      return {
        outbox: outbox.count,
        deadLetters: deadLetters.count,
        alerts: alerts.count,
        notifications: notifications.count,
      };
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "job_records.deleted_all", "JobAlert", tenant.id, deleted);
    return { deleted, total: deleted.outbox + deleted.deadLetters + deleted.alerts + deleted.notifications };
  });

  app.patch("/v1/admin/jobs/alerts/:alertId", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ alertId: z.string().min(1).max(128) }).parse(req.params);
    const body = z.object({ status: z.enum(["ACKNOWLEDGED", "RESOLVED"]) }).parse(req.body);
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const alert = await tx.jobAlert.findFirst({
        where: { id: params.alertId, tenantId: tenant.id },
      });
      if (!alert) throw notFound("任务告警不存在");
      return tx.jobAlert.update({
        where: { id: alert.id },
        data: {
          status: body.status,
          acknowledgedAt: body.status === "ACKNOWLEDGED" ? new Date() : alert.acknowledgedAt,
          resolvedAt: body.status === "RESOLVED" ? new Date() : alert.resolvedAt,
        },
      });
    });
  });
}
