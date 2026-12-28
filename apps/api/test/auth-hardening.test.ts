import { TEST_AUTH_HASH_KEY, testKeyring, testSecretFields } from "./helpers/test-config.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { runAuthAuditRetention } from "../src/auth-audit-retention.js";
import { hashPassword } from "../src/auth.js";
import { loadConfig, parseTrustedProxies, type ApiConfig } from "../src/config.js";
import { createLoginRiskService } from "../src/login-risk-service.js";
import { decideLoginRiskAction } from "../src/login-anomaly.js";
import { generateTotpSecret, hashRecoveryCode, matchTotpCounter, totpCode } from "../src/mfa.js";
import { authHash, encryptSecret } from "../src/secret.js";
import { clearOidcCaches, signOidcState } from "../src/oidc.js";
import type { OutboundHttpClient } from "../src/outbound-http.js";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { createFakePrisma, type FakePrisma } from "./helpers/fake-prisma.js";

/**
 * 认证加固测试：SMTP 不可用不绕过 / TOTP 同时间步并发原子核销 /
 * Passkey 与 OAuth 统一风险审计 / 失败审计保留归档清理 /
 * 多实例共享限流 / 可信代理 IP 防伪造。
 * 全部使用内存假 Prisma 与假 Redis，不连真实数据库与生产环境。
 */

const APP_SECRET = "test-app-secret-at-least-32-characters-long";
const PASSWORD = "correct-horse-123";
const CHROME = "Mozilla/5.0 Chrome/120.0 Safari/537.36";
const FIREFOX = "Mozilla/5.0 Firefox/121.0";
const HOME_IP = "203.0.113.10";

const baseConfig: ApiConfig = {
  nodeEnv: "test",
  host: "127.0.0.1",
  port: 4000,
  databaseUrl: "postgresql://llx:password@localhost:5432/llx_store",
  ...testSecretFields(APP_SECRET),
  corsOrigins: ["http://localhost:3000"],
  allowDevTenantHeader: true,
  exposeDevAuthTokens: false,
  sessionTtlDays: 30,
  cookieSecure: true,
  trustProxy: false,
  logLevel: "silent",
  emailMock: false,
  smtpPort: 587,
  smtpSecure: false,
  publicStorefrontUrl: "http://localhost:3300",
  requireAdminMfa: false,
  webauthnRpId: "localhost",
  webauthnRpName: "LLX Store",
  webauthnOrigin: "http://localhost:3300",
  storageMock: true,
  s3Region: "auto",
  s3ForcePathStyle: false,
  localStorageDir: "./storage-test",
  publicApiUrl: "http://localhost:4000",
  domainSystemSuffix: "example.com",
  authAuditRetentionDays: 180,
};

let passwordHash: string;
beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});

const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  while (openApps.length) await openApps.pop()?.close();
});

function ipHash(ip: string): string {
  return authHash(TEST_AUTH_HASH_KEY, ip);
}

interface Harness {
  app: Awaited<ReturnType<typeof buildApp>>;
  fake: FakePrisma;
  mails: Array<{ to: string; purpose: string; token: string }>;
  mailState: { fail: boolean };
  userId: string;
}

async function harness(
  options: {
    mfaSecret?: string;
    withMailer?: boolean;
    trustProxy?: boolean | string[];
    redis?: unknown;
    userStatus?: string;
    outboundHttp?: OutboundHttpClient;
  } = {},
): Promise<Harness> {
  const fake = createFakePrisma();
  const user = fake.seed("user", [
    {
      id: "user-1",
      email: "owner@example.com",
      passwordHash,
      displayName: "Owner",
      status: options.userStatus ?? "ACTIVE",
      emailVerifiedAt: new Date(),
      mfaEnabled: Boolean(options.mfaSecret),
      mfaSecretEncrypted: options.mfaSecret
        ? encryptSecret(options.mfaSecret, testKeyring(APP_SECRET), "mfa-secret")
        : null,
      mfaEnabledAt: options.mfaSecret ? new Date() : null,
      lastLoginAt: null,
    },
  ])[0];
  fake.seed("session", [
    {
      id: "session-history",
      userId: user.id,
      tokenHash: "history-token-hash",
      expiresAt: new Date(Date.now() + 86_400_000),
      revokedAt: null,
      lastSeenAt: new Date(Date.now() - 86_400_000),
      ipHash: ipHash(HOME_IP),
      userAgent: CHROME,
      createdAt: new Date(Date.now() - 86_400_000),
    },
  ]);
  const mails: Harness["mails"] = [];
  const mailState = { fail: false };
  const app = await buildApp({
    config: { ...baseConfig, trustProxy: options.trustProxy ?? false, outboundHttp: options.outboundHttp },
    prisma: fake.prisma,
    redis: options.redis as never,
    checkDatabase: async () => undefined,
    checkRedisConnection: async () => undefined,
    sendAuthEmail:
      options.withMailer === false
        ? undefined
        : async (input) => {
            if (mailState.fail) throw new Error("SMTP connection refused");
            mails.push(input);
          },
  });
  openApps.push(app);
  return { app, fake, mails, mailState, userId: user.id };
}

