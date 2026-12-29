import { randomInt } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  clearSessionCookie,
  createAuthToken,
  createSession,
  ensureTenantCustomer,
  hashPassword,
  hashToken,
  normalizeEmail,
  permissionsForPlatformRole,
  permissionsForTenantRole,
  publicUser,
  requireUser,
  setSessionCookie,
  verifyPassword,
  verifyPasswordDummy,
} from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { AppError, badRequest } from "../errors.js";
import { tryResolveTenant } from "../tenant.js";
import {
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  legacyHashRecoveryCode,
  matchTotpCounter,
  otpauthUrl,
} from "../mfa.js";
import { createLoginRiskService } from "../login-risk-service.js";
import { authHash, decryptSecret, encryptSecret } from "../secret.js";
import { decideLoginRiskAction } from "../login-anomaly.js";

export interface AuthEmailInput {
  to: string;
  purpose: "EMAIL_VERIFICATION" | "PASSWORD_RESET" | "LOGIN_CHALLENGE";
  token: string;
}

const emailSchema = z.string().trim().toLowerCase().email().max(254);
const passwordSchema = z
  .string()
  .min(12, "密码至少需要 12 个字符")
  .max(128)
  .refine((value) => /[A-Za-z]/.test(value) && /\d/.test(value), "密码必须同时包含字母和数字");

const registerSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  displayName: z.string().trim().min(1).max(80).optional(),
});

const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(128),
  mfaCode: z.string().trim().min(6).max(32).optional(),
  // 中/高风险步进验证的邮箱一次性验证码（6 位数字，10 分钟有效）。
  emailCode: z.string().trim().regex(/^\d{6}$/).optional(),
});

const tokenSchema = z.object({ token: z.string().min(20).max(200) });
const emailOnlySchema = z.object({ email: emailSchema });
const resetPasswordSchema = z.object({ token: z.string().min(20).max(200), password: passwordSchema });
const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: passwordSchema,
});

