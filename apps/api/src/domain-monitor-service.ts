import { resolve4, resolve6, resolveCname, resolveMx, resolveNs, resolveTxt } from "node:dns/promises";
import { connect as tlsConnect, type PeerCertificate } from "node:tls";
import {
  evaluateDnsRecords,
  evaluateSslCertificate,
  isLocalHostname,
  withDnsTimeout,
} from "./domain-service.js";
import { badRequest } from "./errors.js";
import {
  assertOutboundUrlAllowed,
  defaultOutboundHttp,
  isBlockedIp,
  OutboundBlockedError,
  resolvePinnedAddress,
  type OutboundHttpClient,
} from "./outbound-http.js";

/**
 * 域名监控探测：接入现有 TenantDomain 域名中心，不是独立系统。
 * 覆盖域名到期、DNS（含 MX/NS/TXT 与 SPF/DMARC 提示）、SSL、
 * 网站可用性（状态码/响应时间/关键词/重定向）与 SEO 基础审计。
 *
 * 真实性原则：任一子项失败/未配置/被拦截都如实记录并拉低总体状态，
 * 绝不汇总为 HEALTHY；未启用子项记 SKIPPED 且不计入健康判定，
 * 全部子项未启用时总体为 UNKNOWN（不是成功）。
 *
 * SSRF 防护：HTTP 经 outbound-http（全量 DNS 校验 + IP 钉住 +
 * 不跟随重定向 + 端口白名单 443）；SSL 先 resolvePinnedAddress
 * 校验全部解析地址再连钉住 IP，SNI/证书校验仍用原主机名；
 * 本地/内网主机名直接拦截，解析到私有/保留地址一律拒绝连接。
 */

export type MonitorOverallStatus = "HEALTHY" | "WARNING" | "CRITICAL" | "UNKNOWN";
export type MonitorSeverity = "WARNING" | "CRITICAL";

export interface MonitorConfigLike {
  enabled: boolean;
  intervalMinutes: number;
  checkDns: boolean;
  checkSsl: boolean;
  checkHttp: boolean;
  checkSeo: boolean;
  httpPath: string;
  expectedStatus: number;
  keyword: string | null;
  sslWarningDays: number;
  domainExpiryWarningDays: number;
  responseTimeWarningMs: number;
  consecutiveFailureThreshold: number;
  alertCooldownMinutes: number;
}

export const DEFAULT_MONITOR_CONFIG: MonitorConfigLike = {
  enabled: true,
  intervalMinutes: 30,
  checkDns: true,
  checkSsl: true,
  checkHttp: true,
  checkSeo: true,
  httpPath: "/",
  expectedStatus: 200,
  keyword: null,
  sslWarningDays: 30,
  domainExpiryWarningDays: 30,
  responseTimeWarningMs: 3000,
  consecutiveFailureThreshold: 2,
  alertCooldownMinutes: 60,
};

/** 监控路径只允许站内绝对路径：拒绝协议相对、反斜杠、空白与控制字符。 */
export function validateMonitorHttpPath(input: unknown): string {
  const path = typeof input === "string" && input.trim() ? input.trim() : "/";
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.includes("\\") ||
    /[\s\u0000-\u001f\u007f]/.test(path) ||
    path.length > 500
  ) {
    throw badRequest("监控路径必须是站内绝对路径（如 / 或 /health），不能包含域名、反斜杠或空白");
  }
  return path;
}

