import { describe, expect, it } from "vitest";
import {
  DatabaseRoleMonitor,
  buildDatabaseRoleSnapshotSql,
  evaluateDatabaseRoleGate,
  validateRuntimeDatabaseUrl,
  type DatabaseRoleSnapshot,
} from "../src/db-role-gate.js";

// llx_monitor 凭据收敛 + RLS 策略指纹 + Worker 可靠性纯逻辑测试。
// 真实 PostgreSQL/Redis 行为由隔离实测验证（见
// docs/P0P1-Worker监控安装报告.md），本测试守判定与限流逻辑本身。

const FINGERPRINT = "0123456789abcdef0123456789abcdef";

function snapshot(
  overrides: Partial<DatabaseRoleSnapshot> = {},
): DatabaseRoleSnapshot {
  return {
    currentUser: "llx_monitor",
    sessionUser: "llx_monitor",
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
    deleteOnTables: [],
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
      "User:SELECT": false,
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
    rlsPolicyFingerprint: FINGERPRINT,
    rlsPolicyCount: 42,
    permissiveTrueWritePolicies: [],
    ...overrides,
  };
}

describe("llx_monitor 受限监控角色判定", () => {
  it("经 llx_monitor 查 llx_app 合规快照通过", () => {
    expect(evaluateDatabaseRoleGate(snapshot(), "llx_app")).toEqual([]);
  });

  it("监控连接 SET ROLE 冒充 / 缺 checkedRole / 被查角色不存在拒绝", () => {
    expect(
      evaluateDatabaseRoleGate(snapshot({ sessionUser: "llx" }), "llx_app").join("\n"),
    ).toContain("SET ROLE");
    expect(
      evaluateDatabaseRoleGate(snapshot({ checkedRole: undefined }), "llx_app").join("\n"),
    ).toContain("checkedRole");
    expect(
      evaluateDatabaseRoleGate(snapshot({ checkedRoleExists: false }), "llx_app").join("\n"),
    ).toContain("不存在");
    expect(
      evaluateDatabaseRoleGate(snapshot({ checkedRole: "llx_platform" }), "llx_app").join("\n"),
    ).toContain("被查角色为 llx_platform");
  });

  it("llx_monitor 自查：任何业务表/序列授权拒绝", () => {
    const self = snapshot({ checkedRole: "llx_monitor" });
    expect(evaluateDatabaseRoleGate(self, "llx_monitor")).toEqual([]);
    expect(
      evaluateDatabaseRoleGate(
        snapshot({ checkedRole: "llx_monitor", anyTablePrivileges: ["Order:SELECT"] }),
        "llx_monitor",
      ).join("\n"),
    ).toContain("零授权");
    expect(
      evaluateDatabaseRoleGate(
        snapshot({
          checkedRole: "llx_monitor",
          anySequencePrivileges: ["Order_id_seq:USAGE"],
        }),
        "llx_monitor",
      ).join("\n"),
    ).toContain("序列授权");
  });

  it("监控连接串用户名必须为 llx_monitor 且禁止 options 夹带", () => {
    expect(
      validateRuntimeDatabaseUrl(
        "postgresql://llx_monitor:secret@localhost:5432/llx_store",
        "llx_monitor",
        "MONITOR_DATABASE_URL",
      ),
    ).toEqual([]);
    expect(
      validateRuntimeDatabaseUrl(
        "postgresql://llx_app:secret@localhost:5432/llx_store",
        "llx_monitor",
        "MONITOR_DATABASE_URL",
      ).join("\n"),
    ).toContain("用户名必须为 llx_monitor");
  });

  it("快照 SQL 按白名单被查角色生成，未知角色拒绝", () => {
    expect(buildDatabaseRoleSnapshotSql("llx_app")).toContain("rolname = 'llx_app'");
    expect(buildDatabaseRoleSnapshotSql("llx_monitor")).toContain(
      "rlsPolicyFingerprint",
    );
    expect(() =>
      buildDatabaseRoleSnapshotSql("evil" as never),
    ).toThrow("未知被查角色");
  });
});

describe("RLS 策略指纹", () => {
  it("钉扎指纹不一致 / true 写策略拒绝", () => {
    expect(
      evaluateDatabaseRoleGate(snapshot(), "llx_app", {
        expectedRlsPolicyFingerprint: FINGERPRINT,
      }),
    ).toEqual([]);
    expect(
      evaluateDatabaseRoleGate(snapshot(), "llx_app", {
        expectedRlsPolicyFingerprint: "ffffffffffffffffffffffffffffffff",
      }).join("\n"),
    ).toContain("指纹与钉扎值不一致");
    expect(
      evaluateDatabaseRoleGate(
        snapshot({ permissiveTrueWritePolicies: ["Order:tenant_isolation:*"] }),
        "llx_app",
      ).join("\n"),
    ).toContain("true) 写策略");
  });

  it("监控首轮建基线，运行期漂移告警，恢复后清除", async () => {
    let fingerprint = FINGERPRINT;
    const alerts: string[] = [];
    const monitor = new DatabaseRoleMonitor({
      targets: [
        {
          label: "MONITOR→llx_app",
          expectedRole: "llx_app",
          query: async () => [
            { snapshot: snapshot({ rlsPolicyFingerprint: fingerprint }) },
          ],
        },
      ],
      intervalMs: 60_000,
      onAlert: (alert) => {
        alerts.push(alert.event);
      },
    });
    expect((await monitor.runOnce())[0].ok).toBe(true);
    fingerprint = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const drifted = await monitor.runOnce();
    expect(drifted[0].ok).toBe(false);
    expect(drifted[0].violations.join("\n")).toContain("指纹运行期漂移");
    expect(monitor.getStatus().targets["MONITOR→llx_app"].rlsPolicyFingerprintBaseline).toBe(
      FINGERPRINT,
    );
    fingerprint = FINGERPRINT;
    expect((await monitor.runOnce())[0].ok).toBe(true);
    expect(alerts).toEqual([
      "db_role_monitor.violation",
      "db_role_monitor.recovered",
    ]);
  });

  it("checkRlsFingerprint=false 的目标不做漂移判定", async () => {
    let fingerprint = FINGERPRINT;
    const monitor = new DatabaseRoleMonitor({
      targets: [
        {
          label: "MONITOR→llx_platform",
          expectedRole: "llx_platform",
          checkRlsFingerprint: false,
          query: async () => [
            {
              snapshot: snapshot({
                checkedRole: "llx_platform",
                rlsPolicyFingerprint: fingerprint,
              }),
            },
          ],
        },
      ],
      intervalMs: 60_000,
    });
    expect((await monitor.runOnce())[0].ok).toBe(true);
    fingerprint = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    expect((await monitor.runOnce())[0].ok).toBe(true);
  });
});
