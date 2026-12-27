import type { PrismaClient } from "@prisma/client";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  createSession,
  ensureTenantCustomer,
  requireUser,
  setSessionCookie,
} from "../auth.js";
import type { ApiConfig } from "../config.js";
import { AppError, notFound } from "../errors.js";
import { resolveTenant } from "../tenant.js";
import { decideLoginRiskAction } from "../login-anomaly.js";
import { createLoginRiskService } from "../login-risk-service.js";

function base64UrlToBuffer(value: string): Buffer {
  return Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

export function registerSecurityRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  // Passkey 与密码/OAuth 共用风险评估与审计格式（强因子不额外挑战，
  // 但成功与失败都必须留痕，失败计入失败突发数据源）。
  const loginRisk = createLoginRiskService(app, prisma, config);
  app.get("/v1/auth/devices", async (req) => {
    const auth = await requireUser(req, prisma);
    const sessions = await prisma.session.findMany({
      where: { userId: auth.user.id, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { lastSeenAt: "desc" },
      select: {
        id: true,
        userAgent: true,
        createdAt: true,
        lastSeenAt: true,
        expiresAt: true,
      },
    });
    return {
      items: sessions.map((session) => ({
        ...session,
        current: session.id === auth.session.id,
        deviceName: describeDevice(session.userAgent),
      })),
    };
  });

  app.post("/v1/auth/devices/:sessionId/revoke", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const params = z.object({ sessionId: z.string().min(1).max(128) }).parse(req.params);
    const result = await prisma.session.updateMany({
      where: { id: params.sessionId, userId: auth.user.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (result.count === 0) throw notFound("登录设备不存在");
    return { ok: true };
  });

  app.post("/v1/auth/devices/revoke-others", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const result = await prisma.session.updateMany({
      where: {
        userId: auth.user.id,
        id: { not: auth.session.id },
        revokedAt: null,
      },
      data: { revokedAt: new Date() },
    });
    return { ok: true, revoked: result.count };
  });

  app.get("/v1/auth/passkeys", async (req) => {
    const auth = await requireUser(req, prisma);
    const items = await prisma.passkeyCredential.findMany({
      where: { userId: auth.user.id },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        name: true,
        deviceType: true,
        backedUp: true,
        createdAt: true,
        lastUsedAt: true,
      },
    });
    return { items };
  });

  app.delete("/v1/auth/passkeys/:passkeyId", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const params = z.object({ passkeyId: z.string().min(1).max(128) }).parse(req.params);
    const result = await prisma.passkeyCredential.deleteMany({
      where: { id: params.passkeyId, userId: auth.user.id },
    });
    if (result.count === 0) throw notFound("Passkey 不存在");
    return { ok: true };
  });

  app.post("/v1/auth/passkeys/registration/options", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const existing = await prisma.passkeyCredential.findMany({
      where: { userId: auth.user.id },
      select: { credentialId: true, transports: true },
    });
    const options = await generateRegistrationOptions({
      rpName: config.webauthnRpName,
      rpID: config.webauthnRpId,
      userName: auth.user.email,
      userDisplayName: auth.user.displayName ?? auth.user.email,
      userID: new TextEncoder().encode(auth.user.id),
      attestationType: "none",
      excludeCredentials: existing.map((credential) => ({
        id: credential.credentialId,
        transports: credential.transports
          ? (credential.transports.split(",") as never)
          : undefined,
      })),
      authenticatorSelection: {
        residentKey: "preferred",
        userVerification: "preferred",
      },
    });
    await prisma.webAuthnChallenge.create({
      data: {
        userId: auth.user.id,
        purpose: "registration",
        challenge: options.challenge,
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
      },
    });
    return options;
  });

  app.post("/v1/auth/passkeys/registration/verify", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const body = z
      .object({
        name: z.string().trim().min(1).max(80).default("Passkey"),
        response: z.record(z.string(), z.unknown()),
      })
      .parse(req.body);
    const challenge = await prisma.webAuthnChallenge.findFirst({
      where: {
        userId: auth.user.id,
        purpose: "registration",
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: "desc" },
    });
    if (!challenge) throw new AppError(400, "WEBAUTHN_CHALLENGE_EXPIRED", "Passkey 注册挑战已过期");
    const verification = await verifyRegistrationResponse({
      response: body.response as never,
      expectedChallenge: challenge.challenge,
      expectedOrigin: config.webauthnOrigin,
      expectedRPID: config.webauthnRpId,
    });
    if (!verification.verified || !verification.registrationInfo) {
      throw new AppError(400, "PASSKEY_REGISTRATION_FAILED", "Passkey 注册验证失败");
    }
    const info = verification.registrationInfo;
    const credential = await prisma.passkeyCredential.create({
      data: {
        userId: auth.user.id,
        credentialId: info.credential.id,
        publicKey: Buffer.from(info.credential.publicKey).toString("base64url"),
        counter: info.credential.counter,
        transports: info.credential.transports?.join(","),
        deviceType: info.credentialDeviceType,
        backedUp: info.credentialBackedUp,
        name: body.name,
      },
    });
    await prisma.webAuthnChallenge.deleteMany({
      where: { userId: auth.user.id, purpose: "registration" },
    });
    return { ok: true, id: credential.id, name: credential.name };
  });

  app.post("/v1/auth/passkeys/authentication/options", async (req) => {
    const body = z.object({ email: z.string().email().optional() }).parse(req.body ?? {});
    const user = body.email
      ? await prisma.user.findUnique({ where: { email: body.email.trim().toLowerCase() } })
      : null;
    const credentials = user
      ? await prisma.passkeyCredential.findMany({
          where: { userId: user.id },
          select: { credentialId: true, transports: true },
        })
      : [];
    const options = await generateAuthenticationOptions({
      rpID: config.webauthnRpId,
      userVerification: "preferred",
      allowCredentials: credentials.map((credential) => ({
        id: credential.credentialId,
        transports: credential.transports
          ? (credential.transports.split(",") as never)
          : undefined,
      })),
    });
    await prisma.webAuthnChallenge.create({
      data: {
        userId: user?.id,
        purpose: "authentication",
        challenge: options.challenge,
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
      },
    });
    return options;
  });

  app.post("/v1/auth/passkeys/authentication/verify", async (req, reply) => {
    const body = z
      .object({
        email: z.string().email().optional(),
        response: z.record(z.string(), z.unknown()),
      })
      .parse(req.body);
    const responseId = String(body.response.id ?? "");
    const credential = await prisma.passkeyCredential.findUnique({
      where: { credentialId: responseId },
      include: { user: true },
    });
    if (!credential || credential.user.status !== "ACTIVE" || !credential.user.emailVerifiedAt) {
      await loginRisk.recordLoginFailure(req, {
        email: body.email?.trim().toLowerCase(),
        userId: credential?.userId,
        reason: "passkey_invalid",
        method: "PASSKEY",
      });
      throw new AppError(401, "PASSKEY_LOGIN_FAILED", "Passkey 登录失败");
    }
    if (body.email && credential.user.email !== body.email.trim().toLowerCase()) {
      await loginRisk.recordLoginFailure(req, {
        email: body.email.trim().toLowerCase(),
        userId: credential.userId,
        reason: "passkey_invalid",
        method: "PASSKEY",
      });
      throw new AppError(401, "PASSKEY_LOGIN_FAILED", "Passkey 登录失败");
    }
    const challenge = await prisma.webAuthnChallenge.findFirst({
      where: {
        purpose: "authentication",
        expiresAt: { gt: new Date() },
        OR: [{ userId: credential.userId }, { userId: null }],
      },
      orderBy: { createdAt: "desc" },
    });
    if (!challenge) {
      await loginRisk.recordLoginFailure(req, {
        email: credential.user.email,
        userId: credential.userId,
        reason: "passkey_challenge_expired",
        method: "PASSKEY",
      });
      throw new AppError(400, "WEBAUTHN_CHALLENGE_EXPIRED", "Passkey 登录挑战已过期");
    }
    const verification = await verifyAuthenticationResponse({
      response: body.response as never,
      expectedChallenge: challenge.challenge,
      expectedOrigin: config.webauthnOrigin,
      expectedRPID: config.webauthnRpId,
      credential: {
        id: credential.credentialId,
        publicKey: Uint8Array.from(base64UrlToBuffer(credential.publicKey)),
        counter: credential.counter,
        transports: credential.transports
          ? (credential.transports.split(",") as never)
          : undefined,
      },
    });
    if (!verification.verified) {
      await loginRisk.recordLoginFailure(req, {
        email: credential.user.email,
        userId: credential.userId,
        reason: "passkey_invalid",
        method: "PASSKEY",
      });
      throw new AppError(401, "PASSKEY_LOGIN_FAILED", "Passkey 登录失败");
    }
    await prisma.passkeyCredential.update({
      where: { id: credential.id },
      data: {
        counter: verification.authenticationInfo.newCounter,
        lastUsedAt: new Date(),
      },
    });
    await prisma.webAuthnChallenge.delete({ where: { id: challenge.id } }).catch(() => undefined);
    // 统一风险审计：Passkey 本身是强因子，中/高风险不额外挑战，
    // 但等级/原因必须与密码登录同格式记录，便于统一排查。
    const risk = await loginRisk.assessLoginRisk(req, credential.userId);
    await loginRisk.recordLoginRisk(
      req,
      credential.userId,
      risk,
      decideLoginRiskAction(risk, { mfaEnabled: true }),
      "allowed",
      { method: "PASSKEY", verification: "PASSKEY" },
    );
    const tenant = await resolveTenant(req, prisma, config);
    await ensureTenantCustomer(prisma, tenant, credential.user);
    const token = await createSession(prisma, credential.user, req, config);
    setSessionCookie(reply, token, config);
    await prisma.user.update({
      where: { id: credential.user.id },
      data: { lastLoginAt: new Date() },
    });
    return {
      user: {
        id: credential.user.id,
        email: credential.user.email,
        displayName: credential.user.displayName,
        mfaEnabled: credential.user.mfaEnabled,
      },
      security: { riskLevel: risk.level, method: "PASSKEY" },
    };
  });
}

export function describeDevice(userAgent: string | null): string {
  if (!userAgent) return "未知设备";
  if (/iPhone/i.test(userAgent)) return "iPhone";
  if (/iPad/i.test(userAgent)) return "iPad";
  if (/Android/i.test(userAgent)) return "Android 设备";
  if (/Windows/i.test(userAgent)) return "Windows 电脑";
  if (/Macintosh|Mac OS/i.test(userAgent)) return "Mac";
  if (/Linux/i.test(userAgent)) return "Linux 设备";
  return "浏览器设备";
}
