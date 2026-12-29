import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient, Tenant, TenantDomain } from "@prisma/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  requirePlatformPermission,
  requireTenantPermission,
  requireUser,
  writePlatformAudit,
  writeTenantAudit,
  type AuthContext,
} from "../auth.js";
import { collectDescendants } from "../commercial-service.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import {
  DEFAULT_MONITOR_CONFIG,
  probeDomainMonitor,
  validateMonitorHttpPath,
  type MonitorConfigLike,
  type MonitorProbeDeps,
  type MonitorProbeResult,
} from "../domain-monitor-service.js";
import { AppError, badRequest, conflict, notFound } from "../errors.js";
import { internalSecretMatches } from "../secret.js";
import { tryResolveTenant } from "../tenant.js";

/**
 * 域名监控（接入现有域名中心 /v1/domain-center/monitor）。
 *
 * 三级权限：
 * - 总部：platform.tenants.read 跨店只读，platform.tenants.manage 可
 *   改配置、手动检测、处理告警（写平台审计）；
 * - 上级分店：本店 OWNER/ADMIN（settings.manage）可看下级店铺的
 *   脱敏汇总（域名、总体状态、子项状态、SEO 分、未解决告警数），
 *   不得改下级配置、触发检测或处理下级告警，不返回关键词与检测明细；
 * - 本店：settings.manage 管理本店域名监控全部功能。
 * 商家与分站严格分离：商家身份不授予任何域名监控权限。
 *
 * 后台任务：Worker 周期调用 /internal/domain-monitor/run-due，
 * 按租户逐店在 RLS 上下文内领取到期配置（租约防并发重复执行），
 * 逐个真实探测并落历史/告警；单域名失败不影响其余域名。
 */

type MonitorConfigRow = Prisma.DomainMonitorConfigGetPayload<Record<string, never>>;

interface Actor {
  auth: AuthContext;
  tenant: Tenant | null;
  isPlatformReader: boolean;
  isPlatformManager: boolean;
}

export interface DomainMonitorRouteOptions {
  probeDeps?: MonitorProbeDeps;
}

const idParam = z.object({ id: z.string().min(1).max(128) });
const configBody = z
  .object({
    enabled: z.boolean().optional(),
    intervalMinutes: z.number().int().min(5).max(1440).optional(),
    checkDns: z.boolean().optional(),
    checkSsl: z.boolean().optional(),
    checkHttp: z.boolean().optional(),
    checkSeo: z.boolean().optional(),
    httpPath: z.string().max(500).optional(),
    expectedStatus: z.number().int().min(100).max(599).optional(),
    keyword: z.string().trim().max(200).nullable().optional(),
    sslWarningDays: z.number().int().min(1).max(365).optional(),
    domainExpiryWarningDays: z.number().int().min(1).max(365).optional(),
    responseTimeWarningMs: z.number().int().min(100).max(60000).optional(),
    consecutiveFailureThreshold: z.number().int().min(1).max(20).optional(),
    alertCooldownMinutes: z.number().int().min(0).max(10080).optional(),
  })
  .strict();

function toConfigLike(row: MonitorConfigRow | null): MonitorConfigLike {
  if (!row) return { ...DEFAULT_MONITOR_CONFIG };
  return {
    enabled: row.enabled,
    intervalMinutes: row.intervalMinutes,
    checkDns: row.checkDns,
    checkSsl: row.checkSsl,
    checkHttp: row.checkHttp,
    checkSeo: row.checkSeo,
    httpPath: row.httpPath,
    expectedStatus: row.expectedStatus,
    keyword: row.keyword,
    sslWarningDays: row.sslWarningDays,
    domainExpiryWarningDays: row.domainExpiryWarningDays,
    responseTimeWarningMs: row.responseTimeWarningMs,
    consecutiveFailureThreshold: row.consecutiveFailureThreshold,
    alertCooldownMinutes: row.alertCooldownMinutes,
  };
}

