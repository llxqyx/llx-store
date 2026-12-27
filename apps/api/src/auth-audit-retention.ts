import type { PrismaClient } from "@prisma/client";
import type { ApiConfig } from "./config.js";

/**
 * 登录失败/风险审计保留、归档与清理策略。
 *
 * - 在线保留：auth.login_failed、auth.login_risk、auth.mfa_code_used
 *   明细保留 AUTH_AUDIT_RETENTION_DAYS 天（默认 180，最少 30）。
 *   风险评估只回望 15 分钟，保留期主要服务于安全排查与合规；
 *   分布式攻击每失败一条审计，超期明细必须清理以防审计表无限膨胀。
 * - 归档：删除前按 UTC 天/动作/原因（失败 reason 或风险 outcome）
 *   聚合计数写入 AuthAuditArchive，只存计数，不含 IP/邮箱哈希，
 *   长期保留可看趋势且不可关联个人。
 * - 清理：分批执行（每批 1000 条、单次维护最多 20 批），删除与
 *   归档计数在同一事务内完成；多实例并发维护时以删除行数为裁决，
 *   删不到整批即回滚该批归档，避免重复计数。
 * - MfaTotpUse 核销行保留 7 天后删除（TOTP 窗口仅 90 秒，足够覆盖
 *   时钟偏差与排查），不归档。
 * - 其他 PlatformAuditLog 动作（平台管理审计）不在本策略内，不删除。
 */

export const AUTH_AUDIT_ACTIONS = [
  "auth.login_failed",
  "auth.login_risk",
  "auth.mfa_code_used",
] as const;

export const AUTH_AUDIT_BATCH_SIZE = 1000;
export const AUTH_AUDIT_MAX_BATCHES_PER_RUN = 20;
export const TOTP_USE_RETENTION_DAYS = 7;

export interface AuthAuditRetentionResult {
  retentionDays: number;
  archivedAuthAuditEvents: number;
  deletedAuthAuditEvents: number;
  authAuditCleanupBatches: number;
  /** 本次达到批次上限、仍可能有超期明细待下次维护清理。 */
  authAuditCleanupBacklog: boolean;
  deletedTotpUses: number;
}

function archiveReason(detail: unknown): string {
  if (detail && typeof detail === "object") {
    const record = detail as { reason?: unknown; outcome?: unknown };
    if (typeof record.reason === "string" && record.reason) return record.reason;
    if (typeof record.outcome === "string" && record.outcome) return record.outcome;
  }
  return "";
}

function utcDay(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
}

export async function runAuthAuditRetention(
  prisma: PrismaClient,
  config: ApiConfig,
  now: Date = new Date(),
): Promise<AuthAuditRetentionResult> {
  const retentionDays = config.authAuditRetentionDays ?? 180;
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  const result: AuthAuditRetentionResult = {
    retentionDays,
    archivedAuthAuditEvents: 0,
    deletedAuthAuditEvents: 0,
    authAuditCleanupBatches: 0,
    authAuditCleanupBacklog: false,
    deletedTotpUses: 0,
  };

  for (let batch = 0; batch < AUTH_AUDIT_MAX_BATCHES_PER_RUN; batch += 1) {
    const rows = await prisma.platformAuditLog.findMany({
      where: {
        action: { in: [...AUTH_AUDIT_ACTIONS] },
        createdAt: { lt: cutoff },
      },
      orderBy: { createdAt: "asc" },
      take: AUTH_AUDIT_BATCH_SIZE,
      select: { id: true, action: true, detail: true, createdAt: true },
    });
    if (rows.length === 0) break;

    const groups = new Map<string, { day: Date; action: string; reason: string; count: number }>();
    for (const row of rows) {
      const day = utcDay(row.createdAt);
      const reason = archiveReason(row.detail);
      const key = `${day.toISOString()}|${row.action}|${reason}`;
      const group = groups.get(key) ?? { day, action: row.action, reason, count: 0 };
      group.count += 1;
      groups.set(key, group);
    }

    const ids = rows.map((row) => row.id);
    try {
      await prisma.$transaction(async (tx) => {
        // 先删后归档且同事务：并发维护实例删不到整批时抛错回滚，
        // 本批归档计数不落库，避免同一批明细被重复归档。
        const deleted = await tx.platformAuditLog.deleteMany({
          where: { id: { in: ids } },
        });
        if (deleted.count !== ids.length) {
          throw new Error("auth audit batch already cleaned by another instance");
        }
        for (const group of groups.values()) {
          await tx.authAuditArchive.upsert({
            where: {
              day_action_reason: {
                day: group.day,
                action: group.action,
                reason: group.reason,
              },
            },
            create: {
              day: group.day,
              action: group.action,
              reason: group.reason,
              count: group.count,
            },
            update: { count: { increment: group.count } },
          });
        }
      });
    } catch {
      // 并发清理冲突：本批已由其他实例处理，结束本次清理，
      // 下次维护再扫剩余超期明细，不报错、不重复计数。
      result.authAuditCleanupBacklog = true;
      break;
    }

    result.archivedAuthAuditEvents += rows.length;
    result.deletedAuthAuditEvents += rows.length;
    result.authAuditCleanupBatches += 1;
    if (rows.length < AUTH_AUDIT_BATCH_SIZE) break;
    if (batch === AUTH_AUDIT_MAX_BATCHES_PER_RUN - 1) {
      result.authAuditCleanupBacklog = true;
    }
  }

  const totpCutoff = new Date(
    now.getTime() - TOTP_USE_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  );
  const totpDeleted = await prisma.mfaTotpUse.deleteMany({
    where: { createdAt: { lt: totpCutoff } },
  });
  result.deletedTotpUses = totpDeleted.count;
  return result;
}