function login(
  h: Harness,
  payload: Record<string, unknown>,
  options: { ip?: string; userAgent?: string; headers?: Record<string, string> } = {},
) {
  return h.app.inject({
    method: "POST",
    url: "/v1/auth/login",
    remoteAddress: options.ip ?? HOME_IP,
    headers: { "user-agent": options.userAgent ?? CHROME, ...options.headers },
    payload: { email: "owner@example.com", password: PASSWORD, ...payload },
  });
}

function seedFailures(h: Harness, count: number) {
  for (let i = 0; i < count; i += 1) {
    h.fake.seed("platformAuditLog", [
      {
        actorType: "SYSTEM",
        actorId: h.userId,
        action: "auth.login_failed",
        targetType: "User",
        targetId: h.userId,
        detail: { reason: "invalid_credentials", method: "PASSWORD", ipHash: ipHash(HOME_IP) },
        createdAt: new Date(Date.now() - (count - i) * 60_000),
      },
    ]);
  }
}

describe("SMTP 不可用时中高风险不绕过", () => {
  it("高风险且无邮件通道：503、不建会话、不锁号、不计失败", async () => {
    const h = await harness({ withMailer: false });
    seedFailures(h, 6);
    const response = await login(h, {});
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toMatchObject({
      code: "LOGIN_VERIFICATION_UNAVAILABLE",
      details: { riskLevel: "high", retryable: true },
    });
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(h.fake.tables.session).toHaveLength(1);
    expect(h.fake.tables.user[0].status).toBe("ACTIVE");
    expect(
      h.fake.tables.platformAuditLog.filter((row) => row.action === "auth.login_failed"),
    ).toHaveLength(6); // 只有预置的 6 条，通道故障不新增失败
  });

  it("SMTP 发送失败：503 且刚签发的验证码被作废，恢复后可重新登录", async () => {
    const h = await harness();
    seedFailures(h, 6);
    h.mailState.fail = true;
    const blocked = await login(h, {}, { ip: "198.51.100.23", userAgent: FIREFOX });
    expect(blocked.statusCode).toBe(503);
    expect(blocked.json().error.code).toBe("LOGIN_VERIFICATION_UNAVAILABLE");
    expect(h.fake.tables.session).toHaveLength(1);
    const issued = h.fake.tables.authToken.filter((row) => row.purpose === "LOGIN_CHALLENGE");
    expect(issued).toHaveLength(1);
    expect(issued[0].usedAt).not.toBeNull(); // 发送失败即作废
    expect(h.fake.tables.user[0].status).toBe("ACTIVE");

    // 通道恢复：重新登录获取新码并完成验证，证明未锁号。
    h.mailState.fail = false;
    const challenged = await login(h, {}, { ip: "198.51.100.23", userAgent: FIREFOX });
    expect(challenged.json().error.code).toBe("LOGIN_CHALLENGE_REQUIRED");
    const code = h.mails.find((item) => item.purpose === "LOGIN_CHALLENGE")!.token;
    const allowed = await login(
      h,
      { emailCode: code },
      { ip: "198.51.100.23", userAgent: FIREFOX },
    );
    expect(allowed.statusCode).toBe(200);
  });

  it("已启用 MFA 的中高风险登录不受 SMTP 故障影响", async () => {
    const secret = generateTotpSecret();
    const h = await harness({ mfaSecret: secret, withMailer: false });
    seedFailures(h, 6);
    const allowed = await login(h, { mfaCode: totpCode(secret) });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json().security.riskLevel).toBe("high");
  });
});