export function registerAuthRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
  sendAuthEmail?: (input: AuthEmailInput) => Promise<void>,
): void {

  // 风险评估与审计与 Passkey/OAuth 入口共用同一服务，格式统一。
  const loginRisk = createLoginRiskService(app, prisma, config);
  const { assessLoginRisk, recordLoginRisk } = loginRisk;

  function recordLoginFailure(
    req: { ip?: string },
    email: string,
    userId: string | undefined,
    reason: string,
  ): Promise<void> {
    return loginRisk.recordLoginFailure(req, { email, userId, reason, method: "PASSWORD" });
  }

  const LOGIN_CHALLENGE_TTL_MINUTES = 10;
  const LOGIN_CHALLENGE_MAX_ATTEMPTS = 5;

  function loginChallengeCodeHash(userId: string, code: string): string {
    return hashToken(authHash(config.authHashKey, `login-challenge:${userId}:${code}`));
  }

  /** 签发邮箱步进验证码：只存哈希，旧码立即失效。返回明文码仅供发信。 */
  async function issueLoginChallengeCode(userId: string): Promise<string> {
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    await prisma.$transaction([
      prisma.authToken.updateMany({
        where: { userId, purpose: "LOGIN_CHALLENGE", usedAt: null },
        data: { usedAt: new Date() },
      }),
      prisma.authToken.create({
        data: {
          userId,
          purpose: "LOGIN_CHALLENGE",
          tokenHash: loginChallengeCodeHash(userId, code),
          expiresAt: new Date(Date.now() + LOGIN_CHALLENGE_TTL_MINUTES * 60 * 1000),
        },
      }),
    ]);
    return code;
  }

  /**
   * 核销邮箱步进验证码：原子单次使用（updateMany 条件更新），
   * 并发提交同一验证码只有一个成功。错误尝试累计达到上限后作废当前码，
   * 用户可重新登录获取新码——不锁号。
   */
  async function consumeLoginChallengeCode(
    req: { ip?: string },
    email: string,
    userId: string,
    code: string,
  ): Promise<boolean> {
    const token = await prisma.authToken.findUnique({
      where: { tokenHash: loginChallengeCodeHash(userId, code) },
    });
    if (
      token &&
      token.userId === userId &&
      token.purpose === "LOGIN_CHALLENGE" &&
      !token.usedAt &&
      token.expiresAt > new Date()
    ) {
      const consumed = await prisma.authToken.updateMany({
        where: { id: token.id, usedAt: null },
        data: { usedAt: new Date() },
      });
      return consumed.count === 1;
    }
    await recordLoginFailure(req, email, userId, "login_challenge_invalid");
    const since = new Date(Date.now() - LOGIN_CHALLENGE_TTL_MINUTES * 60 * 1000);
    const recent = await prisma.platformAuditLog.findMany({
      where: { action: "auth.login_failed", targetId: userId, createdAt: { gte: since } },
      select: { detail: true },
    });
    const attempts = recent.filter(
      (entry) =>
        entry.detail &&
        typeof entry.detail === "object" &&
        (entry.detail as { reason?: unknown }).reason === "login_challenge_invalid",
    ).length;
    if (attempts >= LOGIN_CHALLENGE_MAX_ATTEMPTS) {
      await prisma.authToken.updateMany({
        where: { userId, purpose: "LOGIN_CHALLENGE", usedAt: null },
        data: { usedAt: new Date() },
      });
    }
    return false;
  }

  /**
   * 原子核销 TOTP：以 MfaTotpUse(userId, counter) 唯一约束裁决，
   * 同一时间步的代码并发提交、或跨登录/停用 MFA/重生成恢复码等
   * 入口重复提交，都只有一个成功，其余按代码无效处理。
   * 核销表写入出现非唯一冲突的数据库错误时直接抛出（fail-closed，
   * 不建会话），绝不降级为先查后改。
   */
  async function claimTotpCode(
    user: { id: string; mfaSecretEncrypted: string | null },
    code: string,
  ): Promise<boolean> {
    if (!user.mfaSecretEncrypted) return false;
    let counter: number | null = null;
    try {
      counter = matchTotpCounter(decryptSecret(user.mfaSecretEncrypted, config.dataEncryptionKeyring, "mfa-secret"), code);
    } catch {
      return false;
    }
    if (counter === null) return false;
    try {
      await prisma.mfaTotpUse.create({ data: { userId: user.id, counter } });
    } catch (error) {
      const prismaCode =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code: unknown }).code)
          : null;
      if (prismaCode === "P2002") return false; // 同时间步已被核销（重放/并发落败）
      throw error;
    }
    await prisma.platformAuditLog
      .create({
        data: {
          actorType: "SYSTEM",
          actorId: user.id,
          action: "auth.mfa_code_used",
          targetType: "User",
          targetId: user.id,
          detail: { counter },
        },
      })
      .catch((error) => app.log.warn({ err: error }, "failed to record mfa code use"));
    return true;
  }

  /** 校验 TOTP（原子核销）或恢复码（条件更新原子核销）。 */
  async function verifyMfaCode(
    user: { id: string; mfaSecretEncrypted: string | null },
    code: string,
  ): Promise<boolean> {
    if (await claimTotpCode(user, code)) return true;
    // 恢复码哈希已切换到 AUTH_HASH_KEY；过渡期同时比对遗留
    // APP_SECRET 哈希，旧恢复码在轮换前仍可核销（核销后即失效）。
    const codeHashes = [hashRecoveryCode(code, config.authHashKey)];
    if (config.legacyAppSecret) {
      codeHashes.push(legacyHashRecoveryCode(code, config.legacyAppSecret));
    }
    const recovery = await prisma.userMfaRecoveryCode.findFirst({
      where: {
        userId: user.id,
        codeHash: { in: codeHashes },
        usedAt: null,
      },
    });
    if (!recovery) return false;
    const consumed = await prisma.userMfaRecoveryCode.updateMany({
      where: { id: recovery.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    return consumed.count === 1;
  }

  async function deliverToken(
    email: string,
    purpose: AuthEmailInput["purpose"],
    token: string,
  ): Promise<{ devToken?: string }> {
    if (sendAuthEmail) {
      await sendAuthEmail({ to: email, purpose, token });
    } else {
      app.log.info({ purpose }, "auth email queued without configured mailer");
    }
    return config.exposeDevAuthTokens ? { devToken: token } : {};
  }

  // 注册/重发验证/找回密码统一返回 202 防枚举：邮件发送失败只记日志，
  // 不能变成 500 暴露内部错误（账号已创建时更会让用户误以为注册失败）。
  // 登录验证码不走这里，发送失败必须明确阻断并作废验证码。
  async function deliverTokenBestEffort(
    email: string,
    purpose: AuthEmailInput["purpose"],
    token: string,
  ): Promise<{ devToken?: string }> {
    try {
      return await deliverToken(email, purpose, token);
    } catch (error) {
      app.log.error({ err: error, purpose }, "auth email send failed");
      return config.exposeDevAuthTokens ? { devToken: token } : {};
    }
  }

  app.post(
    "/v1/auth/register",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = registerSchema.parse(req.body);
      const email = normalizeEmail(body.email);
      const tenant = await tryResolveTenant(req, prisma, config);
      let user = await prisma.user.findUnique({ where: { email } });

      if (!user) {
        user = await prisma.user.create({
          data: {
            email,
            passwordHash: await hashPassword(body.password),
            displayName: body.displayName,
          },
        });
      }

      if (tenant && user.status === "ACTIVE") {
        await ensureTenantCustomer(prisma, tenant, user);
      }

      let dev: { devToken?: string } = {};
      if (!user.emailVerifiedAt && user.status === "ACTIVE") {
        const token = await createAuthToken(prisma, user.id, "EMAIL_VERIFICATION", 24 * 60);
        dev = await deliverTokenBestEffort(email, "EMAIL_VERIFICATION", token);
      }

      return reply.code(202).send({
        ok: true,
        message: "如果该邮箱可以注册，验证邮件将发送到该邮箱",
        ...dev,
      });
    },
  );

  app.post(
    "/v1/auth/verify-email",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (req) => {
      const body = tokenSchema.parse(req.body);
      const authToken = await prisma.authToken.findUnique({
        where: { tokenHash: hashToken(body.token) },
        include: { user: true },
      });

      if (
        !authToken ||
        authToken.purpose !== "EMAIL_VERIFICATION" ||
        authToken.usedAt ||
        authToken.expiresAt <= new Date() ||
        authToken.user.status !== "ACTIVE"
      ) {
        throw badRequest("邮箱验证链接无效或已过期");
      }

      await prisma.$transaction([
        prisma.user.update({
          where: { id: authToken.userId },
          data: { emailVerifiedAt: authToken.user.emailVerifiedAt ?? new Date() },
        }),
        prisma.authToken.update({ where: { id: authToken.id }, data: { usedAt: new Date() } }),
      ]);

      return { ok: true, message: "邮箱验证成功" };
    },
  );

  app.post(
    "/v1/auth/resend-verification",
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = emailOnlySchema.parse(req.body);
      const email = normalizeEmail(body.email);
      const user = await prisma.user.findUnique({ where: { email } });
      let dev: { devToken?: string } = {};

      if (user && !user.emailVerifiedAt && user.status === "ACTIVE") {
        const token = await createAuthToken(prisma, user.id, "EMAIL_VERIFICATION", 24 * 60);
        dev = await deliverTokenBestEffort(email, "EMAIL_VERIFICATION", token);
      }

      return reply.code(202).send({
        ok: true,
        message: "如果该邮箱需要验证，验证邮件将发送到该邮箱",
        ...dev,
      });
    },
  );

  app.post(
    "/v1/auth/login",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = loginSchema.parse(req.body);
      const email = normalizeEmail(body.email);
      const tenant = await tryResolveTenant(req, prisma, config);
      const user = await prisma.user.findUnique({
        where: { email },
        include: { platformAdmin: true },
      });

      // 用户不存在时做等成本 dummy 验证，避免时序泄露邮箱是否注册。
      const passwordOk = user
        ? await verifyPassword(user.passwordHash, body.password)
        : await verifyPasswordDummy(body.password);

      if (!user || !passwordOk || user.status !== "ACTIVE") {
        await recordLoginFailure(req, email, user?.id, "invalid_credentials");
        throw new AppError(401, "INVALID_CREDENTIALS", "邮箱或密码不正确");
      }
      if (!user.emailVerifiedAt) {
        await recordLoginFailure(req, email, user.id, "email_not_verified");
        throw new AppError(403, "EMAIL_NOT_VERIFIED", "请先完成邮箱验证");
      }

      // 风险策略：low 仅记录；medium 额外验证；high 要求 MFA。
      // 任何等级都不自动锁号，重复失败只提高挑战等级并受限流约束。
      const risk = await assessLoginRisk(req, user.id);
      const decision = decideLoginRiskAction(risk, { mfaEnabled: user.mfaEnabled });

      if (decision.verification === "MFA") {
        if (!body.mfaCode) {
          // 挑战签发不计为登录失败，避免合法用户被自己的步进流程推高风险。
          await recordLoginRisk(req, user.id, risk, decision, "challenge_issued");
          throw new AppError(
            401,
            "MFA_REQUIRED",
            risk.level === "high"
              ? "本次登录风险较高，请输入两步验证代码或恢复码"
              : "请输入两步验证代码或恢复码",
            { riskLevel: risk.level, verification: "MFA" },
          );
        }
        if (!(await verifyMfaCode(user, body.mfaCode))) {
          await recordLoginFailure(req, email, user.id, "mfa_invalid");
          throw new AppError(401, "MFA_INVALID", "两步验证代码不正确", {
            riskLevel: risk.level,
            verification: "MFA",
          });
        }
      } else if (decision.verification === "EMAIL_CODE") {
        if (body.emailCode) {
          if (!(await consumeLoginChallengeCode(req, email, user.id, body.emailCode))) {
            throw new AppError(
              401,
              "LOGIN_CHALLENGE_INVALID",
              "邮箱验证码不正确或已过期，请重新登录获取新验证码",
              { riskLevel: risk.level, verification: "EMAIL_CODE" },
            );
          }
        } else {
          // 中/高风险必须完成邮箱验证：邮件通道未配置或发送失败时
          // 绝不绕过、绝不建会话，返回明确的 503；同时不锁号、不计
          // 登录失败，通道恢复后合法用户重新登录即可获取验证码，
          // 已启用 MFA/Passkey 的用户可改用强因子入口。
          const unavailable = async (cause: string) => {
            app.log.error(
              { userId: user.id, level: risk.level, cause },
              "login step-up email unavailable; blocking login without locking account",
            );
            await recordLoginRisk(
              req,
              user.id,
              risk,
              decision,
              "blocked_verification_unavailable",
            );
            return new AppError(
              503,
              "LOGIN_VERIFICATION_UNAVAILABLE",
              "本次登录需要邮箱验证码，但邮件服务暂不可用，未能完成验证。请稍后重试；账户未被锁定。如已启用两步验证或 Passkey，可改用该方式登录",
              { riskLevel: risk.level, verification: "EMAIL_CODE", retryable: true },
            );
          };
          if (!sendAuthEmail && !config.exposeDevAuthTokens) {
            throw await unavailable("mail_channel_not_configured");
          }
          const code = await issueLoginChallengeCode(user.id);
          let dev: { devToken?: string };
          try {
            dev = await deliverToken(email, "LOGIN_CHALLENGE", code);
          } catch (error) {
            // 发送失败即作废刚签发的码，避免用户收到延迟邮件后
            // 使用一枚系统已判定未送达的验证码。
            await prisma.authToken
              .updateMany({
                where: { userId: user.id, purpose: "LOGIN_CHALLENGE", usedAt: null },
                data: { usedAt: new Date() },
              })
              .catch(() => undefined);
            app.log.error({ err: error, userId: user.id }, "login challenge email send failed");
            throw await unavailable("mail_send_failed");
          }
          await recordLoginRisk(req, user.id, risk, decision, "challenge_issued");
          throw new AppError(
            401,
            "LOGIN_CHALLENGE_REQUIRED",
            "本次登录需要额外验证，验证码已发送到你的邮箱，请在 10 分钟内填写后重新登录",
            {
              riskLevel: risk.level,
              verification: "EMAIL_CODE",
              expiresInMinutes: LOGIN_CHALLENGE_TTL_MINUTES,
              ...dev,
            },
          );
        }
      }

      if (tenant) {
        await ensureTenantCustomer(prisma, tenant, user);
      }

      await recordLoginRisk(req, user.id, risk, decision, "allowed");
      await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
      const token = await createSession(prisma, user, req, config);
      setSessionCookie(reply, token, config);

      return {
        user: publicUser(user),
        security: {
          riskLevel: risk.level,
          mfaEnrollmentRequired: decision.mfaEnrollmentRequired,
        },
        platformAdmin:
          user.platformAdmin?.status === "ACTIVE"
            ? {
                role: user.platformAdmin.role,
                permissions: permissionsForPlatformRole(user.platformAdmin.role),
              }
            : null,
        tenant: tenant ? { slug: tenant.slug, name: tenant.name, mode: tenant.mode } : null,
      };
    },
  );


  app.get("/v1/auth/mfa", async (req) => {
    const auth = await requireUser(req, prisma);
    const recoveryCodesRemaining = await prisma.userMfaRecoveryCode.count({
      where: { userId: auth.user.id, usedAt: null },
    });
    return {
      enabled: auth.user.mfaEnabled,
      enabledAt: auth.user.mfaEnabledAt,
      recoveryCodesRemaining,
    };
  });

  app.post("/v1/auth/mfa/setup", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    if (auth.user.mfaEnabled) throw badRequest("两步验证已启用，请先停用后再重新设置");
    const secret = generateTotpSecret();
    await prisma.user.update({
      where: { id: auth.user.id },
      data: { mfaSecretEncrypted: encryptSecret(secret, config.dataEncryptionKeyring, "mfa-secret"), mfaEnabled: false },
    });
    return { secret, otpauthUrl: otpauthUrl(auth.user.email, secret) };
  });

  app.post("/v1/auth/mfa/confirm", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const body = z.object({ code: z.string().trim().regex(/^\d{6}$/) }).parse(req.body);
    if (!auth.user.mfaSecretEncrypted) throw badRequest("请先开始两步验证设置");
    // 确认代码同样原子核销：同一时间步的码不能再用于登录等入口。
    if (!(await claimTotpCode(auth.user, body.code))) {
      throw badRequest("两步验证代码不正确或已被使用，请等待下一周期后重试");
    }
    const recoveryCodes = generateRecoveryCodes();
    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: auth.user.id },
        data: { mfaEnabled: true, mfaEnabledAt: new Date() },
      });
      await tx.userMfaRecoveryCode.deleteMany({ where: { userId: auth.user.id } });
      await tx.userMfaRecoveryCode.createMany({
        data: recoveryCodes.map((code) => ({
          userId: auth.user.id,
          codeHash: hashRecoveryCode(code, config.authHashKey),
        })),
      });
    });
    return { enabled: true, recoveryCodes };
  });

  app.post("/v1/auth/mfa/disable", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const body = z
      .object({ password: z.string().min(1).max(128), code: z.string().trim().min(6).max(32) })
      .parse(req.body);
    if (!(await verifyPassword(auth.user.passwordHash, body.password))) {
      throw new AppError(401, "INVALID_CREDENTIALS", "密码不正确");
    }
    // 与登录共用原子核销：TOTP 同时间步只能用一次，恢复码用后即失效
    // （旧实现停用时只查恢复码不核销，可重复使用）。
    if (!(await verifyMfaCode(auth.user, body.code))) {
      throw badRequest("两步验证代码不正确或已被使用");
    }
    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: auth.user.id },
        data: { mfaEnabled: false, mfaSecretEncrypted: null, mfaEnabledAt: null },
      });
      await tx.userMfaRecoveryCode.deleteMany({ where: { userId: auth.user.id } });
    });
    return { enabled: false };
  });

  app.post("/v1/auth/mfa/recovery-codes", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const body = z.object({ code: z.string().trim().regex(/^\d{6}$/) }).parse(req.body);
    if (!auth.user.mfaEnabled || !auth.user.mfaSecretEncrypted) {
      throw badRequest("两步验证尚未启用");
    }
    if (!(await claimTotpCode(auth.user, body.code))) {
      throw badRequest("两步验证代码不正确或已被使用，请等待下一周期后重试");
    }
    const recoveryCodes = generateRecoveryCodes();
    await prisma.$transaction(async (tx) => {
      await tx.userMfaRecoveryCode.deleteMany({ where: { userId: auth.user.id } });
      await tx.userMfaRecoveryCode.createMany({
        data: recoveryCodes.map((code) => ({
          userId: auth.user.id,
          codeHash: hashRecoveryCode(code, config.authHashKey),
        })),
      });
    });
    return { recoveryCodes };
  });

  app.post("/v1/auth/logout", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await prisma.session.update({
      where: { id: auth.session.id },
      data: { revokedAt: new Date() },
    });
    clearSessionCookie(reply, config);
    return { ok: true };
  });

  app.get("/v1/auth/me", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await tryResolveTenant(req, prisma, config);

    let tenantCustomer = null;
    let tenantMember = null;
    if (tenant) {
      const context = await withTenantTransaction(prisma, tenant.id, async (tx) => {
        const [customer, member] = await Promise.all([
          tx.tenantCustomer.findUnique({
            where: { tenantId_userId: { tenantId: tenant.id, userId: auth.user.id } },
            select: { id: true, displayName: true, phone: true, status: true, createdAt: true },
          }),
          tx.tenantMember.findFirst({
            where: { tenantId: tenant.id, userId: auth.user.id, status: "ACTIVE" },
            select: { id: true, role: true, status: true },
          }),
        ]);
        return { customer, member };
      });
      tenantCustomer = context.customer;
      tenantMember = context.member
        ? { ...context.member, permissions: permissionsForTenantRole(context.member.role) }
        : null;
    }

    const passkeyCount = await prisma.passkeyCredential.count({
      where: { userId: auth.user.id },
    });
    const isAdmin = Boolean(
      auth.platformAdmin ||
        (tenantMember && ["OWNER", "ADMIN"].includes(tenantMember.role)),
    );
    return {
      user: publicUser(auth.user),
      security: {
        passkeyCount,
        adminMfaRequired: config.requireAdminMfa && isAdmin,
        adminMfaSatisfied: auth.user.mfaEnabled || passkeyCount > 0,
      },
      platformAdmin: auth.platformAdmin
        ? {
            role: auth.platformAdmin.role,
            permissions: permissionsForPlatformRole(auth.platformAdmin.role),
          }
        : null,
      tenant: tenant ? { slug: tenant.slug, name: tenant.name, mode: tenant.mode } : null,
      tenantCustomer,
      tenantMember,
    };
  });

  app.post(
    "/v1/auth/forgot-password",
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = emailOnlySchema.parse(req.body);
      const email = normalizeEmail(body.email);
      const user = await prisma.user.findUnique({ where: { email } });
      let dev: { devToken?: string } = {};

      if (user && user.status === "ACTIVE") {
        // 同一邮箱 60 秒内只发一封，避免被拿来刷邮件；响应始终一致防枚举。
        // 未验证邮箱也可重置：能收到重置邮件即证明邮箱归属，重置时一并标记验证。
        const recent = await prisma.authToken.findFirst({
          where: {
            userId: user.id,
            purpose: "PASSWORD_RESET",
            usedAt: null,
            createdAt: { gt: new Date(Date.now() - 60_000) },
          },
          select: { id: true },
        });
        if (!recent) {
          const token = await createAuthToken(prisma, user.id, "PASSWORD_RESET", 60);
          dev = await deliverTokenBestEffort(email, "PASSWORD_RESET", token);
        }
      }

      return reply.code(202).send({
        ok: true,
        message: "如果该邮箱已注册，密码重置邮件将发送到该邮箱",
        ...dev,
      });
    },
  );

  app.post(
    "/v1/auth/reset-password",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req) => {
      const body = resetPasswordSchema.parse(req.body);
      const authToken = await prisma.authToken.findUnique({
        where: { tokenHash: hashToken(body.token) },
        include: { user: true },
      });

      if (
        !authToken ||
        authToken.purpose !== "PASSWORD_RESET" ||
        authToken.usedAt ||
        authToken.expiresAt <= new Date() ||
        authToken.user.status !== "ACTIVE"
      ) {
        throw badRequest("密码重置链接无效或已过期");
      }

      await prisma.$transaction([
        prisma.user.update({
          where: { id: authToken.userId },
          data: {
            passwordHash: await hashPassword(body.password),
            emailVerifiedAt: authToken.user.emailVerifiedAt ?? new Date(),
          },
        }),
        prisma.authToken.update({ where: { id: authToken.id }, data: { usedAt: new Date() } }),
        prisma.session.updateMany({
          where: { userId: authToken.userId, revokedAt: null },
          data: { revokedAt: new Date() },
        }),
      ]);

      return { ok: true, message: "密码已重置，请重新登录" };
    },
  );

  app.post("/v1/auth/change-password", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const body = changePasswordSchema.parse(req.body);

    if (!(await verifyPassword(auth.user.passwordHash, body.currentPassword))) {
      throw new AppError(401, "INVALID_CREDENTIALS", "当前密码不正确");
    }

    const passwordHash = await hashPassword(body.newPassword);
    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: auth.user.id },
        data: { passwordHash },
      });
      // 撤销其他全部会话（当前会话保留），审计只记撤销数量不记令牌。
      const revoked = await tx.session.updateMany({
        where: { userId: auth.user.id, revokedAt: null, id: { not: auth.session.id } },
        data: { revokedAt: new Date() },
      });
      await tx.platformAuditLog.create({
        data: {
          actorType: "USER",
          actorId: auth.user.id,
          action: "auth.password_changed",
          targetType: "User",
          targetId: auth.user.id,
          detail: { via: "change_password", revokedOtherSessions: revoked.count },
        },
      });
    });

    return { ok: true, message: "密码已更新，其他登录会话已撤销" };
  });
}
