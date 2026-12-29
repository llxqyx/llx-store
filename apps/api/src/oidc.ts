import {
  constants as cryptoConstants,
  createHmac,
  createPublicKey,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import type { ApiConfig } from "./config.js";
import { AppError } from "./errors.js";
import {
  assertOutboundUrlAllowed,
  defaultOutboundHttp,
  type OutboundHttpClient,
  type OutboundPolicy,
} from "./outbound-http.js";

/**
 * OIDC 登录严格校验。
 *
 * 背景风险：插件配置由租户管理员填写。若端点地址可任意填写且只信
 * userinfo 返回的邮箱，租户管理员可指向自建 IdP 伪造任意
 * email_verified 声明接管他人账户，并可把令牌请求打到内网服务
 * （SSRF，请求中还带 client_secret）。因此：
 * - GOOGLE_OIDC 的 issuer 固定为 https://accounts.google.com，
 *   配置中的端点字段一律忽略；
 * - LLX_ID 的 issuer 必须在运维配置的 OIDC_ALLOWED_ISSUERS 白名单
 *   内（生产环境未配置白名单即禁用 LLX_ID，失败关闭）；
 * - authorization/token/userinfo/jwks 端点只取自 issuer 的发现文档
 *   （/.well-known/openid-configuration），且必须为 https 公网地址，
 *   经 outbound-http 的 SSRF 防护访问（DNS 校验 + IP 钉住）；
 * - id_token 必须通过 JWKS 签名校验（仅 RS256/PS256/ES256，
 *   拒绝 none 与 HS*），并校验 iss/aud/azp/exp/iat/nbf/nonce/sub；
 * - state/nonce/PKCE verifier 放在 HMAC 签名的 HttpOnly Cookie 中，
 *   绑定租户与插件，10 分钟过期，防登录 CSRF 与跨租户重放；
 * - userinfo 仅在 id_token 缺邮箱时补充，且 sub 必须与 id_token 一致。
 */
export const GOOGLE_OIDC_ISSUER = "https://accounts.google.com";
export const OIDC_SCOPE = "openid email profile";
const CLOCK_SKEW_SECONDS = 60;
const DISCOVERY_CACHE_TTL_MS = 10 * 60 * 1000;
const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;

export interface OidcDiscovery {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint?: string;
  jwksUri: string;
}

export interface OidcIdTokenClaims {
  sub: string;
  email?: string;
  emailVerified?: boolean;
  name?: string;
  preferredUsername?: string;
}

function oidcPolicy(): OutboundPolicy {
  return { allowHttp: false, allowPrivate: false, allowedPorts: [443] };
}

function notConfigured(message: string): AppError {
  return new AppError(501, "IDENTITY_PROVIDER_NOT_CONFIGURED", message);
}

function normalizeIssuer(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

/**
 * 解析并校验插件的 issuer。pluginConfig 为插件 config JSON。
 * 返回规范化 issuer；不满足严格条件时抛 501（视为未配置/禁用）。
 */
export function resolveOidcIssuer(
  pluginType: string,
  pluginConfig: Record<string, unknown> | null | undefined,
  config: ApiConfig,
): string {
  if (pluginType === "GOOGLE_OIDC") return GOOGLE_OIDC_ISSUER;
  if (pluginType !== "LLX_ID") {
    throw new AppError(400, "BAD_REQUEST", "该插件不是 OIDC 登录方式");
  }
  const rawIssuer =
    typeof pluginConfig?.issuer === "string" ? pluginConfig.issuer : "";
  if (!rawIssuer) {
    throw notConfigured("LLX ID 登录缺少 Issuer 地址");
  }
  const issuer = normalizeIssuer(rawIssuer);
  let url: URL;
  try {
    url = assertOutboundUrlAllowed(issuer, oidcPolicy());
  } catch {
    throw notConfigured("LLX ID Issuer 必须是 https 公网地址");
  }
  if (url.search) throw notConfigured("LLX ID Issuer 不得包含查询参数");
  const allowed = config.oidcAllowedIssuers.map(normalizeIssuer);
  if (config.nodeEnv === "production" && allowed.length === 0) {
    throw notConfigured(
      "LLX ID 登录未启用：运维尚未配置 OIDC_ALLOWED_ISSUERS 白名单",
    );
  }
  if (allowed.length > 0 && !allowed.includes(issuer)) {
    throw notConfigured("LLX ID Issuer 不在运维白名单内");
  }
  return issuer;
}

/** 校验回调地址：生产必须 https；非生产允许 http://localhost 联调。 */
export function assertValidRedirectUri(
  redirectUri: string,
  config: ApiConfig,
): void {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    throw notConfigured("OIDC 回调地址不是合法 URL");
  }
  if (url.username || url.password || url.hash) {
    throw notConfigured("OIDC 回调地址不得包含凭据或 fragment");
  }
  if (url.protocol === "https:") return;
  const localHost =
    url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol === "http:" && localHost && config.nodeEnv !== "production") {
    return;
  }
  throw notConfigured("OIDC 回调地址必须使用 https");
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}
const discoveryCache = new Map<string, CacheEntry<OidcDiscovery>>();
const jwksCache = new Map<string, CacheEntry<Map<string, KeyObject>>>();

