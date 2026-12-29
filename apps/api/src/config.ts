import { hkdfSync } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import type { OutboundHttpClient } from "./outbound-http.js";
import {
  createEncryptionKeyring,
  parsePreviousEncryptionKeys,
  type EncryptionKeyring,
} from "./secret.js";

const booleanFromEnv = z
  .enum(["true", "false"])
  .default("false")
  .transform((value) => value === "true");

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  API_HOST: z.string().min(1).default("0.0.0.0"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().url(),
  APP_DATABASE_URL: z.string().url().optional(),
  // 平台运行时账号 llx_platform：仅供平台权限/内部任务路径的独立 client，
  // 与 llx_app 分离，使 B 类表策略可按数据库角色区分（GUC 不是权限边界）。
  PLATFORM_DATABASE_URL: z.string().url().optional(),
  REDIS_URL: z.string().url().optional(),
  // ── 拆分密钥（原 APP_SECRET 一秘多用已拆分，见 docs/P0P1-密钥WebhookOIDC报告.md）──
  // WORKER_INTERNAL_SECRET：API 内部接口鉴权，API 与 Worker 各持一份相同值；
  //   Worker 只持有它，不持有任何数据加密/签名密钥。
  // DATA_ENCRYPTION_KEY(+_ID/_PREVIOUS_KEYS)：数据库密文 envelope 加密密钥环，
  //   仅 API 持有。轮换时新密钥设为当前、旧密钥移入 PREVIOUS_KEYS。
  // STORAGE_SIGNING_KEY：本地存储上传令牌签名，仅 API 持有。
  // AUTH_HASH_KEY：IP/邮箱审计哈希、登录挑战、恢复码、OIDC state 签名，仅 API 持有。
  // APP_SECRET：遗留变量，仅用于解密拆分前的 v1 历史密文与比对历史哈希，
  //   不再用于任何新加密/签名/鉴权；生产必须配置上面四把拆分密钥，
  //   非生产未配置时由 APP_SECRET 经 HKDF 域分离派生（仅限本地/测试）。
  WORKER_INTERNAL_SECRET: z.string().min(32).optional(),
  DATA_ENCRYPTION_KEY: z.string().min(32).optional(),
  DATA_ENCRYPTION_KEY_ID: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/)
    .default("k1"),
  DATA_ENCRYPTION_PREVIOUS_KEYS: z.string().trim().max(8192).optional(),
  STORAGE_SIGNING_KEY: z.string().min(32).optional(),
  AUTH_HASH_KEY: z.string().min(32).optional(),
  APP_SECRET: z.string().min(32).optional(),
  CORS_ORIGINS: z.string().default("http://localhost:3000"),
  ALLOW_DEV_TENANT_HEADER: booleanFromEnv,
  EXPOSE_DEV_AUTH_TOKENS: booleanFromEnv,
  MOCK_PAYMENT_SECRET: z.string().min(32).optional(),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  COOKIE_SECURE: z.enum(["true", "false"]).optional(),
  TRUST_PROXY: booleanFromEnv,
  // 可信反向代理 IP/CIDR 名单（逗号分隔）。设置后仅名单内代理的
  // X-Forwarded-For / X-Forwarded-Host 被采信，客户端直连伪造的
  // 转发头一律忽略。生产禁止 TRUST_PROXY=true 而不设名单（信任全部来源）。
  TRUSTED_PROXIES: z.string().trim().max(2048).optional(),
  // 登录失败/风险审计在线保留天数，超期由维护任务聚合归档后清理。
  AUTH_AUDIT_RETENTION_DAYS: z.coerce.number().int().min(30).max(3650).default(180),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  ALERT_WEBHOOK_URL: z.string().url().optional(),
  // 告警 Webhook HMAC 签名密钥（与其它密钥必须互不相同）；设置后
  // 告警请求带 x-llx-signature，接收方应验签。未设置则不签名。
  ALERT_WEBHOOK_SECRET: z.string().min(32).optional(),
  // LLX ID（自建 OIDC）issuer 白名单，逗号分隔的 https 地址。
  // 生产未配置时 LLX ID 登录禁用（失败关闭）；Google OIDC issuer
  // 固定为 https://accounts.google.com，不受此项影响。
  OIDC_ALLOWED_ISSUERS: z.string().trim().max(4096).optional(),
  // LLX ID 总部管理员白名单：逗号分隔的 LLX ID sub 或用户名。
  // 命中的账号经 LLX ID 登录时绑定为总部管理员（平台管理员 +
  // 当前店铺 OWNER）；未配置则不做任何自动绑定，后台权限只认
  // 已有的平台管理员/店铺成员/商家映射。不要填邮箱。
  OIDC_ADMIN_ALLOWLIST: z.string().trim().max(2048).optional(),
  // 租户 Webhook 允许投递到私有/回环地址：仅非生产本地联调，
  // 生产设置 true 会被拒绝启动。
  WEBHOOK_ALLOW_PRIVATE_TARGETS: booleanFromEnv,
  // 运行时数据库权限周期监控（见 @llx/db-role-gate DatabaseRoleMonitor）：
  // 生产默认每 60s 复查 llx_app/llx_platform，0（禁用）在生产被拒绝；
  // 非生产不启动监控（启动门禁同样跳过）。ON_VIOLATION=exit 时确认
  // 违规后失败关闭退出，alert 时仅告警（处置靠值班响应）。
  DB_ROLE_MONITOR_INTERVAL_MS: z.coerce.number().int().min(0).max(3600000).default(60000),
  DB_ROLE_MONITOR_ON_VIOLATION: z.enum(["alert", "exit"]).default("alert"),
  // RLS 策略指纹钉扎（32 位 MD5 十六进制，见 @llx/db-role-gate）：
  // 未配置时监控以首轮指纹为进程内基线检测运行期漂移；配置后与
  // 钉扎值比对，合法迁移改策略后须同步更新。指纹非秘密，可入日志。
  DB_ROLE_MONITOR_RLS_FINGERPRINT: z
    .string()
    .trim()
    .regex(/^[0-9a-f]{32}$/, "DB_ROLE_MONITOR_RLS_FINGERPRINT must be a 32-char md5 hex")
    .optional(),
  EMAIL_MOCK: booleanFromEnv,
  SMTP_HOST: z.string().trim().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: booleanFromEnv,
  SMTP_USER: z.string().trim().min(1).optional(),
  SMTP_PASSWORD: z.string().min(1).optional(),
  EMAIL_FROM: z.string().trim().min(3).optional(),
  PUBLIC_STOREFRONT_URL: z.string().url().default("http://localhost:3300"),
  REQUIRE_ADMIN_MFA: booleanFromEnv,
  WEBAUTHN_RP_ID: z.string().trim().min(1).default("localhost"),
  WEBAUTHN_RP_NAME: z.string().trim().min(1).default("LLX Store"),
  WEBAUTHN_ORIGIN: z.string().url().default("http://localhost:3300"),
  STORAGE_MOCK: booleanFromEnv,
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().trim().min(1).default("auto"),
  S3_BUCKET: z.string().trim().min(1).optional(),
  S3_ACCESS_KEY_ID: z.string().trim().min(1).optional(),
  S3_SECRET_ACCESS_KEY: z.string().trim().min(1).optional(),
  S3_PUBLIC_BASE_URL: z.string().url().optional(),
  S3_FORCE_PATH_STYLE: booleanFromEnv,
  LOCAL_STORAGE_DIR: z.string().trim().min(1).default("./storage"),
  // 上传病毒扫描（ClamAV clamd INSTREAM，fail-closed）：生产默认必需，
  // 非生产设 UPLOAD_SCAN_REQUIRED=true 启用；必需但未配置 CLAMAV_HOST
  // 或扫描器不可用/超时时，完成接口返回 503 且资产不进入 READY。
  UPLOAD_SCAN_REQUIRED: booleanFromEnv,
  CLAMAV_HOST: z.string().trim().min(1).max(255).optional(),
  CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  CLAMAV_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300000).default(30000),
  // 图片解码重编码（剥离 EXIF 等元数据、像素上限）：默认开启；
  // 仅本地隔离调试可关，生产关闭会被 loadConfig 拒绝。
  UPLOAD_IMAGE_REENCODE: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  PUBLIC_API_URL: z.string().url().default("http://localhost:4000"),
  LISTENER_TOKEN: z.string().trim().min(32).optional(),
  // 分店域名接入：CNAME 应指向的平台域名；未配置时 check-dns 明确返回未配置，不做虚构判定。
  DOMAIN_CNAME_TARGET: z.string().trim().toLowerCase().regex(/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/).optional(),
  // 平台服务器公网 IP（逗号分隔）：域名 A/AAAA 直接指向平台服务器同样判定已接入，
  // 不要求必须 CNAME；泛解析到服务器的商家/分站域名据此判定，不再报无法判定。
  DOMAIN_PLATFORM_IPS: z.string().trim().max(500).optional(),
  // 系统二级域名后缀，默认 example.com（分店申请 abc 即分配 abc.example.com）；
  // 域名策略表中的 systemDomainSuffix 优先于此环境变量。仅为配置，不改动任何 DNS。
  DOMAIN_SYSTEM_SUFFIX: z.string().trim().toLowerCase().regex(/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,}|localhost)$/).default("example.com"),
  // 商家域名后缀，默认 example.net（商家申请 abc 即分配 abc.example.net 并生成独立后台）；
  // 与分站后缀 example.com 分池管理，总部后台商家后缀列表优先于此环境变量。仅为配置，不改 DNS。
  DOMAIN_MERCHANT_SUFFIX: z.string().trim().toLowerCase().regex(/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,}|localhost)$/).default("example.net"),
  // 泛域名通配符证书运维声明开关：仅作提示，绝不单独作为 SSL 已生效
  // 的依据。分站开通/域名检测时以 TLS 实测或证书文件实测为准，
  // 实测未通过一律记 PENDING/INVALID 并写明原因，不虚报 VALID。
  WILDCARD_SSL_READY: booleanFromEnv,
  // 反向代理实际安装的通配符证书文件路径（PEM，可含链）。配置后自动
  // SSL 检测会解析该文件核对 SAN 覆盖/有效期/签发者；未配置则只做
  // TLS 实测。签发/续期见 docs/泛域名与自动SSL教程.md。
  WILDCARD_SSL_CERT_PATH: z.string().trim().min(1).max(1024).optional(),
  // LLX Pay 对接：LLXP_API_BASE_URL 为支付中心地址（默认正式域名，
  // 各租户网关 config.apiBaseUrl 可覆盖）；LLXP_PROVISION_TOKEN 为
  // 商户自动开通服务凭证（与 LLX Pay 侧同名 env 一致），仅 API
  // 持有，未配置时自动开通失败关闭、后台手动开通明确报错。
  LLXP_API_BASE_URL: z.string().url().default("https://pay.llxqy.me"),
  LLXP_PROVISION_TOKEN: z.string().trim().min(16).max(512).optional(),
});

