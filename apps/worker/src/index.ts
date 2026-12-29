// QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { z } from "zod";
import { DatabaseRoleMonitor } from "@llx/db-role-gate";
import {
  createWorkerRoleMonitorTargets,
  decideWorkerGate,
  runWorkerDatabaseRoleGate,
} from "./worker-db-gate.js";
import {
  AlertCooldown,
  RateLimitedLogger,
  eventJobOptions,
  isFinalAttempt,
  redisRetryDelayMs,
  shouldAlertDeadLetterBacklog,
  systemJobOptions,
} from "./reliability.js";
import { isKnownOutboxEventType } from "./outbox-events.js";

const configSchema = z.object({
  REDIS_URL: z.string().url(),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(5),
  API_INTERNAL_URL: z.string().url().default("http://localhost:4000"),
  // 内部 API 调用超时：无超时时 API 挂起会占满并发并触发 stalled
  // 重投（重复执行），超时后按任务重试/终局告警路径处理。
  API_INTERNAL_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
  // Worker 只持有内部鉴权密钥，不持有数据加密/存储签名/认证哈希
  // 密钥（拆分后 APP_SECRET 不再注入 Worker）。
  WORKER_INTERNAL_SECRET: z.string().min(32),
  MAINTENANCE_INTERVAL_MS: z.coerce.number().int().min(10000).max(86400000).default(300000),
  OUTBOX_INTERVAL_MS: z.coerce.number().int().min(1000).max(3600000).default(10000),
  // 退款对账调度周期：扫描 nextRetryAt 到期的非终态退款查网关收敛；
  // 退避/租约/上限在 API 侧，Worker 只负责按周期触发内部接口。
  REFUND_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(10000).max(3600000).default(60000),
  // 域名监控调度周期：触发 API 领取到期监控配置逐个真实探测
  // （DNS/SSL/网站/SEO），租约与告警去重在 API 侧。
  DOMAIN_MONITOR_INTERVAL_MS: z.coerce.number().int().min(10000).max(3600000).default(60000),
  // LLX Pay 对账调度周期：触发 API 扫描 PENDING 超时支付单查单
  // 收敛（入账幂等/超时关单在 API 侧，Worker 只按周期触发）。
  LLX_PAY_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(10000).max(3600000).default(60000),
  // LLX Pay 商户自动开通扫描周期：无完整配置的活跃租户自动开通，
  // 失败退避在 API 侧；未配置开通凭证时 API 直接返回零计数。
  LLX_PAY_PROVISION_INTERVAL_MS: z.coerce.number().int().min(10000).max(86400000).default(300000),
  WORKER_ID: z.string().trim().min(1).max(120).default("llx-worker-1"),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  // 凭据收敛：生产只持 llx_monitor 受限监控凭据（见 worker-db-gate.ts），
  // 注入 APP/PLATFORM 业务连接串在生产直接拒绝启动。非生产 legacy
  // 双连接串仅作本地兼容。
  MONITOR_DATABASE_URL: z.string().url().optional(),
  APP_DATABASE_URL: z.string().url().optional(),
  PLATFORM_DATABASE_URL: z.string().url().optional(),
  // 运行时权限周期监控：与 API 同口径。生产默认 60s，0 在生产拒绝；
  // 门禁被跳过（非生产未配连接串）时监控同样不启动。
  DB_ROLE_MONITOR_INTERVAL_MS: z.coerce.number().int().min(0).max(3600000).default(60000),
  DB_ROLE_MONITOR_ON_VIOLATION: z.enum(["alert", "exit"]).default("alert"),
  // RLS 策略指纹钉扎（32 位 MD5）：未配时监控以首轮为基线查漂移。
  DB_ROLE_MONITOR_RLS_FINGERPRINT: z
    .string()
    .trim()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
  // stalled 恢复：lockDuration 内未续锁判 stalled，stalledInterval
  // 为检测周期，最坏恢复约 lockDuration+stalledInterval（默认
  // 30s+15s=45s）。调小恢复更快，但长任务误判并发重复执行风险
  // 上升；maintenance/outbox 处理须保持幂等（at-least-once）。
  WORKER_LOCK_DURATION_MS: z.coerce.number().int().min(10000).max(300000).default(30000),
  WORKER_STALLED_INTERVAL_MS: z.coerce.number().int().min(5000).max(120000).default(15000),
  WORKER_MAX_STALLED_COUNT: z.coerce.number().int().min(1).max(10).default(1),
  // 同 key 错误日志最小间隔（防 Redis 中断日志风暴）。
  WORKER_LOG_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(0).max(3600000).default(60000),
  // 死信镜像队列 waiting 积压告警阈值与检查周期。
  WORKER_DLQ_ALERT_THRESHOLD: z.coerce.number().int().min(1).max(100000).default(100),
  WORKER_DLQ_CHECK_INTERVAL_MS: z.coerce.number().int().min(10000).max(3600000).default(60000),
});

