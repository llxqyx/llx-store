import { createHash } from "node:crypto";
import type { PrismaClient, Tenant, TenantDomain } from "@prisma/client";
import type { FastifyRequest } from "fastify";
import type { ApiConfig } from "./config.js";
import {
  checkDomainServable,
  effectivePolicy,
  normalizeHostname,
  resolveDomainRedirect,
  type DomainRedirect,
} from "./domain-service.js";
import { withTenantTransaction } from "./db.js";
import { AppError, notFound } from "./errors.js";

export type { DomainRedirect };

function requestHostname(req: FastifyRequest): string | null {
  // req.hostname 已由 Fastify 解析（trustProxy 时取 X-Forwarded-Host 首项）；
  // 再走一遍规范化，拒绝 IP 字面量、非法标签等 Host 注入形态。
  return normalizeHostname(req.hostname);
}

/**
 * 已登录成员切换店铺：x-tenant-slug 仅作目标提示，服务端必须同时校验
 * 有效会话、店铺 ACTIVE 与该用户在目标店铺的 ACTIVE 成员关系，三者
 * 缺一即忽略该提示、回落域名解析。未登录或非成员绝不能凭请求头
 * 切换租户（防越权），总部非成员也不能借此进入下级店铺经营后台。
 */
const switchedTenantCache = new WeakMap<object, Promise<Tenant | null>>();

function resolveMemberSwitchedTenant(
  req: FastifyRequest,
  prisma: PrismaClient,
): Promise<Tenant | null> {
  const cached = switchedTenantCache.get(req);
  if (cached) return cached;
  const promise = resolveMemberSwitchedTenantUncached(req, prisma);
  switchedTenantCache.set(req, promise);
  return promise;
}

async function resolveMemberSwitchedTenantUncached(
  req: FastifyRequest,
  prisma: PrismaClient,
): Promise<Tenant | null> {
  const slugHeader = req.headers["x-tenant-slug"];
  const slug = typeof slugHeader === "string" ? slugHeader.trim().toLowerCase() : "";
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(slug)) return null;
  const authorization = req.headers.authorization;
  const bearer = typeof authorization === "string" && authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length).trim()
    : "";
  const cookieToken = (req as FastifyRequest & { cookies?: Record<string, string | undefined> })
    .cookies?.llx_session;
  const token = bearer || cookieToken;
  if (!token) return null;
  const session = await prisma.session.findUnique({
    where: { tokenHash: createHash("sha256").update(token).digest("hex") },
    include: { user: { select: { id: true, status: true } } },
  }).catch(() => null);
  if (!session || session.revokedAt || session.expiresAt <= new Date() || session.user.status !== "ACTIVE") {
    return null;
  }
  const tenant = await prisma.tenant.findUnique({ where: { slug } }).catch(() => null);
  if (!tenant || tenant.status !== "ACTIVE") return null;
  const member = await withTenantTransaction(prisma, tenant.id, (tx) =>
    tx.tenantMember.findFirst({
      where: { tenantId: tenant.id, userId: session.user.id, status: "ACTIVE" },
      select: { id: true },
    }),
  ).catch(() => null);
  return member ? tenant : null;
}

export async function resolveTenant(
  req: FastifyRequest,
  prisma: PrismaClient,
  config: ApiConfig,
): Promise<Tenant> {
  // 成员切换优先于 Host 域名：同一后台域名下切换到自己有成员关系的
  // ACTIVE 店铺后，后续接口必须作用于目标店铺，而不是域名所属店铺。
  const switched = await resolveMemberSwitchedTenant(req, prisma);
  if (switched) return switched;
  const hostname = requestHostname(req);
  if (hostname) {
    const domain = await prisma.tenantDomain.findUnique({
      where: { hostname },
      include: { tenant: true },
    });

    // 必须同时满足：域名 ACTIVE + 所有权 VERIFIED + 未过期 + 租户 ACTIVE。
    // 冻结/解绑/待审核/待验证域名一律不解析到店铺。
    if (domain && checkDomainServable(domain, domain.tenant.status).servable) {
      return domain.tenant;
    }
  }

  // Development-only convenience. Production config validation rejects this flag.
  if (config.nodeEnv !== "production" && config.allowDevTenantHeader) {
    const slug = req.headers["x-tenant-slug"];
    if (typeof slug === "string" && slug.trim()) {
      const tenant = await prisma.tenant.findUnique({ where: { slug: slug.trim() } });
      if (tenant?.status === "ACTIVE") {
        return tenant;
      }
    }
  }

  throw notFound("店铺不存在或域名尚未验证");
}

export async function tryResolveTenant(
  req: FastifyRequest,
  prisma: PrismaClient,
  config: ApiConfig,
): Promise<Tenant | null> {
  try {
    return await resolveTenant(req, prisma, config);
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 404) {
      return null;
    }
    throw error;
  }
}

/**
 * 旧域名跳转信息：源域名配置了 redirectToDomainId 且目标同租户可用时返回
 * 跳转目标，供 storefront/反向代理做 301/302。无跳转时返回 null。
 * 注意：resolveTenant 仍会解析源域名到店铺（API 不中断），是否跳转由前端层决定。
 */
export async function getDomainRedirectForHostname(
  hostnameInput: string,
  prisma: PrismaClient,
): Promise<DomainRedirect | null> {
  const hostname = normalizeHostname(hostnameInput);
  if (!hostname) return null;
  const source = await prisma.tenantDomain.findUnique({ where: { hostname } });
  if (!source?.redirectToDomainId) return null;
  const [siblings, policyRow] = await Promise.all([
    prisma.tenantDomain.findMany({ where: { tenantId: source.tenantId } }),
    prisma.domainPolicy.findUnique({ where: { id: 1 } }),
  ]);
  const policy = effectivePolicy(policyRow);
  return resolveDomainRedirect(
    source,
    new Map(siblings.map((domain: TenantDomain) => [domain.id, domain])),
    { policyAllowsRedirect: policy.redirectOldDomains },
  );
}

export async function getDomainRedirect(
  req: FastifyRequest,
  prisma: PrismaClient,
): Promise<DomainRedirect | null> {
  return getDomainRedirectForHostname(req.hostname, prisma);
}
