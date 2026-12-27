import { describe, expect, it } from "vitest";
import {
  DatabaseRoleMonitor,
  evaluateDatabaseRoleGate,
  sanitizeMonitorError,
  type DatabaseRoleSnapshot,
  type RoleMonitorAlert,
} from "../src/db-role-gate.js";

// 运行时权限监控测试：判定扩展面 + 周期监控的告警/失败记录/冷却/
// 恢复/超时/脱敏。真实 PostgreSQL 快照口径由隔离实测验证（见
// docs/Worker凭据与权限监控报告.md），本测试守监控逻辑本身。

function snapshot(
  overrides: Partial<DatabaseRoleSnapshot> = {},
): DatabaseRoleSnapshot {
  return {
    currentUser: "llx_app",
    sessionUser: "llx_app",
    databaseName: "llx_store",
    serverVersion: "16.4",
    canLogin: true,
    isSuperuser: false,
    bypassRls: false,
    canCreateDb: false,
    canCreateRole: false,
    canReplicate: false,
    memberOfRoles: [],
    createOnPublicSchema: false,
    createOnDatabase: false,
    dangerousTablePrivileges: [],
    deleteOnTables: ["Order"],
    prismaMigrationsPrivileges: [],
    specialPrivileges: {
      "DomainEvent:UPDATE": false,
      "DomainEvent:DELETE": false,
      "MfaTotpUse:UPDATE": false,
      "SubscriptionReminder:INSERT": false,
      "SubscriptionReminder:UPDATE": false,
      "SubscriptionReminder:DELETE": false,
      "StoreSubscription:INSERT": false,
      "StoreSubscription:UPDATE": false,
      "StoreSubscription:DELETE": false,
      "StoreSubscription.planCode:UPDATE": false,
      "StoreSubscription.status:UPDATE": false,
      "StoreSubscription.currentPeriodEnd:UPDATE": false,
      "StorePlan:UPDATE": false,
      "StorePlan:DELETE": false,
      "User:SELECT": true,
    },
    membersOfThisRole: [],
    publicPrivileges: [],
    publicCreatePrivileges: [],
    ownedObjects: [],
    createOnSchemas: [],
    sequenceUpdatePrivileges: [],
    securityDefinerFunctions: [],
    dangerousDefaultPrivileges: [],
    rlsDisabledTenantTables: [],
    checkedRole: "llx_app",
    checkedRoleExists: true,
    anyTablePrivileges: [],
    anySequencePrivileges: [],
    rlsPolicyFingerprint: "0123456789abcdef0123456789abcdef",
    rlsPolicyCount: 42,
    permissiveTrueWritePolicies: [],
    ...overrides,
  };
}

function monitorWith(
  query: () => Promise<Array<{ snapshot: DatabaseRoleSnapshot }>>,
  alerts: RoleMonitorAlert[],
  extra: Partial<ConstructorParameters<typeof DatabaseRoleMonitor>[0]> = {},
) {
  return new DatabaseRoleMonitor({
    targets: [{ label: "APP_DATABASE_URL", expectedRole: "llx_app", query }],
    intervalMs: 60_000,
    timeoutMs: 5_000,
    alertCooldownMs: 900_000,
    onAlert: (alert) => {
      alerts.push(alert);
    },
    ...extra,
  });
}