export interface ApiConfig {
  nodeEnv: "development" | "test" | "production";
  host: string;
  port: number;
  databaseUrl: string;
  platformDatabaseUrl?: string;
  redisUrl?: string;
  /** 内部接口鉴权密钥（API 与 Worker 共享的唯一密钥）。 */
  workerInternalSecret: string;
  /** 数据库密文加密密钥环（仅 API 持有，Worker 不得注入）。 */
  dataEncryptionKeyring: EncryptionKeyring;
  /** 本地存储上传令牌签名密钥（仅 API 持有）。 */
  storageSigningKey: string;
  /** 认证哈希/签名密钥（仅 API 持有）。 */
  authHashKey: string;
  /** 遗留 APP_SECRET：仅解密 v1 历史密文、比对历史哈希。 */
  legacyAppSecret?: string;
  /** 非生产下拆分密钥由遗留 APP_SECRET 派生时为 true。 */
  secretsDerivedFromLegacy: boolean;
  corsOrigins: string[];
  allowDevTenantHeader: boolean;
  exposeDevAuthTokens: boolean;
  mockPaymentSecret?: string;
  sessionTtlDays: number;
  cookieSecure: boolean;
  /** Fastify trustProxy：false=不信任转发头；string[]=仅信任名单内代理；true 仅限非生产。 */
  trustProxy: boolean | string[];
  trustedProxies?: string[];
  authAuditRetentionDays?: number;
  logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";
  alertWebhookUrl?: string;
  alertWebhookSecret?: string;
  oidcAllowedIssuers: string[];
  /** LLX ID 总部管理员白名单（sub 或用户名，小写）；空=不自动绑定。 */
  oidcAdminAllowlist?: string[];
  webhookAllowPrivateTargets: boolean;
  /** 测试注入的出站 HTTP 客户端；生产/正常运行不设置，走 SSRF 安全默认实现。 */
  outboundHttp?: OutboundHttpClient;
  dbRoleMonitorIntervalMs?: number;
  dbRoleMonitorOnViolation?: "alert" | "exit";
  dbRoleMonitorRlsFingerprint?: string;
  emailMock: boolean;
  smtpHost?: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser?: string;
  smtpPassword?: string;
  emailFrom?: string;
  publicStorefrontUrl: string;
  requireAdminMfa: boolean;
  webauthnRpId: string;
  webauthnRpName: string;
  webauthnOrigin: string;
  storageMock: boolean;
  s3Endpoint?: string;
  s3Region: string;
  s3Bucket?: string;
  s3AccessKeyId?: string;
  s3SecretAccessKey?: string;
  s3PublicBaseUrl?: string;
  s3ForcePathStyle: boolean;
  localStorageDir: string;
  uploadScanRequired?: boolean;
  clamavHost?: string;
  clamavPort?: number;
  clamavTimeoutMs?: number;
  imageReencodeEnabled?: boolean;
  publicApiUrl: string;
  listenerToken?: string;
  domainCnameTarget?: string;
  domainPlatformIps?: string[];
  domainSystemSuffix: string;
  /** 商家域名后缀（默认 example.net）；可选以兼容存量测试/注入配置，缺省按 example.net。 */
  domainMerchantSuffix?: string;
  wildcardSslReady?: boolean;
  wildcardSslCertPath?: string;
  /** LLX Pay 支付中心地址（租户网关 config.apiBaseUrl 优先）。 */
  llxpApiBaseUrl?: string;
  /** LLX Pay 商户自动开通服务凭证；未配置时开通失败关闭。 */
  llxpProvisionToken?: string;
  /** 测试注入的 LLX Pay 出站 fetch；正常运行不设置，走全局 fetch。 */
  llxPayFetch?: typeof fetch;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const parsed = envSchema.parse(env);
  const corsOrigins = parsed.CORS_ORIGINS.split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (corsOrigins.length === 0) {
    throw new Error("CORS_ORIGINS must contain at least one origin");
  }
  if (parsed.NODE_ENV === "production" && parsed.ALLOW_DEV_TENANT_HEADER) {
    throw new Error("ALLOW_DEV_TENANT_HEADER must be false in production");
  }
  if (parsed.NODE_ENV === "production" && !parsed.REDIS_URL) {
    throw new Error("REDIS_URL is required in production");
  }
  if (parsed.NODE_ENV === "production" && parsed.MOCK_PAYMENT_SECRET) {
    throw new Error("MOCK_PAYMENT_SECRET must not be set in production");
  }
  if (parsed.NODE_ENV === "production" && parsed.EXPOSE_DEV_AUTH_TOKENS) {
    throw new Error("EXPOSE_DEV_AUTH_TOKENS must be false in production");
  }
  const trustedProxies = parseTrustedProxies(parsed.TRUSTED_PROXIES);
  if (parsed.NODE_ENV === "production" && parsed.TRUST_PROXY && trustedProxies.length === 0) {
    throw new Error(
      "TRUST_PROXY=true in production requires TRUSTED_PROXIES (comma-separated proxy IPs/CIDRs); trusting all sources lets clients spoof X-Forwarded-For",
    );
  }

