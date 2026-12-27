import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Prisma, PrismaClient } from "@prisma/client";
import { withTenantTransaction } from "./db.js";
import {
  certificateCoversHostname,
  evaluateSslCertificate,
  isLocalHostname,
  type DomainSslStatus,
} from "./domain-service.js";
import { probeTlsPinned } from "./domain-monitor-service.js";

/**
 * 分站/商家系统子域名自动 SSL：只认实际状态，绝不按配置开关虚报。
 *
 * 判定顺序：
 * 1. TLS 实测（钉住解析 IP、SNI 用原主机名）：服务器实际返回的证书
 *    覆盖域名、链校验通过且未过期，才记 VALID/EXPIRING。
 * 2. TLS 连不上时，若配置了 WILDCARD_SSL_CERT_PATH，解析反向代理
 *    实际安装的证书文件核对 SAN/有效期/签发者；自签证书不记 VALID。
 * 3. 两者都拿不到可信证据：记 PENDING 并写明原因（泛解析未生效、
 *    泛证书未部署、证书不覆盖等），等总部落地后重新检测即可转正。
 *
 * WILDCARD_SSL_READY 只是运维声明：声明已就绪但实测未通过时，
 * 详情会明确写「已声明就绪但实测未通过」，状态仍为待配置。
 * 本模块不签发、不续期证书，也不改 DNS/Nginx。
 */

export type SslCheckSource = "tls-probe" | "cert-file" | "none";

export interface DomainSslCheckResult {
  status: DomainSslStatus;
  ok: boolean;
  source: SslCheckSource;
  sslExpiresAt: Date | null;
  sslIssuer: string | null;
  subjectAltName: string | null;
  daysRemaining: number | null;
  authorized: boolean;
  authorizationError: string | null;
  detail: string;
  checkedAt: Date;
}

export interface DomainSslCheckOptions {
  /** 反向代理实际安装的通配符证书文件（PEM，可含链）。 */
  certPath?: string | null;
  /** 运维声明泛证书已就绪（仅提示口径，不作为生效依据）。 */
  declaredReady?: boolean;
  warningDays?: number;
  now?: Date;
  /** 测试注入：TLS 探针替身。 */
  tlsProbe?: typeof probeTlsPinned;
  /** 测试注入：证书文件读取替身。 */
  readCertFile?: (path: string) => Promise<string>;
  /**
   * 实测拿不到证书时的状态：自动开通记 PENDING（等待泛证书落地），
   * 手动检测沿用 INVALID（明确检测未通过）。
   */
  failureStatus?: "PENDING" | "INVALID";
}

function issuerName(cert: X509Certificate): string | null {
  const match = /(?:^|,\s*)O=([^,]+)/.exec(cert.issuer) ?? /(?:^|,\s*)CN=([^,]+)/.exec(cert.issuer);
  return match?.[1]?.trim() || cert.issuer || null;
}

