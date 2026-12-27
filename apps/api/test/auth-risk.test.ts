import { TEST_AUTH_HASH_KEY, testKeyring, testSecretFields } from "./helpers/test-config.js";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashPassword } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import { generateTotpSecret, hashRecoveryCode, totpCode } from "../src/mfa.js";
import { authHash, encryptSecret } from "../src/secret.js";
import { createFakePrisma, type FakePrisma } from "./helpers/fake-prisma.js";

/**
 * 登录风险策略集成测试：真实 Fastify 路由 + 内存假 Prisma（不连真实库）。
 * 覆盖低记录 / 中额外验证 / 高 MFA / 不自动锁号 / 误报 / 重复失败 /
 * 会话撤销 / 审计隐私 / 密码重置恢复。
 */

const APP_SECRET = "12345678901234567890123456789012";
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
  exposeDevAuthTokens: true,
  sessionTtlDays: 30,
  cookieSecure: true,
  trustProxy: false,
  logLevel: "silent",
  emailMock: true,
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
};

let passwordHash: string;
beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});

function ipHash(ip: string): string {
  return authHash(TEST_AUTH_HASH_KEY, ip);
}

interface Harness {
  app: Awaited<ReturnType<typeof buildApp>>;
  fake: FakePrisma;
  mails: Array<{ to: string; purpose: string; token: string }>;
  userId: string;
}

const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  while (openApps.length) await openApps.pop()?.close();
});

async function harness(
  options: {
    mfaSecret?: string;
    withMailer?: boolean;
    exposeDevAuthTokens?: boolean;
    historyIp?: string;
    historyUserAgent?: string;
  } = {},
): Promise<Harness> {
  const fake = createFakePrisma();
  const user = fake.seed("user", [
    {
      id: "user-1",
      email: "owner@example.com",
      passwordHash,
      displayName: "Owner",
      status: "ACTIVE",
      emailVerifiedAt: new Date(),
      mfaEnabled: Boolean(options.mfaSecret),
      mfaSecretEncrypted: options.mfaSecret
        ? encryptSecret(options.mfaSecret, testKeyring(APP_SECRET), "mfa-secret")
        : null,
      mfaEnabledAt: options.mfaSecret ? new Date() : null,
      lastLoginAt: null,
    },
  ])[0];
  // 历史成功会话：常用 IP + Chrome，昨天登录。
  fake.seed("session", [
    {
      id: "session-history",
      userId: user.id,
      tokenHash: "history-token-hash",
      expiresAt: new Date(Date.now() + 86_400_000),
      revokedAt: null,
      lastSeenAt: new Date(Date.now() - 86_400_000),
      ipHash: ipHash(options.historyIp ?? HOME_IP),
      userAgent: options.historyUserAgent ?? CHROME,
      createdAt: new Date(Date.now() - 86_400_000),
    },
  ]);
  const mails: Harness["mails"] = [];
  const app = await buildApp({
    config: {
      ...baseConfig,
      exposeDevAuthTokens: options.exposeDevAuthTokens ?? true,
      // withMailer=false 时同时关闭邮件 Mock，否则 app 层会注入模拟发信。
      emailMock: options.withMailer !== false,
    },
    prisma: fake.prisma,
    checkDatabase: async () => undefined,
    checkRedisConnection: async () => undefined,
    sendAuthEmail:
      options.withMailer === false
        ? undefined
        : async (input) => {
            mails.push(input);
          },
  });
  openApps.push(app);
  return { app, fake, mails, userId: user.id };
}

function login(
  h: Harness,
  payload: Record<string, unknown>,
  options: { ip?: string; userAgent?: string } = {},
) {
  return h.app.inject({
    method: "POST",
    url: "/v1/auth/login",
    remoteAddress: options.ip ?? HOME_IP,
    headers: { "user-agent": options.userAgent ?? CHROME },
    payload: { email: "owner@example.com", password: PASSWORD, ...payload },
  });
}

function seedFailures(h: Harness, count: number, ip = HOME_IP) {
  for (let i = 0; i < count; i += 1) {
    h.fake.seed("platformAuditLog", [
      {
        actorType: "SYSTEM",
        actorId: h.userId,
        action: "auth.login_failed",
        targetType: "User",
        targetId: h.userId,
        detail: { reason: "invalid_credentials", ipHash: ipHash(ip), emailHash: "x" },
        createdAt: new Date(Date.now() - (count - i) * 60_000),
      },
    ]);
  }
}