  const secrets = resolveSplitSecrets(parsed);

  if (parsed.NODE_ENV === "production" && !parsed.APP_DATABASE_URL) {
    throw new Error("APP_DATABASE_URL (llx_app) is required in production");
  }
  if (parsed.NODE_ENV === "production" && !parsed.PLATFORM_DATABASE_URL) {
    throw new Error("PLATFORM_DATABASE_URL (llx_platform) is required in production");
  }
  if (parsed.NODE_ENV === "production" && !parsed.UPLOAD_IMAGE_REENCODE) {
    throw new Error("UPLOAD_IMAGE_REENCODE must not be false in production (image re-encoding strips metadata and enforces pixel limits)");
  }
  if (parsed.DB_ROLE_MONITOR_INTERVAL_MS > 0 && parsed.DB_ROLE_MONITOR_INTERVAL_MS < 1000) {
    throw new Error("DB_ROLE_MONITOR_INTERVAL_MS must be 0 or at least 1000");
  }
  if (parsed.NODE_ENV === "production" && parsed.DB_ROLE_MONITOR_INTERVAL_MS === 0) {
    throw new Error(
      "DB_ROLE_MONITOR_INTERVAL_MS must not be 0 in production (runtime privilege monitoring must stay enabled)",
    );
  }
  return {
    nodeEnv: parsed.NODE_ENV,
    host: parsed.API_HOST,
    port: parsed.API_PORT,
    databaseUrl: parsed.APP_DATABASE_URL ?? parsed.DATABASE_URL,
    platformDatabaseUrl: parsed.PLATFORM_DATABASE_URL,
    redisUrl: parsed.REDIS_URL,
    workerInternalSecret: secrets.workerInternalSecret,
    dataEncryptionKeyring: secrets.dataEncryptionKeyring,
    storageSigningKey: secrets.storageSigningKey,
    authHashKey: secrets.authHashKey,
    legacyAppSecret: parsed.APP_SECRET,
    secretsDerivedFromLegacy: secrets.derivedFromLegacy,
    corsOrigins,
    allowDevTenantHeader: parsed.ALLOW_DEV_TENANT_HEADER,
    exposeDevAuthTokens: parsed.EXPOSE_DEV_AUTH_TOKENS,
    mockPaymentSecret: parsed.MOCK_PAYMENT_SECRET,
    sessionTtlDays: parsed.SESSION_TTL_DAYS,
    cookieSecure: parsed.COOKIE_SECURE
      ? parsed.COOKIE_SECURE === "true"
      : parsed.NODE_ENV === "production",
    // 名单优先：设置 TRUSTED_PROXIES 即启用且只信任名单内代理；
    // 无名单时沿用布尔值（生产已在上方拒绝 true）。
    trustProxy: trustedProxies.length > 0 ? trustedProxies : parsed.TRUST_PROXY,
    trustedProxies,
    authAuditRetentionDays: parsed.AUTH_AUDIT_RETENTION_DAYS,
    logLevel: parsed.LOG_LEVEL,
    alertWebhookUrl: parsed.ALERT_WEBHOOK_URL,
    alertWebhookSecret: parsed.ALERT_WEBHOOK_SECRET,
    oidcAllowedIssuers: parseOidcAllowedIssuers(parsed.OIDC_ALLOWED_ISSUERS),
    oidcAdminAllowlist: parseOidcAdminAllowlist(parsed.OIDC_ADMIN_ALLOWLIST),
    webhookAllowPrivateTargets: parsed.WEBHOOK_ALLOW_PRIVATE_TARGETS,
    dbRoleMonitorIntervalMs: parsed.DB_ROLE_MONITOR_INTERVAL_MS,
    dbRoleMonitorOnViolation: parsed.DB_ROLE_MONITOR_ON_VIOLATION,
    dbRoleMonitorRlsFingerprint: parsed.DB_ROLE_MONITOR_RLS_FINGERPRINT,
    emailMock: parsed.EMAIL_MOCK,
    smtpHost: parsed.SMTP_HOST,
    smtpPort: parsed.SMTP_PORT,
    smtpSecure: parsed.SMTP_SECURE,
    smtpUser: parsed.SMTP_USER,
    smtpPassword: parsed.SMTP_PASSWORD,
    emailFrom: parsed.EMAIL_FROM,
    publicStorefrontUrl: parsed.PUBLIC_STOREFRONT_URL.replace(/\/$/, ""),
    requireAdminMfa: parsed.REQUIRE_ADMIN_MFA || parsed.NODE_ENV === "production",
    webauthnRpId: parsed.WEBAUTHN_RP_ID,
    webauthnRpName: parsed.WEBAUTHN_RP_NAME,
    webauthnOrigin: parsed.WEBAUTHN_ORIGIN.replace(/\/$/, ""),
    storageMock: parsed.STORAGE_MOCK,
    s3Endpoint: parsed.S3_ENDPOINT,
    s3Region: parsed.S3_REGION,
    s3Bucket: parsed.S3_BUCKET,
    s3AccessKeyId: parsed.S3_ACCESS_KEY_ID,
    s3SecretAccessKey: parsed.S3_SECRET_ACCESS_KEY,
    s3PublicBaseUrl: parsed.S3_PUBLIC_BASE_URL?.replace(/\/$/, ""),
    s3ForcePathStyle: parsed.S3_FORCE_PATH_STYLE,
    localStorageDir: parsed.LOCAL_STORAGE_DIR,
    uploadScanRequired: parsed.UPLOAD_SCAN_REQUIRED,
    clamavHost: parsed.CLAMAV_HOST,
    clamavPort: parsed.CLAMAV_PORT,
    clamavTimeoutMs: parsed.CLAMAV_TIMEOUT_MS,
    imageReencodeEnabled: parsed.UPLOAD_IMAGE_REENCODE,
    publicApiUrl: parsed.PUBLIC_API_URL.replace(/\/$/, ""),
    listenerToken: parsed.LISTENER_TOKEN,
    domainCnameTarget: parsed.DOMAIN_CNAME_TARGET,
    domainPlatformIps: (parsed.DOMAIN_PLATFORM_IPS ?? "").split(",").map((v) => v.trim()).filter(Boolean),
    domainSystemSuffix: parsed.DOMAIN_SYSTEM_SUFFIX,
    domainMerchantSuffix: parsed.DOMAIN_MERCHANT_SUFFIX,
    wildcardSslReady: parsed.WILDCARD_SSL_READY,
    wildcardSslCertPath: parsed.WILDCARD_SSL_CERT_PATH,
    llxpApiBaseUrl: parsed.LLXP_API_BASE_URL.replace(/\/$/, ""),
    llxpProvisionToken: parsed.LLXP_PROVISION_TOKEN,
  };
}

