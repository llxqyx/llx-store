import { randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  createSession,
  ensureTenantCustomer,
  normalizeEmail,
  requireTenantPermission,
  requireUser,
  setSessionCookie,
  writeTenantAudit,
} from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { AppError, badRequest, notFound } from "../errors.js";
import { effectiveMembershipStatus, grantMembership } from "../membership-service.js";
import {
  buildOidcAuthorizationUrl,
  createPkcePair,
  sendTelegramMessage,
  stApiNotConfigured,
} from "../plugin-service.js";
import {
  assertValidRedirectUri,
  discoverOidc,
  exchangeAuthorizationCode,
  fetchUserinfoClaims,
  OIDC_SCOPE,
  resolveOidcIssuer,
  signOidcState,
  verifyIdToken,
  verifyOidcState,
} from "../oidc.js";
import { decryptSecret, encryptSecret } from "../secret.js";
import { resolveTenant } from "../tenant.js";
import { decideLoginRiskAction } from "../login-anomaly.js";
import { createLoginRiskService } from "../login-risk-service.js";

const planSchema = z.object({
  productId: z.string().min(1).max(128).optional(),
  code: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/),
  name: z.string().trim().min(1).max(120),
  durationDays: z.number().int().positive().max(36500),
  level: z.number().int().min(0).max(1000).default(1),
  entitlements: z.record(z.string(), z.unknown()).optional(),
  active: z.boolean().default(true),
});

const pluginSchema = z.object({
  code: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/),
  name: z.string().trim().min(1).max(120),
  type: z.enum(["TELEGRAM", "ST_API", "GOOGLE_OIDC", "QQ_LOGIN", "LLX_ID", "CUSTOM"]),
  enabled: z.boolean().default(false),
  config: z.record(z.string(), z.unknown()).optional(),
  secret: z.string().min(8).max(1000).optional(),
});