/** 测试用：清空发现/JWKS 缓存，避免跨用例串扰。 */
export function clearOidcCaches(): void {
  discoveryCache.clear();
  jwksCache.clear();
}

async function fetchJson(
  client: OutboundHttpClient,
  url: string,
  init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await client.request(
    { ...init, url, timeoutMs: 10_000, maxResponseBytes: 256 * 1024 },
    oidcPolicy(),
  );
  let json: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(response.body);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      json = parsed as Record<string, unknown>;
    }
  } catch {
    // 非 JSON 响应按空对象处理，由调用方按状态码/字段缺失拒绝。
  }
  return { status: response.status, json };
}

function discoveryEndpoint(
  doc: Record<string, unknown>,
  field: string,
  required: boolean,
): string | undefined {
  const value = doc[field];
  if (typeof value !== "string" || !value) {
    if (required) throw new AppError(502, "OIDC_DISCOVERY_FAILED", `OIDC 发现文档缺少 ${field}`);
    return undefined;
  }
  try {
    assertOutboundUrlAllowed(value, oidcPolicy());
  } catch {
    throw new AppError(502, "OIDC_DISCOVERY_FAILED", `OIDC 发现文档 ${field} 不是 https 公网地址`);
  }
  return value;
}

export async function discoverOidc(
  issuer: string,
  config: ApiConfig,
): Promise<OidcDiscovery> {
  const cached = discoveryCache.get(issuer);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const client = config.outboundHttp ?? defaultOutboundHttp;
  let result: { status: number; json: Record<string, unknown> };
  try {
    result = await fetchJson(client, `${issuer}/.well-known/openid-configuration`, {
      method: "GET",
    });
  } catch {
    throw new AppError(502, "OIDC_DISCOVERY_FAILED", "OIDC 发现文档获取失败");
  }
  if (result.status !== 200) {
    throw new AppError(502, "OIDC_DISCOVERY_FAILED", "OIDC 发现文档获取失败");
  }
  const doc = result.json;
  if (typeof doc.issuer !== "string" || normalizeIssuer(doc.issuer) !== issuer) {
    throw new AppError(502, "OIDC_DISCOVERY_FAILED", "OIDC 发现文档 issuer 与配置不一致");
  }
  const responseTypes = doc.response_types_supported;
  if (Array.isArray(responseTypes) && !responseTypes.includes("code")) {
    throw new AppError(502, "OIDC_DISCOVERY_FAILED", "OIDC 提供方不支持 authorization code 流程");
  }
  const algs = doc.id_token_signing_alg_values_supported;
  if (
    Array.isArray(algs) &&
    !algs.some((alg) => alg === "RS256" || alg === "PS256" || alg === "ES256")
  ) {
    throw new AppError(502, "OIDC_DISCOVERY_FAILED", "OIDC 提供方签名算法不受支持");
  }
  const pkceMethods = doc.code_challenge_methods_supported;
  if (Array.isArray(pkceMethods) && !pkceMethods.includes("S256")) {
    throw new AppError(502, "OIDC_DISCOVERY_FAILED", "OIDC 提供方不支持 PKCE S256");
  }
  const discovery: OidcDiscovery = {
    issuer,
    authorizationEndpoint: discoveryEndpoint(doc, "authorization_endpoint", true)!,
    tokenEndpoint: discoveryEndpoint(doc, "token_endpoint", true)!,
    userinfoEndpoint: discoveryEndpoint(doc, "userinfo_endpoint", false),
    jwksUri: discoveryEndpoint(doc, "jwks_uri", true)!,
  };
  discoveryCache.set(issuer, {
    value: discovery,
    expiresAt: Date.now() + DISCOVERY_CACHE_TTL_MS,
  });
  return discovery;
}