function loadConfig(): z.infer<typeof configSchema> {
  const parsed = configSchema.safeParse(process.env);
  if (!parsed.success) {
    // 结构化配置错误（只报字段与原因，不回显任何配置值）。
    console.error(
      JSON.stringify({
        level: "error",
        event: "worker.config_invalid",
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      }),
    );
    process.exit(1);
  }
  return parsed.data;
}

const config = loadConfig();
const errorLog = new RateLimitedLogger({
  windowMs: config.WORKER_LOG_RATE_LIMIT_WINDOW_MS,
});
const alertCooldown = new AlertCooldown(15 * 60_000);

// Redis 连接与队列在数据库角色门禁通过后才创建（见 main），
// 角色违规时进程在消费/调度任何任务之前退出。
let connection: Redis;
let queue: Queue;
let eventQueue: Queue;
let deadLetterQueue: Queue;
let worker: Worker;
let eventWorker: Worker;
let dlqCheckTimer: ReturnType<typeof setInterval> | null = null;

async function apiPost(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch(`${config.API_INTERNAL_URL}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-llx-internal-secret": config.WORKER_INTERNAL_SECRET,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(config.API_INTERNAL_TIMEOUT_MS),
  });
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(
      `Internal API ${path} failed with ${response.status}: ${JSON.stringify(data).slice(0, 500)}`,
    );
  }
  return data;
}

interface OutboxEventJob {
  id: string;
  tenantId: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
  attempts: number;
}

async function publishOutbox(): Promise<{ claimed: number; enqueued: number }> {
  const result = await apiPost("/internal/outbox/claim", {
    workerId: config.WORKER_ID,
    limit: 50,
  });
  const items = Array.isArray(result.items) ? (result.items as OutboxEventJob[]) : [];
  let enqueued = 0;
  for (const event of items) {
    // attempts=1：Outbox 重试/死信由 API 侧 attempts/availableAt 控制。
    await eventQueue.add(
      event.eventType,
      event,
      eventJobOptions(`${event.id}-${event.attempts}`),
    );
    enqueued += 1;
  }
  return { claimed: items.length, enqueued };
}

async function recordFailure(input: Record<string, unknown>): Promise<void> {
  try {
    await apiPost("/internal/jobs/fail", input);
  } catch (error) {
    errorLog.log(
      "error",
      "alert.record_failed",
      { message: error instanceof Error ? error.message : String(error) },
      "alert.record_failed",
    );
  }
}

/** 带冷却的告警落库：周期性信号（stalled/积压/调度终局失败）去重。 */
async function recordFailureCooled(
  key: string,
  input: Record<string, unknown>,
): Promise<void> {
  if (!alertCooldown.shouldSend(key)) return;
  await recordFailure(input);
}

async function mirrorDeadLetter(
  jobId: string,
  name: string,
  data: Record<string, unknown>,
): Promise<void> {
  try {
    await deadLetterQueue.add(name, data, {
      jobId,
      removeOnComplete: false,
      removeOnFail: false,
    });
  } catch (error) {
    // 死信镜像失败不掩盖原始任务错误；权威死信在数据库 JobDeadLetter。
    errorLog.log(
      "error",
      "dead_letter.mirror_failed",
      { jobId, message: error instanceof Error ? error.message : String(error) },
      "dead_letter.mirror_failed",
    );
  }
}

async function runMaintenance(): Promise<unknown> {
  return apiPost("/internal/maintenance/run", {});
}

async function runDomainMonitor(): Promise<unknown> {
  return apiPost("/internal/domain-monitor/run-due", { limit: 50 });
}

function runRefundReconcile(): Promise<unknown> {
  return apiPost("/internal/refunds/reconcile", { limitPerTenant: 50 });
}

function runLlxPayReconcile(): Promise<unknown> {
  return apiPost("/internal/llx-pay/reconcile", { limitPerTenant: 50 });
}

function runLlxPayProvisionScan(): Promise<unknown> {
  return apiPost("/internal/llx-pay/provision-scan", { limit: 100 });
}

function attachQueueErrorLogging(
  name: string,
  emitter: { on(event: "error", listener: (error: Error) => void): unknown },
): void {
  emitter.on("error", (error: Error) => {
    errorLog.log(
      "error",
      "queue.error",
      { queue: name, message: error.message },
      `queue.error:${name}:${error.message.slice(0, 80)}`,
    );
  });
}

function startWorkers(): void {
  connection = new Redis(config.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    //  capped 指数退避重连，永不放弃；错误日志经下方 handler 限流，
    // 不再逐连接打印原始堆栈。
    retryStrategy: (times) => redisRetryDelayMs(times),
  });
  connection.on("error", (error: Error) => {
    errorLog.log(
      "error",
      "redis.error",
      { message: error.message },
      `redis.error:${error.message.slice(0, 80)}`,
    );
    void recordFailureCooled("redis.error", {
      queueName: "redis",
      jobName: "redis.connection_error",
      payload: { workerId: config.WORKER_ID },
      error: error.message.slice(0, 2000),
      attempts: 0,
      deadLetter: false,
    });
  });
  connection.on("reconnecting", (delayMs: number) => {
    errorLog.log("warn", "redis.reconnecting", { delayMs }, "redis.reconnecting");
  });
  connection.on("ready", () => {
    console.log(JSON.stringify({ level: "info", event: "redis.ready" }));
  });

  queue = new Queue("llx-system", { connection });
  eventQueue = new Queue("llx-events", { connection });
  deadLetterQueue = new Queue("llx-dead-letter", { connection });
  attachQueueErrorLogging("llx-system", queue);
  attachQueueErrorLogging("llx-events", eventQueue);
  attachQueueErrorLogging("llx-dead-letter", deadLetterQueue);

  const workerOptions = {
    connection,
    concurrency: config.WORKER_CONCURRENCY,
    lockDuration: config.WORKER_LOCK_DURATION_MS,
    stalledInterval: config.WORKER_STALLED_INTERVAL_MS,
    maxStalledCount: config.WORKER_MAX_STALLED_COUNT,
  };

  worker = new Worker(
    "llx-system",
    async (job) => {
      if (job.name === "health.ping") return { ok: true, at: new Date().toISOString() };
      if (job.name === "maintenance.run") return runMaintenance();
      if (job.name === "outbox.publish") return publishOutbox();
      if (job.name === "refund.reconcile") return runRefundReconcile();
      if (job.name === "domain-monitor.run-due") return runDomainMonitor();
      if (job.name === "llx-pay.reconcile") return runLlxPayReconcile();
      if (job.name === "llx-pay.provision-scan") return runLlxPayProvisionScan();
      throw new Error(`Unknown system job: ${job.name}`);
    },
    workerOptions,
  );

  eventWorker = new Worker(
    "llx-events",
    async (job) => {
      const event = job.data as OutboxEventJob;
      try {
        if (event.eventType === "test.fail") {
          throw new Error("测试死信事件处理失败");
        }
        if (!isKnownOutboxEventType(event.eventType)) {
          throw new Error(`未知 Outbox 事件类型：${event.eventType}`);
        }
        await apiPost(`/internal/outbox/${event.id}/process`, { tenantId: event.tenantId });
        return { ok: true, eventId: event.id, eventType: event.eventType };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const failed = await apiPost(`/internal/outbox/${event.id}/fail`, {
          tenantId: event.tenantId,
          error: message,
          queueName: "llx-events",
          jobId: String(job.id ?? event.id),
        }).catch(() => null);
        if (failed?.status === "DEAD_LETTER") {
          await mirrorDeadLetter(`dlq-${event.id}`, event.eventType, {
            ...event,
            error: message,
          });
        } else if (failed === null && event.attempts >= 5) {
          // fail 回调本身失败（API 中断）且已达 API 侧死信尝试上限：
          // 先镜像死信留痕（jobId 与正式死信相同，后续正式死信去重）；
          // 未达上限时等 API 恢复后按 availableAt 重试，不提前镜像，
          // 避免事件最终成功却留误导性死信镜像。
          await mirrorDeadLetter(`dlq-${event.id}`, event.eventType, {
            ...event,
            error: message,
            failCallbackFailed: true,
          });
          errorLog.log(
            "error",
            "outbox.fail_callback_failed_dead_letter_mirrored",
            { eventId: event.id, eventType: event.eventType, attempts: event.attempts },
            `outbox.fail_callback_failed:${event.eventType}`,
          );
        }
        throw error;
      }
    },
    workerOptions,
  );

  attachQueueErrorLogging("llx-system-worker", worker);
  attachQueueErrorLogging("llx-events-worker", eventWorker);

  eventWorker.on("completed", (job, result) => {
    console.log(JSON.stringify({ level: "info", event: "outbox.completed", jobId: job.id, name: job.name, result }));
  });
  eventWorker.on("failed", (job, error) => {
    // 事件任务 attempts=1，failed 即终局；终局处置（重试/死信/告警）
    // 已由 API fail 回调完成，这里只记限流日志，不重复落 JobAlert。
    errorLog.log(
      "error",
      "outbox.failed",
      { jobId: job?.id, name: job?.name, message: error.message },
      `outbox.failed:${job?.name ?? "unknown"}`,
    );
  });
  eventWorker.on("stalled", (jobId) => {
    onStalled("llx-events", jobId);
  });

  worker.on("completed", (job, result) => {
    console.log(JSON.stringify({ level: "info", event: "job.completed", jobId: job.id, name: job.name, result }));
  });
  worker.on("failed", (job, error) => {
    const attempts = job?.opts.attempts;
    if (job && !isFinalAttempt(job.attemptsMade, attempts)) {
      // 重试中：只记限流日志，不落 JobAlert/死信，避免告警按尝试放大。
      errorLog.log(
        "warn",
        "job.retry_scheduled",
        {
          jobId: job.id,
          name: job.name,
          attemptsMade: job.attemptsMade,
          attempts: attempts ?? 1,
          message: error.message,
        },
        `job.retry_scheduled:${job.name}`,
      );
      return;
    }
    errorLog.log(
      "error",
      "job.failed",
      { jobId: job?.id, name: job?.name, attemptsMade: job?.attemptsMade, message: error.message },
      `job.failed:${job?.name ?? "unknown"}`,
    );
    // 终局失败：落数据库死信 + CRITICAL 告警（冷却去重，调度任务
    // 每周期终局失败不刷屏），并镜像到死信队列（按任务名去重，
    // 权威处理面是后台 JobDeadLetter）。
    void recordFailureCooled(`job.final_failed:${job?.name ?? "unknown"}`, {
      queueName: "llx-system",
      jobName: job?.name ?? "unknown",
      jobId: job?.id ? String(job.id) : undefined,
      payload: (job?.data ?? {}) as Record<string, unknown>,
      error: error.message,
      attempts: job?.attemptsMade ?? 0,
      deadLetter: true,
    });
    void mirrorDeadLetter(
      `dlq-system-${job?.name ?? "unknown"}`,
      job?.name ?? "unknown",
      {
        queueName: "llx-system",
        jobName: job?.name ?? "unknown",
        jobId: job?.id ? String(job.id) : undefined,
        payload: (job?.data ?? {}) as Record<string, unknown>,
        error: error.message,
        attempts: job?.attemptsMade ?? 0,
      },
    );
  });
  worker.on("stalled", (jobId) => {
    onStalled("llx-system", jobId);
  });
}

function onStalled(queueName: string, jobId: string): void {
  // stalled 表示原执行者失联（进程被杀/长 GC/Redis 中断），任务将
  // 被重投（at-least-once，业务须幂等）。限流日志 + 冷却告警。
  errorLog.log(
    "warn",
    "job.stalled",
    { queue: queueName, jobId, workerId: config.WORKER_ID },
    `job.stalled:${queueName}`,
  );
  void recordFailureCooled(`job.stalled:${queueName}`, {
    queueName,
    jobName: "job.stalled",
    jobId,
    payload: { workerId: config.WORKER_ID },
    error: `任务 stalled 被重投（queue=${queueName} jobId=${jobId}），请确认处理幂等与原执行者状态`,
    attempts: 0,
    deadLetter: false,
  });
}

async function scheduleMaintenance(): Promise<void> {
  // BullMQ 6 起周期任务改用 Job Scheduler（JobsOptions 已移除 repeat）。
  // 系统任务带 attempts+指数退避：单次 API 抖动不再等满一个调度周期。
  await queue.upsertJobScheduler(
    "maintenance-repeat",
    { every: config.MAINTENANCE_INTERVAL_MS },
    { name: "maintenance.run", data: {}, opts: systemJobOptions() },
  );
  await queue.upsertJobScheduler(
    "outbox-publish-repeat",
    { every: config.OUTBOX_INTERVAL_MS },
    { name: "outbox.publish", data: {}, opts: systemJobOptions() },
  );
  console.log(JSON.stringify({ level: "info", event: "maintenance.scheduled", intervalMs: config.MAINTENANCE_INTERVAL_MS }));
  await queue.upsertJobScheduler(
    "refund-reconcile-repeat",
    { every: config.REFUND_RECONCILE_INTERVAL_MS },
    { name: "refund.reconcile", data: {}, opts: systemJobOptions() },
  );
  console.log(JSON.stringify({ level: "info", event: "outbox.scheduled", intervalMs: config.OUTBOX_INTERVAL_MS }));
  console.log(JSON.stringify({ level: "info", event: "refund_reconcile.scheduled", intervalMs: config.REFUND_RECONCILE_INTERVAL_MS }));
  await queue.upsertJobScheduler(
    "domain-monitor-repeat",
    { every: config.DOMAIN_MONITOR_INTERVAL_MS },
    { name: "domain-monitor.run-due", data: {}, opts: systemJobOptions() },
  );
  console.log(JSON.stringify({ level: "info", event: "domain_monitor.scheduled", intervalMs: config.DOMAIN_MONITOR_INTERVAL_MS }));
  await queue.upsertJobScheduler(
    "llx-pay-reconcile-repeat",
    { every: config.LLX_PAY_RECONCILE_INTERVAL_MS },
    { name: "llx-pay.reconcile", data: {}, opts: systemJobOptions() },
  );
  console.log(JSON.stringify({ level: "info", event: "llx_pay_reconcile.scheduled", intervalMs: config.LLX_PAY_RECONCILE_INTERVAL_MS }));
  await queue.upsertJobScheduler(
    "llx-pay-provision-repeat",
    { every: config.LLX_PAY_PROVISION_INTERVAL_MS },
    { name: "llx-pay.provision-scan", data: {}, opts: systemJobOptions() },
  );
  console.log(JSON.stringify({ level: "info", event: "llx_pay_provision.scheduled", intervalMs: config.LLX_PAY_PROVISION_INTERVAL_MS }));
}

/** 死信镜像积压巡检：waiting 达阈值限流日志 + 冷却告警。 */
function startDeadLetterBacklogCheck(): void {
  const check = async (): Promise<void> => {
    try {
      const waiting = await deadLetterQueue.getWaitingCount();
      if (shouldAlertDeadLetterBacklog(waiting, config.WORKER_DLQ_ALERT_THRESHOLD)) {
        errorLog.log(
          "warn",
          "dead_letter.backlog",
          { waiting, threshold: config.WORKER_DLQ_ALERT_THRESHOLD },
          "dead_letter.backlog",
        );
        await recordFailureCooled("dead_letter.backlog", {
          queueName: "llx-dead-letter",
          jobName: "dead_letter.backlog",
          payload: { waiting, threshold: config.WORKER_DLQ_ALERT_THRESHOLD },
          error: `死信镜像队列积压 waiting=${waiting}（阈值 ${config.WORKER_DLQ_ALERT_THRESHOLD}），请在后台处理 JobDeadLetter 并治理镜像保留`,
          attempts: 0,
          deadLetter: false,
        });
      }
    } catch (error) {
      errorLog.log(
        "error",
        "dead_letter.backlog_check_failed",
        { message: error instanceof Error ? error.message : String(error) },
        "dead_letter.backlog_check_failed",
      );
    }
  };
  dlqCheckTimer = setInterval(() => void check(), config.WORKER_DLQ_CHECK_INTERVAL_MS);
  dlqCheckTimer.unref();
}

let roleMonitor: DatabaseRoleMonitor | null = null;

async function shutdown(signal: string, exitCode = 0): Promise<void> {
  roleMonitor?.stop();
  if (dlqCheckTimer) clearInterval(dlqCheckTimer);
  console.log(JSON.stringify({ level: "info", event: "worker.shutdown", signal }));
  // Redis 不可达时 close() 可能长期挂起（隔离实测 SIGTERM 无响应），
  // 设强制退出上限，保证编排器能回收进程；正常关闭远快于此。
  const forceExit = setTimeout(() => {
    console.error(JSON.stringify({ level: "error", event: "worker.shutdown_timeout" }));
    process.exit(exitCode === 0 ? 1 : exitCode);
  }, 10000);
  forceExit.unref();
  await worker.close();
  await eventWorker.close();
  await queue.close();
  await eventQueue.close();
  await deadLetterQueue.close();
  connection.disconnect();
  clearTimeout(forceExit);
  process.exit(exitCode);
}

async function main(): Promise<void> {
  // 启动门禁（失败关闭）：生产只持 llx_monitor 凭据实查三角色；
  // 违规/连接失败抛错，此时尚未创建 Redis 连接与队列。
  await runWorkerDatabaseRoleGate({
    nodeEnv: config.NODE_ENV,
    monitorDatabaseUrl: config.MONITOR_DATABASE_URL,
    appDatabaseUrl: config.APP_DATABASE_URL,
    platformDatabaseUrl: config.PLATFORM_DATABASE_URL,
    expectedRlsPolicyFingerprint: config.DB_ROLE_MONITOR_RLS_FINGERPRINT,
  });
  startWorkers();
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  await scheduleMaintenance();
  startDeadLetterBacklogCheck();
  startRoleMonitor();
  console.log(JSON.stringify({ level: "info", event: "worker.started", queue: "llx-system" }));
}

main().catch((error: unknown) => {
  console.error(
    JSON.stringify({
      level: "error",
      event: "worker.start_failed",
      message: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exit(1);
});

/**
 * 运行时权限周期监控：启动门禁通过后按间隔复查（monitor 形态查
 * llx_app/llx_platform/llx_monitor 三目标，含 RLS 策略指纹漂移）。
 * 告警：结构化日志 + 经内部 API 落 JobAlert；恢复仅记日志。
 * DB_ROLE_MONITOR_ON_VIOLATION=exit 时确认违规后失败关闭退出
 * （检查失败不退出）。门禁跳过（非生产未配连接串）时不启动。
 */
function startRoleMonitor(): void {
  const decision = decideWorkerGate({
    nodeEnv: config.NODE_ENV,
    monitorDatabaseUrl: config.MONITOR_DATABASE_URL,
    appDatabaseUrl: config.APP_DATABASE_URL,
    platformDatabaseUrl: config.PLATFORM_DATABASE_URL,
  });
  if (decision.action === "skip") return;
  const intervalMs = config.DB_ROLE_MONITOR_INTERVAL_MS;
  if (config.NODE_ENV === "production" && intervalMs === 0) {
    throw new Error(
      "DB_ROLE_MONITOR_INTERVAL_MS must not be 0 in production (runtime privilege monitoring must stay enabled)",
    );
  }
  if (intervalMs === 0) {
    console.log(
      JSON.stringify({ level: "warn", event: "worker.db_role_monitor_disabled" }),
    );
    return;
  }
  roleMonitor = new DatabaseRoleMonitor({
    targets: createWorkerRoleMonitorTargets(decision),
    intervalMs,
    // pg 连接 5s + 查询 10s 上限，监控超时须覆盖两者。
    timeoutMs: 15000,
    initialDelayMs: intervalMs + Math.floor(Math.random() * 10000),
    expectedRlsPolicyFingerprint: config.DB_ROLE_MONITOR_RLS_FINGERPRINT,
    onAlert: async (alert) => {
      console.error(JSON.stringify({ level: "error", ...alert }));
      if (alert.event !== "db_role_monitor.recovered") {
        await recordFailure({
          queueName: "db-role-monitor",
          jobName: alert.event,
          payload: {
            label: alert.label,
            expectedRole: alert.expectedRole,
            violations: alert.violations,
            consecutiveFailures: alert.consecutiveFailures,
            worstCaseDetectionMs: alert.worstCaseDetectionMs,
            rlsPolicyFingerprint: alert.rlsPolicyFingerprint,
          },
          error: alert.violations.join("；") || alert.error || alert.event,
          attempts: alert.consecutiveFailures,
          deadLetter: false,
        });
      }
    },
    onViolation: (result) => {
      if (config.DB_ROLE_MONITOR_ON_VIOLATION === "exit") {
        console.error(
          JSON.stringify({
            level: "error",
            event: "db_role_monitor.fail_closed_exit",
            label: result.label,
            violations: result.violations,
          }),
        );
        void shutdown("db_role_monitor_violation", 1);
      }
    },
  });
  roleMonitor.start();
  console.log(
    JSON.stringify({
      level: "info",
      event: "worker.db_role_monitor_started",
      mode: decision.mode,
      intervalMs,
      worstCaseDetectionMs: roleMonitor.worstCaseDetectionMs,
      onViolation: config.DB_ROLE_MONITOR_ON_VIOLATION,
      rlsFingerprintPinned: Boolean(config.DB_ROLE_MONITOR_RLS_FINGERPRINT),
    }),
  );
}
