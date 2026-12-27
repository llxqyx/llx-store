import { Client } from "pg";
import {
  assertDatabaseRoleGate,
  validateRuntimeDatabaseUrl,
  type CheckedRole,
  type DatabaseRoleSnapshot,
  type RoleGateQuery,
  type RoleMonitorTarget,
} from "@llx/db-role-gate";

/**
 * Worker 启动门禁（凭据收敛形态）：Worker 只持 llx_monitor 受限
 * 监控凭据（MONITOR_DATABASE_URL），以目录查询查 llx_app /
 * llx_platform / llx_monitor 自身三者的真实角色与权限，复用
 * @llx/db-role-gate 唯一判定（与 API 同口径）。llx_monitor 零业务
 * 表授权，Worker 环境泄露不再等于业务数据泄露。
 *
 * 收敛规则（失败关闭）：
 * - 生产：必须配 MONITOR_DATABASE_URL；若仍注入 APP_DATABASE_URL /
 *   PLATFORM_DATABASE_URL（旧双凭据）直接拒绝启动，强制从 Worker
 *   环境移除业务凭据，不留「配了不用」的静默暴露面。
 * - 非生产：配了 MONITOR_DATABASE_URL 走监控形态；只配旧双连接串
 *   走 legacy 形态并告警（本地开发兼容）；只配一个旧连接串拒绝；
 *   都不配跳过（本地开发无库）。
 * 业务路径仍只经内部 API，不直连数据库；此处 pg 单连接只读目录
 * 查询，查完即断，不保留连接池。违规/连接失败抛错，调用方非零退出，
 * 且发生在创建 Redis 连接与队列之前。
 */

export interface WorkerGateConfig {
  nodeEnv: string;
  monitorDatabaseUrl?: string;
  /** legacy（非生产兼容）：生产注入即拒绝。 */
  appDatabaseUrl?: string;
  platformDatabaseUrl?: string;
  expectedRlsPolicyFingerprint?: string;
}

export type WorkerGateDecision =
  | { action: "run"; mode: "monitor"; monitorDatabaseUrl: string }
  | {
      action: "run";
      mode: "legacy";
      appDatabaseUrl: string;
      platformDatabaseUrl: string;
    }
  | { action: "skip"; reason: string };

export function decideWorkerGate(config: WorkerGateConfig): WorkerGateDecision {
  const { monitorDatabaseUrl, appDatabaseUrl, platformDatabaseUrl } = config;
  if (config.nodeEnv === "production") {
    if (appDatabaseUrl || platformDatabaseUrl) {
      throw new Error(
        "生产环境 Worker 禁止注入 APP_DATABASE_URL / PLATFORM_DATABASE_URL（业务凭据已收敛：Worker 只持 MONITOR_DATABASE_URL 的 llx_monitor 受限凭据），请从 Worker 环境移除后重启，拒绝启动",
      );
    }
    if (!monitorDatabaseUrl) {
      throw new Error(
        "生产环境 Worker 必须配置 MONITOR_DATABASE_URL（llx_monitor 受限监控角色）以执行数据库角色启动门禁，拒绝启动",
      );
    }
    return { action: "run", mode: "monitor", monitorDatabaseUrl };
  }
  if (monitorDatabaseUrl) {
    return { action: "run", mode: "monitor", monitorDatabaseUrl };
  }
  if (!appDatabaseUrl && !platformDatabaseUrl) {
    return { action: "skip", reason: "非生产环境未配置监控/运行时数据库连接串" };
  }
  if (!appDatabaseUrl || !platformDatabaseUrl) {
    throw new Error(
      "APP_DATABASE_URL 与 PLATFORM_DATABASE_URL 必须同时配置（只配一个无法完整执行角色门禁），拒绝启动",
    );
  }
  return { action: "run", mode: "legacy", appDatabaseUrl, platformDatabaseUrl };
}

function pgQuery(client: Client): RoleGateQuery {
  return async (sql) => {
    const result = await client.query<{ snapshot: DatabaseRoleSnapshot }>(sql);
    return result.rows;
  };
}