describe("登录风险策略（低记录/中额外验证/高 MFA/不锁号）", () => {
  it("低风险：常用 IP 与浏览器仅记录审计并直接登录，Cookie 带安全属性", async () => {
    const h = await harness();
    const response = await login(h, {});
    expect(response.statusCode).toBe(200);
    expect(response.json().security).toMatchObject({ riskLevel: "low" });
    const cookie = String(response.headers["set-cookie"]);
    expect(cookie).toContain("llx_session=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    const riskAudits = h.fake.tables.platformAuditLog.filter(
      (row) => row.action === "auth.login_risk",
    );
    expect(riskAudits).toHaveLength(1);
    expect(riskAudits[0].detail).toMatchObject({
      level: "low",
      action: "ALLOW_RECORD_ONLY",
      outcome: "allowed",
    });
    expect(h.mails).toHaveLength(0);
  });

  it("误报控制：仅换 IP（动态 IP）不触发额外验证", async () => {
    const h = await harness();
    const response = await login(h, {}, { ip: "198.51.100.23" });
    expect(response.statusCode).toBe(200);
    expect(response.json().security.riskLevel).toBe("low");
    expect(h.mails).toHaveLength(0);
  });

  it("中风险：新 IP+新浏览器要求邮箱验证码，错码拒绝、正确码放行且单次有效", async () => {
    const h = await harness();
    const challenged = await login(h, {}, { ip: "198.51.100.23", userAgent: FIREFOX });
    expect(challenged.statusCode).toBe(401);
    expect(challenged.json().error).toMatchObject({
      code: "LOGIN_CHALLENGE_REQUIRED",
      details: { riskLevel: "medium", verification: "EMAIL_CODE" },
    });
    expect(challenged.headers["set-cookie"]).toBeUndefined();
    expect(h.fake.tables.session).toHaveLength(1); // 未新建会话
    const mail = h.mails.find((item) => item.purpose === "LOGIN_CHALLENGE");
    expect(mail?.token).toMatch(/^\d{6}$/);
    // 挑战签发不计为登录失败。
    expect(
      h.fake.tables.platformAuditLog.filter((row) => row.action === "auth.login_failed"),
    ).toHaveLength(0);

    const wrong = await login(
      h,
      { emailCode: mail!.token === "000000" ? "111111" : "000000" },
      { ip: "198.51.100.23", userAgent: FIREFOX },
    );
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error.code).toBe("LOGIN_CHALLENGE_INVALID");

    const allowed = await login(
      h,
      { emailCode: mail!.token },
      { ip: "198.51.100.23", userAgent: FIREFOX },
    );
    expect(allowed.statusCode).toBe(200);

    // 同一验证码在另一新环境重放必须失败。
    const replay = await login(
      h,
      { emailCode: mail!.token },
      { ip: "192.0.2.99", userAgent: "Mozilla/5.0 Safari/605.1" },
    );
    expect(replay.statusCode).toBe(401);
    expect(replay.json().error.code).toBe("LOGIN_CHALLENGE_INVALID");
  });

  it("邮箱验证码错误尝试达到上限后作废，可重新获取新码（不锁号）", async () => {
    const h = await harness();
    await login(h, {}, { ip: "198.51.100.23", userAgent: FIREFOX });
    const code = h.mails.find((item) => item.purpose === "LOGIN_CHALLENGE")!.token;
    const wrongCode = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i += 1) {
      const attempt = await login(
        h,
        { emailCode: wrongCode },
        { ip: `198.51.100.${30 + i}`, userAgent: FIREFOX },
      );
      expect(attempt.statusCode).toBe(401);
    }
    const correctButVoided = await login(
      h,
      { emailCode: code },
      { ip: "198.51.100.23", userAgent: FIREFOX },
    );
    expect(correctButVoided.statusCode).toBe(401);
    // 重新走挑战可获得新码并登录，账户状态始终 ACTIVE。
    const rechallenge = await login(h, {}, { ip: "198.51.100.23", userAgent: FIREFOX });
    expect(rechallenge.json().error.code).toBe("LOGIN_CHALLENGE_REQUIRED");
    const newCode = h.mails.filter((item) => item.purpose === "LOGIN_CHALLENGE").at(-1)!.token;
    const allowed = await login(
      h,
      { emailCode: newCode },
      { ip: "198.51.100.23", userAgent: FIREFOX },
    );
    expect(allowed.statusCode).toBe(200);
    expect(h.fake.tables.user[0].status).toBe("ACTIVE");
  });

  it("高风险：失败突发后要求 MFA，TOTP 防重放，恢复码单次有效", async () => {
    const secret = generateTotpSecret();
    const h = await harness({ mfaSecret: secret });
    seedFailures(h, 5);

    const challenged = await login(h, {});
    expect(challenged.statusCode).toBe(401);
    expect(challenged.json().error).toMatchObject({
      code: "MFA_REQUIRED",
      details: { riskLevel: "high", verification: "MFA" },
    });

    const wrong = await login(h, { mfaCode: "000000" === totpCode(secret) ? "111111" : "000000" });
    expect(wrong.json().error.code).toBe("MFA_INVALID");

    const code = totpCode(secret);
    const allowed = await login(h, { mfaCode: code });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json().security.riskLevel).toBe("high");

    // 同一 TOTP 在窗口内重放被拒绝。
    const replay = await login(h, { mfaCode: code });
    expect(replay.statusCode).toBe(401);
    expect(replay.json().error.code).toBe("MFA_INVALID");
    expect(h.fake.tables.user[0].status).toBe("ACTIVE");
  });

  it("高风险未启用 MFA：邮箱验证码兜底并提示启用 MFA", async () => {
    const h = await harness();
    seedFailures(h, 6);
    const challenged = await login(h, {});
    expect(challenged.json().error).toMatchObject({
      code: "LOGIN_CHALLENGE_REQUIRED",
      details: { riskLevel: "high", verification: "EMAIL_CODE" },
    });
    const code = h.mails.find((item) => item.purpose === "LOGIN_CHALLENGE")!.token;
    const allowed = await login(h, { emailCode: code });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json().security).toMatchObject({
      riskLevel: "high",
      mfaEnrollmentRequired: true,
    });
  });

  it("重复失败不自动锁号：多次错密后完成步进验证仍可登录", async () => {
    const h = await harness();
    for (let i = 0; i < 12; i += 1) {
      const failed = await login(
        h,
        { password: "wrong-password-123" },
        { ip: `203.0.113.${20 + i}` },
      );
      expect(failed.statusCode).toBe(401);
      expect(failed.json().error.code).toBe("INVALID_CREDENTIALS");
    }
    expect(h.fake.tables.user[0].status).toBe("ACTIVE");
    const challenged = await login(h, {});
    expect(challenged.json().error.code).toBe("LOGIN_CHALLENGE_REQUIRED");
    const code = h.mails.find((item) => item.purpose === "LOGIN_CHALLENGE")!.token;
    const allowed = await login(h, { emailCode: code });
    expect(allowed.statusCode).toBe(200);
    expect(h.fake.tables.user[0].status).toBe("ACTIVE");
  });

  it("登录限流触发返回 429 RATE_LIMITED 而非 500", async () => {
    const h = await harness();
    let last: Awaited<ReturnType<typeof login>> | undefined;
    for (let i = 0; i < 11; i += 1) {
      last = await login(h, { password: "wrong-password-123" }, { ip: "203.0.113.200" });
    }
    expect(last!.statusCode).toBe(429);
    expect(last!.json().error.code).toBe("RATE_LIMITED");
  });

  it("不存在的邮箱与错密码返回同一错误码", async () => {
    const h = await harness();
    const unknown = await h.app.inject({
      method: "POST",
      url: "/v1/auth/login",
      remoteAddress: "203.0.113.50",
      payload: { email: "nobody@example.com", password: PASSWORD },
    });
    const wrong = await login(h, { password: "wrong-password-123" }, { ip: "203.0.113.51" });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json().error.code).toBe(wrong.json().error.code);
  });

  it("邮件通道未配置时中风险不绕过：503 明确错误、不建会话、不锁号", async () => {
    const h = await harness({ withMailer: false, exposeDevAuthTokens: false });
    const response = await login(h, {}, { ip: "198.51.100.23", userAgent: FIREFOX });
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toMatchObject({
      code: "LOGIN_VERIFICATION_UNAVAILABLE",
      details: { riskLevel: "medium", verification: "EMAIL_CODE", retryable: true },
    });
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(h.fake.tables.session).toHaveLength(1); // 只有历史会话，未新建
    expect(h.fake.tables.user[0].status).toBe("ACTIVE"); // 不锁号
    // 通道故障不计登录失败，避免合法用户被推高风险。
    expect(
      h.fake.tables.platformAuditLog.filter((row) => row.action === "auth.login_failed"),
    ).toHaveLength(0);
    const audit = h.fake.tables.platformAuditLog.find(
      (row) => row.action === "auth.login_risk",
    );
    expect(audit?.detail).toMatchObject({
      level: "medium",
      method: "PASSWORD",
      outcome: "blocked_verification_unavailable",
    });
    // 低风险（常用环境）不受邮件通道影响，仍可登录。
    const low = await login(h, {});
    expect(low.statusCode).toBe(200);
  });

  it("审计不含明文 IP、邮箱与验证码", async () => {
    const h = await harness();
    await login(h, {}, { ip: "198.51.100.23", userAgent: FIREFOX });
    const code = h.mails.find((item) => item.purpose === "LOGIN_CHALLENGE")!.token;
    await login(h, { emailCode: code }, { ip: "198.51.100.23", userAgent: FIREFOX });
    const serialized = JSON.stringify(h.fake.tables.platformAuditLog);
    expect(serialized).not.toContain("198.51.100.23");
    expect(serialized).not.toContain("owner@example.com");
    expect(serialized).not.toContain(`"${code}"`);
  });
});