function configString(config: unknown, key: string): string | undefined {
  if (!config || typeof config !== "object") return undefined;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * 启用 OIDC 插件时保存前校验：issuer 必须满足严格策略（Google 固定、
 * LLX ID 白名单），clientId/redirectUri 必填且回调为 https。
 * 端点地址字段（authorizationEndpoint 等）已被忽略，不再接受租户填写。
 */
function assertOidcPluginConfig(
  type: string,
  enabled: boolean,
  pluginConfig: unknown,
  config: ApiConfig,
): void {
  if (!enabled || (type !== "GOOGLE_OIDC" && type !== "LLX_ID")) return;
  const record =
    pluginConfig && typeof pluginConfig === "object" && !Array.isArray(pluginConfig)
      ? (pluginConfig as Record<string, unknown>)
      : {};
  resolveOidcIssuer(type, record, config);
  const clientId = configString(record, "clientId");
  const redirectUri = configString(record, "redirectUri");
  if (!clientId || !redirectUri) {
    throw new AppError(
      501,
      "IDENTITY_PROVIDER_NOT_CONFIGURED",
      "OIDC 登录缺少 Client ID 或回调地址",
    );
  }
  assertValidRedirectUri(redirectUri, config);
}

export function registerMembershipPluginRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  // OAuth 与密码/Passkey 共用风险评估与审计格式。
  const loginRisk = createLoginRiskService(app, prisma, config);
  app.get("/v1/customer/memberships", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await ensureTenantCustomer(prisma, tenant, auth.user);
    const customer = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.tenantCustomer.findUnique({
        where: { tenantId_userId: { tenantId: tenant.id, userId: auth.user.id } },
      }),
    );
    if (!customer) return { items: [], entitlements: [] };
    const [memberships, entitlements] = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const membershipRows = await tx.membership.findMany({
        where: { tenantId: tenant.id, tenantCustomerId: customer.id },
        orderBy: { expiresAt: "desc" },
        include: { plan: true },
      });
      const entitlementRows = await tx.entitlement.findMany({
        where: {
          tenantId: tenant.id,
          tenantCustomerId: customer.id,
          status: "ACTIVE",
          expiresAt: { gt: new Date() },
        },
        orderBy: { expiresAt: "desc" },
      });
      return [membershipRows, entitlementRows] as const;
    });
    return {
      items: memberships.map((membership) => ({
        ...membership,
        effectiveStatus: effectiveMembershipStatus(membership),
      })),
      entitlements,
    };
  });

  app.get("/v1/customer/entitlements/:key", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    const params = z.object({ key: z.string().min(1).max(160) }).parse(req.params);
    await ensureTenantCustomer(prisma, tenant, auth.user);
    const customer = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.tenantCustomer.findUnique({
        where: { tenantId_userId: { tenantId: tenant.id, userId: auth.user.id } },
        select: { id: true },
      }),
    );
    const entitlement = customer
      ? await withTenantTransaction(prisma, tenant.id, (tx) =>
          tx.entitlement.findFirst({
            where: {
              tenantId: tenant.id,
              tenantCustomerId: customer.id,
              key: params.key,
              status: "ACTIVE",
              expiresAt: { gt: new Date() },
            },
            orderBy: { expiresAt: "desc" },
          }),
        )
      : null;
    return { key: params.key, allowed: Boolean(entitlement), entitlement };
  });

  app.get("/v1/admin/membership-plans", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.read");
    const plans = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.membershipPlan.findMany({
        where: { tenantId: tenant.id },
        orderBy: { level: "asc" },
        include: { product: { select: { id: true, sku: true, name: true } } },
      }),
    );
    return { items: plans };
  });

  app.post("/v1/admin/membership-plans", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const body = planSchema.parse(req.body);
    const plan = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      if (body.productId) {
        const product = await tx.product.findFirst({ where: { id: body.productId, tenantId: tenant.id } });
        if (!product) throw notFound("会员商品不存在");
      }
      return tx.membershipPlan.create({
        data: {
          tenantId: tenant.id,
          productId: body.productId,
          code: body.code,
          name: body.name,
          durationDays: body.durationDays,
          level: body.level,
          entitlements: body.entitlements as never,
          active: body.active,
        },
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "membership_plan.created", "MembershipPlan", plan.id);
    return reply.code(201).send(plan);
  });

  app.post("/v1/admin/memberships/grant", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const body = z
      .object({
        email: z.string().email(),
        planCode: z.string().min(1).max(80),
        durationDays: z.number().int().positive().max(36500).optional(),
        reason: z.string().trim().max(300).optional(),
      })
      .parse(req.body);
    const email = normalizeEmail(body.email);
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) throw notFound("目标用户不存在，请先让用户注册全局账号");
    await ensureTenantCustomer(prisma, tenant, user);
    const membership = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const customer = await tx.tenantCustomer.findUnique({
        where: { tenantId_userId: { tenantId: tenant.id, userId: user.id } },
      });
      const plan = await tx.membershipPlan.findUnique({
        where: { tenantId_code: { tenantId: tenant.id, code: body.planCode } },
      });
      if (!customer || !plan) throw notFound("客户档案或会员计划不存在");
      return grantMembership(tx, {
        tenantId: tenant.id,
        tenantCustomerId: customer.id,
        userId: user.id,
        plan,
        source: "ADMIN_GIFT",
        durationDays: body.durationDays,
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "membership.granted", "Membership", membership?.id, {
      email,
      planCode: body.planCode,
      reason: body.reason,
    });
    return reply.code(201).send(membership);
  });

  app.get("/v1/admin/plugins", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const plugins = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.plugin.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "asc" } }),
    );
    return {
      items: plugins.map(({ encryptedSecret, ...plugin }) => ({
        ...plugin,
        hasSecret: Boolean(encryptedSecret),
      })),
    };
  });

  app.post("/v1/admin/plugins", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const body = pluginSchema.parse(req.body);
    assertOidcPluginConfig(body.type, body.enabled, body.config, config);
    const plugin = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.plugin.upsert({
        where: { tenantId_code: { tenantId: tenant.id, code: body.code } },
        update: {
          name: body.name,
          type: body.type,
          enabled: body.enabled,
          config: body.config as never,
          encryptedSecret: body.secret ? encryptSecret(body.secret, config.dataEncryptionKeyring, "plugin-secret") : undefined,
        },
        create: {
          tenantId: tenant.id,
          code: body.code,
          name: body.name,
          type: body.type,
          enabled: body.enabled,
          config: body.config as never,
          encryptedSecret: body.secret ? encryptSecret(body.secret, config.dataEncryptionKeyring, "plugin-secret") : null,
        },
      }),
    );
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "plugin.saved", "Plugin", plugin.id, {
      code: plugin.code,
      type: plugin.type,
      enabled: plugin.enabled,
    });
    const { encryptedSecret, ...safePlugin } = plugin;
    return reply.code(201).send({ ...safePlugin, hasSecret: Boolean(encryptedSecret) });
  });

  app.patch("/v1/admin/plugins/:pluginId", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ pluginId: z.string().min(1).max(128) }).parse(req.params);
    const body = pluginSchema.partial().parse(req.body);
    const plugin = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.plugin.findFirst({ where: { id: params.pluginId, tenantId: tenant.id } });
      if (!existing) throw notFound("插件不存在");
      assertOidcPluginConfig(
        body.type ?? existing.type,
        body.enabled ?? existing.enabled,
        body.config ?? existing.config,
        config,
      );
      return tx.plugin.update({
        where: { id: existing.id },
        data: {
          code: body.code,
          name: body.name,
          type: body.type,
          enabled: body.enabled,
          config: body.config as never,
          encryptedSecret: body.secret ? encryptSecret(body.secret, config.dataEncryptionKeyring, "plugin-secret") : undefined,
        },
      });
    });
    const { encryptedSecret, ...safePlugin } = plugin;
    return { ...safePlugin, hasSecret: Boolean(encryptedSecret) };
  });

  app.get("/v1/admin/plugin-logs", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const logs = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.pluginLog.findMany({
        where: { tenantId: tenant.id },
        orderBy: { createdAt: "desc" },
        take: 100,
        include: { plugin: { select: { code: true, name: true, type: true } } },
      }),
    );
    return { items: logs };
  });

  app.post("/v1/admin/plugins/:code/test-notification", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ code: z.string().min(1).max(80) }).parse(req.params);
    const body = z
      .object({
        recipient: z.string().trim().min(1).max(200),
        message: z.string().trim().min(1).max(2000).default("LLX Store 测试通知"),
      })
      .parse(req.body ?? {});
    const plugin = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.plugin.findUnique({ where: { tenantId_code: { tenantId: tenant.id, code: params.code } } }),
    );
    if (!plugin) throw notFound("插件不存在");
    if (!plugin.enabled) throw badRequest("插件未启用");
    if (plugin.type === "ST_API") return stApiNotConfigured();

    const notification = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.notification.create({
        data: {
          tenantId: tenant.id,
          pluginId: plugin.id,
          channel: plugin.type,
          recipient: body.recipient,
          subject: "LLX Store 测试通知",
          body: body.message,
          status: "PENDING",
        },
      }),
    );

    try {
      let detail: Record<string, unknown> = { mode: "mock" };
      if (plugin.type === "TELEGRAM") {
        const mode = configString(plugin.config, "mode") ?? "live";
        if (mode === "mock") {
          if (config.nodeEnv === "production") throw badRequest("生产环境不能使用 Telegram Mock 模式");
          detail = { mode: "mock", chatId: body.recipient };
        } else {
          if (!plugin.encryptedSecret) throw badRequest("Telegram Bot Token 未配置");
          const result = await sendTelegramMessage({
            botToken: decryptSecret(plugin.encryptedSecret, config.dataEncryptionKeyring, "plugin-secret"),
            chatId: body.recipient,
            text: body.message,
          });
          detail = { mode: "live", messageId: result.messageId };
        }
      } else {
        throw new AppError(501, "PLUGIN_NOT_IMPLEMENTED", "该插件类型尚未实现通知发送");
      }

      await withTenantTransaction(prisma, tenant.id, async (tx) => {
        await tx.notification.update({
          where: { id: notification.id },
          data: { status: "SENT", sentAt: new Date() },
        });
        await tx.pluginLog.create({
          data: {
            tenantId: tenant.id,
            pluginId: plugin.id,
            level: "info",
            event: "notification.sent",
            message: "测试通知发送成功",
            detail: detail as never,
          },
        });
      });
      return { ok: true, notificationId: notification.id, status: "SENT", detail };
    } catch (error) {
      const message = error instanceof Error ? error.message : "通知发送失败";
      await withTenantTransaction(prisma, tenant.id, async (tx) => {
        await tx.notification.update({
          where: { id: notification.id },
          data: { status: "FAILED", error: message },
        });
        await tx.pluginLog.create({
          data: {
            tenantId: tenant.id,
            pluginId: plugin.id,
            level: "error",
            event: "notification.failed",
            message,
          },
        });
      });
      throw error;
    }
  });

  app.get("/v1/auth/providers", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const plugins = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.plugin.findMany({
        where: {
          tenantId: tenant.id,
          type: { in: ["GOOGLE_OIDC", "QQ_LOGIN", "LLX_ID", "TELEGRAM"] },
        },
        orderBy: { createdAt: "asc" },
        select: { code: true, name: true, type: true, enabled: true, config: true },
      }),
    );
    return {
      items: plugins.map((plugin) => ({
        code: plugin.code,
        name: plugin.name,
        type: plugin.type,
        enabled: plugin.enabled,
        configured: (() => {
          if (plugin.type !== "GOOGLE_OIDC" && plugin.type !== "LLX_ID") return false;
          try {
            const record =
              plugin.config && typeof plugin.config === "object" && !Array.isArray(plugin.config)
                ? (plugin.config as Record<string, unknown>)
                : {};
            resolveOidcIssuer(plugin.type, record, config);
            const redirectUri = configString(plugin.config, "redirectUri");
            if (!configString(plugin.config, "clientId") || !redirectUri) return false;
            assertValidRedirectUri(redirectUri, config);
            return true;
          } catch {
            return false;
          }
        })(),
      })),
    };
  });

  app.get("/v1/auth/providers/:code/start", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const params = z.object({ code: z.string().min(1).max(80) }).parse(req.params);
    const plugin = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.plugin.findUnique({ where: { tenantId_code: { tenantId: tenant.id, code: params.code } } }),
    );
    if (!plugin || !plugin.enabled) {
      throw new AppError(501, "IDENTITY_PROVIDER_NOT_CONFIGURED", "该登录方式尚未启用或配置");
    }
    if (plugin.type === "QQ_LOGIN" || plugin.type === "TELEGRAM") {
      throw new AppError(
        501,
        "IDENTITY_PROVIDER_NOT_CONFIGURED",
        "QQ/Telegram 登录需要官方应用配置、回调域名和协议资料后才能启用",
      );
    }
    if (plugin.type !== "GOOGLE_OIDC" && plugin.type !== "LLX_ID") {
      throw badRequest("该插件不是 OIDC 登录方式");
    }
    const clientId = configString(plugin.config, "clientId");
    const redirectUri = configString(plugin.config, "redirectUri");
    if (!clientId || !redirectUri || !plugin.encryptedSecret) {
      throw new AppError(501, "IDENTITY_PROVIDER_NOT_CONFIGURED", "OIDC 登录缺少 Client ID、回调地址或 Client Secret");
    }
    assertValidRedirectUri(redirectUri, config);
    // issuer 严格解析（Google 固定 / LLX ID 白名单），端点只取自
    // 发现文档，租户填写的 authorizationEndpoint 等字段一律忽略。
    const record =
      plugin.config && typeof plugin.config === "object" && !Array.isArray(plugin.config)
        ? (plugin.config as Record<string, unknown>)
        : {};
    const issuer = resolveOidcIssuer(plugin.type, record, config);
    const discovery = await discoverOidc(issuer, config);
    const state = randomBytes(24).toString("base64url");
    const nonce = randomBytes(24).toString("base64url");
    const pkce = createPkcePair();
    const stateCookie = signOidcState(
      {
        state,
        nonce,
        verifier: pkce.verifier,
        code: plugin.code,
        tenantId: tenant.id,
        exp: Math.floor(Date.now() / 1000) + 600,
      },
      config.authHashKey,
    );
    reply.header(
      "set-cookie",
      `llx_oidc_state=${encodeURIComponent(stateCookie)}; Path=/v1/auth/providers; HttpOnly; SameSite=Lax; Max-Age=600${config.nodeEnv === "production" ? "; Secure" : ""}`,
    );
    return {
      authorizationUrl: buildOidcAuthorizationUrl({
        authorizationEndpoint: discovery.authorizationEndpoint,
        clientId,
        redirectUri,
        scope: OIDC_SCOPE,
        state,
        nonce,
        codeChallenge: pkce.challenge,
      }),
    };
  });

  app.get("/v1/auth/providers/:code/callback", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const params = z.object({ code: z.string().min(1).max(80) }).parse(req.params);
    const query = z.object({ code: z.string().min(1), state: z.string().min(1) }).parse(req.query);
    const cookieHeader = req.headers.cookie ?? "";
    const stateCookie = cookieHeader
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("llx_oidc_state="))
      ?.slice("llx_oidc_state=".length);
    // state Cookie 为 HMAC 签名值（绑定租户/插件/nonce/PKCE，10 分钟
    // 过期）；伪造、过期或跨租户重放一律拒绝。无论成败都清除 Cookie。
    reply.header(
      "set-cookie",
      `llx_oidc_state=; Path=/v1/auth/providers; HttpOnly; SameSite=Lax; Max-Age=0${config.nodeEnv === "production" ? "; Secure" : ""}`,
    );
    const saved = verifyOidcState(
      stateCookie ? decodeURIComponent(stateCookie) : undefined,
      config.authHashKey,
    );
    if (!saved) {
      await loginRisk.recordLoginFailure(req, { reason: "oauth_state_missing", method: "OAUTH" });
      throw badRequest("OIDC 登录状态已过期，请重新登录");
    }
    if (saved.state !== query.state || saved.code !== params.code || saved.tenantId !== tenant.id) {
      await loginRisk.recordLoginFailure(req, { reason: "oauth_state_mismatch", method: "OAUTH" });
      throw badRequest("OIDC 登录状态校验失败");
    }
    const plugin = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.plugin.findUnique({ where: { tenantId_code: { tenantId: tenant.id, code: params.code } } }),
    );
    if (!plugin?.enabled || !plugin.encryptedSecret) {
      throw new AppError(501, "IDENTITY_PROVIDER_NOT_CONFIGURED", "OIDC 登录尚未完整配置");
    }
    if (plugin.type !== "GOOGLE_OIDC" && plugin.type !== "LLX_ID") {
      throw badRequest("该插件不是 OIDC 登录方式");
    }
    const clientId = configString(plugin.config, "clientId");
    const redirectUri = configString(plugin.config, "redirectUri");
    if (!clientId || !redirectUri) {
      throw new AppError(501, "IDENTITY_PROVIDER_NOT_CONFIGURED", "OIDC 登录缺少 Client ID 或回调地址");
    }
    assertValidRedirectUri(redirectUri, config);
    const record =
      plugin.config && typeof plugin.config === "object" && !Array.isArray(plugin.config)
        ? (plugin.config as Record<string, unknown>)
        : {};
    const issuer = resolveOidcIssuer(plugin.type, record, config);
    const discovery = await discoverOidc(issuer, config);

    let tokenData: Record<string, unknown>;
    try {
      tokenData = await exchangeAuthorizationCode({
        discovery,
        code: query.code,
        redirectUri,
        clientId,
        clientSecret: decryptSecret(plugin.encryptedSecret, config.dataEncryptionKeyring, "plugin-secret"),
        codeVerifier: saved.verifier,
        config,
      });
    } catch (error) {
      await loginRisk.recordLoginFailure(req, {
        reason: "oauth_token_failed",
        method: "OAUTH",
        provider: plugin.type,
      });
      throw error;
    }
    // id_token 必须验签并校验 iss/aud/exp/nonce/sub；仅信 userinfo
    // 邮箱声明的旧流程已移除（自建 IdP 可伪造 email_verified）。
    let profile;
    try {
      profile = await verifyIdToken({
        idToken: tokenData.id_token as string,
        discovery,
        clientId,
        nonce: saved.nonce,
        config,
      });
      if (!profile.email && typeof tokenData.access_token === "string") {
        const userinfo = await fetchUserinfoClaims({
          discovery,
          accessToken: tokenData.access_token,
          expectedSub: profile.sub,
          config,
        });
        profile = {
          sub: profile.sub,
          email: userinfo.email,
          emailVerified: userinfo.emailVerified,
          name: profile.name ?? userinfo.name,
        };
      }
    } catch (error) {
      await loginRisk.recordLoginFailure(req, {
        reason: "oauth_id_token_invalid",
        method: "OAUTH",
        provider: plugin.type,
      });
      throw error;
    }
    if (!profile.email) {
      await loginRisk.recordLoginFailure(req, {
        reason: "oauth_userinfo_failed",
        method: "OAUTH",
        provider: plugin.type,
      });
      throw new AppError(502, "OIDC_USERINFO_FAILED", "OIDC 提供方未返回邮箱声明");
    }

    const provider = plugin.type === "GOOGLE_OIDC" ? "GOOGLE" : "LLX_ID";
    const email = normalizeEmail(profile.email);
    let identity = await prisma.userIdentity.findUnique({
      where: { provider_providerSubject: { provider, providerSubject: profile.sub } },
      include: { user: true },
    });
    if (!identity) {
      // 首次绑定/建号必须以提供方已验证邮箱为准：未验证邮箱不得绑定
      // 既有账户（否则可冒用他人邮箱接管），也不得绕过邮箱验证建会话。
      // 已绑定的 subject 不受邮箱声明变化影响，走下方状态校验。
      if (profile.emailVerified !== true) {
        await loginRisk.recordLoginFailure(req, {
          email,
          reason: "oauth_email_not_verified",
          method: "OAUTH",
          provider,
        });
        throw new AppError(
          403,
          "OAUTH_EMAIL_NOT_VERIFIED",
          "第三方账号邮箱尚未验证，不能用于登录或绑定，请先在该服务完成邮箱验证",
        );
      }
      const existingUser = await prisma.user.findUnique({ where: { email } });
      const user =
        existingUser ??
        (await prisma.user.create({
          data: {
            email,
            displayName: profile.name,
            emailVerifiedAt: new Date(),
          },
        }));
      identity = await prisma.userIdentity.create({
        data: { userId: user.id, provider, providerSubject: profile.sub, email },
        include: { user: true },
      });
    }
    if (identity.user.status !== "ACTIVE" || !identity.user.emailVerifiedAt) {
      await loginRisk.recordLoginFailure(req, {
        email: identity.user.email,
        userId: identity.userId,
        reason: "oauth_account_not_active",
        method: "OAUTH",
        provider,
      });
      throw new AppError(403, "OAUTH_ACCOUNT_NOT_ACTIVE", "该账户当前不能登录");
    }
    // 统一风险审计：OAuth 为强因子入口，中/高风险不额外挑战，
    // 但与密码登录同格式记录等级/原因/处置。
    const risk = await loginRisk.assessLoginRisk(req, identity.userId);
    await loginRisk.recordLoginRisk(
      req,
      identity.userId,
      risk,
      decideLoginRiskAction(risk, { mfaEnabled: true }),
      "allowed",
      { method: "OAUTH", provider, verification: "OAUTH" },
    );
    await ensureTenantCustomer(prisma, tenant, identity.user);
    const token = await createSession(prisma, identity.user, req, config);
    setSessionCookie(reply, token, config);
    return {
      ok: true,
      user: { id: identity.user.id, email: identity.user.email },
      security: { riskLevel: risk.level, method: "OAUTH", provider },
    };
  });
}