/** 解析 PEM（可含链）并核对叶子证书是否真实覆盖目标域名。纯函数便于单测。 */
export function evaluateCertificatePem(input: {
  hostname: string;
  pem: string;
  now?: Date;
  warningDays?: number;
}): Omit<DomainSslCheckResult, "checkedAt" | "source"> {
  const blocks = input.pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  if (!blocks.length) {
    return {
      status: "PENDING", ok: false, sslExpiresAt: null, sslIssuer: null,
      subjectAltName: null, daysRemaining: null, authorized: false,
      authorizationError: null,
      detail: "证书文件中没有可解析的证书，泛域名证书尚未实际部署",
    };
  }
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(blocks[0]!);
  } catch {
    return {
      status: "PENDING", ok: false, sslExpiresAt: null, sslIssuer: null,
      subjectAltName: null, daysRemaining: null, authorized: false,
      authorizationError: null,
      detail: "证书文件解析失败，泛域名证书尚未实际部署或文件损坏",
    };
  }
  const validFrom = new Date(leaf.validFrom);
  const validTo = new Date(leaf.validTo);
  const san = leaf.subjectAltName ?? null;
  const issuer = issuerName(leaf);
  // 自签证书（签发者=主体且能用自身公钥验签）不是公开可信证书，
  // 浏览器会报警，不能记为 SSL 已生效。
  let selfSigned = false;
  try {
    selfSigned = leaf.issuer === leaf.subject && leaf.verify(leaf.publicKey);
  } catch {
    selfSigned = leaf.issuer === leaf.subject;
  }
  if (selfSigned) {
    return {
      status: "INVALID", ok: false,
      sslExpiresAt: Number.isNaN(validTo.getTime()) ? null : validTo,
      sslIssuer: issuer, subjectAltName: san, daysRemaining: null,
      authorized: false, authorizationError: "SELF_SIGNED",
      detail: `证书文件为自签证书（SAN：${san ?? "无"}），浏览器不信任，不能视为泛域名证书已生效`,
    };
  }
  // 文件含链时逐级验签：叶子须确由下一张证书签发，防拿错文件冒充。
  if (blocks.length > 1) {
    try {
      const chainIssuer = new X509Certificate(blocks[1]!);
      if (!leaf.verify(chainIssuer.publicKey) || !leaf.checkIssued(chainIssuer)) {
        return {
          status: "INVALID", ok: false,
          sslExpiresAt: Number.isNaN(validTo.getTime()) ? null : validTo,
          sslIssuer: issuer, subjectAltName: san, daysRemaining: null,
          authorized: false, authorizationError: "CHAIN_MISMATCH",
          detail: "证书文件中的链不匹配（叶子证书并非由链中下一张证书签发），请检查部署的证书文件",
        };
      }
    } catch {
      return {
        status: "INVALID", ok: false,
        sslExpiresAt: Number.isNaN(validTo.getTime()) ? null : validTo,
        sslIssuer: issuer, subjectAltName: san, daysRemaining: null,
        authorized: false, authorizationError: "CHAIN_PARSE_FAILED",
        detail: "证书链解析失败，请检查部署的证书文件",
      };
    }
  }
  const evaluated = evaluateSslCertificate({
    validFrom: Number.isNaN(validFrom.getTime()) ? null : validFrom,
    validTo: Number.isNaN(validTo.getTime()) ? null : validTo,
    // 非自签且（有链时）链验签通过；公开信任根由签发机构保证，
    // 详情中注明来源为证书文件实测，不冒充浏览器侧验证。
    authorized: true,
    warningDays: input.warningDays,
    now: input.now,
    hostname: input.hostname,
    subjectAltName: san,
  });
  const covers = certificateCoversHostname(san, input.hostname);
  return {
    status: evaluated.status,
    ok: evaluated.status === "VALID" || evaluated.status === "EXPIRING",
    sslExpiresAt: Number.isNaN(validTo.getTime()) ? null : validTo,
    sslIssuer: issuer,
    subjectAltName: san,
    daysRemaining: evaluated.daysRemaining,
    authorized: true,
    authorizationError: null,
    detail: covers
      ? `证书文件实测：${evaluated.detail}（签发者 ${issuer ?? "未知"}，SAN：${san ?? "无"}）`
      : `证书文件实测：已部署证书不覆盖 ${input.hostname}（SAN：${san ?? "无"}），泛域名证书尚未覆盖该后缀`,
  };
}