async function loadJwks(
  jwksUri: string,
  config: ApiConfig,
  forceRefresh: boolean,
): Promise<Map<string, KeyObject>> {
  const cached = jwksCache.get(jwksUri);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) return cached.value;
  const client = config.outboundHttp ?? defaultOutboundHttp;
  let result: { status: number; json: Record<string, unknown> };
  try {
    result = await fetchJson(client, jwksUri, { method: "GET" });
  } catch {
    throw new AppError(502, "OIDC_JWKS_FAILED", "OIDC 签名公钥获取失败");
  }
  if (result.status !== 200 || !Array.isArray(result.json.keys)) {
    throw new AppError(502, "OIDC_JWKS_FAILED", "OIDC 签名公钥获取失败");
  }
  const keys = new Map<string, KeyObject>();
  for (const rawKey of result.json.keys as Array<Record<string, unknown>>) {
    if (!rawKey || typeof rawKey !== "object") continue;
    if (typeof rawKey.kid !== "string" || !rawKey.kid) continue;
    if (rawKey.use !== undefined && rawKey.use !== "sig") continue;
    if (rawKey.kty !== "RSA" && rawKey.kty !== "EC") continue;
    try {
      keys.set(
        rawKey.kid,
        createPublicKey({ key: rawKey as never, format: "jwk" }),
      );
    } catch {
      // 跳过无法解析的公钥；若目标 kid 因此缺失，下方按未知 kid 拒绝。
    }
  }
  if (keys.size === 0) {
    throw new AppError(502, "OIDC_JWKS_FAILED", "OIDC 签名公钥为空");
  }
  jwksCache.set(jwksUri, { value: keys, expiresAt: Date.now() + JWKS_CACHE_TTL_MS });
  return keys;
}

function decodeJsonSegment(segment: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(
    Buffer.from(segment, "base64url").toString("utf8"),
  );
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid jwt segment");
  }
  return parsed as Record<string, unknown>;
}

function invalidIdToken(message: string): AppError {
  return new AppError(502, "OIDC_ID_TOKEN_INVALID", message);
}