describe("门禁判定扩展面", () => {
  it("扩展字段全空时通过", () => {
    expect(evaluateDatabaseRoleGate(snapshot(), "llx_app")).toEqual([]);
  });

  it("PUBLIC 授权 / PUBLIC CREATE 拒绝", () => {
    expect(
      evaluateDatabaseRoleGate(
        snapshot({ publicPrivileges: ["Order:SELECT", "Product:TRUNCATE"] }),
        "llx_app",
      ).join("\n"),
    ).toContain("PUBLIC 存在业务表授权");
    expect(
      evaluateDatabaseRoleGate(
        snapshot({ publicCreatePrivileges: ["schema:public:CREATE"] }),
        "llx_app",
      ).join("\n"),
    ).toContain("PUBLIC 存在 CREATE");
  });

  it("属主对象 / 他人成为本角色成员 / 模式 CREATE 拒绝", () => {
    expect(
      evaluateDatabaseRoleGate(snapshot({ ownedObjects: ["table:Order"] }), "llx_app").join("\n"),
    ).toContain("拥有对象");
    expect(
      evaluateDatabaseRoleGate(snapshot({ membersOfThisRole: ["evil"] }), "llx_app").join("\n"),
    ).toContain("evil");
    expect(
      evaluateDatabaseRoleGate(snapshot({ createOnSchemas: ["public"] }), "llx_app").join("\n"),
    ).toContain("CREATE");
  });

  it("序列 UPDATE / SECURITY DEFINER / 危险默认权限 / RLS 关闭拒绝", () => {
    expect(
      evaluateDatabaseRoleGate(
        snapshot({ sequenceUpdatePrivileges: ["Order_id_seq"] }),
        "llx_app",
      ).join("\n"),
    ).toContain("setval");
    expect(
      evaluateDatabaseRoleGate(
        snapshot({ securityDefinerFunctions: ["f(text)"] }),
        "llx_app",
      ).join("\n"),
    ).toContain("SECURITY DEFINER");
    expect(
      evaluateDatabaseRoleGate(
        snapshot({ dangerousDefaultPrivileges: ["PUBLIC:r:SELECT"] }),
        "llx_app",
      ).join("\n"),
    ).toContain("默认权限");
    expect(
      evaluateDatabaseRoleGate(
        snapshot({ rlsDisabledTenantTables: ["Warehouse"] }),
        "llx_app",
      ).join("\n"),
    ).toContain("Warehouse");
  });
});