describe("TOTP 同时间步并发原子核销", () => {
  it("matchTotpCounter 返回命中的时间步计数器", () => {
    const secret = generateTotpSecret();
    const at = new Date("2026-12-26T00:00:15.000Z");
    const code = totpCode(secret, at);
    expect(matchTotpCounter(secret, code, at)).toBe(Math.floor(at.getTime() / 30_000));
    expect(matchTotpCounter(secret, "000000", at)).toBe(
      code === "000000" ? Math.floor(at.getTime() / 30_000) : null,
    );
  });

  it("并发提交同一 TOTP 只有一个登录成功、只建一个会话", async () => {
    const secret = generateTotpSecret();
    const h = await harness({ mfaSecret: secret });
    const code = totpCode(secret);
    const [a, b] = await Promise.all([
      login(h, { mfaCode: code }, { ip: "203.0.113.21" }),
      login(h, { mfaCode: code }, { ip: "203.0.113.22" }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 401]);
    const loser = a.statusCode === 401 ? a : b;
    expect(loser.json().error.code).toBe("MFA_INVALID");
    expect(h.fake.tables.session).toHaveLength(2); // 历史 + 成功者
    expect(h.fake.tables.mfaTotpUse).toHaveLength(1);
    expect(h.fake.tables.user[0].status).toBe("ACTIVE");
  });

  it("登录用过的 TOTP 不能再用于停用 MFA；恢复码停用后即失效", async () => {
    const secret = generateTotpSecret();
    const h = await harness({ mfaSecret: secret });
    h.fake.seed("userMfaRecoveryCode", [
      {
        id: "recovery-1",
        userId: h.userId,
        codeHash: hashRecoveryCode("ABCD-EFGH-IJKL", TEST_AUTH_HASH_KEY),
        usedAt: null,
      },
    ]);
    const code = totpCode(secret);
    const loggedIn = await login(h, { mfaCode: code });
    expect(loggedIn.statusCode).toBe(200);
    const cookie = String(loggedIn.headers["set-cookie"]).split(";")[0];

    const reuse = await h.app.inject({
      method: "POST",
      url: "/v1/auth/mfa/disable",
      headers: { cookie, "x-llx-csrf": "1" },
      payload: { password: PASSWORD, code },
    });
    expect(reuse.statusCode).toBe(400);
    expect(h.fake.tables.user[0].mfaEnabled).toBe(true);

    const disabled = await h.app.inject({
      method: "POST",
      url: "/v1/auth/mfa/disable",
      headers: { cookie, "x-llx-csrf": "1" },
      payload: { password: PASSWORD, code: "ABCD-EFGH-IJKL" },
    });
    expect(disabled.statusCode).toBe(200);
    expect(h.fake.tables.user[0].mfaEnabled).toBe(false);
  });
});

describe("Passkey / OAuth 统一风险审计", () => {
  it("Passkey 登录失败写 auth.login_failed（method=PASSKEY）", async () => {
    const h = await harness();
    const response = await h.app.inject({
      method: "POST",
      url: "/v1/auth/passkeys/authentication/verify",
      remoteAddress: "198.51.100.40",
      headers: { "user-agent": CHROME },
      payload: { email: "owner@example.com", response: { id: "unknown-credential" } },
    });
    expect(response.statusCode).toBe(401);
    const failure = h.fake.tables.platformAuditLog.find(
      (row) => row.action === "auth.login_failed",
    );
    expect(failure?.detail).toMatchObject({ method: "PASSKEY", reason: "passkey_invalid" });
    expect(JSON.stringify(failure)).not.toContain("198.51.100.40");
    expect(JSON.stringify(failure)).not.toContain("owner@example.com");
  });

  it("共享服务为 Passkey 成功写与密码同格式的 auth.login_risk", async () => {
    const h = await harness();
    const service = createLoginRiskService(h.app, h.fake.prisma, baseConfig);
    const req = { ip: "198.51.100.41", headers: { "user-agent": FIREFOX } };
    const risk = await service.assessLoginRisk(req, h.userId);
    await service.recordLoginRisk(
      req,
      h.userId,
      risk,
      decideLoginRiskAction(risk, { mfaEnabled: true }),
      "allowed",
      { method: "PASSKEY", verification: "PASSKEY" },
    );
    const audit = h.fake.tables.platformAuditLog.find(
      (row) => row.action === "auth.login_risk",
    );
    expect(audit?.detail).toMatchObject({
      level: "medium", // 新 IP + 新 UA
      method: "PASSKEY",
      verification: "PASSKEY",
      outcome: "allowed",
    });
  });

  // 严格 OIDC 假提供方：发现文档 + JWKS + RS256 签名 id_token，
  // 经注入的出站客户端返回，不访问真实网络。profile 字段映射为
  // id_token 声明（email_verified 等），nonce 与签名 state Cookie 对应。
  const oidcKeyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const oidcPublicJwk = {
    ...oidcKeyPair.publicKey.export({ format: "jwk" }),
    kid: "test-key-1",
    use: "sig",
    alg: "RS256",
  };
  function fakeGoogleOidc(profile: Record<string, unknown>): OutboundHttpClient {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "test-key-1", typ: "JWT" })).toString("base64url");
    const claims = Buffer.from(
      JSON.stringify({
        iss: "https://accounts.google.com",
        aud: "client-id",
        exp: now + 600,
        iat: now,
        nonce: "nonce-1",
        ...profile,
      }),
    ).toString("base64url");
    const signature = cryptoSign(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      oidcKeyPair.privateKey,
    ).toString("base64url");
    const idToken = `${header}.${claims}.${signature}`;
    return {
      async request(input) {
        const json = (value: unknown) => ({
          status: 200,
          headers: {},
          body: JSON.stringify(value),
        });
        if (input.url.endsWith("/.well-known/openid-configuration")) {
          return json({
            issuer: "https://accounts.google.com",
            authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
            token_endpoint: "https://oauth2.googleapis.com/token",
            userinfo_endpoint: "https://openidconnect.googleapis.com/v1/userinfo",
            jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
            response_types_supported: ["code"],
            id_token_signing_alg_values_supported: ["RS256"],
            code_challenge_methods_supported: ["S256"],
          });
        }
        if (input.url.endsWith("/oauth2/v3/certs")) return json({ keys: [oidcPublicJwk] });
        if (input.url.endsWith("/token")) {
          return json({ access_token: "at-1", token_type: "Bearer", id_token: idToken });
        }
        if (input.url.endsWith("/userinfo")) return json(profile);
        return { status: 404, headers: {}, body: "{}" };
      },
    };
  }

  async function oauthHarness(profile: Record<string, unknown>) {
    clearOidcCaches();
    const h = await harness({ outboundHttp: fakeGoogleOidc(profile) });
    h.fake.seed("tenant", [
      { id: "tenant-1", slug: "demo", name: "Demo", status: "ACTIVE", mode: "INDEPENDENT" },
    ]);
    h.fake.seed("plugin", [
      {
        id: "plugin-1",
        tenantId: "tenant-1",
        code: "google",
        name: "Google",
        type: "GOOGLE_OIDC",
        enabled: true,
        encryptedSecret: encryptSecret("client-secret-value", testKeyring(APP_SECRET), "plugin-secret"),
        config: {
          clientId: "client-id",
          redirectUri: "https://shop.example.com/callback",
        },
      },
    ]);
    const state = "state-123";
    const cookie = `llx_oidc_state=${encodeURIComponent(
      signOidcState(
        {
          state,
          nonce: "nonce-1",
          verifier: "verifier-1",
          code: "google",
          tenantId: "tenant-1",
          exp: Math.floor(Date.now() / 1000) + 600,
        },
        TEST_AUTH_HASH_KEY,
      ),
    )}`;
    const callback = (accept?: string) =>
      h.app.inject({
        method: "GET",
        url: `/v1/auth/providers/google/callback?code=auth-code&state=${state}`,
        remoteAddress: "198.51.100.42",
        headers: {
          cookie,
          "x-tenant-slug": "demo",
          "user-agent": FIREFOX,
          ...(accept ? { accept } : {}),
        },
      });
    return { h, callback };
  }

  it("OAuth 成功登录写 auth.login_risk（method=OAUTH）并建会话", async () => {
    const { h, callback } = await oauthHarness({
      sub: "google-sub-1",
      email: "owner@example.com",
      email_verified: true,
      name: "Owner",
    });
    h.fake.seed("userIdentity", [
      {
        id: "identity-1",
        userId: h.userId,
        provider: "GOOGLE",
        providerSubject: "google-sub-1",
        email: "owner@example.com",
      },
    ]);
    const response = await callback();
    expect(response.statusCode).toBe(200);
    expect(response.json().security).toMatchObject({ method: "OAUTH", provider: "GOOGLE" });
    expect(h.fake.tables.session).toHaveLength(2);
    const audit = h.fake.tables.platformAuditLog.find(
      (row) => row.action === "auth.login_risk",
    );
    expect(audit?.detail).toMatchObject({
      method: "OAUTH",
      provider: "GOOGLE",
      verification: "OAUTH",
      outcome: "allowed",
    });
    expect(JSON.stringify(audit)).not.toContain("owner@example.com");
  });

  it("OAuth 浏览器回调成功 302 到 /account 并下发会话 Cookie", async () => {
    const { h, callback } = await oauthHarness({
      sub: "google-sub-1",
      email: "owner@example.com",
      email_verified: true,
      name: "Owner",
    });
    h.fake.seed("userIdentity", [
      {
        id: "identity-1",
        userId: h.userId,
        provider: "GOOGLE",
        providerSubject: "google-sub-1",
        email: "owner@example.com",
      },
    ]);
    const response = await callback("text/html,application/xhtml+xml");
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("/account");
    expect(String(response.headers["set-cookie"])).toContain("llx_session=");
    expect(h.fake.tables.session).toHaveLength(2);
  });

  it("OAuth 浏览器回调失败 302 到 /login 并带中文提示", async () => {
    const { h, callback } = await oauthHarness({
      sub: "google-sub-attacker",
      email: "owner@example.com",
      email_verified: false,
    });
    const response = await callback("text/html,application/xhtml+xml");
    expect(response.statusCode).toBe(302);
    const location = String(response.headers.location);
    expect(location.startsWith("/login?error=")).toBe(true);
    expect(decodeURIComponent(location.slice("/login?error=".length))).toContain("邮箱尚未验证");
    expect(h.fake.tables.session).toHaveLength(1);
  });

  it("OAuth 未验证邮箱不得绑定既有账户：403、无会话、无绑定、失败审计", async () => {
    const { h, callback } = await oauthHarness({
      sub: "google-sub-attacker",
      email: "owner@example.com",
      email_verified: false,
    });
    const response = await callback();
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe("OAUTH_EMAIL_NOT_VERIFIED");
    expect(h.fake.tables.session).toHaveLength(1);
    expect(h.fake.tables.userIdentity ?? []).toHaveLength(0);
    const failure = h.fake.tables.platformAuditLog.find(
      (row) => row.action === "auth.login_failed",
    );
    expect(failure?.detail).toMatchObject({
      method: "OAUTH",
      provider: "GOOGLE",
      reason: "oauth_email_not_verified",
    });
  });

  it("OAuth 已绑定但账户停用：403 不建会话并写失败审计", async () => {
    const { h, callback } = await oauthHarness({
      sub: "google-sub-1",
      email: "owner@example.com",
      email_verified: true,
    });
    h.fake.tables.user[0].status = "DISABLED";
    h.fake.seed("userIdentity", [
      {
        id: "identity-1",
        userId: h.userId,
        provider: "GOOGLE",
        providerSubject: "google-sub-1",
        email: "owner@example.com",
      },
    ]);
    const response = await callback();
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe("OAUTH_ACCOUNT_NOT_ACTIVE");
    expect(h.fake.tables.session).toHaveLength(1);
    expect(
      h.fake.tables.platformAuditLog.some(
        (row) =>
          row.action === "auth.login_failed" &&
          (row.detail as { reason?: string }).reason === "oauth_account_not_active",
      ),
    ).toBe(true);
  });
});