/** 脱敏视图（上级分店看下级）：不含关键词、检测明细与告警正文。 */
function desensitizeItem(item: Record<string, unknown>): Record<string, unknown> {
  const config = item.config as Record<string, unknown> | null;
  const latestCheck = item.latestCheck as Record<string, unknown> | null;
  return {
    domain: item.domain,
    tenant: item.tenant,
    config: config
      ? {
          enabled: config.enabled,
          intervalMinutes: config.intervalMinutes,
          lastCheckAt: config.lastCheckAt,
          nextCheckAt: config.nextCheckAt,
          lastStatus: config.lastStatus,
          consecutiveFailures: config.consecutiveFailures,
        }
      : null,
    latestCheck: latestCheck
      ? {
          overallStatus: latestCheck.overallStatus,
          dnsStatus: latestCheck.dnsStatus,
          sslStatus: latestCheck.sslStatus,
          httpStatusCode: latestCheck.httpStatusCode,
          responseTimeMs: latestCheck.responseTimeMs,
          seoScore: latestCheck.seoScore,
          checkedAt: latestCheck.checkedAt,
        }
      : null,
    openAlerts: item.openAlerts,
    desensitized: true,
  };
}


// 任务告警去重：同一域名监控告警只保留一条未解决 JobAlert，重复检测只更新不新建，
// 避免后台任务告警列表被同一问题刷屏。
async function upsertJobAlert(
  tx: Prisma.TransactionClient,
  domain: { id: string; tenantId: string; hostname: string },
  draft: { type: string; severity: string; title: string; message: string },
  alertId: string,
): Promise<void> {
  const existing = await tx.jobAlert.findFirst({
    where: {
      tenantId: domain.tenantId,
      source: "domain-monitor",
      status: "OPEN",
      detail: { path: ["alertId"], equals: alertId },
    },
    orderBy: { createdAt: "desc" },
  });
  const data = {
    severity: (draft.severity === "CRITICAL" ? "CRITICAL" : "WARNING") as "CRITICAL" | "WARNING",
    title: draft.title,
    message: draft.message,
    detail: { domainId: domain.id, hostname: domain.hostname, alertId, type: draft.type } as Prisma.InputJsonValue,
  };
  if (existing) {
    await tx.jobAlert.update({ where: { id: existing.id }, data });
    // 历史重复的同告警任务记录一并解决，只留最新一条。
    await tx.jobAlert.updateMany({
      where: {
        tenantId: domain.tenantId,
        source: "domain-monitor",
        status: "OPEN",
        id: { not: existing.id },
        detail: { path: ["alertId"], equals: alertId },
      },
      data: { status: "RESOLVED", resolvedAt: new Date() },
    });
  } else {
    await tx.jobAlert.create({
      data: { tenantId: domain.tenantId, source: "domain-monitor", ...data },
    });
  }
}