/** 校验 id_token 签名与声明，返回可信声明。任何一项不符即拒绝。 */
export async function verifyIdToken(input: {
  idToken: string;
  discovery: OidcDiscovery;
  clientId: string;
  nonce: string;
  config: ApiConfig;
  nowSeconds?: number;
}): Promise<OidcIdTokenClaims> {
  const parts = input.idToken.split(".");
  if (parts.length !== 3) throw invalidIdToken("OIDC id_token 格式无效");
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    header = decodeJsonSegment(parts[0]);
    claims = decodeJsonSegment(parts[1]);
  } catch {
    throw invalidIdToken("OIDC id_token 格式无效");
  }
  const alg = header.alg;
  if (alg !== "RS256" && alg !== "PS256" && alg !== "ES256") {
    throw invalidIdToken("OIDC id_token 签名算法不受支持");
  }
  if (typeof header.kid !== "string" || !header.kid) {
    throw invalidIdToken("OIDC id_token 缺少 kid");
  }
  let keys = await loadJwks(input.discovery.jwksUri, input.config, false);
  let key = keys.get(header.kid);
  if (!key) {
    // 提供方可能刚轮换密钥：强制刷新一次再判定。
    keys = await loadJwks(input.discovery.jwksUri, input.config, true);
    key = keys.get(header.kid);
  }
  if (!key) throw invalidIdToken("OIDC id_token 签名公钥未知");
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
  const signature = Buffer.from(parts[2], "base64url");
  let verified = false;
  try {
    if (alg === "RS256") {
      verified = cryptoVerify("sha256", signingInput, key, signature);
    } else if (alg === "PS256") {
      verified = cryptoVerify(
        "sha256",
        signingInput,
        { key, padding: cryptoConstants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
        signature,
      );
    } else {
      verified = cryptoVerify(
        "sha256",
        signingInput,
        { key, dsaEncoding: "ieee-p1363" },
        signature,
      );
    }
  } catch {
    verified = false;
  }
  if (!verified) throw invalidIdToken("OIDC id_token 签名校验失败");

  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (typeof claims.iss !== "string" || normalizeIssuer(claims.iss) !== input.discovery.issuer) {
    throw invalidIdToken("OIDC id_token issuer 不一致");
  }
  const audiences = Array.isArray(claims.aud)
    ? claims.aud.filter((value): value is string => typeof value === "string")
    : typeof claims.aud === "string"
      ? [claims.aud]
      : [];
  if (!audiences.includes(input.clientId)) {
    throw invalidIdToken("OIDC id_token audience 不一致");
  }
  if (audiences.length > 1 && claims.azp !== input.clientId) {
    throw invalidIdToken("OIDC id_token azp 不一致");
  }
  if (claims.azp !== undefined && claims.azp !== input.clientId) {
    throw invalidIdToken("OIDC id_token azp 不一致");
  }
  if (typeof claims.exp !== "number" || claims.exp <= now - CLOCK_SKEW_SECONDS) {
    throw invalidIdToken("OIDC id_token 已过期");
  }
  if (typeof claims.iat !== "number" || claims.iat > now + CLOCK_SKEW_SECONDS) {
    throw invalidIdToken("OIDC id_token 签发时间无效");
  }
  if (typeof claims.nbf === "number" && claims.nbf > now + CLOCK_SKEW_SECONDS) {
    throw invalidIdToken("OIDC id_token 尚未生效");
  }
  if (claims.nonce !== input.nonce) {
    throw invalidIdToken("OIDC id_token nonce 不一致");
  }
  if (typeof claims.sub !== "string" || !claims.sub) {
    throw invalidIdToken("OIDC id_token 缺少 sub");
  }
  return {
    sub: claims.sub,
    email: typeof claims.email === "string" ? claims.email : undefined,
    emailVerified:
      typeof claims.email_verified === "boolean" ? claims.email_verified : undefined,
    name: typeof claims.name === "string" ? claims.name : undefined,
    preferredUsername:
      typeof claims.preferred_username === "string" ? claims.preferred_username : undefined,
  };
}