/** 校验可信代理名单：每项必须是 IP 或 CIDR（如 127.0.0.1、::1、10.0.0.0/8）。 */
export function parseTrustedProxies(raw: string | undefined): string[] {
  if (!raw) return [];
  const entries = raw.split(",").map((entry) => entry.trim()).filter(Boolean);
  for (const entry of entries) {
    const [address, prefix, ...rest] = entry.split("/");
    const version = isIP(address);
    if (version === 0 || rest.length > 0) {
      throw new Error(`TRUSTED_PROXIES contains an invalid IP/CIDR entry: ${entry}`);
    }
    if (prefix !== undefined) {
      const bits = Number(prefix);
      const maxBits = version === 4 ? 32 : 128;
      if (!/^\d+$/.test(prefix) || bits < 0 || bits > maxBits) {
        throw new Error(`TRUSTED_PROXIES contains an invalid CIDR prefix: ${entry}`);
      }
      // /0 等价于信任全部来源，与生产防伪造目标相悖，直接拒绝。
      if (bits === 0) {
        throw new Error(`TRUSTED_PROXIES must not contain a /0 range: ${entry}`);
      }
    }
  }
  return entries;
}

type ParsedEnv = z.infer<typeof envSchema>;

/**
 * 解析拆分密钥：
 * - 生产：WORKER_INTERNAL_SECRET / DATA_ENCRYPTION_KEY /
 *   STORAGE_SIGNING_KEY / AUTH_HASH_KEY 必须全部显式配置，且与
 *   APP_SECRET（遗留）、ALERT_WEBHOOK_SECRET、MOCK_PAYMENT_SECRET、
 *   LISTENER_TOKEN 互不相同；WEBHOOK_ALLOW_PRIVATE_TARGETS 禁止开启。
 * - 非生产：未配置的拆分密钥由 APP_SECRET 经 HKDF 域分离派生，
 *   便于本地/CI 沿用单变量启动；显式配置的值仍须互不相同。
 *   两者都缺失时报错并列明缺项。
 */
