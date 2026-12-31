import { resolve4, resolve6, resolveCname, resolveTxt } from "node:dns/promises";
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
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import {
  allocateSystemHostname,
  assertSuffixChangeKeepsEnabled,
  buildDomainPoolConfig,
  evaluateWildcardDns,
  assertSystemDomainSuffix,
  assertCanRequestTransfer,
  assertCanReviewTransfer,
  assertHostname,
  buildDomainSeo,
  checkDomainQuota,
  effectivePolicy,
  evaluateDnsRecords,
  generateVerificationToken,
  hashVerificationToken,
  initialDomainStatus,
  isLocalHostname,
  isUnderSuffix,
  isVerificationTokenExpired,
  normalizeHostname,
  normalizeSuffixPurpose,
  planDomainDelete,
  planFreeze,
  planPrimarySwitch,
  planUnbind,
  planUnfreeze,
  resolveDomainRedirect,
  selectSystemDomainSuffix,
  statusAfterReviewApproval,
  statusAfterVerification,
  summarizeDomains,
  summarizeStoreOpening,
  txtRecordsMatchTokenHash,
  validateDomainSeo,
  validateSystemLabel,
  verificationTxtHost,
  withDnsTimeout,
  type DomainPolicyLike,
} from "../domain-service.js";
import { loadAllSuffixOptions, loadSuffixOptions, serializeSuffixOption } from "../domain-suffixes.js";
import { AppError, badRequest, conflict, notFound } from "../errors.js";
import { tryResolveTenant } from "../tenant.js";
import { merchantShopTenantIds } from "../store-access.js";
import { applyAutoDomainSsl, checkDomainSslActual } from "../domain-ssl-service.js";

/**
 * 分店域名管理中心。
 * 作用域：分店（租户成员 settings.manage）只能管理本店域名；
 * 总部（平台管理员 platform.tenants.read/manage）可跨店管理、审核、冻结与改策略。
 * 旧接口 /v1/admin/domains 保留兼容，但令牌同样只存哈希（见 multitenant.ts）。
 */

type TenantSummary = {
  id: string;
  name: string;
  slug: string;
  status: string;
  parentTenantId?: string | null;
  depth?: number;
  createdAt?: Date;
  parentTenant?: { id: string; name: string; slug: string } | null;
  merchantShop?: { id: string } | null;
  storeSubscription?: {
    planCode: string;
    cycle: string;
    status: string;
    currentPeriodStart: Date;
    currentPeriodEnd: Date;
    graceEndsAt: Date | null;
    autoRenew: boolean;
  } | null;
};

type DomainWithTenant = TenantDomain & { tenant?: TenantSummary | null };

const tenantSummarySelect = {
  id: true,
  name: true,
  slug: true,
  status: true,
  parentTenantId: true,
  depth: true,
  createdAt: true,
  parentTenant: { select: { id: true, name: true, slug: true } },
  merchantShop: { select: { id: true } },
  storeSubscription: {
    select: {
      planCode: true, cycle: true, status: true,
      currentPeriodStart: true, currentPeriodEnd: true,
      graceEndsAt: true, autoRenew: true,
    },
  },
} as const;

/** 下级分站开通/到期状态：总部与上级在域名列表直接可见，不必另查订阅。 */
function storeOpeningOf(tenant: TenantSummary | null | undefined) {
  if (!tenant) return null;
  const summary = summarizeStoreOpening({
    tenantStatus: tenant.status,
    parentTenantId: tenant.parentTenantId ?? null,
    isMerchantShop: Boolean(tenant.merchantShop),
    tenantCreatedAt: tenant.createdAt ?? null,
    subscription: tenant.storeSubscription ?? null,
  });
  return {
    tenantId: tenant.id,
    name: tenant.name,
    slug: tenant.slug,
    tenantStatus: tenant.status,
    parentTenantId: tenant.parentTenantId ?? null,
    parentName: tenant.parentTenant?.name ?? null,
    parentSlug: tenant.parentTenant?.slug ?? null,
    depth: tenant.depth ?? 0,
    kind: tenant.merchantShop ? "MERCHANT" : tenant.parentTenantId ? "BRANCH" : "MAIN",
    ...summary,
  };
}

interface Actor {
  auth: AuthContext;
  tenant: Tenant | null;
  isPlatformReader: boolean;
  isPlatformManager: boolean;
}

const idParam = z.object({ id: z.string().min(1).max(128) });
const optionalTenantId = z.string().min(1).max(128).optional();

function serializeDomain(domain: DomainWithTenant) {
  // 永不回显明文令牌或令牌哈希。
  const { verificationToken: _token, verificationTokenHash: _hash, tenant, ...rest } = domain;
  // dnsStatus/status 别名与前端字段对齐，避免已检测结果显示“未返回”。
  return {
    ...rest,
    status: domain.domainStatus,
    dnsStatus: domain.lastDnsStatus,
    tenant: tenant
      ? { id: tenant.id, name: tenant.name, slug: tenant.slug, status: tenant.status }
      : null,
    store: storeOpeningOf(tenant),
  };
}

