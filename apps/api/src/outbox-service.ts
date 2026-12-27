import type { PrismaClient } from "@prisma/client";
import type { ApiConfig } from "./config.js";
import { withTenantTransaction } from "./db.js";
import { defaultOutboundHttp } from "./outbound-http.js";
import { alertWebhookHeaders } from "./webhook-delivery.js";

export const OUTBOX_MAX_ATTEMPTS = 5;

// JobDeadLetter / JobAlert 写入统一走 llx_platform 独立 client：内部任务
// 可能产生 tenantId 为 NULL 的平台行，租户角色（llx_app）策略只放行本店行，
// 平台行对租户管理员不可见、不可处理。调用点须已通过内部密钥校验。

export async function createJobAlert(
  platformPrisma: PrismaClient,
  config: ApiConfig,
  input: {
    tenantId?: string | null;
    severity?: "INFO" | "WARNING" | "ERROR" | "CRITICAL";
    source: string;
    title: string;
    message: string;
    detail?: Record<string, unknown>;
  },
) {
  const alert = await platformPrisma.jobAlert.create({
    data: {
      tenantId: input.tenantId ?? null,
      severity: input.severity ?? "ERROR",
      source: input.source,
      title: input.title,
      message: input.message,
      detail: input.detail as never,
    },
  });
  if (config.alertWebhookUrl) {
    try {
      const body = JSON.stringify({
        service: "llx-store",
        alertId: alert.id,
        severity: alert.severity,
        source: alert.source,
        title: alert.title,
        message: alert.message,
        tenantId: alert.tenantId,
        createdAt: alert.createdAt.toISOString(),
      });
      // 告警地址由运维在环境变量中配置（可信输入），允许内网接收端；
      // 但仍约束超时/响应体积/不跟随重定向，并以 ALERT_WEBHOOK_SECRET
      // 做 HMAC 签名（配置时），接收方应验签。生产要求 https。
      const client = config.outboundHttp ?? defaultOutboundHttp;
      await client.request(
        {
          method: "POST",
          url: config.alertWebhookUrl,
          headers: {
            "content-type": "application/json",
            "x-llx-event": "job.alert",
            ...alertWebhookHeaders(config, body),
          },
          body,
          timeoutMs: 5000,
          maxResponseBytes: 64 * 1024,
        },
        {
          allowPrivate: true,
          allowHttp: config.nodeEnv !== "production",
        },
      );
    } catch (error) {
      // 告警已落库，Webhook 投递失败不阻断主流程，但留结构化日志。
      console.error(
        JSON.stringify({
          level: "error",
          event: "alert.webhook_failed",
          alertId: alert.id,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
  return alert;
}

export async function claimOutboxEvents(
  prisma: PrismaClient,
  workerId: string,
  limit = 50,
) {
  const tenants = await prisma.tenant.findMany({ where: { status: "ACTIVE" }, select: { id: true } });
  const claimed = [];
  for (const tenant of tenants) {
    if (claimed.length >= limit) break;
    const events = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const staleBefore = new Date(Date.now() - 5 * 60 * 1000);
      const candidates = await tx.outboxEvent.findMany({
        where: {
          tenantId: tenant.id,
          OR: [
            { status: { in: ["PENDING", "FAILED"] }, availableAt: { lte: new Date() } },
            { status: "PROCESSING", claimedAt: { lte: staleBefore } },
          ],
          attempts: { lt: OUTBOX_MAX_ATTEMPTS },
        },
        orderBy: { createdAt: "asc" },
        take: limit - claimed.length,
      });
      const rows = [];
      for (const event of candidates) {
        rows.push(
          await tx.outboxEvent.update({
            where: { id: event.id },
            data: {
              status: "PROCESSING",
              attempts: event.attempts + 1,
              claimedAt: new Date(),
              lockedBy: workerId,
            },
          }),
        );
      }
      return rows;
    });
    claimed.push(...events);
  }
  return claimed;
}

export async function completeOutboxEvent(
  prisma: PrismaClient,
  tenantId: string,
  eventId: string,
) {
  return withTenantTransaction(prisma, tenantId, (tx) =>
    tx.outboxEvent.update({
      where: { id: eventId },
      data: {
        status: "PROCESSED",
        processedAt: new Date(),
        claimedAt: null,
        lockedBy: null,
        lastError: null,
      },
    }),
  );
}

export async function failOutboxEvent(
  prisma: PrismaClient,
  platformPrisma: PrismaClient,
  config: ApiConfig,
  input: {
    tenantId: string;
    eventId: string;
    error: string;
    queueName?: string;
    jobId?: string;
  },
) {
  const event = await withTenantTransaction(prisma, input.tenantId, (tx) =>
    tx.outboxEvent.findFirst({ where: { id: input.eventId, tenantId: input.tenantId } }),
  );
  if (!event) throw new Error("Outbox event not found");
  const deadLetter = event.attempts >= OUTBOX_MAX_ATTEMPTS;
  const updated = await withTenantTransaction(prisma, input.tenantId, (tx) =>
    tx.outboxEvent.update({
      where: { id: event.id },
      data: {
        status: deadLetter ? "DEAD_LETTER" : "FAILED",
        availableAt: new Date(Date.now() + Math.min(event.attempts * 60, 900) * 1000),
        claimedAt: null,
        lockedBy: null,
        lastError: input.error.slice(0, 2000),
      },
    }),
  );
  if (deadLetter) {
    const existing = await platformPrisma.jobDeadLetter.findFirst({
      where: { outboxEventId: event.id, status: "OPEN" },
    });
    if (!existing) {
      await platformPrisma.jobDeadLetter.create({
        data: {
          tenantId: input.tenantId,
          queueName: input.queueName ?? "llx-events",
          jobName: event.eventType,
          jobId: input.jobId,
          outboxEventId: event.id,
          payload: event.payload as never,
          error: input.error.slice(0, 2000),
          attempts: event.attempts,
        },
      });
    }
    await createJobAlert(platformPrisma, config, {
      tenantId: input.tenantId,
      severity: "CRITICAL",
      source: "outbox",
      title: "Outbox 事件进入死信队列",
      message: `${event.eventType} 处理失败 ${event.attempts} 次：${input.error}`,
      detail: { outboxEventId: event.id, aggregateType: event.aggregateType, aggregateId: event.aggregateId },
    });
  }
  return updated;
}

export async function recordJobFailure(
  platformPrisma: PrismaClient,
  config: ApiConfig,
  input: {
    tenantId?: string | null;
    queueName: string;
    jobName: string;
    jobId?: string;
    payload?: Record<string, unknown>;
    error: string;
    attempts?: number;
    deadLetter?: boolean;
  },
) {
  let deadLetter = null;
  if (input.deadLetter) {
    deadLetter = await platformPrisma.jobDeadLetter.create({
      data: {
        tenantId: input.tenantId ?? null,
        queueName: input.queueName,
        jobName: input.jobName,
        jobId: input.jobId,
        payload: input.payload as never,
        error: input.error.slice(0, 2000),
        attempts: input.attempts ?? 0,
      },
    });
  }
  const alert = await createJobAlert(platformPrisma, config, {
    tenantId: input.tenantId,
    severity: input.deadLetter ? "CRITICAL" : "ERROR",
    source: input.queueName,
    title: input.deadLetter ? "任务进入死信队列" : "后台任务失败",
    message: `${input.jobName}：${input.error}`,
    detail: { jobId: input.jobId, attempts: input.attempts, deadLetterId: deadLetter?.id },
  });
  return { deadLetter, alert };
}