async function withPgClient<T>(
  connectionString: string,
  expectedConnectionRole: CheckedRole,
  label: string,
  applicationName: string,
  run: (query: RoleGateQuery) => Promise<T>,
): Promise<T> {
  const urlViolations = validateRuntimeDatabaseUrl(
    connectionString,
    expectedConnectionRole,
    label,
  );
  if (urlViolations.length > 0) {
    throw new Error(
      `数据库角色启动门禁未通过（${label}，期望 ${expectedConnectionRole}）：\n- ${urlViolations.join("\n- ")}`,
    );
  }
  const client = new Client({
    connectionString,
    application_name: applicationName,
    connectionTimeoutMillis: 5000,
    query_timeout: 10000,
    statement_timeout: 10000,
  });
  try {
    await client.connect();
    return await run(pgQuery(client));
  } catch (error) {
    if (error instanceof Error && error.message.includes("数据库角色启动门禁未通过")) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    // 连接错误只保留驱动消息，不回显连接串（内含密码）。
    throw new Error(`数据库角色启动门禁连接/查询失败（${label}）：${message}`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

export interface WorkerGateResult {
  mode: "monitor" | "legacy";
  app: DatabaseRoleSnapshot;
  platform: DatabaseRoleSnapshot;
  monitor?: DatabaseRoleSnapshot;
}

export async function runWorkerDatabaseRoleGate(
  config: WorkerGateConfig,
): Promise<WorkerGateResult | null> {
  const decision = decideWorkerGate(config);
  if (decision.action === "skip") {
    console.log(
      JSON.stringify({ level: "warn", event: "worker.db_role_gate_skipped", reason: decision.reason }),
    );
    return null;
  }
  const fingerprintOptions = {
    expectedRlsPolicyFingerprint: config.expectedRlsPolicyFingerprint,
  };
  let result: WorkerGateResult;
  if (decision.mode === "monitor") {
    result = await withPgClient(
      decision.monitorDatabaseUrl,
      "llx_monitor",
      "MONITOR_DATABASE_URL",
      "llx-worker-role-gate",
      async (query) => {
        const app = await assertDatabaseRoleGate(
          query,
          "llx_app",
          "MONITOR_DATABASE_URL→llx_app",
          fingerprintOptions,
        );
        const platform = await assertDatabaseRoleGate(
          query,
          "llx_platform",
          "MONITOR_DATABASE_URL→llx_platform",
        );
        const monitor = await assertDatabaseRoleGate(
          query,
          "llx_monitor",
          "MONITOR_DATABASE_URL→llx_monitor",
        );
        return { mode: "monitor" as const, app, platform, monitor };
      },
    );
  } else {
    console.log(
      JSON.stringify({
        level: "warn",
        event: "worker.db_role_gate_legacy_credentials",
        message:
          "非生产 legacy 双凭据门禁：生产必须改用 MONITOR_DATABASE_URL（llx_monitor）并移除 APP/PLATFORM 连接串",
      }),
    );
    const app = await withPgClient(
      decision.appDatabaseUrl,
      "llx_app",
      "APP_DATABASE_URL",
      "llx-worker-role-gate",
      (query) =>
        assertDatabaseRoleGate(query, "llx_app", "APP_DATABASE_URL", fingerprintOptions),
    );
    const platform = await withPgClient(
      decision.platformDatabaseUrl,
      "llx_platform",
      "PLATFORM_DATABASE_URL",
      "llx-worker-role-gate",
      (query) => assertDatabaseRoleGate(query, "llx_platform", "PLATFORM_DATABASE_URL"),
    );
    result = { mode: "legacy", app, platform };
  }
  console.log(
    JSON.stringify({
      level: "info",
      event: "worker.db_role_gate_passed",
      mode: result.mode,
      connectionRole: result.app.currentUser,
      appRole: result.app.checkedRole ?? result.app.currentUser,
      platformRole: result.platform.checkedRole ?? result.platform.currentUser,
      database: result.app.databaseName,
      serverVersion: result.app.serverVersion,
      rlsPolicyFingerprint: result.app.rlsPolicyFingerprint,
      rlsPolicyCount: result.app.rlsPolicyCount,
    }),
  );
  return result;
}

/**
 * 运行时监控目标：每轮新建 pg 单连接、查完即断。monitor 形态三
 * 目标共用同一监控连接串（llx_app/llx_platform/llx_monitor 自查），
 * RLS 指纹只在 llx_app 目标判定；legacy 形态维持双目标。
 */
function monitorQuery(
  connectionString: string,
  connectionRole: CheckedRole,
  label: string,
): RoleGateQuery {
  const urlViolations = validateRuntimeDatabaseUrl(connectionString, connectionRole, label);
  if (urlViolations.length > 0) {
    throw new Error(
      `数据库角色监控目标配置无效（${label}，期望 ${connectionRole}）：\n- ${urlViolations.join("\n- ")}`,
    );
  }
  return async (sql) => {
    const client = new Client({
      connectionString,
      application_name: "llx-worker-role-monitor",
      connectionTimeoutMillis: 5000,
      query_timeout: 10000,
      statement_timeout: 10000,
    });
    try {
      await client.connect();
      const result = await client.query<{ snapshot: DatabaseRoleSnapshot }>(sql);
      return result.rows;
    } finally {
      await client.end().catch(() => undefined);
    }
  };
}

export function createWorkerRoleMonitorTargets(
  decision: Exclude<WorkerGateDecision, { action: "skip" }>,
): RoleMonitorTarget[] {
  if (decision.mode === "monitor") {
    const query = () =>
      monitorQuery(decision.monitorDatabaseUrl, "llx_monitor", "MONITOR_DATABASE_URL");
    return [
      { label: "MONITOR→llx_app", expectedRole: "llx_app", query: query() },
      {
        label: "MONITOR→llx_platform",
        expectedRole: "llx_platform",
        checkRlsFingerprint: false,
        query: query(),
      },
      {
        label: "MONITOR→llx_monitor",
        expectedRole: "llx_monitor",
        checkRlsFingerprint: false,
        query: query(),
      },
    ];
  }
  return [
    {
      label: "APP_DATABASE_URL",
      expectedRole: "llx_app",
      query: monitorQuery(decision.appDatabaseUrl, "llx_app", "APP_DATABASE_URL"),
    },
    {
      label: "PLATFORM_DATABASE_URL",
      expectedRole: "llx_platform",
      checkRlsFingerprint: false,
      query: monitorQuery(
        decision.platformDatabaseUrl,
        "llx_platform",
        "PLATFORM_DATABASE_URL",
      ),
    },
  ];
}