function resolveSplitSecrets(parsed: ParsedEnv): {
  workerInternalSecret: string;
  dataEncryptionKeyring: EncryptionKeyring;
  storageSigningKey: string;
  authHashKey: string;
  derivedFromLegacy: boolean;
} {
  const production = parsed.NODE_ENV === "production";
  if (production && parsed.WEBHOOK_ALLOW_PRIVATE_TARGETS) {
    throw new Error(
      "WEBHOOK_ALLOW_PRIVATE_TARGETS must be false in production (tenant webhooks must not reach private addresses)",
    );
  }
  const explicit: Array<[string, string | undefined]> = [
    ["WORKER_INTERNAL_SECRET", parsed.WORKER_INTERNAL_SECRET],
    ["DATA_ENCRYPTION_KEY", parsed.DATA_ENCRYPTION_KEY],
    ["STORAGE_SIGNING_KEY", parsed.STORAGE_SIGNING_KEY],
    ["AUTH_HASH_KEY", parsed.AUTH_HASH_KEY],
  ];
  const missing = explicit.filter(([, value]) => !value).map(([name]) => name);
  if (production && missing.length > 0) {
    throw new Error(
      `${missing.join(", ")} must be set in production (APP_SECRET alone is no longer accepted; it is legacy-decryption only)`,
    );
  }
  if (missing.length > 0 && !parsed.APP_SECRET) {
    throw new Error(
      `${missing.join(", ")} must be set (or set APP_SECRET for non-production derivation)`,
    );
  }
  // 显式配置的密钥必须两两不同，也不得与遗留/其它用途密钥相同，
  // 否则拆分失去意义（任一泄露等于全部泄露）。
  const named: Array<[string, string | undefined]> = [
    ...explicit,
    ["APP_SECRET", parsed.APP_SECRET],
    ["ALERT_WEBHOOK_SECRET", parsed.ALERT_WEBHOOK_SECRET],
    ["MOCK_PAYMENT_SECRET", parsed.MOCK_PAYMENT_SECRET],
    ["LISTENER_TOKEN", parsed.LISTENER_TOKEN],
  ];
  const seen = new Map<string, string>();
  for (const [name, value] of named) {
    if (!value) continue;
    const conflict = seen.get(value);
    if (conflict) {
      throw new Error(`${name} must differ from ${conflict} (split secrets must be distinct)`);
    }
    seen.set(value, name);
  }
  const derive = (purpose: string): string =>
    Buffer.from(
      hkdfSync(
        "sha256",
        Buffer.from(parsed.APP_SECRET as string, "utf8"),
        Buffer.from("llx-store-split-secrets", "utf8"),
        Buffer.from(purpose, "utf8"),
        32,
      ),
    ).toString("base64url");
  const previousKeys = parsePreviousEncryptionKeys(
    parsed.DATA_ENCRYPTION_PREVIOUS_KEYS,
  );
  for (const [keyId, material] of Object.entries(previousKeys)) {
    const conflict = seen.get(material);
    if (conflict) {
      throw new Error(
        `DATA_ENCRYPTION_PREVIOUS_KEYS entry "${keyId}" must differ from ${conflict}`,
      );
    }
  }
  return {
    workerInternalSecret:
      parsed.WORKER_INTERNAL_SECRET ?? derive("worker-internal"),
    dataEncryptionKeyring: createEncryptionKeyring({
      currentKeyId: parsed.DATA_ENCRYPTION_KEY_ID,
      currentKey: parsed.DATA_ENCRYPTION_KEY ?? derive("data-encryption"),
      previousKeys,
      legacySecret: parsed.APP_SECRET,
    }),
    storageSigningKey: parsed.STORAGE_SIGNING_KEY ?? derive("storage-signing"),
    authHashKey: parsed.AUTH_HASH_KEY ?? derive("auth-hash"),
    derivedFromLegacy: missing.length > 0,
  };
}

/** 解析 OIDC issuer 白名单：每项必须是 https URL（不含查询/fragment）。 */
export function parseOidcAllowedIssuers(raw: string | undefined): string[] {
  if (!raw) return [];
  const issuers = raw
    .split(",")
    .map((entry) => entry.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  for (const issuer of issuers) {
    let url: URL;
    try {
      url = new URL(issuer);
    } catch {
      throw new Error(`OIDC_ALLOWED_ISSUERS contains an invalid URL: ${issuer}`);
    }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      throw new Error(
        `OIDC_ALLOWED_ISSUERS entries must be https URLs without credentials/query/fragment: ${issuer}`,
      );
    }
  }
  return [...new Set(issuers)];
}

/** 解析 LLX ID 总部管理员白名单：sub 或用户名，逗号分隔，小写去重。 */
export function parseOidcAdminAllowlist(raw: string | undefined): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean))];
}
