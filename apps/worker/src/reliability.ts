/**
 * Worker 可靠性纯逻辑（无 Redis/网络依赖，可单测）：
 * - 结构化日志限流：Redis 中断时多条阻塞连接各自重连，原始错误
 *   曾在约 5 秒内产生 260 行堆栈（见 docs/Redis-Worker全链路报告.md
 *   §6-1）。同 key 错误在窗口内只打一条，抑制数在下一条附带上报，
 *   既防日志风暴又不丢「持续失败」的量级信号。
 * - 告警冷却：stalled/死信积压/系统任务终局失败等周期性信号经
 *   内部 API 落 JobAlert，须去重，否则每个调度周期一条告警。
 * - 重试判定：BullMQ failed 事件每次尝试都触发，JobAlert/死信
 *   只应在终局尝试时产生（重试中只记限流日志）。
 */

export type LogLevel = "info" | "warn" | "error";

export interface RateLimitedLoggerOptions {
  /** 同 key 日志最小间隔，默认 60s。 */
  windowMs?: number;
  /** key 表上限（防 jobId 类高基数 key 无界增长），默认 256。 */
  maxKeys?: number;
  now?: () => number;
  sink?: (line: string) => void;
}

interface KeyState {
  lastEmittedAtMs: number;
  suppressed: number;
}

export class RateLimitedLogger {
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private readonly sink: (line: string) => void;
  private readonly states = new Map<string, KeyState>();
  private totalSuppressed = 0;

  constructor(options: RateLimitedLoggerOptions = {}) {
    this.windowMs = options.windowMs ?? 60_000;
    this.maxKeys = options.maxKeys ?? 256;
    this.now = options.now ?? Date.now;
    this.sink =
      options.sink ??
      ((line) => {
        console.error(line);
      });
    if (this.windowMs < 0 || this.maxKeys < 1) {
      throw new Error("RateLimitedLogger windowMs/maxKeys 参数无效");
    }
  }

  /**
   * 尝试打一条限流日志。key 缺省取 event；调用方应把高基数标识
   * （jobId 等）留在 fields 里、key 只用事件+队列+任务名等低基数
   * 组合。返回是否实际输出。
   */
  log(
    level: LogLevel,
    event: string,
    fields: Record<string, unknown> = {},
    key: string = event,
  ): boolean {
    const nowMs = this.now();
    const state = this.states.get(key);
    if (state && nowMs - state.lastEmittedAtMs < this.windowMs) {
      state.suppressed += 1;
      this.totalSuppressed += 1;
      return false;
    }
    const suppressedSinceLast = state?.suppressed ?? 0;
    if (!state && this.states.size >= this.maxKeys) {
      // 淘汰最早写入的 key（Map 保插入序），上限内有界。
      const oldest = this.states.keys().next().value;
      if (oldest !== undefined) this.states.delete(oldest);
    }
    this.states.set(key, { lastEmittedAtMs: nowMs, suppressed: 0 });
    this.sink(
      JSON.stringify({
        level,
        event,
        ...fields,
        ...(suppressedSinceLast > 0 ? { suppressedSinceLast } : {}),
      }),
    );
    return true;
  }

  get suppressedTotal(): number {
    return this.totalSuppressed;
  }

  get trackedKeys(): number {
    return this.states.size;
  }
}

/** 告警冷却：同 key 在冷却期内只发送一次（JobAlert 去重）。 */
export class AlertCooldown {
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly lastSentAtMs = new Map<string, number>();

  constructor(cooldownMs = 15 * 60_000, now: () => number = Date.now) {
    if (cooldownMs < 0) throw new Error("AlertCooldown cooldownMs 参数无效");
    this.cooldownMs = cooldownMs;
    this.now = now;
  }

  /** 返回 true 表示应发送并记录本次发送时间。 */
  shouldSend(key: string): boolean {
    const nowMs = this.now();
    const last = this.lastSentAtMs.get(key);
    if (last !== undefined && nowMs - last < this.cooldownMs) return false;
    if (this.lastSentAtMs.size >= 512 && last === undefined) {
      const oldest = this.lastSentAtMs.keys().next().value;
      if (oldest !== undefined) this.lastSentAtMs.delete(oldest);
    }
    this.lastSentAtMs.set(key, nowMs);
    return true;
  }
}

/**
 * 是否终局尝试：attemptsMade 为已执行次数（含本次失败），
 * attempts 为任务配置的总尝试上限（缺省 1）。未达上限时 BullMQ
 * 还会按 backoff 重试，此时不应落 JobAlert/死信。
 */
export function isFinalAttempt(
  attemptsMade: number,
  attempts: number | undefined,
): boolean {
  const limit = attempts && attempts > 0 ? attempts : 1;
  return attemptsMade >= limit;
}

/** 系统调度任务（maintenance/outbox.publish）重试：3 次指数退避。 */
export const SYSTEM_JOB_ATTEMPTS = 3;
export function systemJobOptions(): {
  attempts: number;
  backoff: { type: "exponential"; delay: number };
  removeOnComplete: number;
  removeOnFail: number;
} {
  return {
    attempts: SYSTEM_JOB_ATTEMPTS,
    backoff: { type: "exponential", delay: 5_000 },
    removeOnComplete: 50,
    removeOnFail: 100,
  };
}

/**
 * Outbox 事件任务不做 BullMQ 层重试：重试节奏与终局死信由 API 的
 * availableAt/attempts 统一控制（见 outbox-service），队列层再重试
 * 会让 fail 回调重复递增 API 侧 attempts。显式 attempts=1 固化口径。
 */
export function eventJobOptions(jobId: string): {
  jobId: string;
  attempts: number;
  removeOnComplete: number;
  removeOnFail: number;
} {
  return { jobId, attempts: 1, removeOnComplete: 100, removeOnFail: 100 };
}

/** Redis 重连退避：500ms 起指数增长，上限 30s，永不放弃重连。 */
export function redisRetryDelayMs(times: number): number {
  const exponent = Math.min(Math.max(times, 1), 7);
  return Math.min(500 * 2 ** (exponent - 1), 30_000);
}

/** 死信队列 waiting 数是否达到告警阈值。 */
export function shouldAlertDeadLetterBacklog(
  waitingCount: number,
  threshold: number,
): boolean {
  return threshold > 0 && waitingCount >= threshold;
}