/** 对一个主机名做自动 SSL 实测。永不抛错，失败如实记状态与原因。 */
export async function checkDomainSslActual(
  hostname: string,
  options: DomainSslCheckOptions = {},
): Promise<DomainSslCheckResult> {
  const checkedAt = options.now ?? new Date();
  const failureStatus = options.failureStatus ?? "PENDING";
  const declaredNote = options.declaredReady
    ? "运维已声明泛证书就绪（WILDCARD_SSL_READY），但实测未通过，以实测为准"
    : "泛域名证书尚未部署或未覆盖该域名";
  if (isLocalHostname(hostname)) {
    return {
      status: failureStatus, ok: false, source: "none", sslExpiresAt: null,
      sslIssuer: null, subjectAltName: null, daysRemaining: null,
      authorized: false, authorizationError: null,
      detail: "本地域名不做 TLS 检测，也不会签发证书", checkedAt,
    };
  }

  // 1) TLS 实测：以服务器实际返回的证书为准。
  const probe = await (options.tlsProbe ?? probeTlsPinned)(hostname).catch((error: unknown) => ({
    certificate: null,
    authorized: false,
    authorizationError: null,
    error: error instanceof Error ? error.message : "TLS_PROBE_FAILED",
    blocked: false,
  }));
  if (!probe.error && probe.certificate) {
    const validTo = probe.certificate.valid_to ? new Date(probe.certificate.valid_to) : null;
    const validFrom = probe.certificate.valid_from ? new Date(probe.certificate.valid_from) : null;
    const evaluated = evaluateSslCertificate({
      validFrom,
      validTo,
      authorized: probe.authorized,
      authorizationError: probe.authorizationError,
      warningDays: options.warningDays,
      now: checkedAt,
      hostname,
      subjectAltName: probe.certificate.subjectaltname ?? null,
    });
    const issuerRaw = probe.certificate.issuer?.O ?? probe.certificate.issuer?.CN ?? null;
    return {
      status: evaluated.status,
      ok: evaluated.status === "VALID" || evaluated.status === "EXPIRING",
      source: "tls-probe",
      sslExpiresAt: validTo,
      sslIssuer: Array.isArray(issuerRaw) ? issuerRaw.join(", ") : issuerRaw,
      subjectAltName: probe.certificate.subjectaltname ?? null,
      daysRemaining: evaluated.daysRemaining,
      authorized: probe.authorized,
      authorizationError: probe.authorizationError,
      detail: `TLS 实测：${evaluated.detail}`,
      checkedAt,
    };
  }
  const probeDetail = probe.blocked
    ? `TLS 实测被安全策略拦截（${probe.error}）`
    : `TLS 实测未连通（${probe.error ?? "无证书返回"}），域名可能未解析到本机或反向代理未配置该域名证书`;

  // 2) 证书文件实测：服务器回连自身公网地址不通时，以实际安装文件为准。
  if (options.certPath) {
    try {
      const pem = await (options.readCertFile ?? ((path: string) => readFile(path, "utf8")))(options.certPath);
      const evaluated = evaluateCertificatePem({
        hostname, pem, now: checkedAt, warningDays: options.warningDays,
      });
      return {
        ...evaluated,
        source: "cert-file",
        detail: evaluated.ok
          ? `${evaluated.detail}；${probeDetail}，请确认反向代理已加载该证书并重载`
          : `${evaluated.detail}；${probeDetail}`,
        checkedAt,
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "READ_FAILED";
      return {
        status: failureStatus, ok: false, source: "none", sslExpiresAt: null,
        sslIssuer: null, subjectAltName: null, daysRemaining: null,
        authorized: false, authorizationError: null,
        detail: `${declaredNote}：证书文件 ${options.certPath} 读取失败（${code}）；${probeDetail}`,
        checkedAt,
      };
    }
  }

  // 3) 无可信证据：如实待配置，绝不虚报已生效。
  return {
    status: failureStatus, ok: false, source: "none", sslExpiresAt: null,
    sslIssuer: null, subjectAltName: null, daysRemaining: null,
    authorized: false, authorizationError: null,
    detail: `${declaredNote}：${probeDetail}。部署泛解析与通配符证书（或配置 WILDCARD_SSL_CERT_PATH）后在域名管理重新检测 SSL 即可转正`,
    checkedAt,
  };
}

/**
 * 开通后自动 SSL：实测并回写域名 sslStatus/到期/签发者/详情，
 * 同时写 DomainEvent 留痕。失败不抛错、不阻断开通，只如实记录。
 */
export async function applyAutoDomainSsl(
  prisma: PrismaClient,
  domain: { id: string; tenantId: string; hostname: string },
  options: DomainSslCheckOptions & { actorId?: string | null; eventType?: string } = {},
): Promise<DomainSslCheckResult> {
  const result = await checkDomainSslActual(domain.hostname, options);
  try {
    await withTenantTransaction(prisma, domain.tenantId, async (tx) => {
      await tx.tenantDomain.update({
        where: { id: domain.id },
        data: {
          sslStatus: result.status,
          sslExpiresAt: result.sslExpiresAt,
          sslIssuer: result.sslIssuer,
          sslLastCheckedAt: result.checkedAt,
          lastSslDetail: {
            mode: "auto",
            source: result.source,
            hostname: domain.hostname,
            detail: result.detail,
            note: result.detail,
            daysRemaining: result.daysRemaining,
            authorized: result.authorized,
            authorizationError: result.authorizationError,
            subjectAltName: result.subjectAltName,
            declaredReady: Boolean(options.declaredReady),
          } as Prisma.InputJsonValue,
        },
      });
      await tx.domainEvent.create({
        data: {
          tenantId: domain.tenantId,
          domainId: domain.id,
          eventType: options.eventType ?? "SSL_AUTO_CHECKED",
          actorType: options.actorId ? "USER" : "SYSTEM",
          actorId: options.actorId ?? null,
          detail: {
            hostname: domain.hostname,
            sslStatus: result.status,
            source: result.source,
            detail: result.detail,
          } as Prisma.InputJsonValue,
        },
      });
    });
  } catch {
    // 回写失败不阻断开通；状态保持开通时的 PENDING，下次检测可纠正。
  }
  return result;
}

/**
 * 分站/商家开通后按店铺主域名自动实测 SSL（事务提交后调用）。
 * 找不到主域名或实测失败都不抛错，返回 null/待配置结果，
 * 开通本身不受影响，状态如实留在域名记录里。
 */
export async function applyAutoDomainSslForShop(
  prisma: PrismaClient,
  shop: { shopTenantId?: string | null; hostname?: string | null } | null | undefined,
  options: DomainSslCheckOptions & { actorId?: string | null } = {},
): Promise<DomainSslCheckResult | null> {
  if (!shop?.shopTenantId || !shop.hostname) return null;
  try {
    const domain = await prisma.tenantDomain.findFirst({
      where: { tenantId: shop.shopTenantId, hostname: shop.hostname },
      select: { id: true, tenantId: true, hostname: true },
    });
    if (!domain) return null;
    return await applyAutoDomainSsl(prisma, domain, options);
  } catch {
    return null;
  }
}