describe("登录失败审计保留 / 归档 / 清理", () => {
  it("超期明细聚合归档后删除，近期与其他审计保留，重复运行不重复计数", async () => {
    const fake = createFakePrisma();
    const now = new Date("2026-12-26T12:00:00.000Z");
    const old = (days: number) => new Date(now.getTime() - days * 86_400_000);
    const seedAudit = (action: string, detail: unknown, createdAt: Date) =>
      fake.seed("platformAuditLog", [
        { actorType: "SYSTEM", actorId: "user-1", action, targetType: "User", targetId: "user-1", detail, createdAt },
      ]);
    seedAudit("auth.login_failed", { reason: "invalid_credentials", ipHash: "h1" }, old(200));
    seedAudit("auth.login_failed", { reason: "invalid_credentials", ipHash: "h2" }, old(200));
    seedAudit("auth.login_failed", { reason: "mfa_invalid", ipHash: "h3" }, old(201));
    seedAudit("auth.login_risk", { outcome: "allowed" }, old(200));
    seedAudit("auth.login_failed", { reason: "invalid_credentials" }, old(10)); // 近期保留
    seedAudit("platform.admin_action", { note: "keep" }, old(400)); // 非认证审计不删
    fake.seed("mfaTotpUse", [
      { id: "use-old", userId: "user-1", counter: 1, createdAt: old(30) },
      { id: "use-new", userId: "user-1", counter: 2, createdAt: old(1) },
    ]);

    const result = await runAuthAuditRetention(fake.prisma, baseConfig, now);
    expect(result).toMatchObject({
      retentionDays: 180,
      archivedAuthAuditEvents: 4,
      deletedAuthAuditEvents: 4,
      deletedTotpUses: 1,
      authAuditCleanupBacklog: false,
    });
    const remaining = fake.tables.platformAuditLog.map((row) => row.action).sort();
    expect(remaining).toEqual(["auth.login_failed", "platform.admin_action"]);
    const archive = fake.tables.authAuditArchive;
    expect(archive).toHaveLength(3);
    expect(
      archive.find((row) => row.reason === "invalid_credentials")?.count,
    ).toBe(2);
    expect(JSON.stringify(archive)).not.toContain("h1"); // 归档不含 IP 哈希
    expect(fake.tables.mfaTotpUse).toHaveLength(1);

    const again = await runAuthAuditRetention(fake.prisma, baseConfig, now);
    expect(again.archivedAuthAuditEvents).toBe(0);
    expect(
      fake.tables.authAuditArchive.find((row) => row.reason === "invalid_credentials")?.count,
    ).toBe(2);
  });
});

