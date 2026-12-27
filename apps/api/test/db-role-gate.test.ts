import { describe, expect, it } from "vitest";
import {
  evaluateDatabaseRoleGate,
  validateRuntimeDatabaseUrl,
  type DatabaseRoleSnapshot,
} from "../src/db-role-gate.js";

// 启动门禁纯判定测试：真实角色/权限快照由隔离 PostgreSQL 实查验证
// （见 docs/db-init原始脚本执行报告.md），本测试守判定逻辑本身。

function appSnapshot(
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
    deleteOnTables: ["Order", "Product"],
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
    ...overrides,
  };
}

function platformSnapshot(
  overrides: Partial<DatabaseRoleSnapshot> = {},
): DatabaseRoleSnapshot {
  const base = appSnapshot();
  return {
    ...base,
    currentUser: "llx_platform",
    sessionUser: "llx_platform",
    deleteOnTables: [],
    specialPrivileges: { ...base.specialPrivileges, "User:SELECT": false },
    ...overrides,
  };
}

describe("数据库角色启动门禁判定", () => {
  it("llx_app / llx_platform 合规快照通过", () => {
    expect(evaluateDatabaseRoleGate(appSnapshot(), "llx_app")).toEqual([]);
    expect(evaluateDatabaseRoleGate(platformSnapshot(), "llx_platform")).toEqual([]);
  });

  it("误用迁移/属主账号连接时拒绝", () => {
    const violations = evaluateDatabaseRoleGate(
      appSnapshot({ currentUser: "llx", sessionUser: "llx" }),
      "llx_app",
    );
    expect(violations.join("\n")).toContain("实际登录角色为 llx");
  });

  it("超级用户 / BYPASSRLS / CREATEROLE 拒绝", () => {
    expect(
      evaluateDatabaseRoleGate(appSnapshot({ isSuperuser: true }), "llx_app").join("\n"),
    ).toContain("SUPERUSER");
    expect(
      evaluateDatabaseRoleGate(appSnapshot({ bypassRls: true }), "llx_app").join("\n"),
    ).toContain("BYPASSRLS");
    expect(
      evaluateDatabaseRoleGate(appSnapshot({ canCreateRole: true }), "llx_app").join("\n"),
    ).toContain("CREATEROLE");
  });

  it("角色成员继承与 SET ROLE 拒绝", () => {
    expect(
      evaluateDatabaseRoleGate(
        appSnapshot({ memberOfRoles: ["pg_write_all_data"] }),
        "llx_app",
      ).join("\n"),
    ).toContain("pg_write_all_data");
    expect(
      evaluateDatabaseRoleGate(appSnapshot({ sessionUser: "llx" }), "llx_app").join("\n"),
    ).toContain("SET ROLE");
  });

  it("TRUNCATE 等危险权限与建对象权限拒绝", () => {
    expect(
      evaluateDatabaseRoleGate(
        appSnapshot({ dangerousTablePrivileges: ["Order:TRUNCATE"] }),
        "llx_app",
      ).join("\n"),
    ).toContain("Order:TRUNCATE");
    expect(
      evaluateDatabaseRoleGate(appSnapshot({ createOnPublicSchema: true }), "llx_app").join(
        "\n",
      ),
    ).toContain("public 模式有 CREATE");
  });

  it("_prisma_migrations 有权限或不存在时拒绝", () => {
    expect(
      evaluateDatabaseRoleGate(
        appSnapshot({ prismaMigrationsPrivileges: ["SELECT", "UPDATE"] }),
        "llx_app",
      ).join("\n"),
    ).toContain("_prisma_migrations 存在权限");
    expect(
      evaluateDatabaseRoleGate(
        appSnapshot({ prismaMigrationsPrivileges: null }),
        "llx_app",
      ).join("\n"),
    ).toContain("迁移未完成");
  });

  it("llx_app 关键限权表被放大时拒绝（含列级生命周期列）", () => {
    const base = appSnapshot();
    const violations = evaluateDatabaseRoleGate(
      appSnapshot({
        specialPrivileges: {
          ...base.specialPrivileges,
          "DomainEvent:UPDATE": true,
          "StoreSubscription.status:UPDATE": true,
        },
      }),
      "llx_app",
    );
    expect(violations.join("\n")).toContain("DomainEvent");
    // DomainEvent DELETE 已授权域名硬删除连带清除（迁移
    // 20261227090000），门禁不得因此拒绝启动；UPDATE 仍禁止。
    const deleteOnly = evaluateDatabaseRoleGate(
      appSnapshot({
        specialPrivileges: { ...base.specialPrivileges, "DomainEvent:DELETE": true },
      }),
      "llx_app",
    );
    expect(deleteOnly.join("\n")).not.toContain("DomainEvent");
    expect(violations.join("\n")).toContain("StoreSubscription.status");
  });

  it("关键表不存在（迁移未完成）时拒绝", () => {
    const base = appSnapshot();
    const violations = evaluateDatabaseRoleGate(
      appSnapshot({
        specialPrivileges: { ...base.specialPrivileges, "DomainEvent:UPDATE": null },
      }),
      "llx_app",
    );
    expect(violations.join("\n")).toContain("关键表不存在");
  });

  it("llx_platform 有 DELETE 或 User 表级 SELECT 时拒绝", () => {
    expect(
      evaluateDatabaseRoleGate(
        platformSnapshot({ deleteOnTables: ["StoreSubscription"] }),
        "llx_platform",
      ).join("\n"),
    ).toContain("DELETE");
    const base = platformSnapshot();
    expect(
      evaluateDatabaseRoleGate(
        platformSnapshot({
          specialPrivileges: { ...base.specialPrivileges, "User:SELECT": true },
        }),
        "llx_platform",
      ).join("\n"),
    ).toContain("User 有表级 SELECT");
  });

  it("连接串用户名必须与期望角色一致（防迁移/超级用户账号冒充）", () => {
    expect(
      validateRuntimeDatabaseUrl(
        "postgresql://llx_app:secret@localhost:5432/llx_store",
        "llx_app",
        "APP_DATABASE_URL",
      ),
    ).toEqual([]);
    expect(
      validateRuntimeDatabaseUrl(
        "postgresql://llx:secret@localhost:5432/llx_store",
        "llx_app",
        "APP_DATABASE_URL",
      ).join("\n"),
    ).toContain("用户名必须为 llx_app");
    expect(
      validateRuntimeDatabaseUrl(
        "postgresql://llx_app:secret@localhost:5432/llx_store",
        "llx_platform",
        "PLATFORM_DATABASE_URL",
      ).join("\n"),
    ).toContain("用户名必须为 llx_platform");
  });

  it("连接串 options 禁止夹带 role / session_authorization", () => {
    const withRole =
      "postgresql://llx_app:secret@localhost:5432/llx_store?options=" +
      encodeURIComponent("-c role=llx_platform");
    expect(
      validateRuntimeDatabaseUrl(withRole, "llx_app", "APP_DATABASE_URL").join("\n"),
    ).toContain("options");
    const withSessionAuth =
      "postgresql://llx_app:secret@localhost:5432/llx_store?options=" +
      encodeURIComponent("-c session_authorization=llx_platform");
    expect(
      validateRuntimeDatabaseUrl(withSessionAuth, "llx_app", "APP_DATABASE_URL").join("\n"),
    ).toContain("session_authorization");
  });
});
