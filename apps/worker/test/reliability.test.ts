import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AlertCooldown,
  RateLimitedLogger,
  eventJobOptions,
  isFinalAttempt,
  redisRetryDelayMs,
  shouldAlertDeadLetterBacklog,
  systemJobOptions,
} from "../src/reliability.js";

// Worker 可靠性纯逻辑测试（node:test + tsx，无 Redis 依赖）。
// 真实 Redis 行为由隔离实测验证，见 docs/P0P1-Worker监控安装报告.md。

describe("Worker 可靠性纯逻辑", () => {
  it("日志限流：窗口内抑制并计数，窗口后附带 suppressedSinceLast", () => {
    let now = 0;
    const lines: string[] = [];
    const logger = new RateLimitedLogger({
      windowMs: 60_000,
      now: () => now,
      sink: (line) => lines.push(line),
    });
    assert.equal(logger.log("error", "redis.error", { message: "x" }, "redis.error:x"), true);
    for (let i = 0; i < 259; i += 1) {
      assert.equal(logger.log("error", "redis.error", { message: "x" }, "redis.error:x"), false);
    }
    assert.equal(lines.length, 1);
    assert.equal(logger.suppressedTotal, 259);
    now = 60_000;
    assert.equal(logger.log("error", "redis.error", { message: "x" }, "redis.error:x"), true);
    assert.equal(JSON.parse(lines[1]).suppressedSinceLast, 259);
    assert.equal(logger.log("error", "queue.error", {}, "queue.error:y"), true);
  });

  it("日志限流 key 表有界", () => {
    const logger = new RateLimitedLogger({
      windowMs: 60_000,
      maxKeys: 3,
      now: () => 0,
      sink: () => undefined,
    });
    for (let i = 0; i < 10; i += 1) logger.log("error", "e", {}, `k${i}`);
    assert.ok(logger.trackedKeys <= 3);
  });

  it("告警冷却去重", () => {
    let now = 0;
    const cooldown = new AlertCooldown(900_000, () => now);
    assert.equal(cooldown.shouldSend("job.stalled:llx-system"), true);
    assert.equal(cooldown.shouldSend("job.stalled:llx-system"), false);
    assert.equal(cooldown.shouldSend("dead_letter.backlog"), true);
    now = 900_000;
    assert.equal(cooldown.shouldSend("job.stalled:llx-system"), true);
  });

  it("终局尝试判定与任务选项口径", () => {
    assert.equal(isFinalAttempt(1, 3), false);
    assert.equal(isFinalAttempt(2, 3), false);
    assert.equal(isFinalAttempt(3, 3), true);
    assert.equal(isFinalAttempt(1, undefined), true);
    assert.equal(isFinalAttempt(1, 1), true);
    assert.equal(systemJobOptions().attempts, 3);
    assert.equal(systemJobOptions().backoff.type, "exponential");
    assert.equal(eventJobOptions("evt-1").attempts, 1);
  });

  it("Redis 重连退避有上限，死信积压阈值判定", () => {
    assert.equal(redisRetryDelayMs(1), 500);
    assert.equal(redisRetryDelayMs(2), 1000);
    assert.equal(redisRetryDelayMs(100), 30_000);
    assert.equal(shouldAlertDeadLetterBacklog(99, 100), false);
    assert.equal(shouldAlertDeadLetterBacklog(100, 100), true);
  });
});