describe("运行时权限周期监控", () => {
  it("合规轮次不告警，状态记录成功", async () => {
    const alerts: RoleMonitorAlert[] = [];
    const monitor = monitorWith(async () => [{ snapshot: snapshot() }], alerts);
    const [result] = await monitor.runOnce();
    expect(result.ok).toBe(true);
    expect(alerts).toEqual([]);
    const status = monitor.getStatus();
    expect(status.totalChecks).toBe(1);
    expect(status.totalFailures).toBe(0);
    expect(status.worstCaseDetectionMs).toBe(65_000);
    expect(status.targets.APP_DATABASE_URL.consecutiveFailures).toBe(0);
    expect(status.lastSuccessAt).toBeTruthy();
  });

  it("违规告警 CRITICAL 并落失败记录；同签名冷却内不重复告警", async () => {
    const alerts: RoleMonitorAlert[] = [];
    const monitor = monitorWith(
      async () => [{ snapshot: snapshot({ bypassRls: true }) }],
      alerts,
    );
    await monitor.runOnce();
    await monitor.runOnce();
    expect(alerts).toHaveLength(1);
    expect(alerts[0].severity).toBe("CRITICAL");
    expect(alerts[0].event).toBe("db_role_monitor.violation");
    expect(alerts[0].violations.join("\n")).toContain("BYPASSRLS");
    expect(alerts[0].worstCaseDetectionMs).toBe(65_000);
    const status = monitor.getStatus();
    expect(status.totalFailures).toBe(2);
    expect(status.failureRecords).toHaveLength(2);
    expect(status.failureRecords[1].kind).toBe("violation");
    expect(status.failureRecords[1].consecutiveFailures).toBe(2);
    expect(status.targets.APP_DATABASE_URL.firstFailureAt).toBeTruthy();
  });

  it("签名变化立即再告警，恢复发 INFO 并清零连续失败", async () => {
    const alerts: RoleMonitorAlert[] = [];
    let current = snapshot({ bypassRls: true });
    const monitor = monitorWith(async () => [{ snapshot: current }], alerts);
    await monitor.runOnce();
    current = snapshot({ isSuperuser: true });
    await monitor.runOnce();
    current = snapshot();
    await monitor.runOnce();
    expect(alerts.map((a) => a.event)).toEqual([
      "db_role_monitor.violation",
      "db_role_monitor.violation",
      "db_role_monitor.recovered",
    ]);
    expect(alerts[2].severity).toBe("INFO");
    expect(monitor.getStatus().targets.APP_DATABASE_URL.consecutiveFailures).toBe(0);
  });

  it("检查失败（连接错误）告警 ERROR 且错误脱敏连接串", async () => {
    const alerts: RoleMonitorAlert[] = [];
    const monitor = monitorWith(async () => {
      throw new Error(
        "connect failed postgresql://llx_app:s3cret@db.internal:5432/llx_store",
      );
    }, alerts);
    const [result] = await monitor.runOnce();
    expect(result.ok).toBe(false);
    expect(result.error).not.toContain("s3cret");
    expect(result.error).toContain("[REDACTED]");
    expect(alerts[0].severity).toBe("ERROR");
    expect(alerts[0].event).toBe("db_role_monitor.check_failed");
    expect(monitor.getStatus().failureRecords[0].kind).toBe("check_failed");
  });

  it("快照缺扩展字段视为检查失败，不静默放行", async () => {
    const alerts: RoleMonitorAlert[] = [];
    const legacy = snapshot();
    delete legacy.publicPrivileges;
    const monitor = monitorWith(async () => [{ snapshot: legacy }], alerts);
    const [result] = await monitor.runOnce();
    expect(result.ok).toBe(false);
    expect(result.error).toContain("publicPrivileges");
  });

  it("查询超时记检查失败", async () => {
    const alerts: RoleMonitorAlert[] = [];
    const monitor = monitorWith(
      () => new Promise(() => undefined),
      alerts,
      { timeoutMs: 100 },
    );
    const [result] = await monitor.runOnce();
    expect(result.ok).toBe(false);
    expect(result.error).toContain("超时");
  });

  it("告警回调失败只计数，失败记录不丢", async () => {
    const monitor = new DatabaseRoleMonitor({
      targets: [
        {
          label: "APP_DATABASE_URL",
          expectedRole: "llx_app",
          query: async () => [{ snapshot: snapshot({ bypassRls: true }) }],
        },
      ],
      intervalMs: 60_000,
      onAlert: () => {
        throw new Error("webhook down postgresql://u:p@h/db");
      },
    });
    await monitor.runOnce();
    const status = monitor.getStatus();
    expect(status.alertDeliveryFailures).toBe(1);
    expect(status.lastAlertError).not.toContain("u:p@h");
    expect(status.failureRecords).toHaveLength(1);
  });

  it("onViolation 只在确认违规时触发，检查失败不触发", async () => {
    const alerts: RoleMonitorAlert[] = [];
    let violations = 0;
    let fail = true;
    const monitor = monitorWith(
      async () => {
        if (fail) throw new Error("down");
        return [{ snapshot: snapshot({ bypassRls: true }) }];
      },
      alerts,
      {
        onViolation: () => {
          violations += 1;
        },
      },
    );
    await monitor.runOnce();
    expect(violations).toBe(0);
    fail = false;
    await monitor.runOnce();
    expect(violations).toBe(1);
  });

  it("并发 runOnce 合并为同一轮，不重叠检查", async () => {
    const alerts: RoleMonitorAlert[] = [];
    let calls = 0;
    const monitor = monitorWith(async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return [{ snapshot: snapshot() }];
    }, alerts);
    const [a, b] = await Promise.all([monitor.runOnce(), monitor.runOnce()]);
    expect(calls).toBe(1);
    expect(a).toBe(b);
  });

  it("start 周期执行、stop 后不再执行；参数校验", async () => {
    const alerts: RoleMonitorAlert[] = [];
    let calls = 0;
    const monitor = monitorWith(
      async () => {
        calls += 1;
        return [{ snapshot: snapshot() }];
      },
      alerts,
      { intervalMs: 1_000, initialDelayMs: 0 },
    );
    monitor.start();
    await new Promise((resolve) => setTimeout(resolve, 60));
    monitor.stop();
    expect(calls).toBeGreaterThanOrEqual(1);
    const afterStop = calls;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls).toBe(afterStop);
    expect(monitor.getStatus().running).toBe(false);

    expect(
      () =>
        new DatabaseRoleMonitor({
          targets: [{ label: "x", expectedRole: "llx_app", query: async () => [] }],
          intervalMs: 10,
        }),
    ).toThrow("intervalMs");
    expect(() => new DatabaseRoleMonitor({ targets: [] })).toThrow("至少需要一个");
  });

  it("失败记录环形上限", async () => {
    const alerts: RoleMonitorAlert[] = [];
    const monitor = monitorWith(
      async () => [{ snapshot: snapshot({ bypassRls: true }) }],
      alerts,
      { maxFailureRecords: 3 },
    );
    for (let i = 0; i < 5; i += 1) await monitor.runOnce();
    const status = monitor.getStatus();
    expect(status.failureRecords).toHaveLength(3);
    expect(status.totalFailures).toBe(5);
    expect(status.failureRecords[2].consecutiveFailures).toBe(5);
  });

  it("sanitizeMonitorError 脱敏并截断", () => {
    expect(sanitizeMonitorError("postgres://a:b@c/d failed")).toBe(
      "postgresql://[REDACTED] failed",
    );
    expect(sanitizeMonitorError("x".repeat(1000))).toHaveLength(500);
  });
});