export function registerDomainCenterRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
  platformPrisma: PrismaClient = prisma,
): void {
  // Merchant 表 RLS 会让普通连接的 merchantShop 关系为空，商家误判分站；
  // 用平台连接窄查 shopTenantId 回填分类（调用方已做权限校验）。
  async function enrichMerchantShops<T extends { tenant?: TenantSummary | null }>(domains: T[]): Promise<T[]> {
    const ids = [...new Set(domains.map((d) => d.tenant?.id).filter((v): v is string => Boolean(v)))];
    const merchantIds = await merchantShopTenantIds(platformPrisma, ids);
    for (const d of domains) if (d.tenant && merchantIds.has(d.tenant.id)) d.tenant.merchantShop = { id: "merchant" };
    return domains;
  }
  async function enrichStoreTenants<T extends TenantSummary>(tenants: T[]): Promise<T[]> {
    const merchantIds = await merchantShopTenantIds(platformPrisma, tenants.map((t) => t.id));
    for (const t of tenants) if (merchantIds.has(t.id)) t.merchantShop = { id: "merchant" };
    return tenants;
  }
  async function loadPolicy(): Promise<{ policy: DomainPolicyLike; persisted: boolean }> {
    const row = await prisma.domainPolicy.findUnique({ where: { id: 1 } });
    return { policy: effectivePolicy(row, config.domainSystemSuffix), persisted: Boolean(row) };
  }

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

  /** 解析目标租户：分店只能是本店；指定其他租户或无当前店铺时必须总部权限。 */
  async function resolveTargetTenant(
    who: Actor,
    tenantId: string | undefined,
    write: boolean,
  ): Promise<Tenant> {
    if (tenantId && tenantId !== who.tenant?.id) {
      requirePlatformPermission(who.auth, write ? "platform.tenants.manage" : "platform.tenants.read");
      const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
      if (!tenant) throw notFound("目标店铺不存在");
      return tenant;
    }
    if (!who.tenant) {
      requirePlatformPermission(who.auth, write ? "platform.tenants.manage" : "platform.tenants.read");
      throw badRequest("当前域名未绑定店铺，总部操作请指定 tenantId");
    }
    // 总部只读角色（platform.tenants.read）可读任意店域名；写操作仍需
    // 总部管理权限或本店 settings.manage，不能只凭只读权限写入。
    const platformAllowed = write ? who.isPlatformManager : who.isPlatformReader;
    if (!platformAllowed) {
      await requireTenantPermission(prisma, who.tenant, who.auth, "settings.manage");
    }
    return who.tenant;
  }

  async function loadDomain(
    who: Actor,
    id: string,
    options: { write: boolean; platformOnly?: boolean },
  ): Promise<DomainWithTenant> {
    const domain = await prisma.tenantDomain.findUnique({
      where: { id },
      include: { tenant: { select: tenantSummarySelect } },
    });
    if (!domain) throw notFound("域名不存在");
    await enrichMerchantShops([domain]);
    if (options.platformOnly) {
      requirePlatformPermission(
        who.auth,
        options.write ? "platform.tenants.manage" : "platform.tenants.read",
      );
      return domain;
    }
    if (domain.tenantId === who.tenant?.id) {
      const platformAllowed = options.write ? who.isPlatformManager : who.isPlatformReader;
      if (!platformAllowed) {
        await requireTenantPermission(prisma, who.tenant, who.auth, "settings.manage");
      }
      return domain;
    }
    requirePlatformPermission(
      who.auth,
      options.write ? "platform.tenants.manage" : "platform.tenants.read",
    );
    return domain;
  }

  async function recordEvent(
    tx: Prisma.TransactionClient,
    input: {
      tenantId: string;
      domainId: string;
      eventType: string;
      actorId: string;
      fromStatus?: string | null;
      toStatus?: string | null;
      detail?: Record<string, unknown>;
    },
  ): Promise<void> {
    await tx.domainEvent.create({
      data: {
        tenantId: input.tenantId,
        domainId: input.domainId,
        eventType: input.eventType,
        actorType: "USER",
        actorId: input.actorId,
        fromStatus: input.fromStatus ?? null,
        toStatus: input.toStatus ?? null,
        detail: (input.detail ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });
  }

  async function audit(
    who: Actor,
    tenantId: string,
    action: string,
    domainId: string,
    detail?: Record<string, unknown>,
  ): Promise<void> {
    await writeTenantAudit(prisma, tenantId, who.auth.user.id, action, "TenantDomain", domainId, detail);
    if (who.isPlatformManager) {
      await writePlatformAudit(prisma, who.auth.user.id, action, "TenantDomain", domainId, {
        tenantId,
        ...detail,
      });
    }
  }

  function issueToken(policy: DomainPolicyLike): { token: string; hash: string; expiresAt: Date } {
    const token = generateVerificationToken();
    return {
      token,
      hash: hashVerificationToken(token),
      expiresAt: new Date(Date.now() + policy.verificationTokenTtlHours * 3_600_000),
    };
  }

  function dnsInstructions(hostname: string, token: string) {
    return {
      dnsRecord: { type: "TXT", host: verificationTxtHost(hostname), value: token },
      cnameRecord: config.domainCnameTarget
        ? { type: "CNAME", host: hostname, value: config.domainCnameTarget }
        : null,
      cnameConfigured: Boolean(config.domainCnameTarget),
      note: config.domainCnameTarget
        ? "请添加 TXT 记录完成所有权验证，并将域名 CNAME 指向平台接入域名"
        : "请添加 TXT 记录完成所有权验证；平台 CNAME 接入域名尚未配置（DOMAIN_CNAME_TARGET），接入指向请联系总部确认",
    };
  }

  async function tenantDomains(tenantId: string): Promise<TenantDomain[]> {
    return prisma.tenantDomain.findMany({ where: { tenantId }, orderBy: { createdAt: "asc" } });
  }

  /** 在租户事务内更新域名并写 DomainEvent（RLS 上下文 = 域名所属租户）。 */
  async function mutateDomain(
    who: Actor,
    domain: DomainWithTenant,
    eventType: string,
    data: Prisma.TenantDomainUncheckedUpdateInput,
    detail?: Record<string, unknown>,
  ): Promise<TenantDomain> {
    const updated = await withTenantTransaction(prisma, domain.tenantId, async (tx) => {
      const row = await tx.tenantDomain.update({ where: { id: domain.id }, data });
      await recordEvent(tx, {
        tenantId: domain.tenantId,
        domainId: domain.id,
        eventType,
        actorId: who.auth.user.id,
        fromStatus: domain.domainStatus,
        toStatus: row.domainStatus,
        detail,
      });
      return row;
    });
    await audit(who, domain.tenantId, `domain.${eventType.toLowerCase()}`, domain.id, {
      hostname: domain.hostname,
      ...detail,
    });
    return updated;
  }

  /* ---------------- 核心动作（单条与批量共用） ---------------- */

  async function doFreeze(who: Actor, domain: DomainWithTenant, reason?: string) {
    const plan = planFreeze(domain);
    const siblings = await tenantDomains(domain.tenantId);
    const updated = await withTenantTransaction(prisma, domain.tenantId, async (tx) => {
      const row = await tx.tenantDomain.update({
        where: { id: domain.id },
        data: {
          domainStatus: "FROZEN",
          isPrimary: false,
          frozenAt: new Date(),
          frozenReason: reason ?? null,
        },
      });
      let promotedId: string | null = null;
      if (plan.clearPrimary) {
        const candidate = siblings
          .filter((d) => d.id !== domain.id && d.domainStatus === "ACTIVE" && d.verificationStatus === "VERIFIED" && !d.isPrimary)
          .sort((a, b) => (a.activatedAt?.getTime() ?? a.createdAt.getTime()) - (b.activatedAt?.getTime() ?? b.createdAt.getTime()))[0];
        if (candidate) {
          await tx.tenantDomain.update({ where: { id: candidate.id }, data: { isPrimary: true } });
          promotedId = candidate.id;
        }
      }
      await recordEvent(tx, {
        tenantId: domain.tenantId, domainId: domain.id, eventType: "FROZEN",
        actorId: who.auth.user.id, fromStatus: domain.domainStatus, toStatus: "FROZEN",
        detail: { reason: reason ?? null, promotedDomainId: promotedId },
      });
      return row;
    });
    await audit(who, domain.tenantId, "domain.frozen", domain.id, { hostname: domain.hostname, reason });
    return updated;
  }

  async function doUnfreeze(who: Actor, domain: DomainWithTenant) {
    const plan = planUnfreeze(domain);
    return mutateDomain(who, domain, "UNFROZEN", {
      domainStatus: plan.nextStatus,
      frozenAt: null,
      frozenReason: null,
      activatedAt: plan.nextStatus === "ACTIVE" ? (domain.activatedAt ?? new Date()) : domain.activatedAt,
    });
  }

  async function doUnbind(who: Actor, domain: DomainWithTenant, force: boolean) {
    if (force) requirePlatformPermission(who.auth, "platform.tenants.manage");
    const siblings = await tenantDomains(domain.tenantId);
    const plan = planUnbind(siblings, domain.id, { force });
    const updated = await withTenantTransaction(prisma, domain.tenantId, async (tx) => {
      if (plan.promoteDomainId) {
        await tx.tenantDomain.update({ where: { id: domain.id }, data: { isPrimary: false } });
        await tx.tenantDomain.update({ where: { id: plan.promoteDomainId }, data: { isPrimary: true } });
      }
      const row = await tx.tenantDomain.update({
        where: { id: domain.id },
        data: { domainStatus: "UNBOUND", isPrimary: false, unboundAt: new Date() },
      });
      await recordEvent(tx, {
        tenantId: domain.tenantId, domainId: domain.id, eventType: "UNBOUND",
        actorId: who.auth.user.id, fromStatus: domain.domainStatus, toStatus: "UNBOUND",
        detail: { force, promotedDomainId: plan.promoteDomainId },
      });
      return row;
    });
    await audit(who, domain.tenantId, "domain.unbound", domain.id, { hostname: domain.hostname, force });
    return updated;
  }

  async function doCheckDns(who: Actor, domain: DomainWithTenant) {
    const target = config.domainCnameTarget ?? null;
    // 未绑定/已解绑域名明确失败，不做“检测成功”假象。
    if (domain.domainStatus === "UNBOUND") {
      const detail = {
        configured: Boolean(target),
        expectedTarget: target,
        records: [] as string[],
        aRecords: [] as string[],
        aaaaRecords: [] as string[],
        detail: "域名未绑定（已解绑），请先重新绑定并完成所有权验证后再检测 DNS",
      };
      const updated = await mutateDomain(who, domain, "DNS_CHECKED", {
        lastDnsStatus: "NOT_FOUND",
        lastDnsCheckedAt: new Date(),
        lastDnsDetail: detail as Prisma.InputJsonValue,
      }, { dnsStatus: "NOT_FOUND" });
      return { ...detail, ok: false, status: "NOT_FOUND" as const, domain: serializeDomain(updated) };
    }
    // 真实解析 CNAME/A/AAAA：任一查询的 ENOTFOUND/ENODATA 记为空记录，
    // 其他错误记为查询失败；三者皆空即未解析，明确 NOT_FOUND。
    const query = async (fn: () => Promise<string[]>): Promise<{ records: string[]; error: string | null }> => {
      try {
        return { records: await withDnsTimeout(fn()), error: null };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "ERROR";
        if (code === "ENOTFOUND" || code === "ENODATA") return { records: [], error: null };
        return { records: [], error: code };
      }
    };
    const [cname, a, aaaa] = await Promise.all([
      query(() => resolveCname(domain.hostname)),
      query(() => resolve4(domain.hostname)),
      query(() => resolve6(domain.hostname)),
    ]);
    const dnsError = cname.error ?? a.error ?? aaaa.error;
    const hasRecords = cname.records.length + a.records.length + aaaa.records.length > 0;
    const evaluated = dnsError && !hasRecords
      ? { status: "ERROR" as const, matched: null, detail: `DNS 查询失败（${dnsError}），请稍后重试` }
      : evaluateDnsRecords({
          cnameRecords: cname.records,
          aRecords: a.records,
          aaaaRecords: aaaa.records,
          expectedTarget: target,
          platformAddresses: config.domainPlatformIps ?? [],
        });
    const unverified = domain.verificationStatus !== "VERIFIED" && !domain.verified;
    const detail = {
      configured: Boolean(target),
      expectedTarget: target,
      records: cname.records,
      aRecords: a.records,
      aaaaRecords: aaaa.records,
      detail: unverified
        ? `${evaluated.detail}；注意：该域名尚未完成所有权验证，未绑定生效前不会解析到店铺`
        : evaluated.detail,
      apexNote:
        domain.hostname.split(".").length === 2
          ? "根域名通常不能设置 CNAME，请使用 DNS 服务商的 ALIAS/ANAME 或改用 www 子域名"
          : null,
    };
    const updated = await mutateDomain(who, domain, "DNS_CHECKED", {
      lastDnsStatus: evaluated.status,
      lastDnsCheckedAt: new Date(),
      lastDnsDetail: detail as Prisma.InputJsonValue,
    }, { dnsStatus: evaluated.status });
    return { ...detail, ok: evaluated.status === "OK", status: evaluated.status, domain: serializeDomain(updated) };
  }

  async function doCheckSsl(who: Actor, domain: DomainWithTenant) {
    const { policy } = await loadPolicy();
    if (isLocalHostname(domain.hostname)) {
      return {
        ok: false,
        checked: false,
        status: domain.sslStatus,
        detail: "本地域名不做 TLS 检测，也不会签发证书",
        domain: serializeDomain(domain),
      };
    }
    // 实际状态检测：TLS 实测优先，证书文件实测兜底；声明开关
    // WILDCARD_SSL_READY 不作为生效依据，实测未通过如实记 INVALID。
    const result = await checkDomainSslActual(domain.hostname, {
      certPath: config.wildcardSslCertPath ?? null,
      declaredReady: config.wildcardSslReady,
      warningDays: policy.sslExpiryWarningDays,
      failureStatus: "INVALID",
    });
    const detail = {
      mode: "manual-check",
      source: result.source,
      daysRemaining: result.daysRemaining,
      authorized: result.authorized,
      authorizationError: result.authorizationError,
      subjectAltName: result.subjectAltName,
      detail: result.detail,
      note: result.detail,
    };
    const updated = await mutateDomain(who, domain, "SSL_CHECKED", {
      sslStatus: result.status,
      sslExpiresAt: result.sslExpiresAt,
      sslIssuer: result.sslIssuer,
      sslLastCheckedAt: result.checkedAt,
      lastSslDetail: detail as Prisma.InputJsonValue,
    }, { sslStatus: result.status, source: result.source });
    return {
      ok: result.ok,
      checked: true,
      status: result.status,
      sslExpiresAt: result.sslExpiresAt,
      sslIssuer: result.sslIssuer,
      ...detail,
      domain: serializeDomain(updated),
    };
  }

  /** 开通/分配后自动 SSL：实测回写，失败只记 PENDING+原因，不阻断开通。 */
  async function autoSsl(domain: { id: string; tenantId: string; hostname: string }, actorId: string) {
    const { policy } = await loadPolicy();
    return applyAutoDomainSsl(prisma, domain, {
      certPath: config.wildcardSslCertPath ?? null,
      declaredReady: config.wildcardSslReady,
      warningDays: policy.sslExpiryWarningDays,
      actorId,
    });
  }

  /**
   * 删除域名（硬删除）：连同域名事件与监控配置/记录/告警一并清除，
   * 指向它的旧域名跳转自动解除；主域名删除按计划提升候选。
   * force 仅总部可用（删唯一主域名）。审计记录保留在平台/租户审计中。
   */
  async function doDeleteDomain(who: Actor, domain: DomainWithTenant, force: boolean) {
    if (force) requirePlatformPermission(who.auth, "platform.tenants.manage");
    const siblings = await tenantDomains(domain.tenantId);
    const plan = planDomainDelete(siblings, domain.id, { force });
    await withTenantTransaction(prisma, domain.tenantId, async (tx) => {
      await tx.tenantDomain.updateMany({
        where: { redirectToDomainId: domain.id },
        data: { redirectToDomainId: null },
      });
      await tx.domainMonitorAlert.deleteMany({ where: { domainId: domain.id, tenantId: domain.tenantId } });
      await tx.domainMonitorCheck.deleteMany({ where: { domainId: domain.id, tenantId: domain.tenantId } });
      await tx.domainMonitorConfig.deleteMany({ where: { domainId: domain.id, tenantId: domain.tenantId } });
      await tx.domainEvent.deleteMany({ where: { domainId: domain.id, tenantId: domain.tenantId } });
      await tx.tenantDomain.delete({ where: { id: domain.id } });
      if (plan.promoteDomainId) {
        await tx.tenantDomain.update({
          where: { id: plan.promoteDomainId },
          data: { isPrimary: true },
        });
      }
    });
    await audit(who, domain.tenantId, "domain.deleted", domain.id, {
      hostname: domain.hostname,
      domainType: domain.domainType,
      wasPrimary: plan.wasPrimary,
      promotedDomainId: plan.promoteDomainId,
      force,
    });
    return {
      deleted: true,
      id: domain.id,
      hostname: domain.hostname,
      wasPrimary: plan.wasPrimary,
      promotedDomainId: plan.promoteDomainId,
      remainingCount: plan.remainingCount,
    };
  }

  /* ---------------- 查询：summary / list / stats ---------------- */

  const scopeQuery = z.object({
    scope: z.enum(["tenant", "platform"]).default("tenant"),
    tenantId: optionalTenantId,
  });

  async function scopedDomains(
    who: Actor,
    query: z.infer<typeof scopeQuery>,
  ): Promise<{ scope: "tenant" | "platform"; tenant: Tenant | null; domains: DomainWithTenant[] }> {
    if (query.scope === "platform") {
      requirePlatformPermission(who.auth, "platform.tenants.read");
      const domains = await prisma.tenantDomain.findMany({
        where: query.tenantId ? { tenantId: query.tenantId } : undefined,
        include: { tenant: { select: tenantSummarySelect } },
        orderBy: [{ tenantId: "asc" }, { createdAt: "asc" }],
        take: 5000,
      });
      return { scope: "platform", tenant: null, domains: await enrichMerchantShops(domains) };
    }
    const tenant = await resolveTargetTenant(who, query.tenantId, false);
    const domains = await prisma.tenantDomain.findMany({
      where: { tenantId: tenant.id },
      include: { tenant: { select: tenantSummarySelect } },
      orderBy: { createdAt: "asc" },
    });
    return { scope: "tenant", tenant, domains: await enrichMerchantShops(domains) };
  }

  app.get("/v1/domain-center/summary", async (req) => {
    const who = await actor(req, false);
    const query = scopeQuery.parse(req.query);
    const { scope, tenant, domains } = await scopedDomains(who, query);
    const { policy } = await loadPolicy();
    const summary = summarizeDomains(domains, {
      sslWarningDays: policy.sslExpiryWarningDays,
      domainWarningDays: policy.domainExpiryWarningDays,
    });
    return {
      scope,
      tenant: tenant ? { id: tenant.id, name: tenant.name, slug: tenant.slug } : null,
      total: summary.total,
      byStatus: summary.byStatus,
      byType: summary.byType,
      byVerification: summary.byVerification,
      bySsl: summary.bySsl,
      byDns: summary.byDns,
      primaryCount: summary.primaryCount,
      tenantCount: summary.tenantCount,
      tenantsWithoutPrimary: summary.tenantsWithoutPrimary,
      anomalyCount: summary.anomalies.length,
      anomalies: summary.anomalies.slice(0, 20),
      cnameConfigured: Boolean(config.domainCnameTarget),
      cnameTarget: config.domainCnameTarget ?? null,
      policy: {
        systemDomainSuffix: policy.systemDomainSuffix,
        allowSystemSubdomain: policy.allowSystemSubdomain,
        allowCustomDomains: policy.allowCustomDomains,
        allowExternalDomains: policy.allowExternalDomains,
        requireReview: policy.requireReview,
        maxDomainsPerTenant: policy.maxDomainsPerTenant,
        maxCustomDomainsPerTenant: policy.maxCustomDomainsPerTenant,
      },
    };
  });

  app.get("/v1/domain-center", async (req) => {
    const who = await actor(req, false);
    const query = scopeQuery
      .extend({
        q: z.string().trim().max(200).optional(),
        search: z.string().trim().max(200).optional(),
        status: z.string().trim().max(64).optional(),
        type: z.string().trim().max(64).optional(),
        domainStatus: z.enum(["PENDING_REVIEW", "PENDING_DNS", "ACTIVE", "FROZEN", "UNBOUND", "REJECTED", "EXPIRED"]).optional(),
        domainType: z.enum(["SYSTEM_SUBDOMAIN", "CUSTOM", "EXTERNAL"]).optional(),
        verificationStatus: z.enum(["UNVERIFIED", "PENDING", "VERIFIED", "FAILED", "EXPIRED"]).optional(),
        sslStatus: z.enum(["UNKNOWN", "PENDING", "VALID", "EXPIRING", "EXPIRED", "INVALID"]).optional(),
        isPrimary: z.enum(["true", "false"]).optional(),
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(200).default(50),
      })
      .parse(req.query);
    const { scope, tenant, domains } = await scopedDomains(who, query);
    const keyword = (query.q ?? query.search ?? "").toLowerCase();
    const wantedStatus = query.domainStatus ?? query.status;
    const wantedType = query.domainType ?? query.type;
    const filtered = domains.filter((domain) => {
      if (keyword
        && !domain.hostname.includes(keyword)
        && !(domain.tenant?.name ?? "").toLowerCase().includes(keyword)
        && !(domain.tenant?.slug ?? "").toLowerCase().includes(keyword)) return false;
      if (wantedStatus && domain.domainStatus !== wantedStatus) return false;
      if (wantedType && domain.domainType !== wantedType) return false;
      if (query.verificationStatus && domain.verificationStatus !== query.verificationStatus) return false;
      if (query.sslStatus && domain.sslStatus !== query.sslStatus) return false;
      if (query.isPrimary && domain.isPrimary !== (query.isPrimary === "true")) return false;
      return true;
    });
    const start = (query.page - 1) * query.pageSize;
    const { policy } = await loadPolicy();
    const summary = summarizeDomains(domains, {
      sslWarningDays: policy.sslExpiryWarningDays,
      domainWarningDays: policy.domainExpiryWarningDays,
    });
    const storeTenants = scope === "platform"
      ? await prisma.tenant.findMany({
          select: tenantSummarySelect,
          orderBy: [{ depth: "asc" }, { createdAt: "asc" }],
          take: 1000,
        })
      : tenant
        ? await prisma.tenant.findMany({
            where: { parentTenantId: tenant.id },
            select: tenantSummarySelect,
            orderBy: { createdAt: "asc" },
            take: 1000,
          })
        : [];
    const domainCountByTenant = new Map<string, { count: number; primaryHostname: string | null }>();
    for (const domain of domains) {
      const entry = domainCountByTenant.get(domain.tenantId) ?? { count: 0, primaryHostname: null };
      entry.count += 1;
      if (domain.isPrimary) entry.primaryHostname = domain.hostname;
      domainCountByTenant.set(domain.tenantId, entry);
    }
    if (scope !== "platform" && storeTenants.length) {
      const childDomains = await prisma.tenantDomain.findMany({
        where: { tenantId: { in: storeTenants.map((t) => t.id) } },
        select: { tenantId: true, hostname: true, isPrimary: true },
        take: 5000,
      });
      for (const domain of childDomains) {
        const entry = domainCountByTenant.get(domain.tenantId) ?? { count: 0, primaryHostname: null };
        entry.count += 1;
        if (domain.isPrimary) entry.primaryHostname = domain.hostname;
        domainCountByTenant.set(domain.tenantId, entry);
      }
    }
    await enrichStoreTenants(storeTenants);
    const stores = storeTenants.filter((t) => !t.merchantShop).map((storeTenant) => ({
      ...storeOpeningOf(storeTenant),
      domainCount: domainCountByTenant.get(storeTenant.id)?.count ?? 0,
      primaryHostname: domainCountByTenant.get(storeTenant.id)?.primaryHostname ?? null,
    }));
    return {
      scope,
      total: filtered.length,
      page: query.page,
      pageSize: query.pageSize,
      items: filtered.slice(start, start + query.pageSize).map(serializeDomain),
      isPlatformAdmin: who.isPlatformManager,
      isPlatformReader: who.isPlatformReader,
      stats: {
        total: summary.total,
        active: summary.byStatus.ACTIVE ?? 0,
        pendingReview: summary.byStatus.PENDING_REVIEW ?? 0,
        frozen: summary.byStatus.FROZEN ?? 0,
        unbound: summary.byStatus.UNBOUND ?? 0,
        anomalies: summary.anomalies.length,
        sslValid: summary.bySsl.VALID ?? 0,
        sslPending: summary.bySsl.PENDING ?? 0,
        sslInvalid: (summary.bySsl.INVALID ?? 0) + (summary.bySsl.EXPIRED ?? 0),
        tenantCount: summary.tenantCount,
      },
      policy,
      dns: {
        cnameTarget: config.domainCnameTarget ?? null,
        configured: Boolean(config.domainCnameTarget),
      },
      stores,
    };
  });

  app.get("/v1/domain-center/stats", async (req) => {
    const who = await actor(req, false);
    const query = scopeQuery.parse(req.query);
    const { scope, tenant, domains } = await scopedDomains(who, query);
    const { policy } = await loadPolicy();
    const summary = summarizeDomains(domains, {
      sslWarningDays: policy.sslExpiryWarningDays,
      domainWarningDays: policy.domainExpiryWarningDays,
    });
    const byTenant =
      scope === "platform"
        ? [...new Set(domains.map((d) => d.tenantId))].map((tenantId) => {
            const rows = domains.filter((d) => d.tenantId === tenantId);
            return {
              tenantId,
              tenant: rows[0]?.tenant ?? null,
              total: rows.length,
              active: rows.filter((d) => d.domainStatus === "ACTIVE").length,
              primaryHostname: rows.find((d) => d.isPrimary)?.hostname ?? null,
              anomalyCount: summary.anomalies.filter((a) => a.tenantId === tenantId).length,
            };
          })
        : undefined;
    return {
      scope,
      tenant: tenant ? { id: tenant.id, name: tenant.name, slug: tenant.slug } : null,
      ...summary,
      anomalies: summary.anomalies.slice(0, 200),
      byTenant,
    };
  });

  app.get("/v1/domain-center/:id", async (req) => {
    const who = await actor(req, false);
    const { id } = idParam.parse(req.params);
    const domain = await loadDomain(who, id, { write: false });
    const siblings = await tenantDomains(domain.tenantId);
    const { policy } = await loadPolicy();
    const events = await withTenantTransaction(prisma, domain.tenantId, (tx) =>
      tx.domainEvent.findMany({
        where: { domainId: domain.id, tenantId: domain.tenantId },
        orderBy: { createdAt: "desc" },
        take: 20,
      }),
    );
    return {
      domain: serializeDomain(domain),
      seo: buildDomainSeo(domain, { name: domain.tenant?.name ?? domain.hostname }),
      redirect: resolveDomainRedirect(
        domain,
        new Map(siblings.map((d) => [d.id, d])),
        { policyAllowsRedirect: policy.redirectOldDomains },
      ),
      events,
    };
  });

  /* ---------------- 策略（总部） ---------------- */

  app.get("/v1/domain-center/policy", async (req) => {
    const who = await actor(req, false);
    requirePlatformPermission(who.auth, "platform.tenants.read");
    const { policy, persisted } = await loadPolicy();
    return {
      policy,
      persisted,
      suffixes: (await loadAllSuffixOptions(prisma, { branch: policy.systemDomainSuffix, merchant: config.domainMerchantSuffix })).map(serializeSuffixOption),
      cnameConfigured: Boolean(config.domainCnameTarget),
      cnameTarget: config.domainCnameTarget ?? null,
    };
  });

  app.put("/v1/domain-center/policy", async (req) => {
    const who = await actor(req, true);
    requirePlatformPermission(who.auth, "platform.tenants.manage");
    const body = z
      .object({
        systemDomainSuffix: z.string().trim().max(253).nullable().optional(),
        allowSystemSubdomain: z.boolean().optional(),
        allowCustomDomains: z.boolean().optional(),
        allowExternalDomains: z.boolean().optional(),
        requireReview: z.boolean().optional(),
        maxDomainsPerTenant: z.number().int().min(1).max(1000).optional(),
        maxCustomDomainsPerTenant: z.number().int().min(0).max(1000).optional(),
        reservedWords: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9-]{1,63}$/)).max(200).optional(),
        verificationTokenTtlHours: z.number().int().min(1).max(720).optional(),
        sslExpiryWarningDays: z.number().int().min(0).max(365).optional(),
        domainExpiryWarningDays: z.number().int().min(0).max(365).optional(),
        redirectOldDomains: z.boolean().optional(),
      })
      .parse(req.body);
    if (body.systemDomainSuffix) {
      const normalized = normalizeHostname(body.systemDomainSuffix);
      if (!normalized) throw badRequest("系统域名后缀格式不正确，例如 shops.example.com");
      body.systemDomainSuffix = normalized;
    }
    const row = await prisma.domainPolicy.upsert({
      where: { id: 1 },
      create: { id: 1, ...body, updatedByUserId: who.auth.user.id },
      update: { ...body, updatedByUserId: who.auth.user.id },
    });
    // 兼容旧单后缀配置：写入策略的同时同步进可选列表并设为默认启用项，
    // 避免策略后缀与客户可选列表不一致。
    if (body.systemDomainSuffix) {
      const existingSuffix = await prisma.systemDomainSuffix.findUnique({
        where: { suffix: body.systemDomainSuffix },
      });
      if (existingSuffix && normalizeSuffixPurpose(existingSuffix.purpose) === "MERCHANT") {
        throw conflict(`域名后缀 ${body.systemDomainSuffix} 已是商家后缀，不能同时设为分站默认后缀`);
      }
      await prisma.$transaction(async (tx) => {
        await tx.systemDomainSuffix.updateMany({ where: { isDefault: true, purpose: "BRANCH" }, data: { isDefault: false } });
        await tx.systemDomainSuffix.upsert({
          where: { suffix: body.systemDomainSuffix as string },
          create: {
            suffix: body.systemDomainSuffix as string,
            purpose: "BRANCH",
            enabled: true,
            isDefault: true,
            createdByUserId: who.auth.user.id,
            updatedByUserId: who.auth.user.id,
          },
          update: { enabled: true, isDefault: true, updatedByUserId: who.auth.user.id },
        });
      });
    }
    await writePlatformAudit(prisma, who.auth.user.id, "domain.policy_updated", "DomainPolicy", "1", {
      fields: Object.keys(body),
    });
    const policy = effectivePolicy(row, config.domainSystemSuffix);
    return {
      policy,
      persisted: true,
      suffixes: (await loadAllSuffixOptions(prisma, { branch: policy.systemDomainSuffix, merchant: config.domainMerchantSuffix })).map(serializeSuffixOption),
    };
  });

  /* ---------------- 可选域名后缀（总部增删启停） ---------------- */

  async function suffixRowsWithUsage() {
    const { policy } = await loadPolicy();
    const options = await loadAllSuffixOptions(prisma, { branch: policy.systemDomainSuffix, merchant: config.domainMerchantSuffix });
    return Promise.all(
      options.map(async (option) => ({
        ...serializeSuffixOption(option),
        domainCount: await prisma.tenantDomain.count({
          where: { hostname: { endsWith: `.${option.suffix}` } },
        }),
      })),
    );
  }

  app.get("/v1/domain-center/system-suffixes", async (req) => {
    const who = await actor(req, false);
    requirePlatformPermission(who.auth, "platform.tenants.read");
    return { suffixes: await suffixRowsWithUsage() };
  });

  app.post("/v1/domain-center/system-suffixes", async (req, reply) => {
    const who = await actor(req, true);
    requirePlatformPermission(who.auth, "platform.tenants.manage");
    const body = z
      .object({
        suffix: z.string().trim().min(1).max(253),
        purpose: z.enum(["BRANCH", "MERCHANT", "BOTH"]).default("BRANCH"),
        enabled: z.boolean().default(true),
        isDefault: z.boolean().default(false),
        sortOrder: z.number().int().min(0).max(10000).optional(),
      })
      .strict()
      .parse(req.body);
    const suffix = assertSystemDomainSuffix(body.suffix);
    if (body.isDefault && !body.enabled) throw badRequest("默认后缀必须处于启用状态");
    const existing = await prisma.systemDomainSuffix.findUnique({ where: { suffix } });
    if (existing) throw conflict(`域名后缀 ${suffix} 已在可选列表中`);
    const created = await prisma.$transaction(async (tx) => {
      const count = await tx.systemDomainSuffix.count({
        where: { purpose: { in: body.purpose === "BOTH" ? ["BRANCH", "MERCHANT", "BOTH"] : [body.purpose, "BOTH"] } },
      });
      if (body.isDefault || count === 0) {
        await tx.systemDomainSuffix.updateMany({
          where: { isDefault: true, purpose: { in: body.purpose === "BOTH" ? ["BRANCH", "MERCHANT", "BOTH"] : [body.purpose, "BOTH"] } },
          data: { isDefault: false },
        });
      }
      return tx.systemDomainSuffix.create({
        data: {
          suffix,
          purpose: body.purpose,
          enabled: count === 0 ? true : body.enabled,
          isDefault: body.isDefault || count === 0,
          sortOrder: body.sortOrder ?? count,
          createdByUserId: who.auth.user.id,
          updatedByUserId: who.auth.user.id,
        },
      });
    });
    await writePlatformAudit(prisma, who.auth.user.id, "domain.suffix_created", "SystemDomainSuffix", created.id, {
      suffix, purpose: created.purpose, enabled: created.enabled, isDefault: created.isDefault,
    });
    return reply.code(201).send({ suffix: serializeSuffixOption(created), suffixes: await suffixRowsWithUsage() });
  });

  app.patch("/v1/domain-center/system-suffixes/:id", async (req) => {
    const who = await actor(req, true);
    requirePlatformPermission(who.auth, "platform.tenants.manage");
    const { id } = idParam.parse(req.params);
    const body = z
      .object({
        purpose: z.enum(["BRANCH", "MERCHANT", "BOTH"]).optional(),
        enabled: z.boolean().optional(),
        isDefault: z.boolean().optional(),
        sortOrder: z.number().int().min(0).max(10000).optional(),
      })
      .strict()
      .refine((value) => Object.keys(value).length > 0, "至少提供一项配置")
      .parse(req.body);
    const rows = await prisma.systemDomainSuffix.findMany({ orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] });
    const target = rows.find((row) => row.id === id);
    if (!target) throw notFound("域名后缀不存在");
    const nextEnabled = body.enabled ?? target.enabled;
    const nextPurpose = body.purpose ?? (target.purpose === "BOTH" ? "BOTH" : normalizeSuffixPurpose(target.purpose));
    if (body.isDefault && !nextEnabled) throw badRequest("默认后缀必须处于启用状态，请先启用");
    if (body.enabled === false) assertSuffixChangeKeepsEnabled(rows, { disableId: id });
    if (body.purpose && body.purpose !== target.purpose) {
      // 移出原池后原池仍须至少保留一个启用后缀。
      assertSuffixChangeKeepsEnabled(rows, { deleteId: id });
    }
    const updated = await prisma.$transaction(async (tx) => {
      if (body.isDefault) {
        await tx.systemDomainSuffix.updateMany({
          where: { isDefault: true, purpose: { in: nextPurpose === "BOTH" ? ["BRANCH", "MERCHANT", "BOTH"] : [nextPurpose, "BOTH"] } },
          data: { isDefault: false },
        });
      }
      const row = await tx.systemDomainSuffix.update({
        where: { id },
        data: { ...body, updatedByUserId: who.auth.user.id },
      });
      // 原池失去默认项（停用/取消默认/移池）时，自动把该池排序最前的
      // 启用项设为默认；新池已有默认时本行不抢默认位。
      const sourcePurpose = normalizeSuffixPurpose(target.purpose);
      if (target.isDefault && (nextPurpose !== sourcePurpose || !row.isDefault)) {
        const next = await tx.systemDomainSuffix.findFirst({
          where: { enabled: true, purpose: sourcePurpose },
          orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        });
        if (next) {
          await tx.systemDomainSuffix.update({ where: { id: next.id }, data: { isDefault: true } });
        }
      }
      if (nextPurpose !== sourcePurpose && row.isDefault && !body.isDefault) {
        const otherDefault = await tx.systemDomainSuffix.findFirst({
          where: { isDefault: true, purpose: nextPurpose, id: { not: id } },
        });
        if (otherDefault) {
          await tx.systemDomainSuffix.update({ where: { id }, data: { isDefault: false } });
        }
      }
      return tx.systemDomainSuffix.findUniqueOrThrow({ where: { id } });
    });
    await writePlatformAudit(prisma, who.auth.user.id, "domain.suffix_updated", "SystemDomainSuffix", id, {
      suffix: target.suffix, ...body,
    });
    return { suffix: serializeSuffixOption(updated), suffixes: await suffixRowsWithUsage() };
  });

  app.delete("/v1/domain-center/system-suffixes/:id", async (req) => {
    const who = await actor(req, true);
    requirePlatformPermission(who.auth, "platform.tenants.manage");
    const { id } = idParam.parse(req.params);
    const rows = await prisma.systemDomainSuffix.findMany({ orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] });
    const target = rows.find((row) => row.id === id);
    if (!target) throw notFound("域名后缀不存在");
    assertSuffixChangeKeepsEnabled(rows, { deleteId: id });
    await prisma.$transaction(async (tx) => {
      await tx.systemDomainSuffix.delete({ where: { id } });
      if (target.isDefault) {
        const next = await tx.systemDomainSuffix.findFirst({
          where: { enabled: true, purpose: normalizeSuffixPurpose(target.purpose) },
          orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        });
        if (next) {
          await tx.systemDomainSuffix.update({ where: { id: next.id }, data: { isDefault: true } });
        }
      }
    });
    await writePlatformAudit(prisma, who.auth.user.id, "domain.suffix_deleted", "SystemDomainSuffix", id, {
      suffix: target.suffix,
      note: "仅移出可选列表，已分配域名不受影响",
    });
    return { ok: true, suffixes: await suffixRowsWithUsage() };
  });

  /**
   * 域名池自动解析：只生成配置与做 DNS 检测，绝不改生产 DNS、不签发证书。
   * 真实泛解析与泛域名证书为 BLOCKED，须总部在 DNS 服务商/证书侧另行落地。
   */
  app.get("/v1/domain-center/system-suffixes/:id/config", async (req) => {
    const who = await actor(req, false);
    requirePlatformPermission(who.auth, "platform.tenants.read");
    const { id } = idParam.parse(req.params);
    const query = z.object({ prefix: z.string().trim().min(1).max(63).default("shop") }).parse(req.query);
    const row = await prisma.systemDomainSuffix.findUnique({ where: { id } });
    if (!row) throw notFound("域名后缀不存在");
    return {
      suffix: serializeSuffixOption(row),
      config: buildDomainPoolConfig({
        prefix: query.prefix,
        suffix: row.suffix,
        cnameTarget: config.domainCnameTarget ?? null,
        purpose: normalizeSuffixPurpose(row.purpose),
      }),
    };
  });

  app.post("/v1/domain-center/system-suffixes/:id/resolution-check", async (req) => {
    const who = await actor(req, true);
    requirePlatformPermission(who.auth, "platform.tenants.manage");
    const { id } = idParam.parse(req.params);
    const body = z.object({ prefix: z.string().trim().min(1).max(63).default("shop") }).strict().parse(req.body ?? {});
    const row = await prisma.systemDomainSuffix.findUnique({ where: { id } });
    if (!row) throw notFound("域名后缀不存在");
    const poolConfig = buildDomainPoolConfig({
      prefix: body.prefix,
      suffix: row.suffix,
      cnameTarget: config.domainCnameTarget ?? null,
      purpose: normalizeSuffixPurpose(row.purpose),
    });
    // 用随机探测标签验证泛解析是否真的覆盖任意子域名（只查询，不写入）。
    const probeHostname = `llx-probe-${Date.now().toString(36)}.${row.suffix}`;
    let cnameRecords: string[] | null = null;
    let aRecords: string[] | null = null;
    let errorCode: string | null = null;
    try {
      cnameRecords = await withDnsTimeout(resolveCname(probeHostname));
    } catch (error) {
      errorCode = (error as NodeJS.ErrnoException).code ?? "DNS_ERROR";
    }
    if (!cnameRecords?.length) {
      try {
        aRecords = await withDnsTimeout(resolve4(probeHostname));
        if (aRecords.length) errorCode = null;
      } catch {
        // A 记录缺失与 CNAME 缺失合并判定为未配置泛解析。
      }
    }
    const detection = evaluateWildcardDns({
      probeHostname,
      cnameRecords,
      aRecords,
      cnameTarget: config.domainCnameTarget ?? null,
      errorCode,
    });
    const { policy } = await loadPolicy();
    const certCheck = await checkDomainSslActual(probeHostname, {
      certPath: config.wildcardSslCertPath ?? null,
      declaredReady: config.wildcardSslReady,
      warningDays: policy.sslExpiryWarningDays,
      failureStatus: "PENDING",
    });
    const certificateReady = certCheck.ok;
    await writePlatformAudit(prisma, who.auth.user.id, "domain.suffix_resolution_checked", "SystemDomainSuffix", id, {
      suffix: row.suffix,
      probeHostname,
      status: detection.status,
      certificateStatus: certCheck.status,
      certificateSource: certCheck.source,
    });
    return {
      suffix: serializeSuffixOption(row),
      config: poolConfig,
      ok: detection.status === "OK" && certificateReady,
      dnsOk: detection.status === "OK",
      certificateReady,
      detection: {
        ...detection,
        probeHostname,
        cnameRecords: cnameRecords ?? [],
        aRecords: aRecords ?? [],
        checkedAt: new Date().toISOString(),
        certificate: certificateReady
          ? `泛域名证书已实际生效：${certCheck.detail}`
          : `泛域名证书未实际生效（${certCheck.status}）：${certCheck.detail}`,
        certificateDetail: {
          status: certCheck.status,
          ok: certCheck.ok,
          source: certCheck.source,
          issuer: certCheck.sslIssuer,
          expiresAt: certCheck.sslExpiresAt,
          subjectAltName: certCheck.subjectAltName,
          daysRemaining: certCheck.daysRemaining,
          detail: certCheck.detail,
        },
        note: "仅检测，不改生产 DNS、不签发证书；泛解析与泛证书需总部落地后重新检测，客户新申请分站时会自动按此实际状态记录 SSL",
      },
    };
  });

  /* ---------------- 分配 / 申请 ---------------- */

  /**
   * 系统二级域名分配：用户自选前缀 label，拼上平台后缀（默认 example.com，
   * 策略表 > DOMAIN_SYSTEM_SUFFIX > 默认值），校验格式/保留词/唯一后直接激活。
   * 这里只写数据库记录，不改动任何 DNS；*.example.com 的解析由总部另行配置。
   */
  async function doAllocateSystem(
    who: Actor,
    tenant: Tenant,
    label: string | undefined,
    makePrimary: boolean,
    requestedSuffix?: string,
  ) {
    const { policy } = await loadPolicy();
    const existing = await tenantDomains(tenant.id);
    const quota = checkDomainQuota({ policy, domainType: "SYSTEM_SUBDOMAIN", existing });
    if (!quota.ok) throw badRequest(quota.reason ?? "域名配额不足");
    const suffix = selectSystemDomainSuffix(
      requestedSuffix,
      await loadSuffixOptions(prisma, policy.systemDomainSuffix),
    );
    const taken = suffix
      ? (
          await prisma.tenantDomain.findMany({
            where: { hostname: { endsWith: `.${suffix}` } },
            select: { hostname: true },
            take: 5000,
          })
        ).map((d) => d.hostname)
      : [];
    const allocated = allocateSystemHostname({
      label: label ?? tenant.slug,
      suffix,
      takenHostnames: taken,
      extraReserved: policy.reservedWords,
    });
    const now = new Date();
    const hasPrimary = existing.some((d) => d.isPrimary && d.domainStatus === "ACTIVE");
    const created = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      if (makePrimary) {
        await tx.tenantDomain.updateMany({ where: { tenantId: tenant.id, isPrimary: true }, data: { isPrimary: false } });
      }
      const row = await tx.tenantDomain.create({
        data: {
          tenantId: tenant.id,
          hostname: allocated.hostname,
          domainType: "SYSTEM_SUBDOMAIN",
          domainStatus: "ACTIVE",
          verificationStatus: "VERIFIED",
          verified: true,
          verifiedAt: now,
          activatedAt: now,
          isPrimary: makePrimary || !hasPrimary,
          requestedByUserId: who.auth.user.id,
        },
      });
      await recordEvent(tx, {
        tenantId: tenant.id, domainId: row.id, eventType: "ALLOCATED",
        actorId: who.auth.user.id, toStatus: "ACTIVE",
        detail: { hostname: row.hostname, label: allocated.label, suffix },
      });
      return row;
    });
    await audit(who, tenant.id, "domain.allocated", created.id, { hostname: created.hostname });
    return created;
  }

  app.post("/v1/domain-center/allocate-system", async (req, reply) => {
    const who = await actor(req, true);
    const body = z
      .object({
        tenantId: optionalTenantId,
        // 用户自选二级域名前缀，如填 abc 分配 abc.example.com；不填则用店铺 slug。
        label: z.string().trim().max(63).optional(),
        suffix: z.string().trim().min(1).max(253).optional(),
        makePrimary: z.boolean().default(false),
      })
      .parse(req.body ?? {});
    const tenant = await resolveTargetTenant(who, body.tenantId, true);
    const created = await doAllocateSystem(who, tenant, body.label, body.makePrimary, body.suffix);
    const ssl = await autoSsl(created, who.auth.user.id);
    const refreshed = await prisma.tenantDomain.findUnique({ where: { id: created.id } });
    return reply.code(201).send({
      domain: serializeDomain(refreshed ?? created),
      ssl: { status: ssl.status, ok: ssl.ok, source: ssl.source, detail: ssl.detail },
    });
  });

  app.post("/v1/domain-center/request", async (req, reply) => {
    const who = await actor(req, true);
    const body = z
      .object({
        tenantId: optionalTenantId,
        hostname: z.string().trim().min(1).max(253).optional(),
        // 申请系统二级域名时用户填写前缀 label（如 abc -> abc.example.com）。
        label: z.string().trim().max(63).optional(),
        suffix: z.string().trim().min(1).max(253).optional(),
        domainType: z.enum(["SYSTEM_SUBDOMAIN", "CUSTOM", "EXTERNAL"]).default("CUSTOM"),
        makePrimary: z.boolean().default(false),
        expiresAt: z.coerce.date().optional(),
      })
      .parse(req.body);
    const tenant = await resolveTargetTenant(who, body.tenantId, true);
    if (body.domainType === "SYSTEM_SUBDOMAIN") {
      if (!body.label && !body.hostname) {
        throw badRequest("申请系统二级域名请填写前缀 label，例如 abc 将分配 abc.example.com");
      }
      // 兼容直接填完整 hostname 的调用：取其第一段作为前缀，后缀以平台配置为准。
      const label = body.label ?? (body.hostname as string).trim().toLowerCase().split(".")[0];
      const created = await doAllocateSystem(who, tenant, label, body.makePrimary, body.suffix);
      const ssl = await autoSsl(created, who.auth.user.id);
      const refreshed = await prisma.tenantDomain.findUnique({ where: { id: created.id } });
      return reply.code(201).send({
        domain: serializeDomain(refreshed ?? created),
        ssl: { status: ssl.status, ok: ssl.ok, source: ssl.source, detail: ssl.detail },
      });
    }
    if (!body.hostname) throw badRequest("请填写要绑定的完整域名");
    const hostname = assertHostname(body.hostname);
    if (isLocalHostname(hostname)) throw badRequest("不能绑定本地域名");
    const { policy } = await loadPolicy();
    const configuredSuffixes = await loadSuffixOptions(prisma, policy.systemDomainSuffix);
    if (configuredSuffixes.some((option) => isUnderSuffix(hostname, option.suffix))) {
      throw badRequest("该域名位于平台系统域名之下，请通过系统二级域名分配获得");
    }
    if (body.expiresAt && body.expiresAt.getTime() <= Date.now()) {
      throw badRequest("域名到期时间必须晚于当前时间");
    }
    const existing = await prisma.tenantDomain.findUnique({ where: { hostname } });
    if (existing && existing.tenantId !== tenant.id) {
      // 不透露对方店铺信息；解绑后的域名仍保留归属，防止被他人抢注接管。
      throw conflict("该域名已被其他店铺绑定，如需转移请由原店铺发起转移申请");
    }
    if (existing?.domainStatus === "ACTIVE" && existing.verificationStatus === "VERIFIED") {
      throw conflict("该域名已绑定并激活");
    }
    if (existing?.domainStatus === "FROZEN") {
      throw badRequest("该域名处于冻结状态，请联系总部处理");
    }
    const siblings = await tenantDomains(tenant.id);
    const quota = checkDomainQuota({
      policy,
      domainType: body.domainType,
      existing: existing ? siblings.filter((d) => d.id !== existing.id) : siblings,
    });
    if (!quota.ok) throw badRequest(quota.reason ?? "域名配额不足");

    const issued = issueToken(policy);
    const status = initialDomainStatus(policy);
    const data = {
      domainType: body.domainType,
      domainStatus: status,
      verificationStatus: "PENDING" as const,
      verified: false,
      verifiedAt: null,
      activatedAt: null,
      isPrimary: false,
      verificationToken: null,
      verificationTokenHash: issued.hash,
      verificationTokenExpiresAt: issued.expiresAt,
      expiresAt: body.expiresAt ?? existing?.expiresAt ?? null,
      requestedByUserId: who.auth.user.id,
      reviewedByUserId: null,
      reviewedAt: null,
      reviewNote: null,
      unboundAt: null,
      transferStatus: "NONE" as const,
      transferToTenantId: null,
    };
    const saved = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const row = existing
        ? await tx.tenantDomain.update({ where: { id: existing.id }, data })
        : await tx.tenantDomain.create({ data: { tenantId: tenant.id, hostname, ...data } });
      await recordEvent(tx, {
        tenantId: tenant.id, domainId: row.id,
        eventType: existing ? "RE_REQUESTED" : "REQUESTED",
        actorId: who.auth.user.id,
        fromStatus: existing?.domainStatus ?? null, toStatus: status,
        detail: { hostname, domainType: body.domainType },
      });
      return row;
    });
    await audit(who, tenant.id, "domain.requested", saved.id, { hostname, domainType: body.domainType });
    return reply.code(201).send({
      domain: serializeDomain(saved),
      verificationTokenExpiresAt: issued.expiresAt,
      ...dnsInstructions(hostname, issued.token),
    });
  });

  /* ---------------- 验证 / DNS / SSL ---------------- */

  app.post("/v1/domain-center/:id/reissue-token", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const domain = await loadDomain(who, id, { write: true });
    if (domain.domainType === "SYSTEM_SUBDOMAIN") throw badRequest("系统二级域名无需 TXT 验证令牌");
    if (domain.domainStatus === "UNBOUND" || domain.domainStatus === "REJECTED" || domain.domainStatus === "FROZEN") {
      throw badRequest(`域名当前状态为 ${domain.domainStatus}，不能签发验证令牌`);
    }
    const { policy } = await loadPolicy();
    const issued = issueToken(policy);
    const updated = await mutateDomain(who, domain, "TOKEN_REISSUED", {
      verificationToken: null,
      verificationTokenHash: issued.hash,
      verificationTokenExpiresAt: issued.expiresAt,
      verificationStatus: domain.verificationStatus === "VERIFIED" ? "VERIFIED" : "PENDING",
    });
    return {
      domain: serializeDomain(updated),
      verificationTokenExpiresAt: issued.expiresAt,
      ...dnsInstructions(domain.hostname, issued.token),
    };
  });

  app.post("/v1/domain-center/:id/verify", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const domain = await loadDomain(who, id, { write: true });
    if (domain.domainType === "SYSTEM_SUBDOMAIN" && domain.verificationStatus === "VERIFIED") {
      return { verified: true, domain: serializeDomain(domain), note: "系统二级域名由平台分配，无需 TXT 验证" };
    }
    if (domain.domainStatus === "UNBOUND" || domain.domainStatus === "REJECTED" || domain.domainStatus === "FROZEN") {
      throw badRequest(`域名当前状态为 ${domain.domainStatus}，不能进行验证`);
    }
    if (!domain.verificationTokenHash) {
      throw badRequest("域名缺少验证令牌，请先重新签发令牌并添加 TXT 记录");
    }
    if (isVerificationTokenExpired(domain.verificationTokenExpiresAt)) {
      await mutateDomain(who, domain, "TOKEN_EXPIRED", { verificationStatus: "EXPIRED" });
      throw badRequest("验证令牌已过期，请重新签发令牌后添加 TXT 记录再验证");
    }
    let records: string[][] = [];
    let dnsError: string | null = null;
    try {
      records = await withDnsTimeout(resolveTxt(verificationTxtHost(domain.hostname)));
    } catch (error) {
      dnsError = (error as NodeJS.ErrnoException).code ?? "ERROR";
      records = [];
    }
    const matched = txtRecordsMatchTokenHash(records, domain.verificationTokenHash);
    const now = new Date();
    if (!matched) {
      await mutateDomain(who, domain, "VERIFY_FAILED", {
        lastCheckedAt: now,
        verificationStatus: domain.verificationStatus === "VERIFIED" ? "VERIFIED" : "FAILED",
      }, { dnsError });
      throw badRequest(
        `DNS TXT 验证未通过，请在 ${verificationTxtHost(domain.hostname)} 添加签发时给出的 TXT 记录后重试（DNS 生效可能需要几分钟）`,
      );
    }
    const nextStatus = statusAfterVerification(domain.domainStatus);
    const updated = await mutateDomain(who, domain, "VERIFIED", {
      verified: true,
      verificationStatus: "VERIFIED",
      verifiedAt: now,
      lastCheckedAt: now,
      domainStatus: nextStatus,
      activatedAt: nextStatus === "ACTIVE" ? (domain.activatedAt ?? now) : domain.activatedAt,
      // 令牌一次性使用，验证成功后清除哈希。
      verificationTokenHash: null,
      verificationTokenExpiresAt: null,
    });
    return {
      verified: true,
      domain: serializeDomain(updated),
      note: nextStatus === "PENDING_REVIEW" ? "所有权验证已通过，等待总部审核后激活" : "域名已激活",
    };
  });

  app.post("/v1/domain-center/:id/check-dns", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const domain = await loadDomain(who, id, { write: true });
    return doCheckDns(who, domain);
  });

  app.post("/v1/domain-center/:id/check-ssl", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const domain = await loadDomain(who, id, { write: true });
    return doCheckSsl(who, domain);
  });

  /* ---------------- 主域名 / 冻结 / 解绑 / 审核 ---------------- */

  app.patch("/v1/domain-center/:id/primary", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const body = z.object({ isPrimary: z.boolean().default(true) }).parse(req.body ?? {});
    const domain = await loadDomain(who, id, { write: true });
    if (!body.isPrimary) {
      requirePlatformPermission(who.auth, "platform.tenants.manage");
      const updated = await mutateDomain(who, domain, "PRIMARY_CLEARED", { isPrimary: false });
      return { domain: serializeDomain(updated) };
    }
    const siblings = await tenantDomains(domain.tenantId);
    const plan = planPrimarySwitch(siblings, domain.id);
    const updated = await withTenantTransaction(prisma, domain.tenantId, async (tx) => {
      if (plan.unsetIds.length) {
        await tx.tenantDomain.updateMany({
          where: { id: { in: plan.unsetIds } },
          data: { isPrimary: false },
        });
      }
      const row = await tx.tenantDomain.update({ where: { id: domain.id }, data: { isPrimary: true } });
      await recordEvent(tx, {
        tenantId: domain.tenantId, domainId: domain.id, eventType: "PRIMARY_SET",
        actorId: who.auth.user.id, detail: { hostname: domain.hostname, unsetIds: plan.unsetIds },
      });
      return row;
    });
    await audit(who, domain.tenantId, "domain.primary_set", domain.id, { hostname: domain.hostname });
    return { domain: serializeDomain(updated) };
  });

  app.post("/v1/domain-center/:id/freeze", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const body = z.object({ reason: z.string().trim().max(500).optional() }).parse(req.body ?? {});
    const domain = await loadDomain(who, id, { write: true, platformOnly: true });
    const updated = await doFreeze(who, domain, body.reason);
    return { domain: serializeDomain(updated) };
  });

  app.post("/v1/domain-center/:id/unfreeze", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const domain = await loadDomain(who, id, { write: true, platformOnly: true });
    const updated = await doUnfreeze(who, domain);
    return { domain: serializeDomain(updated) };
  });

  app.post("/v1/domain-center/:id/unbind", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const body = z.object({ force: z.boolean().default(false) }).parse(req.body ?? {});
    const domain = await loadDomain(who, id, { write: true });
    const updated = await doUnbind(who, domain, body.force);
    return { domain: serializeDomain(updated) };
  });

  app.post("/v1/domain-center/:id/review", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const body = z
      .object({ decision: z.enum(["APPROVE", "REJECT"]), note: z.string().trim().max(500).optional() })
      .parse(req.body);
    const domain = await loadDomain(who, id, { write: true, platformOnly: true });
    if (domain.domainStatus !== "PENDING_REVIEW") {
      throw badRequest(`域名当前状态为 ${domain.domainStatus}，不在待审核队列`);
    }
    const now = new Date();
    const nextStatus = body.decision === "APPROVE" ? statusAfterReviewApproval(domain) : "REJECTED";
    const updated = await mutateDomain(
      who,
      domain,
      body.decision === "APPROVE" ? "REVIEW_APPROVED" : "REVIEW_REJECTED",
      {
        domainStatus: nextStatus,
        isPrimary: body.decision === "APPROVE" ? domain.isPrimary : false,
        reviewedByUserId: who.auth.user.id,
        reviewedAt: now,
        reviewNote: body.note ?? null,
        activatedAt: nextStatus === "ACTIVE" ? (domain.activatedAt ?? now) : domain.activatedAt,
      },
      { note: body.note ?? null },
    );
    return { domain: serializeDomain(updated) };
  });

  /* ---------------- 转移 ---------------- */

  app.post("/v1/domain-center/:id/transfer-request", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const body = z
      .object({ toTenantId: z.string().min(1).max(128), note: z.string().trim().max(500).optional() })
      .parse(req.body);
    const domain = await loadDomain(who, id, { write: true });
    assertCanRequestTransfer(domain, body.toTenantId);
    const target = await prisma.tenant.findUnique({ where: { id: body.toTenantId } });
    if (!target) throw notFound("转移目标店铺不存在");
    const updated = await mutateDomain(who, domain, "TRANSFER_REQUESTED", {
      transferToTenantId: body.toTenantId,
      transferStatus: "PENDING",
      transferRequestedAt: new Date(),
      transferNote: body.note ?? null,
      transferReviewedByUserId: null,
      transferReviewedAt: null,
    }, { toTenantId: body.toTenantId });
    return { domain: serializeDomain(updated) };
  });

  app.post("/v1/domain-center/:id/transfer-cancel", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const domain = await loadDomain(who, id, { write: true });
    if (domain.transferStatus !== "PENDING") throw badRequest("该域名没有待审核的转移申请");
    const updated = await mutateDomain(who, domain, "TRANSFER_CANCELLED", {
      transferStatus: "CANCELLED",
      transferToTenantId: null,
    });
    return { domain: serializeDomain(updated) };
  });

  app.post("/v1/domain-center/:id/transfer-review", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const body = z
      .object({ decision: z.enum(["APPROVE", "REJECT"]), note: z.string().trim().max(500).optional() })
      .parse(req.body);
    const domain = await loadDomain(who, id, { write: true, platformOnly: true });
    assertCanReviewTransfer(domain);
    const toTenantId = domain.transferToTenantId as string;
    const now = new Date();
    if (body.decision === "REJECT") {
      const updated = await mutateDomain(who, domain, "TRANSFER_REJECTED", {
        transferStatus: "REJECTED",
        transferReviewedByUserId: who.auth.user.id,
        transferReviewedAt: now,
        transferNote: body.note ?? domain.transferNote,
      }, { toTenantId });
      return { domain: serializeDomain(updated) };
    }
    const target = await prisma.tenant.findUnique({ where: { id: toTenantId } });
    if (!target) throw notFound("转移目标店铺不存在");
    const { policy } = await loadPolicy();
    const targetDomains = await tenantDomains(toTenantId);
    const quota = checkDomainQuota({ policy, domainType: domain.domainType, existing: targetDomains });
    if (!quota.ok) throw badRequest(`目标店铺域名配额不足：${quota.reason}`);
    const issued = issueToken(policy);
    const fromTenantId = domain.tenantId;
    // 转移后必须重新验证所有权；SEO/跳转属于原店铺配置，一并清空防止串店。
    const updated = await withTenantTransaction(prisma, toTenantId, async (tx) => {
      const row = await tx.tenantDomain.update({
        where: { id: domain.id },
        data: {
          tenantId: toTenantId,
          domainStatus: "PENDING_DNS",
          verificationStatus: "PENDING",
          verified: false,
          verifiedAt: null,
          activatedAt: null,
          isPrimary: false,
          verificationToken: null,
          verificationTokenHash: issued.hash,
          verificationTokenExpiresAt: issued.expiresAt,
          seoTitle: null,
          seoDescription: null,
          seoKeywords: null,
          faviconUrl: null,
          shareImageUrl: null,
          notFoundTitle: null,
          notFoundBody: null,
          redirectToDomainId: null,
          transferStatus: "APPROVED",
          transferReviewedByUserId: who.auth.user.id,
          transferReviewedAt: now,
          transferNote: body.note ?? domain.transferNote,
        },
      });
      await recordEvent(tx, {
        tenantId: toTenantId, domainId: domain.id, eventType: "TRANSFER_APPROVED",
        actorId: who.auth.user.id, fromStatus: domain.domainStatus, toStatus: "PENDING_DNS",
        detail: { fromTenantId, toTenantId, hostname: domain.hostname },
      });
      return row;
    });
    await writeTenantAudit(prisma, fromTenantId, who.auth.user.id, "domain.transfer_approved", "TenantDomain", domain.id, {
      hostname: domain.hostname, toTenantId,
    });
    await audit(who, toTenantId, "domain.transfer_received", domain.id, {
      hostname: domain.hostname, fromTenantId,
    });
    return {
      domain: serializeDomain(updated),
      verificationTokenExpiresAt: issued.expiresAt,
      ...dnsInstructions(domain.hostname, issued.token),
      note: "转移已完成，目标店铺需用新的 TXT 令牌重新验证后域名才会激活",
    };
  });

  /* ---------------- SEO / 跳转 ---------------- */

  app.put("/v1/domain-center/:id/seo", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const body = z
      .object({
        seoTitle: z.string().max(500).nullable().optional(),
        seoDescription: z.string().max(1000).nullable().optional(),
        seoKeywords: z.string().max(1000).nullable().optional(),
        faviconUrl: z.string().max(2000).nullable().optional(),
        shareImageUrl: z.string().max(2000).nullable().optional(),
        notFoundTitle: z.string().max(500).nullable().optional(),
        notFoundBody: z.string().max(2000).nullable().optional(),
      })
      .parse(req.body ?? {});
    const domain = await loadDomain(who, id, { write: true });
    const seo = validateDomainSeo(body);
    const updated = await mutateDomain(who, domain, "SEO_UPDATED", seo);
    return {
      domain: serializeDomain(updated),
      seo: buildDomainSeo(updated, { name: domain.tenant?.name ?? domain.hostname }),
    };
  });

  app.patch("/v1/domain-center/:id/redirect", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const body = z
      .object({
        redirectToDomainId: z.string().min(1).max(128).nullable(),
        redirectStatusCode: z.union([z.literal(301), z.literal(302), z.literal(307), z.literal(308)]).default(301),
      })
      .parse(req.body);
    const domain = await loadDomain(who, id, { write: true });
    const { policy } = await loadPolicy();
    if (body.redirectToDomainId) {
      if (!policy.redirectOldDomains) throw badRequest("总部策略已关闭旧域名跳转");
      if (body.redirectToDomainId === domain.id) throw badRequest("域名不能跳转到自身");
      const target = await prisma.tenantDomain.findUnique({ where: { id: body.redirectToDomainId } });
      if (!target) throw notFound("跳转目标域名不存在");
      if (target.tenantId !== domain.tenantId) throw badRequest("旧域名只能跳转到本店域名，禁止跨店跳转");
      if (target.domainStatus !== "ACTIVE" || target.verificationStatus !== "VERIFIED") {
        throw badRequest("跳转目标域名必须已激活并通过验证");
      }
    }
    const updated = await mutateDomain(who, domain, "REDIRECT_UPDATED", {
      redirectToDomainId: body.redirectToDomainId,
      redirectStatusCode: body.redirectStatusCode,
    }, { redirectToDomainId: body.redirectToDomainId });
    const siblings = await tenantDomains(domain.tenantId);
    return {
      domain: serializeDomain(updated),
      redirect: resolveDomainRedirect(updated, new Map(siblings.map((d) => [d.id, d])), {
        policyAllowsRedirect: policy.redirectOldDomains,
      }),
    };
  });


  /* ---------------- 编辑 / 删除 ---------------- */

  app.patch("/v1/domain-center/:id", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const body = z
      .object({
        hostname: z.string().trim().min(1).max(253).optional(),
        domainType: z.enum(["SYSTEM_SUBDOMAIN", "CUSTOM", "EXTERNAL"]).optional(),
        expiresAt: z.coerce.date().nullable().optional(),
      })
      .strict()
      .refine((value) => Object.keys(value).length > 0, "至少提供一项要修改的内容")
      .parse(req.body ?? {});
    const domain = await loadDomain(who, id, { write: true });
    if (domain.transferStatus === "PENDING") {
      throw badRequest("该域名有待审核的转移申请，请先处理转移再编辑");
    }
    if (body.expiresAt && body.expiresAt.getTime() <= Date.now()) {
      throw badRequest("域名到期时间必须晚于当前时间");
    }
    const nextType = body.domainType ?? domain.domainType;
    const nextHostname = body.hostname ? assertHostname(body.hostname) : domain.hostname;
    const hostnameChanged = nextHostname !== domain.hostname;
    const typeChanged = nextType !== domain.domainType;
    if (!hostnameChanged && !typeChanged && body.expiresAt === undefined) {
      return { domain: serializeDomain(domain), changed: false };
    }
    if (isLocalHostname(nextHostname)) throw badRequest("不能绑定本地域名");
    const { policy } = await loadPolicy();
    const branchSuffixes = await loadSuffixOptions(prisma, policy.systemDomainSuffix, "BRANCH");
    const merchantSuffixes = await loadSuffixOptions(
      prisma, config.domainMerchantSuffix ?? null, "MERCHANT",
    );
    const allSuffixes = [...branchSuffixes, ...merchantSuffixes];
    const underSystemSuffix = allSuffixes.some((option) => isUnderSuffix(nextHostname, option.suffix));
    if (hostnameChanged || typeChanged) {
      if (nextType === "SYSTEM_SUBDOMAIN") {
        if (!underSystemSuffix) {
          throw badRequest("系统二级域名必须位于总部启用的域名后缀之下，请从后缀池选择后缀");
        }
        const label = nextHostname.split(".")[0] ?? "";
        const checked = validateSystemLabel(label, policy.reservedWords);
        if (!checked.ok) throw badRequest(checked.reason);
        // 后缀池可含父子后缀（如 example.com 与 shops.example.com），
        // 以最长匹配后缀判定一级子域名，避免父后缀误判。
        const matchedSuffix = allSuffixes
          .filter((o) => isUnderSuffix(nextHostname, o.suffix))
          .sort((a, b) => b.suffix.length - a.suffix.length)[0];
        if (nextHostname.split(".").length !== (matchedSuffix?.suffix.split(".").length ?? 0) + 1) {
          throw badRequest("系统二级域名只能是一级子域名，例如 abc.example.com");
        }
      } else if (underSystemSuffix) {
        throw badRequest("该域名位于平台系统域名之下，类型应为系统二级域名");
      }
      if (hostnameChanged) {
        const taken = await prisma.tenantDomain.findUnique({ where: { hostname: nextHostname } });
        if (taken && taken.id !== domain.id) {
          throw conflict("该域名已被其他店铺绑定，如需转移请由原店铺发起转移申请");
        }
      }
    }
    const now = new Date();
    let issuedToken: string | null = null;
    let issuedExpiresAt: Date | null = null;
    const data: Prisma.TenantDomainUncheckedUpdateInput = {
      hostname: nextHostname,
      domainType: nextType,
      ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}),
    };
    if (hostnameChanged || typeChanged) {
      data.lastDnsStatus = "UNKNOWN";
      data.lastDnsCheckedAt = null;
      data.lastDnsDetail = undefined;
      data.sslStatus = "PENDING";
      data.sslExpiresAt = null;
      data.sslIssuer = null;
      data.sslLastCheckedAt = null;
      data.lastSslDetail = {
        mode: "edited",
        hostname: nextHostname,
        note: "域名已编辑，SSL 等待自动实测或手动检测",
      } as Prisma.InputJsonValue;
      data.redirectToDomainId = null;
      if (nextType === "SYSTEM_SUBDOMAIN") {
        data.domainStatus = domain.domainStatus === "FROZEN" ? "FROZEN" : "ACTIVE";
        data.verificationStatus = "VERIFIED";
        data.verified = true;
        data.verifiedAt = now;
        data.activatedAt = domain.activatedAt ?? now;
        data.verificationToken = null;
        data.verificationTokenHash = null;
        data.verificationTokenExpiresAt = null;
        data.unboundAt = null;
      } else {
        const issued = issueToken(policy);
        issuedToken = issued.token;
        issuedExpiresAt = issued.expiresAt;
        data.domainStatus = domain.domainStatus === "FROZEN" ? "FROZEN" : initialDomainStatus(policy);
        data.verificationStatus = "PENDING";
        data.verified = false;
        data.verifiedAt = null;
        data.activatedAt = null;
        data.isPrimary = false;
        data.verificationToken = null;
        data.verificationTokenHash = issued.hash;
        data.verificationTokenExpiresAt = issued.expiresAt;
        data.unboundAt = null;
      }
    }
    const updated = await mutateDomain(who, domain, "EDITED", data, {
      fromHostname: domain.hostname,
      toHostname: nextHostname,
      fromType: domain.domainType,
      toType: nextType,
    });
    let ssl: { status: string; ok: boolean; source: string; detail: string } | null = null;
    if ((hostnameChanged || typeChanged) && nextType === "SYSTEM_SUBDOMAIN") {
      const result = await autoSsl(updated, who.auth.user.id);
      ssl = { status: result.status, ok: result.ok, source: result.source, detail: result.detail };
    }
    const refreshed = await prisma.tenantDomain.findUnique({
      where: { id: domain.id },
      include: { tenant: { select: tenantSummarySelect } },
    });
    return {
      domain: serializeDomain(refreshed ?? updated),
      changed: true,
      ssl,
      ...(issuedToken
        ? { verificationTokenExpiresAt: issuedExpiresAt, ...dnsInstructions(nextHostname, issuedToken) }
        : {}),
    };
  });

  app.delete("/v1/domain-center/:id", async (req) => {
    const who = await actor(req, true);
    const { id } = idParam.parse(req.params);
    const body = z
      .object({ force: z.boolean().default(false), confirmHostname: z.string().trim().max(253).optional() })
      .parse(req.body ?? {});
    const domain = await loadDomain(who, id, { write: true });
    if (body.confirmHostname && body.confirmHostname.toLowerCase() !== domain.hostname) {
      throw badRequest("确认域名与要删除的域名不一致，已取消删除");
    }
    return doDeleteDomain(who, domain, body.force);
  });

  /* ---------------- 批量 ---------------- */

  app.post("/v1/domain-center/bulk", async (req) => {
    const who = await actor(req, true);
    const body = z
      .object({
        action: z.enum(["FREEZE", "UNFREEZE", "UNBIND", "CHECK_DNS", "CHECK_SSL", "DELETE"]),
        ids: z.array(z.string().min(1).max(128)).min(1).max(100),
        reason: z.string().trim().max(500).optional(),
        force: z.boolean().default(false),
      })
      .parse(req.body);
    const ids = [...new Set(body.ids)];
    const results: Array<{ id: string; ok: boolean; hostname?: string; status?: string; error?: string }> = [];
    for (const id of ids) {
      try {
        const platformOnly = body.action === "FREEZE" || body.action === "UNFREEZE";
        const domain = await loadDomain(who, id, { write: true, platformOnly });
        let status: string | undefined;
        if (body.action === "FREEZE") status = (await doFreeze(who, domain, body.reason)).domainStatus;
        else if (body.action === "UNFREEZE") status = (await doUnfreeze(who, domain)).domainStatus;
        else if (body.action === "UNBIND") status = (await doUnbind(who, domain, body.force)).domainStatus;
        else if (body.action === "DELETE") status = (await doDeleteDomain(who, domain, body.force)).deleted ? "DELETED" : "FAILED";
        else if (body.action === "CHECK_DNS") status = (await doCheckDns(who, domain)).status;
        else status = (await doCheckSsl(who, domain)).status;
        const checkFailed = (body.action === "CHECK_DNS" && status !== "OK")
          || (body.action === "CHECK_SSL" && status !== "VALID");
        results.push({ id, ok: !checkFailed, hostname: domain.hostname, status });
      } catch (error) {
        results.push({
          id,
          ok: false,
          error: error instanceof AppError ? error.message : "处理失败",
        });
      }
    }
    return {
      action: body.action,
      total: results.length,
      succeeded: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    };
  });
}
