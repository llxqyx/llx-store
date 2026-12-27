import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createPrismaClient } from "./db.js";
import {
  assertDatabaseRoleGate,
  DatabaseRoleMonitor,
  validateRuntimeDatabaseUrl,
  type DatabaseRoleSnapshot,
} from "./db-role-gate.js";
import { createJobAlert } from "./outbox-service.js";
import { createRedisClient } from "./redis.js";

const config = loadConfig();
if (config.secretsDerivedFromLegacy) {
  // 仅非生产会出现（生产缺拆分密钥直接拒绝启动）。
  console.warn(
    "拆分密钥未完整配置，已由遗留 APP_SECRET 派生（仅限本地/测试）；正式环境请配置 WORKER_INTERNAL_SECRET/DATA_ENCRYPTION_KEY/STORAGE_SIGNING_KEY/AUTH_HASH_KEY",
  );
}
const prisma = createPrismaClient(config.databaseUrl);
const platformPrisma = config.platformDatabaseUrl
  ? createPrismaClient(config.platformDatabaseUrl)
  : prisma;
const redis = config.redisUrl ? createRedisClient(config.redisUrl) : undefined;

// 生产启动门禁：监听前实查两个运行时连接的真实角色与权限（见
// db-role-gate.ts）。连接串配错、迁移后未重跑 db-init 收敛、角色被
// 放大时失败关闭退出，不以过宽权限对外服务。非生产跳过：本地开发
// 常用属主账号连接，门禁口径只针对生产双运行时账号。
if (config.nodeEnv === "production") {
  try {
    // 连接串静态校验先于实查：用户名必须逐字为运行时角色且 options
    // 不得夹带 role/session_authorization，防超级用户连接串伪装。
    const urlViolations = [
      ...validateRuntimeDatabaseUrl(config.databaseUrl, "llx_app", "APP_DATABASE_URL"),
      ...validateRuntimeDatabaseUrl(
        config.platformDatabaseUrl ?? "",
        "llx_platform",
        "PLATFORM_DATABASE_URL",
      ),
    ];
    if (urlViolations.length > 0) {
      throw new Error(
        `数据库角色启动门禁未通过（连接串静态校验）：\n- ${urlViolations.join("\n- ")}`,
      );
    }
    const appRole = await assertDatabaseRoleGate(prisma, "llx_app", "APP_DATABASE_URL");
    const platformRole = await assertDatabaseRoleGate(
      platformPrisma,
      "llx_platform",
      "PLATFORM_DATABASE_URL",
    );
    console.info(
      `数据库角色启动门禁通过：${appRole.currentUser} / ${platformRole.currentUser}` +
        `，库 ${appRole.databaseName}，PostgreSQL ${appRole.serverVersion}`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect().catch(() => undefined);
    if (platformPrisma !== prisma) {
      await platformPrisma.$disconnect().catch(() => undefined);
    }
    process.exit(1);
  }
}

const app = await buildApp({ config, prisma, platformPrisma, redis });

let roleMonitor: DatabaseRoleMonitor | null = null;

async function shutdown(signal: string, exitCode = 0): Promise<void> {
  app.log.info({ signal }, "shutting down api");
  roleMonitor?.stop();
  await app.close();
  await prisma.$disconnect();
  if (platformPrisma !== prisma) await platformPrisma.$disconnect();
  if (redis) {
    redis.disconnect();
  }
  process.exit(exitCode);
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

await app.listen({ host: config.host, port: config.port });

// 运行时权限周期监控（仅生产）：启动门禁只证明启动时刻合规，运行期
// GRANT/ALTER ROLE/成员授予/PUBLIC 授权/RLS 关闭等权限漂移靠周期
// 复查发现。告警三路：结构化日志、JobAlert 落库（含 ALERT_WEBHOOK
// 转发）。DB_ROLE_MONITOR_ON_VIOLATION=exit 时确认违规后失败关闭
// 退出（检查失败不退出，避免数据库抖动引发全站重启）；默认 alert
// 仅告警，处置依赖值班响应——检测延迟上界见监控类注释。
if (config.nodeEnv === "production") {
  const intervalMs = config.dbRoleMonitorIntervalMs ?? 60_000;
  roleMonitor = new DatabaseRoleMonitor({
    targets: [
      {
        label: "APP_DATABASE_URL",
        expectedRole: "llx_app",
        query: (sql) =>
          prisma.$queryRawUnsafe<Array<{ snapshot: DatabaseRoleSnapshot }>>(sql),
      },
      {
        label: "PLATFORM_DATABASE_URL",
        expectedRole: "llx_platform",
        // RLS 指纹是全库口径，只在一个目标判定，避免重复告警。
        checkRlsFingerprint: false,
        query: (sql) =>
          platformPrisma.$queryRawUnsafe<Array<{ snapshot: DatabaseRoleSnapshot }>>(sql),
      },
    ],
    expectedRlsPolicyFingerprint: config.dbRoleMonitorRlsFingerprint,
    intervalMs,
    // 门禁刚通过，首轮在一个间隔后（加多实例抖动）再查。
    initialDelayMs: intervalMs + Math.floor(Math.random() * 10_000),
    onAlert: async (alert) => {
      console.error(JSON.stringify({ level: "error", ...alert }));
      await createJobAlert(platformPrisma, config, {
        severity: alert.severity,
        source: "db-role-monitor",
        title:
          alert.event === "db_role_monitor.violation"
            ? `运行时数据库权限违规：${alert.expectedRole}`
            : alert.event === "db_role_monitor.check_failed"
              ? `运行时数据库权限监控检查失败：${alert.expectedRole}`
              : `运行时数据库权限监控恢复：${alert.expectedRole}`,
        message:
          alert.violations.join("；") || alert.error || "权限复查恢复正常",
        detail: {
          label: alert.label,
          event: alert.event,
          consecutiveFailures: alert.consecutiveFailures,
          intervalMs: alert.intervalMs,
          worstCaseDetectionMs: alert.worstCaseDetectionMs,
        },
      });
    },
    onViolation: (result) => {
      if (config.dbRoleMonitorOnViolation === "exit") {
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
  console.info(
    `运行时数据库权限监控已启动：间隔 ${intervalMs}ms，最坏检测延迟 ` +
      `${roleMonitor.worstCaseDetectionMs}ms，违规处置 ${config.dbRoleMonitorOnViolation ?? "alert"}`,
  );
}
