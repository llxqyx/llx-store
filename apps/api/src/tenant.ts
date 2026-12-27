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
import { AppError, notFound } from "./errors.js";

export type { DomainRedirect };

function requestHostname(req: FastifyRequest): string | null {
  // req.hostname 已由 Fastify 解析（trustProxy 时取 X-Forwarded-Host 首项）；
  // 再走一遍规范化，拒绝 IP 字面量、非法标签等 Host 注入形态。
  return normalizeHostname(req.hostname);
}

export async function resolveTenant(
  req: FastifyRequest,
  prisma: PrismaClient,
  config: ApiConfig,
): Promise<Tenant> {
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
