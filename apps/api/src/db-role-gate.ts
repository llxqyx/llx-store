import type { PrismaClient } from "@prisma/client";
import {
  assertDatabaseRoleGate as assertWithQuery,
  type DatabaseRoleSnapshot,
  type RuntimeRole,
} from "@llx/db-role-gate";

/**
 * API 侧适配层：门禁判定唯一实现位于 @llx/db-role-gate（API 与
 * Worker 共用，禁止在此复制判定逻辑）。本文件只把 Prisma client
 * 适配为共享包的只读查询执行器，并保留既有导入路径。
 */
export {
  DATABASE_ROLE_SNAPSHOT_SQL,
  buildDatabaseRoleSnapshotSql,
  CHECKED_ROLES,
  DatabaseRoleMonitor,
  sanitizeMonitorError,
  type DatabaseRoleMonitorOptions,
  type DatabaseRoleMonitorStatus,
  type RoleMonitorAlert,
  type RoleMonitorCheckResult,
  type RoleMonitorTarget,
  evaluateDatabaseRoleGate,
  fetchDatabaseRoleSnapshot,
  validateRuntimeDatabaseUrl,
  type CheckedRole,
  type DatabaseRoleSnapshot,
  type EvaluateGateOptions,
  type MonitorRole,
  type RoleGateQuery,
  type RuntimeRole,
} from "@llx/db-role-gate";

export async function assertDatabaseRoleGate(
  prisma: PrismaClient,
  expectedRole: RuntimeRole,
  label: string,
): Promise<DatabaseRoleSnapshot> {
  return assertWithQuery(
    (sql) => prisma.$queryRawUnsafe<Array<{ snapshot: DatabaseRoleSnapshot }>>(sql),
    expectedRole,
    label,
  );
}