describe("多实例共享限流", () => {
  /** 最小假 Redis：只实现 @fastify/rate-limit RedisStore 需要的 defineCommand。 */
  function fakeRedis() {
    const counters = new Map<string, number>();
    const client: Record<string, unknown> = {
      status: "ready",
      defineCommand(name: string) {
        client[name] = (
          key: string,
          timeWindow: number,
          _max: number,
          _ce: boolean,
          _eb: boolean,
          cb: (err: Error | null, result: [number, number]) => void,
        ) => {
          const current = (counters.get(key) ?? 0) + 1;
          counters.set(key, current);
          cb(null, [current, timeWindow]);
        };
      },
    };
    return client;
  }

  it("两个 API 实例共享同一 Redis 计数，合计超限返回 429", async () => {
    const redis = fakeRedis();
    const a = await harness({ redis });
    const b = await harness({ redis });
    const forgot = (h: Harness) =>
      h.app.inject({
        method: "POST",
        url: "/v1/auth/forgot-password",
        remoteAddress: "203.0.113.99",
        payload: { email: "nobody@example.com" },
      });
    // forgot-password 上限 5 次/分钟/IP：A 3 次 + B 2 次后，B 第 3 次应被共享计数拦截。
    for (let i = 0; i < 3; i += 1) expect((await forgot(a)).statusCode).toBe(202);
    for (let i = 0; i < 2; i += 1) expect((await forgot(b)).statusCode).toBe(202);
    const limited = await forgot(b);
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe("RATE_LIMITED");
  });

  it("生产环境无 Redis 客户端拒绝启动（禁止内存限流冒充共享）", async () => {
    const fake = createFakePrisma();
    await expect(
      buildApp({
        config: { ...baseConfig, nodeEnv: "production", redisUrl: "redis://localhost:6379" },
        prisma: fake.prisma,
      }),
    ).rejects.toThrow("shared rate limiting");
  });
});