describe("会话与恢复", () => {
  it("登出撤销会话，撤销后 /me 返回 401", async () => {
    const h = await harness();
    const loggedIn = await login(h, {});
    const cookie = String(loggedIn.headers["set-cookie"]).split(";")[0];
    const me = await h.app.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { cookie },
    });
    expect(me.statusCode).toBe(200);
    const logout = await h.app.inject({
      method: "POST",
      url: "/v1/auth/logout",
      headers: { cookie, "x-llx-csrf": "1" },
      payload: {},
    });
    expect(logout.statusCode).toBe(200);
    const after = await h.app.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { cookie },
    });
    expect(after.statusCode).toBe(401);
  });

  it("Cookie 写操作缺 CSRF 头被拒绝，Bearer 不受影响", async () => {
    const h = await harness();
    const loggedIn = await login(h, {});
    const cookie = String(loggedIn.headers["set-cookie"]).split(";")[0];
    const token = cookie.split("=")[1];
    const csrfBlocked = await h.app.inject({
      method: "POST",
      url: "/v1/auth/logout",
      headers: { cookie },
      payload: {},
    });
    expect(csrfBlocked.statusCode).toBe(403);
    expect(csrfBlocked.json().error.code).toBe("CSRF_CHECK_FAILED");
    const bearer = await h.app.inject({
      method: "POST",
      url: "/v1/auth/logout",
      headers: { authorization: `Bearer ${token}` },
      payload: {},
    });
    expect(bearer.statusCode).toBe(200);
  });

  it("密码重置撤销全部旧会话，新密码可登录（恢复路径）", async () => {
    const h = await harness();
    const loggedIn = await login(h, {});
    const cookie = String(loggedIn.headers["set-cookie"]).split(";")[0];

    const forgot = await h.app.inject({
      method: "POST",
      url: "/v1/auth/forgot-password",
      remoteAddress: HOME_IP,
      payload: { email: "owner@example.com" },
    });
    expect(forgot.statusCode).toBe(202);
    const resetMail = h.mails.find((item) => item.purpose === "PASSWORD_RESET");
    expect(resetMail?.token).toBeTruthy();

    const reset = await h.app.inject({
      method: "POST",
      url: "/v1/auth/reset-password",
      remoteAddress: HOME_IP,
      payload: { token: resetMail!.token, password: "new-password-456" },
    });
    expect(reset.statusCode).toBe(200);

    const oldSession = await h.app.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { cookie },
    });
    expect(oldSession.statusCode).toBe(401);

    // 重置令牌单次有效。
    const reuse = await h.app.inject({
      method: "POST",
      url: "/v1/auth/reset-password",
      remoteAddress: "203.0.113.60",
      payload: { token: resetMail!.token, password: "another-password-789" },
    });
    expect(reuse.statusCode).toBe(400);

    const relogin = await login(h, { password: "new-password-456" });
    expect(relogin.statusCode).toBe(200);
  });

  it("恢复码可用于 MFA 登录且只能使用一次", async () => {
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
    const allowed = await login(h, { mfaCode: "ABCD-EFGH-IJKL" });
    expect(allowed.statusCode).toBe(200);
    const reuse = await login(h, { mfaCode: "ABCD-EFGH-IJKL" }, { ip: "203.0.113.61" });
    expect(reuse.statusCode).toBe(401);
    expect(reuse.json().error.code).toBe("MFA_INVALID");
  });
});