export function registerDomainMonitorRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
  options: DomainMonitorRouteOptions = {},
): void {
  async function actor(req: FastifyRequest, write: boolean): Promise<Actor> {
    const auth = await requireUser(req, prisma);
    if (write) assertCsrf(req, auth);
    const tenant = await tryResolveTenant(req, prisma, config);
    const has = (permission: "platform.tenants.read" | "platform.tenants.manage") => {
      try {
        requirePlatformPermission(auth, permission);
        return true;
      } catch {
        return false;
      }
    };
    return {
      auth,
      tenant,
      isPlatformReader: has("platform.tenants.read"),
      isPlatformManager: has("platform.tenants.manage"),
    };
  }

  async function descendantTenantIds(tenant: Tenant): Promise<string[]> {
    const all = await prisma.tenant.findMany({
      take: 2000,
      select: { id: true, parentTenantId: true, hierarchyPath: true },
    });
    return collectDescendants(all, tenant).map((row) => row.id);
  }

  /**
   * 解析对目标域名的访问级别：
   * full = 本店 settings.manage 或总部；readonly-desensitized = 上级分店；
   * 其余一律 403（不泄露域名是否存在于其他店铺时仍按无权限处理）。
   */
  async function loadDomainAccess(
    who: Actor,
    domainId: string,
    write: boolean,
  ): Promise<{ domain: TenantDomain & { tenant: { id: string; name: string; slug: string } }; level: "full" | "desensitized" }> {
    const domain = await prisma.tenantDomain.findUnique({
      where: { id: domainId },
      include: { tenant: { select: { id: true, name: true, slug: true } } },
    });
    if (!domain) throw notFound("域名不存在");
    if (write ? who.isPlatformManager : who.isPlatformReader) {
      return { domain, level: "full" };
    }
    if (who.tenant && domain.tenantId === who.tenant.id) {
      await requireTenantPermission(prisma, who.tenant, who.auth, "settings.manage");
      return { domain, level: "full" };
    }
    if (!write && who.tenant) {
      // 上级分店只读脱敏：先确认本店管理权限，再确认目标为严格下级。
      await requireTenantPermission(prisma, who.tenant, who.auth, "settings.manage");
      const descendants = await descendantTenantIds(who.tenant);
      if (descendants.includes(domain.tenantId)) {
        return { domain, level: "desensitized" };
      }
    }
    throw new AppError(403, "FORBIDDEN", "没有该域名监控的访问权限");
  }

  async function audit(
    who: Actor,
    tenantId: string,
    action: string,
    targetId: string,
    detail?: Record<string, unknown>,
  ): Promise<void> {
    await writeTenantAudit(prisma, tenantId, who.auth.user.id, action, "TenantDomain", targetId, detail);
    if (who.isPlatformManager) {
      await writePlatformAudit(prisma, who.auth.user.id, action, "TenantDomain", targetId, {
        tenantId,
        ...detail,
      });
    }
  }

  /** 读取某租户全部域名的监控汇总（在该租户 RLS 上下文内）。 */
  async function tenantMonitorItems(tenantId: string) {
    const domains = await prisma.tenantDomain.findMany({
      where: { tenantId },
      include: { tenant: { select: { id: true, name: true, slug: true } } },
      orderBy: { createdAt: "asc" },
    });
    if (!domains.length) return [];
    return withTenantTransaction(prisma, tenantId, async (tx) => {
      const [configs, checks, alerts] = await Promise.all([
        tx.domainMonitorConfig.findMany({ where: { tenantId } }),
        tx.domainMonitorCheck.findMany({
          where: { tenantId },
          orderBy: { checkedAt: "desc" },
          take: 500,
        }),
        tx.domainMonitorAlert.findMany({
          where: { tenantId, status: { in: ["OPEN", "ACKNOWLEDGED"] } },
          orderBy: { lastSeenAt: "desc" },
          take: 500,
        }),
      ]);
      const configByDomain = new Map(configs.map((row) => [row.domainId, row]));
      const latestByDomain = new Map<string, (typeof checks)[number]>();
      for (const check of checks) {
        if (!latestByDomain.has(check.domainId)) latestByDomain.set(check.domainId, check);
      }
      return domains.map((domain) => {
        const { verificationToken: _t, verificationTokenHash: _h, ...safeDomain } = domain;
        const domainAlerts = alerts.filter((row) => row.domainId === domain.id);
        return {
          domain: safeDomain,
          tenant: domain.tenant,
          config: configByDomain.get(domain.id) ?? null,
          latestCheck: latestByDomain.get(domain.id) ?? null,
          openAlerts: domainAlerts.length,
          criticalAlerts: domainAlerts.filter((row) => row.severity === "CRITICAL").length,
        };
      });
    });
  }

  /**
   * 执行一次检测并落库：历史、配置状态、域名 DNS/SSL 快照、告警
   * 去重合并与自动解决、站内通知（JobAlert）同租户事务完成。
   * 告警冷却：同类型未解决告警只合并计数；冷却期内不重复发站内通知。
   */
  async function runCheckAndPersist(input: {
    domain: TenantDomain;
    trigger: "MANUAL" | "SCHEDULED";
    actorId?: string;
  }): Promise<{ check: unknown; result: MonitorProbeResult; config: MonitorConfigRow }> {
    const { domain } = input;
    const existing = await withTenantTransaction(prisma, domain.tenantId, (tx) =>
      tx.domainMonitorConfig.findUnique({ where: { domainId: domain.id } }),
    );
    const configLike = toConfigLike(existing);
    const result = await probeDomainMonitor({
      domain,
      config: configLike,
      cnameTarget: config.domainCnameTarget ?? null,
      platformAddresses: config.domainPlatformIps ?? [],
      deps: options.probeDeps,
    });
    const now = new Date();
    const persisted = await withTenantTransaction(prisma, domain.tenantId, async (tx) => {
      const monitorConfig = existing
        ? await tx.domainMonitorConfig.update({
            where: { id: existing.id },
            data: {
              lastCheckAt: now,
              lastStatus: result.overallStatus,
              consecutiveFailures: result.failed ? existing.consecutiveFailures + 1 : 0,
              nextCheckAt: existing.enabled
                ? new Date(now.getTime() + existing.intervalMinutes * 60_000)
                : existing.nextCheckAt,
              leaseUntil: null,
              leaseToken: null,
            },
          })
        : await tx.domainMonitorConfig.create({
            data: {
              tenantId: domain.tenantId,
              domainId: domain.id,
              ...DEFAULT_MONITOR_CONFIG,
              lastCheckAt: now,
              lastStatus: result.overallStatus,
              consecutiveFailures: result.failed ? 1 : 0,
              nextCheckAt: new Date(now.getTime() + DEFAULT_MONITOR_CONFIG.intervalMinutes * 60_000),
              createdByUserId: input.actorId ?? null,
              updatedByUserId: input.actorId ?? null,
            },
          });
      const check = await tx.domainMonitorCheck.create({
        data: {
          tenantId: domain.tenantId,
          domainId: domain.id,
          configId: monitorConfig.id,
          trigger: input.trigger,
          overallStatus: result.overallStatus,
          dnsStatus: result.dnsStatus,
          sslStatus: result.sslStatus,
          httpStatusCode: result.httpStatusCode,
          responseTimeMs: result.responseTimeMs,
          seoScore: result.seoScore,
          detail: result.detail as Prisma.InputJsonValue,
          checkedAt: now,
        },
      });
      // 回写现有域名中心的 DNS/SSL 快照，保持两处状态一致。
      const dnsDetail = result.detail.dns as Record<string, unknown> | undefined;
      const sslDetail = result.detail.ssl as Record<string, unknown> | undefined;
      await tx.tenantDomain.update({
        where: { id: domain.id },
        data: {
          ...(result.dnsStatus
            ? {
                lastDnsStatus: result.dnsStatus as never,
                lastDnsCheckedAt: now,
                lastDnsDetail: (dnsDetail ?? {}) as Prisma.InputJsonValue,
              }
            : {}),
          ...(result.sslStatus && sslDetail?.checked
            ? {
                sslStatus: result.sslStatus as never,
                sslLastCheckedAt: now,
                sslExpiresAt: sslDetail.expiresAt ? new Date(String(sslDetail.expiresAt)) : domain.sslExpiresAt,
                sslIssuer: (sslDetail.issuer as string | null) ?? domain.sslIssuer,
                lastSslDetail: sslDetail as Prisma.InputJsonValue,
              }
            : {}),
          lastCheckedAt: now,
        },
      });
      await tx.domainEvent.create({
        data: {
          tenantId: domain.tenantId,
          domainId: domain.id,
          eventType: "MONITOR_CHECKED",
          actorType: input.trigger === "SCHEDULED" ? "SYSTEM" : "USER",
          actorId: input.actorId ?? null,
          detail: {
            overallStatus: result.overallStatus,
            dnsStatus: result.dnsStatus,
            sslStatus: result.sslStatus,
            httpStatusCode: result.httpStatusCode,
            seoScore: result.seoScore,
            trigger: input.trigger,
          } as Prisma.InputJsonValue,
        },
      });

      const thresholdReached =
        result.failed && monitorConfig.consecutiveFailures >= monitorConfig.consecutiveFailureThreshold;
      const drafts = [...result.alerts];
      if (thresholdReached) {
        drafts.push({
          type: "CONSECUTIVE_FAILURES",
          severity: "CRITICAL",
          title: "域名监控连续失败",
          message: `${domain.hostname} 已连续 ${monitorConfig.consecutiveFailures} 次检测为严重异常，请立即处理`,
        });
      }
      const activeTypes = new Set(drafts.map((draft) => draft.type));
      for (const draft of drafts) {
        const dedupeKey = `${domain.id}:${draft.type}`;
        const open = await tx.domainMonitorAlert.findUnique({ where: { dedupeKey } });
        if (open) {
          const cooldownMs = monitorConfig.alertCooldownMinutes * 60_000;
          const shouldNotify =
            !open.notifiedAt || now.getTime() - open.notifiedAt.getTime() >= cooldownMs;
          await tx.domainMonitorAlert.update({
            where: { id: open.id },
            data: {
              severity: draft.severity,
              title: draft.title,
              message: draft.message,
              checkId: check.id,
              occurrences: open.occurrences + 1,
              lastSeenAt: now,
              ...(shouldNotify ? { notifiedAt: now } : {}),
            },
          });
          if (shouldNotify) {
            await upsertJobAlert(tx, domain, draft, open.id);
          }
        } else {
          const created = await tx.domainMonitorAlert.create({
            data: {
              tenantId: domain.tenantId,
              domainId: domain.id,
              configId: monitorConfig.id,
              checkId: check.id,
              type: draft.type,
              severity: draft.severity,
              status: "OPEN",
              title: draft.title,
              message: draft.message,
              dedupeKey,
              firstSeenAt: now,
              lastSeenAt: now,
              notifiedAt: now,
            },
          });
          await upsertJobAlert(tx, domain, draft, created.id);
        }
      }
      // 本次检测已恢复的类型自动解决（保留历史，dedupeKey 置空）。
      const stale = await tx.domainMonitorAlert.findMany({
        where: {
          tenantId: domain.tenantId,
          domainId: domain.id,
          status: { in: ["OPEN", "ACKNOWLEDGED"] },
        },
      });
      for (const row of stale) {
        if (!activeTypes.has(row.type)) {
          await tx.domainMonitorAlert.update({
            where: { id: row.id },
            data: {
              status: "RESOLVED",
              dedupeKey: null,
              resolvedAt: now,
              resolutionNote: "监控复检已恢复，自动解决",
            },
          });
          await tx.jobAlert.updateMany({
            where: {
              tenantId: domain.tenantId,
              source: "domain-monitor",
              status: "OPEN",
              detail: { path: ["alertId"], equals: row.id },
            },
            data: { status: "RESOLVED", resolvedAt: now },
          });
        }
      }
      return { check, config: monitorConfig };
    });
    return { check: persisted.check, result, config: persisted.config };
  }

  const scopeQuery = z.object({
    scope: z.enum(["tenant", "subtree", "platform"]).default("tenant"),
    tenantId: z.string().min(1).max(128).optional(),
  });

  async function scopedItems(who: Actor, query: z.infer<typeof scopeQuery>) {
    if (query.scope === "platform") {
      requirePlatformPermission(who.auth, "platform.tenants.read");
      const tenantIds = query.tenantId
        ? [query.tenantId]
        : [
            ...new Set(
              (
                await prisma.tenantDomain.findMany({
                  select: { tenantId: true },
                  take: 5000,
                })
              ).map((row) => row.tenantId),
            ),
          ].slice(0, 500);
      const items = [];
      for (const tenantId of tenantIds) items.push(...(await tenantMonitorItems(tenantId)));
      return { scope: "platform" as const, items, desensitized: false };
    }
    if (!who.tenant) {
      requirePlatformPermission(who.auth, "platform.tenants.read");
      throw badRequest("当前域名未绑定店铺，总部请使用 scope=platform 并指定 tenantId");
    }
    await requireTenantPermission(prisma, who.tenant, who.auth, "settings.manage");
    if (query.scope === "subtree") {
      const descendants = await descendantTenantIds(who.tenant);
      const own = await tenantMonitorItems(who.tenant.id);
      const items: Record<string, unknown>[] = [...own];
      for (const tenantId of descendants.slice(0, 200)) {
        for (const item of await tenantMonitorItems(tenantId)) {
          items.push(desensitizeItem(item as unknown as Record<string, unknown>));
        }
      }
      return { scope: "subtree" as const, items, desensitized: true };
    }
    if (query.tenantId && query.tenantId !== who.tenant.id) {
      requirePlatformPermission(who.auth, "platform.tenants.read");
    }
    return {
      scope: "tenant" as const,
      items: await tenantMonitorItems(who.tenant.id),
      desensitized: false,
    };
  }

  app.get("/v1/domain-center/monitor", async (req) => {
    const who = await actor(req, false);
    const query = scopeQuery.parse(req.query);
    const { scope, items, desensitized } = await scopedItems(who, query);
    const summary = {
      total: items.length,
      healthy: 0, warning: 0, critical: 0, unknown: 0,
      monitored: 0, openAlerts: 0,
    };
    for (const item of items as Array<Record<string, unknown>>) {
      const cfg = item.config as Record<string, unknown> | null;
      if (cfg?.enabled) summary.monitored += 1;
      summary.openAlerts += Number(item.openAlerts ?? 0);
      const status = String(cfg?.lastStatus ?? "UNKNOWN");
      if (status === "HEALTHY") summary.healthy += 1;
      else if (status === "WARNING") summary.warning += 1;
      else if (status === "CRITICAL") summary.critical += 1;
      else summary.unknown += 1;
    }
    return { scope, desensitized, summary, items };
  });

  app.get("/v1/domain-center/monitor/:id", async (req) => {
    const who = await actor(req, false);
    const { id } = idParam.parse(req.params);
    const { domain, level } = await loadDomainAccess(who, id, false);
    const data = await withTenantTransaction(prisma, domain.tenantId, async (tx) => {
      const [monitorConfig, checks, alerts] = await Promise.all([
        tx.domainMonitorConfig.findUnique({ where: { domainId: domain.id } }),
        tx.domainMonitorCheck.findMany({
          where: { tenantId: domain.tenantId, domainId: domain.id },
          orderBy: { checkedAt: "desc" },
          take: 50,
        }),
        tx.domainMonitorAlert.findMany({
          where: { tenantId: domain.tenantId, domainId: domain.id },
          orderBy: { lastSeenAt: "desc" },
          take: 100,
        }),
      ]);
      return { monitorConfig, checks, alerts };
    });
    const { verificationToken: _t, verificationTokenHash: _h, ...safeDomain } = domain;
    if (level === "desensitized") {
      return {
        desensitized: true,
        domain: safeDomain,
        config: data.monitorConfig
          ? {
              enabled: data.monitorConfig.enabled,
              intervalMinutes: data.monitorConfig.intervalMinutes,
              lastCheckAt: data.monitorConfig.lastCheckAt,
              nextCheckAt: data.monitorConfig.nextCheckAt,
              lastStatus: data.monitorConfig.lastStatus,
              consecutiveFailures: data.monitorConfig.consecutiveFailures,
            }
          : null,
        checks: data.checks.map((check) => ({
          id: check.id,
          overallStatus: check.overallStatus,
          dnsStatus: check.dnsStatus,
          sslStatus: check.sslStatus,
          httpStatusCode: check.httpStatusCode,
          responseTimeMs: check.responseTimeMs,
          seoScore: check.seoScore,
          checkedAt: check.checkedAt,
        })),
        openAlerts: data.alerts.filter((row) => row.status !== "RESOLVED").length,
      };
    }
    return {
      desensitized: false,
      domain: safeDomain,
      config: data.monitorConfig,
      defaultConfig: DEFAULT_MONITOR_CONFIG,
      checks: data.checks,
      alerts: data.alerts,
    };
  });

  app.put("/v1/domain-center/monitor/:id/config", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const body = configBody.parse(req.body ?? {});
    const { domain } = await loadDomainAccess(who, id, true);
    const data: Record<string, unknown> = { ...body };
    if (body.httpPath !== undefined) data.httpPath = validateMonitorHttpPath(body.httpPath);
    if (body.keyword !== undefined) data.keyword = body.keyword?.trim() || null;
    const saved = await withTenantTransaction(prisma, domain.tenantId, async (tx) => {
      const existing = await tx.domainMonitorConfig.findUnique({ where: { domainId: domain.id } });
      const enabled = (data.enabled as boolean | undefined) ?? existing?.enabled ?? true;
      const interval = (data.intervalMinutes as number | undefined) ?? existing?.intervalMinutes ?? DEFAULT_MONITOR_CONFIG.intervalMinutes;
      if (existing) {
        return tx.domainMonitorConfig.update({
          where: { id: existing.id },
          data: {
            ...data,
            nextCheckAt: enabled
              ? (existing.nextCheckAt && existing.enabled ? existing.nextCheckAt : new Date())
              : existing.nextCheckAt,
            updatedByUserId: who.auth.user.id,
          } as Prisma.DomainMonitorConfigUncheckedUpdateInput,
        });
      }
      return tx.domainMonitorConfig.create({
        data: {
          tenantId: domain.tenantId,
          domainId: domain.id,
          ...DEFAULT_MONITOR_CONFIG,
          ...data,
          nextCheckAt: enabled ? new Date() : null,
          createdByUserId: who.auth.user.id,
          updatedByUserId: who.auth.user.id,
        } as Prisma.DomainMonitorConfigUncheckedCreateInput,
      });
      void interval;
    });
    await audit(who, domain.tenantId, "domain.monitor_config_updated", domain.id, {
      hostname: domain.hostname,
      enabled: saved.enabled,
      intervalMinutes: saved.intervalMinutes,
    });
    return { ok: true, config: saved };
  });

  app.post("/v1/domain-center/monitor/:id/check", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const { domain } = await loadDomainAccess(who, id, true);
    const { check, result, config: monitorConfig } = await runCheckAndPersist({
      domain,
      trigger: "MANUAL",
      actorId: who.auth.user.id,
    });
    await audit(who, domain.tenantId, "domain.monitor_checked", domain.id, {
      hostname: domain.hostname,
      overallStatus: result.overallStatus,
    });
    return {
      ok: result.ok,
      overallStatus: result.overallStatus,
      detail: result.detail,
      alerts: result.alerts,
      check,
      config: monitorConfig,
      message: result.ok
        ? `${domain.hostname} 监控检测全部通过`
        : `${domain.hostname} 监控检测未全部通过（${result.overallStatus}），请按检测项处理`,
    };
  });

  app.get("/v1/domain-center/monitor/:id/checks", async (req) => {
    const who = await actor(req, false);
    const { id } = idParam.parse(req.params);
    const query = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
    const { domain, level } = await loadDomainAccess(who, id, false);
    const checks = await withTenantTransaction(prisma, domain.tenantId, (tx) =>
      tx.domainMonitorCheck.findMany({
        where: { tenantId: domain.tenantId, domainId: domain.id },
        orderBy: { checkedAt: "desc" },
        take: query.limit,
      }),
    );
    return {
      items: level === "desensitized"
        ? checks.map((check) => ({ ...check, detail: null }))
        : checks,
    };
  });

  app.get("/v1/domain-center/monitor/alerts/list", async (req) => {
    const who = await actor(req, false);
    const query = scopeQuery
      .extend({ status: z.enum(["OPEN", "ACKNOWLEDGED", "RESOLVED", "ALL"]).default("OPEN") })
      .parse(req.query);
    const tenantIds: Array<{ id: string; desensitized: boolean }> = [];
    if (query.scope === "platform") {
      requirePlatformPermission(who.auth, "platform.tenants.read");
      const ids = query.tenantId
        ? [query.tenantId]
        : [...new Set((await prisma.tenantDomain.findMany({ select: { tenantId: true }, take: 5000 })).map((row) => row.tenantId))].slice(0, 500);
      tenantIds.push(...ids.map((id) => ({ id, desensitized: false })));
    } else {
      if (!who.tenant) throw badRequest("当前域名未绑定店铺");
      await requireTenantPermission(prisma, who.tenant, who.auth, "settings.manage");
      tenantIds.push({ id: who.tenant.id, desensitized: false });
      if (query.scope === "subtree") {
        for (const id of (await descendantTenantIds(who.tenant)).slice(0, 200)) {
          tenantIds.push({ id, desensitized: true });
        }
      }
    }
    const items: Record<string, unknown>[] = [];
    for (const entry of tenantIds) {
      const rows = await withTenantTransaction(prisma, entry.id, (tx) =>
        tx.domainMonitorAlert.findMany({
          where: {
            tenantId: entry.id,
            ...(query.status === "ALL" ? {} : { status: query.status }),
          },
          orderBy: { lastSeenAt: "desc" },
          take: 200,
        }),
      );
      for (const row of rows) {
        items.push(
          entry.desensitized
            ? { id: row.id, tenantId: row.tenantId, domainId: row.domainId, type: row.type, severity: row.severity, status: row.status, occurrences: row.occurrences, lastSeenAt: row.lastSeenAt, desensitized: true }
            : { ...row },
        );
      }
    }
    items.sort((a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)));
    return { scope: query.scope, items: items.slice(0, 500) };
  });

  async function handleAlert(who: Actor, req: FastifyRequest, action: "acknowledge" | "resolve") {
    const { id } = idParam.parse(req.params);
    const body = z.object({ note: z.string().trim().max(500).optional() }).strict().parse(req.body ?? {});
    // 先定位告警所属域名再按域名权限判定（上级分店写操作一律拒绝）。
    const tenantIds = [...new Set((await prisma.tenantDomain.findMany({ select: { tenantId: true }, take: 5000 })).map((row) => row.tenantId))];
    let found: { tenantId: string; domainId: string } | null = null;
    const searchIds = who.tenant && !who.isPlatformManager ? [who.tenant.id] : tenantIds.slice(0, 500);
    for (const tenantId of searchIds) {
      const row = await withTenantTransaction(prisma, tenantId, (tx) =>
        tx.domainMonitorAlert.findFirst({ where: { id, tenantId }, select: { tenantId: true, domainId: true } }),
      );
      if (row) { found = row; break; }
    }
    if (!found) throw notFound("监控告警不存在");
    const { domain } = await loadDomainAccess(who, found.domainId, true);
    const now = new Date();
    const updated = await withTenantTransaction(prisma, domain.tenantId, async (tx) => {
      const alert = await tx.domainMonitorAlert.findFirst({ where: { id, tenantId: domain.tenantId } });
      if (!alert) throw notFound("监控告警不存在");
      if (alert.status === "RESOLVED") throw conflict("告警已解决，不能重复处理");
      return tx.domainMonitorAlert.update({
        where: { id: alert.id },
        data:
          action === "acknowledge"
            ? { status: "ACKNOWLEDGED", acknowledgedByUserId: who.auth.user.id, acknowledgedAt: now }
            : {
                status: "RESOLVED",
                dedupeKey: null,
                resolvedByUserId: who.auth.user.id,
                resolvedAt: now,
                resolutionNote: body.note ?? "管理员手动解决",
              },
      });
    });
    await audit(who, domain.tenantId, `domain.monitor_alert_${action === "acknowledge" ? "acknowledged" : "resolved"}`, domain.id, {
      hostname: domain.hostname,
      alertId: id,
    });
    return { ok: true, alert: updated };
  }

  app.post("/v1/domain-center/monitor/alerts/:id/acknowledge", async (req) => {
    const who = await actor(req, true);
    return handleAlert(who, req, "acknowledge");
  });
  app.post("/v1/domain-center/monitor/alerts/:id/resolve", async (req) => {
    const who = await actor(req, true);
    return handleAlert(who, req, "resolve");
  });

  /**
   * 后台任务入口（Worker 内部密钥）：逐租户领取到期配置并真实探测。
   * 租约（leaseUntil/leaseToken）防多 Worker 并发重复执行同一域名；
   * 单域名失败只记该域名结果，不中断整批。
   */
  app.post("/internal/domain-monitor/run-due", async (req) => {
    if (!internalSecretMatches(req.headers["x-llx-internal-secret"], config.workerInternalSecret)) {
      throw new AppError(401, "UNAUTHORIZED", "内部监控接口未授权");
    }
    const body = z.object({ limit: z.number().int().min(1).max(200).default(50) }).strict().parse(req.body ?? {});
    const now = new Date();
    const tenantIds = [
      ...new Set(
        (
          await prisma.tenantDomain.findMany({
            where: { domainStatus: { notIn: ["UNBOUND", "REJECTED"] } },
            select: { tenantId: true },
            take: 5000,
          })
        ).map((row) => row.tenantId),
      ),
    ].slice(0, 500);
    let claimed = 0;
    let healthy = 0;
    let warning = 0;
    let critical = 0;
    let failed = 0;
    const results: Array<Record<string, unknown>> = [];
    for (const tenantId of tenantIds) {
      if (claimed >= body.limit) break;
      const due = await withTenantTransaction(prisma, tenantId, (tx) =>
        tx.domainMonitorConfig.findMany({
          where: {
            tenantId,
            enabled: true,
            OR: [{ nextCheckAt: null }, { nextCheckAt: { lte: now } }],
            AND: [{ OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] }],
          },
          orderBy: { nextCheckAt: "asc" },
          take: body.limit - claimed,
        }),
      );
      for (const row of due) {
        const leaseToken = randomUUID();
        const lease = await withTenantTransaction(prisma, tenantId, (tx) =>
          tx.domainMonitorConfig.updateMany({
            where: {
              id: row.id,
              tenantId,
              enabled: true,
              OR: [{ leaseUntil: null }, { leaseUntil: { lte: new Date() } }],
            },
            data: { leaseToken, leaseUntil: new Date(Date.now() + 5 * 60_000) },
          }),
        );
        if (lease.count !== 1) continue;
        claimed += 1;
        const domain = await prisma.tenantDomain.findUnique({ where: { id: row.domainId } });
        if (!domain || domain.domainStatus === "UNBOUND" || domain.domainStatus === "REJECTED") {
          await withTenantTransaction(prisma, tenantId, (tx) =>
            tx.domainMonitorConfig.updateMany({
              where: { id: row.id, leaseToken },
              data: { leaseToken: null, leaseUntil: null, nextCheckAt: new Date(Date.now() + row.intervalMinutes * 60_000) },
            }),
          );
          continue;
        }
        try {
          const { result } = await runCheckAndPersist({ domain, trigger: "SCHEDULED" });
          if (result.overallStatus === "HEALTHY") healthy += 1;
          else if (result.overallStatus === "WARNING") warning += 1;
          else if (result.overallStatus === "CRITICAL") critical += 1;
          results.push({ domainId: domain.id, hostname: domain.hostname, overallStatus: result.overallStatus });
        } catch (error) {
          failed += 1;
          await withTenantTransaction(prisma, tenantId, (tx) =>
            tx.domainMonitorConfig.updateMany({
              where: { id: row.id, leaseToken },
              data: {
                leaseToken: null,
                leaseUntil: null,
                nextCheckAt: new Date(Date.now() + 5 * 60_000),
              },
            }),
          ).catch(() => undefined);
          results.push({
            domainId: domain.id,
            hostname: domain.hostname,
            overallStatus: "ERROR",
            error: error instanceof Error ? error.message.slice(0, 200) : "检测失败",
          });
        }
      }
    }
    return { ok: failed === 0, claimed, healthy, warning, critical, failed, results };
  });
}