describe("可信代理 IP 配置防伪造", () => {
  const env = {
    DATABASE_URL: "postgresql://llx:password@localhost:5432/llx_store",
    APP_DATABASE_URL: "postgresql://llx_app:app-password@localhost:5432/llx_store",
    PLATFORM_DATABASE_URL: "postgresql://llx_platform:platform-password@localhost:5432/llx_store",
    REDIS_URL: "redis://localhost:6379",
    APP_SECRET,
    WORKER_INTERNAL_SECRET: "test-worker-internal-secret-0123456789",
    DATA_ENCRYPTION_KEY: "test-data-encryption-key-0123456789",
    STORAGE_SIGNING_KEY: "test-storage-signing-key-0123456789",
    AUTH_HASH_KEY: "test-auth-hash-key-0123456789012345",
  };

  it("解析并校验 TRUSTED_PROXIES 名单", () => {
    expect(parseTrustedProxies("127.0.0.1, ::1, 10.0.0.0/8")).toEqual([
      "127.0.0.1",
      "::1",
      "10.0.0.0/8",
    ]);
    expect(() => parseTrustedProxies("not-an-ip")).toThrow("TRUSTED_PROXIES");
    expect(() => parseTrustedProxies("0.0.0.0/0")).toThrow("/0");
    expect(() => parseTrustedProxies("10.0.0.0/33")).toThrow("TRUSTED_PROXIES");
    const config = loadConfig({ ...env, TRUSTED_PROXIES: "127.0.0.1,10.0.0.0/8" });
    expect(config.trustProxy).toEqual(["127.0.0.1", "10.0.0.0/8"]);
  });

  it("生产禁止 TRUST_PROXY=true 而不设可信名单", () => {
    expect(() =>
      loadConfig({ ...env, NODE_ENV: "production", TRUST_PROXY: "true" }),
    ).toThrow("TRUSTED_PROXIES");
    const ok = loadConfig({
      ...env,
      NODE_ENV: "production",
      TRUST_PROXY: "true",
      TRUSTED_PROXIES: "127.0.0.1",
    });
    expect(ok.trustProxy).toEqual(["127.0.0.1"]);
  });

  it("直连伪造 X-Forwarded-For 被忽略，审计记录真实连接 IP 哈希", async () => {
    const h = await harness({ trustProxy: ["127.0.0.1"] });
    const response = await login(
      h,
      { password: "wrong-password-123" },
      { ip: "198.51.100.50", headers: { "x-forwarded-for": HOME_IP } },
    );
    expect(response.statusCode).toBe(401);
    const failure = h.fake.tables.platformAuditLog.find(
      (row) => row.action === "auth.login_failed",
    );
    // 伪造的常用 IP 不被采信，记录的是直连来源。
    expect(failure?.detail).toMatchObject({ ipHash: ipHash("198.51.100.50") });
  });

  it("可信代理转发时取链上第一个不可信地址，伪造前缀不生效", async () => {
    const h = await harness({ trustProxy: ["127.0.0.1"] });
    const response = await login(
      h,
      { password: "wrong-password-123" },
      {
        ip: "127.0.0.1",
        headers: { "x-forwarded-for": `${HOME_IP}, 198.51.100.60` },
      },
    );
    expect(response.statusCode).toBe(401);
    const failure = h.fake.tables.platformAuditLog.find(
      (row) => row.action === "auth.login_failed",
    );
    // 客户端自称的 HOME_IP 在链左侧被忽略，实际来源为代理记录的 198.51.100.60。
    expect(failure?.detail).toMatchObject({ ipHash: ipHash("198.51.100.60") });
  });

  it("未启用 trustProxy 时转发头一律忽略", async () => {
    const h = await harness({ trustProxy: false });
    await login(
      h,
      { password: "wrong-password-123" },
      { ip: "198.51.100.70", headers: { "x-forwarded-for": HOME_IP } },
    );
    const failure = h.fake.tables.platformAuditLog.find(
      (row) => row.action === "auth.login_failed",
    );
    expect(failure?.detail).toMatchObject({ ipHash: ipHash("198.51.100.70") });
  });
});