export interface SeoCheckItem {
  key: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface SeoAuditResult {
  score: number;
  checks: SeoCheckItem[];
  title: string | null;
  description: string | null;
  canonical: string | null;
  robotsMeta: string | null;
  h1Count: number;
  ogTitle: string | null;
}

function metaContent(html: string, attr: string, value: string): string | null {
  const pattern = new RegExp(
    `<meta[^>]+${attr}\\s*=\\s*["']${value}["'][^>]*>`,
    "i",
  );
  const tag = html.match(pattern)?.[0];
  if (!tag) return null;
  return tag.match(/content\s*=\s*["']([^"']*)["']/i)?.[1]?.trim() || null;
}

/** SEO 基础审计（纯逻辑）：只依据真实抓取到的 HTML 与响应头判定。 */
export function auditSeo(input: {
  html: string;
  headers?: Record<string, string | string[] | undefined>;
  hostname: string;
  configuredTitle?: string | null;
  configuredDescription?: string | null;
}): SeoAuditResult {
  const html = input.html ?? "";
  const title = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim() || null;
  const description = metaContent(html, "name", "description");
  const keywords = metaContent(html, "name", "keywords");
  const robotsMeta = metaContent(html, "name", "robots");
  const ogTitle = metaContent(html, "property", "og:title");
  const ogDescription = metaContent(html, "property", "og:description");
  const canonical =
    html.match(/<link[^>]+rel\s*=\s*["']canonical["'][^>]*>/i)?.[0]
      ?.match(/href\s*=\s*["']([^"']*)["']/i)?.[1]?.trim() || null;
  const h1Count = (html.match(/<h1[\s>]/gi) ?? []).length;
  const hasViewport = Boolean(metaContent(html, "name", "viewport"));
  const hasLang = /<html[^>]+lang\s*=/i.test(html);
  const noindex = Boolean(robotsMeta && /noindex/i.test(robotsMeta));
  const xRobots = input.headers?.["x-robots-tag"];
  const headerNoindex = Boolean(
    (Array.isArray(xRobots) ? xRobots.join(",") : xRobots ?? "").match(/noindex/i),
  );
  const canonicalHostOk = canonical
    ? (() => {
        try {
          return new URL(canonical).hostname.toLowerCase() === input.hostname.toLowerCase();
        } catch {
          return false;
        }
      })()
    : false;

  const checks: SeoCheckItem[] = [
    { key: "title", label: "页面标题", ok: Boolean(title), detail: title ? `标题：${title.slice(0, 80)}` : "未找到 <title>" },
    {
      key: "title_length", label: "标题长度",
      ok: Boolean(title && title.length >= 4 && title.length <= 70),
      detail: title ? `标题 ${title.length} 字（建议 4–70）` : "无标题",
    },
    { key: "description", label: "Meta 描述", ok: Boolean(description), detail: description ? `描述 ${description.length} 字` : "未设置 meta description" },
    { key: "keywords", label: "Meta 关键词", ok: Boolean(keywords), detail: keywords ? "已设置" : "未设置 meta keywords（可选）" },
    { key: "canonical", label: "Canonical", ok: Boolean(canonical && canonicalHostOk), detail: canonical ? (canonicalHostOk ? `指向本域名：${canonical}` : `Canonical 指向其他域名：${canonical}`) : "未设置 canonical" },
    { key: "h1", label: "H1 标题", ok: h1Count === 1, detail: `H1 共 ${h1Count} 个（建议恰好 1 个）` },
    { key: "og", label: "Open Graph", ok: Boolean(ogTitle && ogDescription), detail: ogTitle ? "已设置 og:title" : "未设置 og:title/og:description" },
    { key: "viewport", label: "移动端 viewport", ok: hasViewport, detail: hasViewport ? "已设置" : "未设置 viewport" },
    { key: "lang", label: "页面语言 lang", ok: hasLang, detail: hasLang ? "已设置" : "html 未声明 lang" },
    { key: "indexable", label: "可被索引", ok: !noindex && !headerNoindex, detail: noindex || headerNoindex ? "页面声明 noindex，搜索引擎不会收录" : "未声明 noindex" },
  ];
  if (input.configuredTitle) {
    checks.push({
      key: "configured_title", label: "与域名 SEO 配置一致",
      ok: Boolean(title && title.includes(input.configuredTitle)),
      detail: title && title.includes(input.configuredTitle)
        ? "页面标题包含域名中心配置的 SEO 标题"
        : "页面标题未包含域名中心配置的 SEO 标题，请核对前台是否生效",
    });
  }
  const weights: Record<string, number> = {
    title: 18, title_length: 6, description: 16, keywords: 4, canonical: 12,
    h1: 10, og: 8, viewport: 8, lang: 4, indexable: 14, configured_title: 0,
  };
  let score = 0;
  let total = 0;
  for (const check of checks) {
    const weight = weights[check.key] ?? 0;
    total += weight;
    if (check.ok) score += weight;
  }
  return {
    score: total ? Math.round((score / total) * 100) : 0,
    checks,
    title,
    description,
    canonical,
    robotsMeta,
    h1Count,
    ogTitle,
  };
}

export interface MonitorAlertDraft {
  type: string;
  severity: MonitorSeverity;
  title: string;
  message: string;
}

export interface MonitorProbeResult {
  overallStatus: MonitorOverallStatus;
  ok: boolean;
  dnsStatus: string | null;
  sslStatus: string | null;
  httpStatusCode: number | null;
  responseTimeMs: number | null;
  seoScore: number | null;
  detail: Record<string, unknown>;
  alerts: MonitorAlertDraft[];
  /** 本次是否构成一次失败（用于连续失败计数与阈值告警）。 */
  failed: boolean;
}

export interface MonitorProbeDeps {
  httpClient?: OutboundHttpClient;
  dns?: {
    cname: (host: string) => Promise<string[]>;
    a: (host: string) => Promise<string[]>;
    aaaa: (host: string) => Promise<string[]>;
    mx: (host: string) => Promise<Array<{ exchange: string; priority: number }>>;
    ns: (host: string) => Promise<string[]>;
    txt: (host: string) => Promise<string[][]>;
  };
  tlsProbe?: (hostname: string) => Promise<{
    certificate: PeerCertificate | null;
    authorized: boolean;
    authorizationError: string | null;
    error: string | null;
    blocked?: boolean;
  }>;
  now?: Date;
}

const defaultDns: NonNullable<MonitorProbeDeps["dns"]> = {
  cname: (host) => resolveCname(host),
  a: (host) => resolve4(host),
  aaaa: (host) => resolve6(host),
  mx: (host) => resolveMx(host),
  ns: (host) => resolveNs(host),
  txt: (host) => resolveTxt(host),
};

async function dnsQuery<T>(fn: () => Promise<T>, empty: T): Promise<{ value: T; error: string | null }> {
  try {
    return { value: await withDnsTimeout(fn()), error: null };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "ERROR";
    if (code === "ENOTFOUND" || code === "ENODATA") return { value: empty, error: null };
    return { value: empty, error: code };
  }
}

/**
 * SSL 探测（SSRF 安全）：先全量校验解析地址并钉住 IP 再连 443，
 * 域名解析到内网/保留地址时拒绝连接，绝不直连主机名二次解析。
 */
export async function probeTlsPinned(hostname: string): Promise<{
  certificate: PeerCertificate | null;
  authorized: boolean;
  authorizationError: string | null;
  error: string | null;
  blocked?: boolean;
}> {
  let pinned: { address: string; family: number };
  try {
    assertOutboundUrlAllowed(`https://${hostname}/`, { allowedPorts: [443] });
    pinned = await resolvePinnedAddress(hostname, {});
  } catch (error) {
    return {
      certificate: null, authorized: false, authorizationError: null,
      error: error instanceof OutboundBlockedError ? error.message : "目标地址校验失败",
      blocked: true,
    };
  }
  return new Promise((resolve) => {
    const socket = tlsConnect(
      { host: pinned.address, port: 443, servername: hostname, rejectUnauthorized: false, timeout: 6000 },
      () => {
        const certificate = socket.getPeerCertificate(true);
        const result = {
          certificate: certificate && Object.keys(certificate).length ? certificate : null,
          authorized: socket.authorized,
          authorizationError: socket.authorizationError ? String(socket.authorizationError) : null,
          error: null,
        };
        socket.end();
        resolve(result);
      },
    );
    socket.on("timeout", () => {
      socket.destroy();
      resolve({ certificate: null, authorized: false, authorizationError: null, error: "TIMEOUT" });
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      resolve({ certificate: null, authorized: false, authorizationError: null, error: error.code ?? "TLS_ERROR" });
    });
  });
}

export interface MonitorDomainLike {
  hostname: string;
  domainStatus: string;
  verificationStatus: string;
  verified: boolean;
  expiresAt: Date | null;
  seoTitle: string | null;
  seoDescription: string | null;
}

/** 执行一次完整监控探测。所有子项真实执行，结果如实汇总。 */
export async function probeDomainMonitor(input: {
  domain: MonitorDomainLike;
  config: MonitorConfigLike;
  cnameTarget?: string | null;
  platformAddresses?: string[];
  deps?: MonitorProbeDeps;
}): Promise<MonitorProbeResult> {
  const { domain, config } = input;
  const deps = input.deps ?? {};
  const now = deps.now ?? new Date();
  const dns = deps.dns ?? defaultDns;
  const alerts: MonitorAlertDraft[] = [];
  const detail: Record<string, unknown> = { checkedAt: now.toISOString(), hostname: domain.hostname };
  let dnsStatus: string | null = null;
  let sslStatus: string | null = null;
  let httpStatusCode: number | null = null;
  let responseTimeMs: number | null = null;
  let seoScore: number | null = null;
  let critical = false;
  let warning = false;
  let ranAny = false;

  const alert = (type: string, severity: MonitorSeverity, title: string, message: string) => {
    alerts.push({ type, severity, title, message });
    if (severity === "CRITICAL") critical = true;
    else warning = true;
  };

  // 域名状态与到期（始终判定，不依赖子项开关）。
  ranAny = true;
  const expiryDays = domain.expiresAt
    ? Math.floor((domain.expiresAt.getTime() - now.getTime()) / 86_400_000)
    : null;
  detail.domain = {
    status: domain.domainStatus,
    verificationStatus: domain.verificationStatus,
    expiresAt: domain.expiresAt?.toISOString() ?? null,
    expiryDaysRemaining: expiryDays,
  };
  if (domain.domainStatus === "UNBOUND" || domain.domainStatus === "REJECTED") {
    alert("DOMAIN_UNBOUND", "CRITICAL", "域名未绑定", `${domain.hostname} 当前状态为 ${domain.domainStatus}，未绑定生效，监控结果不代表网站可用`);
  } else if (domain.domainStatus === "FROZEN") {
    alert("DOMAIN_FROZEN", "WARNING", "域名已冻结", `${domain.hostname} 已被冻结，访客无法正常访问`);
  }
  if (domain.verificationStatus !== "VERIFIED" && !domain.verified) {
    alert("DOMAIN_UNVERIFIED", "WARNING", "域名未完成所有权验证", `${domain.hostname} 尚未完成所有权验证，未绑定生效前不会解析到店铺`);
  }
  if (expiryDays !== null && expiryDays < 0) {
    alert("DOMAIN_EXPIRED", "CRITICAL", "域名已过期", `${domain.hostname} 已过期 ${-expiryDays} 天，请立即续费`);
  } else if (expiryDays !== null && expiryDays <= config.domainExpiryWarningDays) {
    alert("DOMAIN_EXPIRING", "WARNING", "域名即将过期", `${domain.hostname} 将在 ${expiryDays} 天后过期，请提前续费`);
  }

  const local = isLocalHostname(domain.hostname);

  // DNS
  if (config.checkDns) {
    ranAny = true;
    const [cname, a, aaaa, mx, ns, txt, dmarc] = await Promise.all([
      dnsQuery(() => dns.cname(domain.hostname), [] as string[]),
      dnsQuery(() => dns.a(domain.hostname), [] as string[]),
      dnsQuery(() => dns.aaaa(domain.hostname), [] as string[]),
      dnsQuery(() => dns.mx(domain.hostname), [] as Array<{ exchange: string; priority: number }>),
      dnsQuery(() => dns.ns(domain.hostname), [] as string[]),
      dnsQuery(() => dns.txt(domain.hostname), [] as string[][]),
      dnsQuery(() => dns.txt(`_dmarc.${domain.hostname}`), [] as string[][]),
    ]);
    const dnsError = cname.error ?? a.error ?? aaaa.error;
    const hasRecords = cname.value.length + a.value.length + aaaa.value.length > 0;
    const evaluated = dnsError && !hasRecords
      ? { status: "ERROR" as const, matched: null, detail: `DNS 查询失败（${dnsError}），请稍后重试` }
      : evaluateDnsRecords({
          cnameRecords: cname.value, aRecords: a.value, aaaaRecords: aaaa.value,
          expectedTarget: input.cnameTarget ?? null,
          platformAddresses: input.platformAddresses ?? [],
        });
    dnsStatus = evaluated.status;
    const privateAddresses = [...a.value, ...aaaa.value].filter((ip) => isBlockedIp(ip));
    const txtFlat = txt.value.map((parts) => parts.join(""));
    const dmarcFlat = dmarc.value.map((parts) => parts.join(""));
    detail.dns = {
      status: evaluated.status,
      detail: evaluated.detail,
      cnameRecords: cname.value,
      aRecords: a.value,
      aaaaRecords: aaaa.value,
      mxRecords: mx.value,
      nsRecords: ns.value,
      hasSpf: txtFlat.some((record) => /^v=spf1/i.test(record)),
      hasDmarc: dmarcFlat.some((record) => /^v=DMARC1/i.test(record)),
      privateAddresses,
      expectedTarget: input.cnameTarget ?? null,
    };
    if (evaluated.status === "NOT_FOUND" || evaluated.status === "ERROR") {
      alert("DNS_FAILED", "CRITICAL", "DNS 解析异常", `${domain.hostname}：${evaluated.detail}`);
    } else if (evaluated.status === "MISMATCH") {
      alert("DNS_MISMATCH", "CRITICAL", "DNS 指向不正确", `${domain.hostname}：${evaluated.detail}`);
    } else if (evaluated.status === "NOT_CONFIGURED") {
      alert("DNS_NOT_CONFIGURED", "WARNING", "无法判定 DNS 接入", `${domain.hostname}：${evaluated.detail}`);
    }
    if (privateAddresses.length) {
      alert("DNS_PRIVATE_ADDRESS", "CRITICAL", "域名解析到内网地址", `${domain.hostname} 解析到私有/保留地址 ${privateAddresses.join(", ")}，已拒绝连接，请核查 DNS 是否被篡改或误配`);
    }
  } else {
    detail.dns = { status: "SKIPPED", detail: "DNS 检测未启用" };
  }

  // SSL
  if (config.checkSsl) {
    ranAny = true;
    if (local) {
      sslStatus = "UNKNOWN";
      detail.ssl = { status: "UNKNOWN", checked: false, detail: "本地域名不做 TLS 检测，也不会签发证书" };
      alert("SSL_NOT_CHECKED", "WARNING", "SSL 未检测", `${domain.hostname} 为本地域名，未做 TLS 检测，不能判定证书正常`);
    } else {
      const probe = await (deps.tlsProbe ?? probeTlsPinned)(domain.hostname);
      const validTo = probe.certificate?.valid_to ? new Date(probe.certificate.valid_to) : null;
      const validFrom = probe.certificate?.valid_from ? new Date(probe.certificate.valid_from) : null;
      const evaluated = probe.error
        ? {
            status: "INVALID" as const, daysRemaining: null,
            detail: probe.blocked
              ? `SSL 检测被安全策略拦截：${probe.error}`
              : `TLS 连接失败（${probe.error}），域名可能未接入或未配置证书`,
          }
        : evaluateSslCertificate({
            validFrom, validTo, authorized: probe.authorized,
            authorizationError: probe.authorizationError,
            warningDays: config.sslWarningDays, now,
            hostname: domain.hostname,
            subjectAltName: probe.certificate?.subjectaltname ?? null,
          });
      sslStatus = evaluated.status;
      const issuerRaw = probe.certificate?.issuer?.O ?? probe.certificate?.issuer?.CN ?? null;
      detail.ssl = {
        status: evaluated.status,
        checked: true,
        detail: evaluated.detail,
        daysRemaining: evaluated.daysRemaining,
        expiresAt: validTo?.toISOString() ?? null,
        issuer: Array.isArray(issuerRaw) ? issuerRaw.join(", ") : issuerRaw,
        authorized: probe.authorized,
        subjectAltName: probe.certificate?.subjectaltname ?? null,
        blocked: Boolean(probe.blocked),
      };
      if (evaluated.status === "EXPIRED" || evaluated.status === "INVALID") {
        alert("SSL_INVALID", "CRITICAL", "SSL 证书异常", `${domain.hostname}：${evaluated.detail}`);
      } else if (evaluated.status === "EXPIRING") {
        alert("SSL_EXPIRING", "WARNING", "SSL 证书即将过期", `${domain.hostname}：${evaluated.detail}`);
      }
    }
  } else {
    detail.ssl = { status: "SKIPPED", detail: "SSL 检测未启用" };
  }

  // 网站可用性 + SEO（同一次抓取，避免重复请求；SEO 单独开启时也抓取）
  let html = "";
  let httpHeaders: Record<string, string | string[] | undefined> = {};
  let httpFetched = false;
  if (config.checkHttp || config.checkSeo) {
    ranAny = true;
    const path = validateMonitorHttpPath(config.httpPath);
    const url = `https://${domain.hostname}${path}`;
    const started = Date.now();
    try {
      const response = await (deps.httpClient ?? defaultOutboundHttp).request(
        { method: "GET", url, timeoutMs: 8000, maxResponseBytes: 512 * 1024, headers: { accept: "text/html,application/xhtml+xml" } },
        { allowedPorts: [443] },
      );
      responseTimeMs = Date.now() - started;
      httpStatusCode = response.status;
      html = response.body;
      httpHeaders = response.headers;
      httpFetched = true;
      const location = response.headers.location;
      const redirectTo = Array.isArray(location) ? location[0] : location;
      const statusOk = response.status === config.expectedStatus;
      const keywordOk = config.keyword ? html.includes(config.keyword) : null;
      detail.http = {
        status: statusOk && keywordOk !== false ? "OK" : "FAILED",
        url, statusCode: response.status, expectedStatus: config.expectedStatus,
        responseTimeMs, redirectTo: redirectTo ?? null,
        keyword: config.keyword, keywordFound: keywordOk,
        detail: statusOk
          ? (keywordOk === false ? `状态码 ${response.status} 正常，但未找到关键词「${config.keyword}」` : `状态码 ${response.status}，响应 ${responseTimeMs}ms`)
          : `状态码 ${response.status}，期望 ${config.expectedStatus}${redirectTo ? `，重定向到 ${redirectTo}（监控不跟随重定向）` : ""}`,
      };
      if (config.checkHttp) {
        if (!statusOk) {
          alert("HTTP_STATUS", response.status >= 500 ? "CRITICAL" : "WARNING", "网站状态码异常", `${url} 返回 ${response.status}，期望 ${config.expectedStatus}`);
        }
        if (keywordOk === false) {
          alert("HTTP_KEYWORD_MISSING", "WARNING", "网站关键词缺失", `${url} 未找到关键词「${config.keyword}」，页面内容可能异常`);
        }
        if (responseTimeMs > config.responseTimeWarningMs) {
          alert("HTTP_SLOW", "WARNING", "网站响应缓慢", `${url} 响应 ${responseTimeMs}ms，超过阈值 ${config.responseTimeWarningMs}ms`);
        }
      }
    } catch (error) {
      responseTimeMs = Date.now() - started;
      const blocked = error instanceof OutboundBlockedError;
      const message = blocked ? error.message : "网站请求失败";
      detail.http = {
        status: blocked ? "BLOCKED" : "FAILED", url, statusCode: null,
        expectedStatus: config.expectedStatus, responseTimeMs,
        detail: blocked ? `网站检测被安全策略拦截：${message}` : `网站请求失败：${message}`,
        blocked,
      };
      if (config.checkHttp || config.checkSeo) {
        alert("HTTP_UNREACHABLE", "CRITICAL", "网站无法访问", `${url}：${blocked ? `网站检测被安全策略拦截：${message}` : `网站请求失败：${message}`}`);
      }
    }
  } else {
    detail.http = { status: "SKIPPED", detail: "网站检测未启用" };
  }

  // SEO
  if (config.checkSeo) {
    if (!httpFetched) {
      detail.seo = { status: "FAILED", score: null, detail: "未能抓取页面，SEO 无法判定（不计为通过）" };
      alert("SEO_UNREACHABLE", "WARNING", "SEO 无法检测", `${domain.hostname} 页面抓取失败，SEO 未判定`);
    } else {
      const audit = auditSeo({
        html, headers: httpHeaders, hostname: domain.hostname,
        configuredTitle: domain.seoTitle, configuredDescription: domain.seoDescription,
      });
      seoScore = audit.score;
      detail.seo = { status: audit.score >= 80 ? "OK" : audit.score >= 50 ? "WARNING" : "FAILED", ...audit };
      if (audit.score < 50) {
        alert("SEO_LOW", "WARNING", "SEO 评分偏低", `${domain.hostname} SEO 评分 ${audit.score}，请按检测项逐项完善`);
      } else if (audit.score < 80) {
        alert("SEO_IMPROVE", "WARNING", "SEO 待完善", `${domain.hostname} SEO 评分 ${audit.score}，仍有未通过项`);
      }
    }
  } else {
    detail.seo = { status: "SKIPPED", detail: "SEO 检测未启用" };
  }

  const overallStatus: MonitorOverallStatus = !ranAny
    ? "UNKNOWN"
    : critical
      ? "CRITICAL"
      : warning
        ? "WARNING"
        : "HEALTHY";
  return {
    overallStatus,
    ok: overallStatus === "HEALTHY",
    dnsStatus, sslStatus, httpStatusCode, responseTimeMs, seoScore,
    detail, alerts,
    failed: overallStatus === "CRITICAL",
  };
}
