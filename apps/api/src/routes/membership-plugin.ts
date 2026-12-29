import { randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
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
import { ADMIN_NOTIFY_CHANNELS, ADMIN_NOTIFY_EVENTS, assertAdminWebhookUrl, sendAdminWebhook } from "../admin-notify.js";
import { catalogCodesForPluginCode, ensureInstalledPluginConfigs, mergePluginConfig, missingPluginConfig, resolvePluginPackageTarget } from "../plugin-catalog.js";
import { createLoginRiskService } from "../login-risk-service.js";
import { clearUnifiedMailCache } from "../mail-service.js";
import { sendEmail } from "../email-service.js";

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

  function assertUnifiedMailAllowed(auth: { platformAdmin: unknown }, code: string | undefined, cfg: Record<string, unknown> | undefined) {
    const unified = cfg?.unifiedSender === true || cfg?.unifiedSender === "true";
    if (unified && code !== "smtp") throw badRequest("只有 SMTP 邮件插件可以设为全站统一发信邮箱");
    if (unified && !auth.platformAdmin) throw new AppError(403, "FORBIDDEN", "全站统一发信邮箱只能由总部管理员设置");
  }

  app.get("/v1/admin/plugins", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const plugins = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      // 内置 Telegram Bot 通知已删除：管理员通知改企业微信/飞书/钉钉/
      // 邮箱，Telegram 改为商城插件同步商品。旧插件记录直接清理。
      const legacyTelegram = await tx.plugin.findFirst({ where: { tenantId: tenant.id, code: "telegram" }, select: { id: true } });
      if (legacyTelegram) {
        await tx.pluginLog.deleteMany({ where: { tenantId: tenant.id, pluginId: legacyTelegram.id } });
        await tx.notification.updateMany({ where: { tenantId: tenant.id, pluginId: legacyTelegram.id }, data: { pluginId: null } });
        await tx.plugin.delete({ where: { id: legacyTelegram.id } });
      }
      const defaults = [
        { code: "smtp", name: "SMTP 邮件", type: "CUSTOM" as const, config: {} },
        { code: "google", name: "Google 登录", type: "GOOGLE_OIDC" as const, config: {} },
        ...Object.entries(ADMIN_NOTIFY_CHANNELS).map(([code, meta]) => ({
          code, name: meta.name, type: "CUSTOM" as const,
          config: { events: ADMIN_NOTIFY_EVENTS.join(","), recipients: "" },
        })),
        { code: "telegram-shop", name: "Telegram 商城", type: "TELEGRAM" as const, config: { chatId: "", shopUrl: "", syncLimit: "20" } },
      ];
      for (const item of defaults) {
        await tx.plugin.upsert({
          where: { tenantId_code: { tenantId: tenant.id, code: item.code } },
          update: {},
          create: { tenantId: tenant.id, ...item, enabled: false, config: item.config as never },
        });
      }
      // 市场已安装插件必须都有可填写保存的配置记录：目录代码与配置
      // 代码不一致（mail-smtp→smtp、login-google→google 等）或此前
      // 未建记录的，在此按映射补齐，否则「在本页配置」找不到表单。
      const installations = await tx.pluginInstallation.findMany({
        where: { tenantId: tenant.id },
        select: { pluginCode: true },
      });
      await ensureInstalledPluginConfigs(tx, tenant.id, installations);
      return tx.plugin.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "asc" } });
    });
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
    assertUnifiedMailAllowed(auth, body.code, body.config);
    if (body.secret && body.code in ADMIN_NOTIFY_CHANNELS && body.code !== "notify-admin-email") assertAdminWebhookUrl(body.code, body.secret);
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
    clearUnifiedMailCache();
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
      assertUnifiedMailAllowed(auth, existing.code, body.config);
      if (body.secret && existing.code in ADMIN_NOTIFY_CHANNELS && existing.code !== "notify-admin-email") assertAdminWebhookUrl(existing.code, body.secret);
      assertOidcPluginConfig(
        body.type ?? existing.type,
        body.enabled ?? existing.enabled,
        body.config ?? existing.config,
        config,
      );
      const updated = await tx.plugin.update({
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
      // 配置表单保存的启用/停用同步到插件市场安装状态，两处显示一致。
      if (body.enabled !== undefined) {
        await tx.pluginInstallation.updateMany({
          where: { tenantId: tenant.id, pluginCode: { in: catalogCodesForPluginCode(updated.code) } },
          data: { active: body.enabled },
        });
      }
      return updated;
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
        recipient: z.string().trim().max(200).default("admin"),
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
      let detail: Record<string, unknown> = { mode: "live" };
      if (plugin.code in ADMIN_NOTIFY_CHANNELS && plugin.code !== "notify-admin-email") {
        if (!plugin.encryptedSecret) throw badRequest("Webhook 地址未配置");
        await sendAdminWebhook({
          code: plugin.code,
          webhookUrl: decryptSecret(plugin.encryptedSecret, config.dataEncryptionKeyring, "plugin-secret"),
          title: "LLX Store 管理员通知测试",
          body: body.message,
        });
        detail = { mode: "live", channel: plugin.code };
      } else if (plugin.type === "TELEGRAM") {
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


  // 插件包下载：市场插件与自写插件都可下载 manifest 包，含配置模板
  // 与说明；不包含任何密钥。用户可改后重新上传安装。
  app.get("/v1/admin/plugins/:code/download", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ code: z.string().min(1).max(80) }).parse(req.params);
    const plugin = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.plugin.findUnique({ where: { tenantId_code: { tenantId: tenant.id, code: params.code } } }),
    );
    const cfg = (plugin?.config ?? {}) as Record<string, unknown>;
    const manifest = {
      code: params.code,
      name: plugin?.name ?? params.code,
      version: typeof cfg.version === "string" ? cfg.version : "1.0.0",
      type: plugin?.type ?? "CUSTOM",
      description: typeof cfg.description === "string" ? cfg.description : "",
      permissions: typeof cfg.permissions === "string" ? cfg.permissions.split(",").map((x) => x.trim()).filter(Boolean) : [],
      events: typeof cfg.events === "string" ? cfg.events.split(",").map((x) => x.trim()).filter(Boolean) : [],
      webhookUrl: typeof cfg.webhookUrl === "string" ? cfg.webhookUrl : "",
      configTemplate: Object.fromEntries(Object.keys(cfg).map((key) => [key, ""])),
    };
    const pack = {
      manifest,
      readme: `# ${manifest.name}\n\n插件代码：${manifest.code}，版本：${manifest.version}。\n在后台「插件市场 → 安装自写插件」粘贴或上传本文件即可安装；密钥在插件配置里单独填写，不写进插件包。`,
    };
    return reply
      .header("content-type", "application/json; charset=utf-8")
      .header("content-disposition", `attachment; filename="${params.code}.llx-plugin.json"`)
      .send(JSON.stringify(pack, null, 2));
  });

  // 自写插件安装：声明式 manifest（名称/版本/权限/事件/Webhook），
  // 服务端校验后保存为本店插件，可启用停用、下载、删除；不执行
  // 任意代码，避免插件代码直接运行在服务器上。
  app.post("/v1/admin/plugins/custom", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const body = z.object({
      manifest: z.object({
        code: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/),
        name: z.string().trim().min(1).max(120),
        version: z.string().trim().min(1).max(32).default("1.0.0"),
        description: z.string().trim().max(1000).default(""),
        permissions: z.array(z.string().trim().max(80)).max(30).default([]),
        events: z.array(z.string().trim().max(80)).max(30).default([]),
        webhookUrl: z.string().trim().url().max(500).optional().or(z.literal("")),
        type: z.enum(["TELEGRAM", "ST_API", "GOOGLE_OIDC", "QQ_LOGIN", "LLX_ID", "CUSTOM"]).optional(),
        configTemplate: z.record(z.string().max(80), z.unknown()).optional(),
        config: z.record(z.string().max(80), z.unknown()).optional(),
      }),
      secret: z.string().trim().max(2000).optional(),
    }).parse(req.body);
    if (body.manifest.webhookUrl && !body.manifest.webhookUrl.startsWith("https://")) {
      throw badRequest("插件 Webhook 必须是 https 地址");
    }
    // 下载的系统/市场插件包：映射到对应插件安装，合并包里填好的
    // 配置值（空值不覆盖），已有密钥保留，建市场安装记录。
    const pkg = resolvePluginPackageTarget(body.manifest.code);
    const incomingConfig = { ...(body.manifest.configTemplate ?? {}), ...(body.manifest.config ?? {}) } as Record<string, unknown>;
    const plugin = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      if (pkg) {
        const existing = await tx.plugin.findUnique({ where: { tenantId_code: { tenantId: tenant.id, code: pkg.target.code } } });
        const merged = mergePluginConfig(
          { ...pkg.target.config, ...((existing?.config ?? {}) as Record<string, unknown>) },
          incomingConfig,
        );
        const saved = await tx.plugin.upsert({
          where: { tenantId_code: { tenantId: tenant.id, code: pkg.target.code } },
          update: {
            config: merged as never,
            encryptedSecret: body.secret ? encryptSecret(body.secret, config.dataEncryptionKeyring, "plugin-secret") : undefined,
          },
          create: {
            tenantId: tenant.id, code: pkg.target.code, name: pkg.target.name, type: pkg.target.type, enabled: false,
            config: merged as never,
            encryptedSecret: body.secret ? encryptSecret(body.secret, config.dataEncryptionKeyring, "plugin-secret") : null,
          },
        });
        for (const catalogCode of pkg.catalogCodes) {
          await tx.pluginInstallation.upsert({
            where: { tenantId_pluginCode: { tenantId: tenant.id, pluginCode: catalogCode } },
            create: { tenantId: tenant.id, pluginCode: catalogCode, active: saved.enabled, permissions: body.manifest.permissions.join(",") },
            update: { active: saved.enabled },
          });
        }
        return saved;
      }
      const existing = await tx.plugin.findUnique({ where: { tenantId_code: { tenantId: tenant.id, code: body.manifest.code } } });
      const { configTemplate: _ct, config: _cfg, type: _type, ...manifestFields } = body.manifest;
      const merged = mergePluginConfig(
        (existing?.config ?? {}) as Record<string, unknown>,
        { ...manifestFields, permissions: body.manifest.permissions.join(","), events: body.manifest.events.join(","), custom: "true", ...incomingConfig },
      );
      return tx.plugin.upsert({
        where: { tenantId_code: { tenantId: tenant.id, code: body.manifest.code } },
        update: {
          name: body.manifest.name, type: "CUSTOM",
          config: merged as never,
          encryptedSecret: body.secret ? encryptSecret(body.secret, config.dataEncryptionKeyring, "plugin-secret") : undefined,
        },
        create: {
          tenantId: tenant.id, code: body.manifest.code, name: body.manifest.name, type: "CUSTOM", enabled: false,
          config: merged as never,
          encryptedSecret: body.secret ? encryptSecret(body.secret, config.dataEncryptionKeyring, "plugin-secret") : null,
        },
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "plugin.custom_installed", "Plugin", plugin.id, { code: plugin.code });
    const { encryptedSecret, ...safe } = plugin;
    return reply.code(201).send({ ...safe, hasSecret: Boolean(encryptedSecret) });
  });

  app.delete("/v1/admin/plugins/:pluginId", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ pluginId: z.string().min(1).max(128) }).parse(req.params);
    const plugin = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.plugin.findFirst({ where: { id: params.pluginId, tenantId: tenant.id } });
      if (!existing) throw notFound("插件不存在");
      const cfg = (existing.config ?? {}) as Record<string, unknown>;
      if (cfg.custom !== "true") throw badRequest("系统插件不能删除，可停用");
      await tx.plugin.delete({ where: { id: existing.id } });
      return existing;
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "plugin.custom_deleted", "Plugin", plugin.id, { code: plugin.code });
    return { ok: true };
  });

  // 统一测试配置：校验必填项与密钥；Telegram 额外验证 Bot Token，
  // 通知类走发送测试。配置不完整明确返回缺失项，不假装通过。
  app.post("/v1/admin/plugins/:code/test-config", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ code: z.string().min(1).max(80) }).parse(req.params);
    const plugin = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.plugin.findUnique({ where: { tenantId_code: { tenantId: tenant.id, code: params.code } } }),
    );
    if (!plugin) throw notFound("插件不存在，请先安装");
    const cfg = (plugin.config ?? {}) as Record<string, unknown>;
    const missing = missingPluginConfig(plugin.code, cfg, Boolean(plugin.encryptedSecret));
    if (missing.length) throw badRequest(`配置不完整，缺少：${missing.join("、")}`);
    let detail = "必填项与密钥已配置";
    if (plugin.code === "telegram-shop" && plugin.encryptedSecret) {
      const token = decryptSecret(plugin.encryptedSecret, config.dataEncryptionKeyring, "plugin-secret");
      const response = await fetch(`https://api.telegram.org/bot${token}/getMe`);
      const data = (await response.json().catch(() => null)) as { ok?: boolean; result?: { username?: string } } | null;
      if (!response.ok || !data?.ok) throw badRequest("Telegram Bot Token 无效，请检查后重新保存");
      detail = `Bot @${data.result?.username ?? ""} 验证通过，Chat ID 已配置`;
    }
    await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.pluginLog.create({ data: { tenantId: tenant.id, pluginId: plugin.id, level: "info", event: "plugin.test_config", message: detail } }),
    );
    return { ok: true, code: plugin.code, enabled: plugin.enabled, message: detail };
  });

  // SMTP 测试发送：用已保存的发信配置真实发一封测试邮件，验证
  // 126/163/QQ/Gmail/Outlook/Yahoo/企业邮箱/自有域名等任意 SMTP 可用。
  app.post("/v1/admin/plugins/smtp/test-email", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const body = z.object({ to: z.string().trim().email() }).strict().parse(req.body);
    const plugin = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.plugin.findUnique({ where: { tenantId_code: { tenantId: tenant.id, code: "smtp" } } }),
    );
    if (!plugin) throw notFound("SMTP 插件不存在，请先安装");
    const cfg = (plugin.config ?? {}) as Record<string, unknown>;
    const host = String(cfg.host ?? "").trim();
    const fromEmail = String(cfg.fromEmail ?? cfg.username ?? "").trim();
    if (!host || !fromEmail) throw badRequest("请先保存 SMTP 服务器和发件邮箱，再测试发送");
    try {
      await sendEmail(
        {
          ...config,
          smtpHost: host,
          smtpPort: Number(cfg.port ?? 465) || 465,
          smtpSecure: String(cfg.secure ?? "true") === "true",
          smtpUser: String(cfg.username ?? "").trim() || undefined,
          smtpPassword: plugin.encryptedSecret
            ? decryptSecret(plugin.encryptedSecret, config.dataEncryptionKeyring, "plugin-secret")
            : undefined,
          emailFrom: fromEmail,
        },
        {
          to: body.to,
          subject: "LLX Store 发信测试",
          text: `这是一封发信测试邮件。发件邮箱：${fromEmail}。收到说明该邮箱配置可用，保存并勾选统一发信后全站邮件都经此邮箱发送。`,
          fromName: String(cfg.fromName ?? "").trim() || undefined,
        },
      );
    } catch (error) {
      throw badRequest(`测试发送失败：${error instanceof Error ? error.message : "SMTP 连接或认证失败"}。请检查主机、端口、SSL 和授权码（126/163/QQ 需用授权码不是登录密码）`);
    }
    await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.pluginLog.create({ data: { tenantId: tenant.id, pluginId: plugin.id, level: "info", event: "plugin.test_email", message: `测试邮件已发送到 ${body.to}` } }),
    );
    return { ok: true, message: `测试邮件已发送到 ${body.to}，请查收` };
  });

  // Telegram 商城插件：把本店在售商品同步发送到 Telegram 频道/群。
  app.post("/v1/admin/plugins/telegram-shop/sync-products", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const body = z.object({ limit: z.number().int().min(1).max(50).default(20) }).parse(req.body ?? {});
    const data = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const plugin = await tx.plugin.findUnique({ where: { tenantId_code: { tenantId: tenant.id, code: "telegram-shop" } } });
      const brand = await tx.tenantBrand.findUnique({ where: { tenantId: tenant.id } });
      const products = await tx.product.findMany({
        where: { tenantId: tenant.id, status: "ACTIVE", merchantId: null },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }],
        take: body.limit,
        select: { name: true, slug: true, priceMinor: true, currency: true, stock: true },
      });
      return { plugin, brand, products };
    });
    if (!data.plugin?.enabled) throw badRequest("Telegram 商城插件未启用");
    if (!data.plugin.encryptedSecret) throw badRequest("Telegram Bot Token 未配置");
    const cfg = (data.plugin.config ?? {}) as Record<string, unknown>;
    const chatId = typeof cfg.chatId === "string" ? cfg.chatId.trim() : "";
    if (!chatId) throw badRequest("Telegram 频道/群 Chat ID 未配置");
    const shopUrl = typeof cfg.shopUrl === "string" && cfg.shopUrl.trim() ? cfg.shopUrl.trim().replace(/\/$/, "") : config.publicStorefrontUrl;
    const lines = data.products.map((item, index) =>
      `${index + 1}. ${item.name} — ${item.currency} ${(item.priceMinor / 100).toFixed(2)}${item.stock >= 999999999 ? "" : `（库存 ${item.stock}）`}\n${shopUrl}/products/${item.slug}`);
    const text = [`${data.brand?.brandName ?? tenant.name} 商品同步`, "", ...(lines.length ? lines : ["暂无在售商品"]), "", `商城：${shopUrl}`].join("\n").slice(0, 4000);
    const result = await sendTelegramMessage({
      botToken: decryptSecret(data.plugin.encryptedSecret, config.dataEncryptionKeyring, "plugin-secret"),
      chatId,
      text,
    });
    await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.pluginLog.create({
        data: { tenantId: tenant.id, pluginId: data.plugin!.id, level: "info", event: "telegram-shop.synced", message: `已同步 ${data.products.length} 个商品到 Telegram`, detail: { messageId: result.messageId, count: data.products.length } as never },
      }),
    );
    return { ok: true, count: data.products.length, messageId: result.messageId };
  });

  app.get("/v1/auth/providers", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const plugins = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.plugin.findMany({
        where: {
          tenantId: tenant.id,
          type: { in: ["GOOGLE_OIDC", "QQ_LOGIN", "LLX_ID"] },
        },
        orderBy: { createdAt: "asc" },
        select: { code: true, name: true, type: true, enabled: true, config: true, encryptedSecret: true },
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
          // Client Secret 未保存时 start/callback 必然失败，前台不应
          // 显示登录按钮（只判断存在性，不回显密文）。
          if (!plugin.encryptedSecret) return false;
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
    // 登录入口：customer 客户中心 / admin 总部与分站后台 /
    // merchant 商家后台。intent 写入签名 state，回调按入口做
    // 角色映射校验并回跳对应后台，无映射明确拒绝不提权。
    const intent = z
      .object({ intent: z.enum(["customer", "admin", "merchant"]).default("customer") })
      .parse(req.query ?? {}).intent;
    const plugin = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.plugin.findUnique({ where: { tenantId_code: { tenantId: tenant.id, code: params.code } } }),
    );
    if (!plugin || !plugin.enabled) {
      throw new AppError(501, "IDENTITY_PROVIDER_NOT_CONFIGURED", "该登录方式尚未启用或配置");
    }
    if (plugin.type === "QQ_LOGIN") {
      throw new AppError(
        501,
        "IDENTITY_PROVIDER_NOT_CONFIGURED",
        "QQ 登录需要官方应用配置、回调域名和协议资料后才能启用",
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
        intent,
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

  // OIDC 回调：浏览器整页跳转回来（Accept 含 text/html）时按入口
  // 回跳（客户 /account、后台 /admin、商家 /merchant-admin），失败
  // 回对应登录页带中文提示；API 调用保持 JSON 响应。
  app.get("/v1/auth/providers/:code/callback", async (req, reply) => {
    const wantsHtml = (req.headers.accept ?? "").includes("text/html");
    try {
      return await handleOidcCallback(req, reply, wantsHtml);
    } catch (error) {
      if (!wantsHtml) throw error;
      const message =
        error instanceof AppError ? error.message : "第三方登录失败，请重试或使用邮箱登录";
      const intent = oidcIntentFromCookie(req, config);
      const target =
        intent === "admin"
          ? `/admin?error=${encodeURIComponent(message)}`
          : intent === "merchant"
            ? `/merchant-admin?error=${encodeURIComponent(message)}`
            : `/login?error=${encodeURIComponent(message)}`;
      return reply.redirect(target, 302);
    }
  });

  function oidcIntentFromCookie(req: FastifyRequest, cfg: ApiConfig): string {
    const raw = (req.headers.cookie ?? "")
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("llx_oidc_state="))
      ?.slice("llx_oidc_state=".length);
    const saved = verifyOidcState(raw ? decodeURIComponent(raw) : undefined, cfg.authHashKey);
    return saved?.intent === "admin" || saved?.intent === "merchant" ? saved.intent : "customer";
  }

  async function handleOidcCallback(req: FastifyRequest, reply: FastifyReply, wantsHtml: boolean) {
    const tenant = await resolveTenant(req, prisma, config);
    const params = z.object({ code: z.string().min(1).max(80) }).parse(req.params);
    const query = z
      .object({
        code: z.string().min(1).optional(),
        state: z.string().min(1).optional(),
        error: z.string().max(80).optional(),
      })
      .parse(req.query);
    if (query.error || !query.code || !query.state) {
      await loginRisk.recordLoginFailure(req, { reason: "oauth_cancelled", method: "OAUTH" });
      throw badRequest("第三方登录未完成，请重试或使用邮箱登录");
    }
    const authCode = query.code;
    const authState = query.state;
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
    if (saved.state !== authState || saved.code !== params.code || saved.tenantId !== tenant.id) {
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
        code: authCode,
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
          preferredUsername: profile.preferredUsername ?? userinfo.preferredUsername,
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

    // 后台入口角色映射：身份（LLX ID）与业务角色分离。管理员只认
    // 已配置的映射——OIDC_ADMIN_ALLOWLIST 命中的 LLX ID 账号
    // （sub/用户名）绑定为总部管理员；其余账号必须已有平台管理员、
    // 本店成员（总部/分站后台）或本店商家（商家后台）映射，
    // 无映射明确拒绝且不建会话，绝不自动提权、商家不能进总部、
    // 分站成员只进自己店铺（按当前域名租户校验）。
    const intent =
      saved.intent === "admin" || saved.intent === "merchant" ? saved.intent : "customer";
    if (provider === "LLX_ID") {
      const allowlist = config.oidcAdminAllowlist ?? [];
      const username = (profile.preferredUsername ?? "").trim().toLowerCase();
      if (allowlist.includes(profile.sub.toLowerCase()) || (username && allowlist.includes(username))) {
        await prisma.platformAdmin.upsert({
          where: { userId: identity.userId },
          update: { role: "SUPER_ADMIN", status: "ACTIVE" },
          create: { userId: identity.userId, role: "SUPER_ADMIN", status: "ACTIVE" },
        });
        await withTenantTransaction(prisma, tenant.id, (tx) =>
          tx.tenantMember.upsert({
            where: { tenantId_email: { tenantId: tenant.id, email: identity!.user.email } },
            update: { userId: identity!.userId, role: "OWNER", status: "ACTIVE" },
            create: {
              tenantId: tenant.id,
              userId: identity!.userId,
              email: identity!.user.email,
              role: "OWNER",
              status: "ACTIVE",
              acceptedAt: new Date(),
            },
          }),
        );
      }
    }
    if (intent === "admin") {
      const [platformAdmin, member] = await Promise.all([
        prisma.platformAdmin.findUnique({ where: { userId: identity.userId } }),
        withTenantTransaction(prisma, tenant.id, (tx) =>
          tx.tenantMember.findFirst({
            where: { tenantId: tenant.id, userId: identity!.userId, status: "ACTIVE" },
            select: { id: true },
          }),
        ),
      ]);
      if (platformAdmin?.status !== "ACTIVE" && !member) {
        await loginRisk.recordLoginFailure(req, {
          email: identity.user.email,
          userId: identity.userId,
          reason: "oauth_admin_no_mapping",
          method: "OAUTH",
          provider,
        });
        throw new AppError(
          403,
          "OIDC_ADMIN_NO_MAPPING",
          "该 LLX ID 账号没有后台管理权限，不能进入后台。普通用户请从商城前台登录；如需开通后台权限请联系总部管理员",
        );
      }
    }
    if (intent === "merchant") {
      const merchant = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.merchant.findFirst({
          where: { tenantId: tenant.id, userId: identity!.userId },
          select: { id: true },
        }),
      );
      if (!merchant) {
        await loginRisk.recordLoginFailure(req, {
          email: identity.user.email,
          userId: identity.userId,
          reason: "oauth_merchant_no_mapping",
          method: "OAUTH",
          provider,
        });
        throw new AppError(
          403,
          "OIDC_MERCHANT_NO_MAPPING",
          "该账号尚未开通商家后台，不能进入。已入驻商家请确认使用入驻时的账号登录；未入驻可先在客户中心申请入驻",
        );
      }
    }

    const token = await createSession(prisma, identity.user, req, config);
    setSessionCookie(reply, token, config);
    const redirectTo =
      intent === "admin" ? "/admin" : intent === "merchant" ? "/merchant-admin" : "/account";
    if (wantsHtml) return reply.redirect(redirectTo, 302);
    return {
      ok: true,
      user: { id: identity.user.id, email: identity.user.email },
      intent,
      redirectTo,
      security: { riskLevel: risk.level, method: "OAUTH", provider },
    };
  }
}