/** 经发现文档的 token 端点交换授权码，返回原始令牌响应 JSON。 */
export async function exchangeAuthorizationCode(input: {
  discovery: OidcDiscovery;
  code: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
  codeVerifier: string;
  config: ApiConfig;
}): Promise<Record<string, unknown>> {
  const client = input.config.outboundHttp ?? defaultOutboundHttp;
  let result: { status: number; json: Record<string, unknown> };
  try {
    result = await fetchJson(client, input.discovery.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: input.redirectUri,
        client_id: input.clientId,
        client_secret: input.clientSecret,
        code_verifier: input.codeVerifier,
      }).toString(),
    });
  } catch {
    throw new AppError(502, "OIDC_TOKEN_FAILED", "OIDC 令牌交换失败");
  }
  if (result.status !== 200 || typeof result.json.id_token !== "string") {
    throw new AppError(502, "OIDC_TOKEN_FAILED", "OIDC 令牌交换失败");
  }
  const tokenType = result.json.token_type;
  if (typeof tokenType === "string" && tokenType.toLowerCase() !== "bearer") {
    throw new AppError(502, "OIDC_TOKEN_FAILED", "OIDC 令牌类型不受支持");
  }
  return result.json;
}

/** userinfo 补充声明；sub 必须与 id_token 一致，否则拒绝。 */
export async function fetchUserinfoClaims(input: {
  discovery: OidcDiscovery;
  accessToken: string;
  expectedSub: string;
  config: ApiConfig;
}): Promise<OidcIdTokenClaims> {
  if (!input.discovery.userinfoEndpoint) {
    throw new AppError(502, "OIDC_USERINFO_FAILED", "OIDC 提供方未提供 userinfo 端点");
  }
  const client = input.config.outboundHttp ?? defaultOutboundHttp;
  let result: { status: number; json: Record<string, unknown> };
  try {
    result = await fetchJson(client, input.discovery.userinfoEndpoint, {
      method: "GET",
      headers: { authorization: `Bearer ${input.accessToken}` },
    });
  } catch {
    throw new AppError(502, "OIDC_USERINFO_FAILED", "OIDC 用户信息获取失败");
  }
  if (result.status !== 200 || result.json.sub !== input.expectedSub) {
    throw new AppError(502, "OIDC_USERINFO_FAILED", "OIDC 用户信息与 id_token 不一致");
  }
  return {
    sub: input.expectedSub,
    email: typeof result.json.email === "string" ? result.json.email : undefined,
    emailVerified:
      typeof result.json.email_verified === "boolean"
        ? result.json.email_verified
        : undefined,
    name: typeof result.json.name === "string" ? result.json.name : undefined,
    preferredUsername:
      typeof result.json.preferred_username === "string"
        ? result.json.preferred_username
        : undefined,
  };
}

export interface OidcStatePayload {
  state: string;
  nonce: string;
  verifier: string;
  code: string;
  tenantId: string;
  /** 登录入口：customer=客户中心，admin=总部/分站后台，merchant=商家后台。 */
  intent?: string;
  exp: number;
}

function stateSigningKey(authHashKey: string): Buffer {
  return createHmac("sha256", authHashKey)
    .update("llx-store:oidc-state:v1")
    .digest();
}

/** 签名 state Cookie 值：`<base64url payload>.<base64url HMAC>`。 */
export function signOidcState(payload: OidcStatePayload, authHashKey: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = createHmac("sha256", stateSigningKey(authHashKey))
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${signature}`;
}

export function verifyOidcState(
  value: string | undefined,
  authHashKey: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): OidcStatePayload | null {
  if (!value) return null;
  const [encoded, signature, ...rest] = value.split(".");
  if (!encoded || !signature || rest.length > 0) return null;
  const expected = createHmac("sha256", stateSigningKey(authHashKey))
    .update(encoded)
    .digest("base64url");
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as Partial<OidcStatePayload>;
    if (
      typeof payload.state !== "string" ||
      typeof payload.nonce !== "string" ||
      typeof payload.verifier !== "string" ||
      typeof payload.code !== "string" ||
      typeof payload.tenantId !== "string" ||
      typeof payload.exp !== "number" ||
      payload.exp <= nowSeconds
    ) {
      return null;
    }
    return payload as OidcStatePayload;
  } catch {
    return null;
  }
}
