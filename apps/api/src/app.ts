// QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
import { createHash, randomBytes } from "node:crypto";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import type { PrismaClient } from "@prisma/client";
import Fastify, { type FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import { z, ZodError } from "zod";
import type { ApiConfig } from "./config.js";
import { withTenantTransaction } from "./db.js";
import { AppError, badRequest, conflict } from "./errors.js";
import { aggregateOrderItems, prepareOrderLines } from "./orders.js";
import { reserveCardKeysForOrder } from "./card-key-service.js";
import { checkRedis } from "./redis.js";
import { registerAdminCatalogRoutes } from "./routes/admin-catalog.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { registerCartRoutes } from "./routes/cart.js";
import { registerCatalogRoutes } from "./routes/catalog.js";
import { registerPaymentRoutes } from "./routes/payment.js";
import { registerFulfillmentRoutes } from "./routes/fulfillment.js";
import { registerMembershipPluginRoutes } from "./routes/membership-plugin.js";
import { registerMultitenantRoutes } from "./routes/multitenant.js";
import { registerJobRoutes } from "./routes/jobs.js";
import { registerSecurityRoutes } from "./routes/security.js";
import { registerStorageRoutes } from "./routes/storage.js";
import { registerCommerceRoutes } from "./routes/commerce.js";
import { registerSupportRoutes } from "./routes/support.js";
import { registerEngagementRoutes } from "./routes/engagement.js";
import { registerLocalizationRoutes } from "./routes/localization.js";
import { registerAnalyticsRoutes } from "./routes/analytics.js";
import { registerCampaignRoutes } from "./routes/campaigns.js";
import { registerInteractiveRoutes } from "./routes/interactive.js";
import { registerBusinessCenterRoutes } from "./routes/business-center.js";
import { registerMerchantCenterRoutes } from "./routes/merchant-center.js";
import { registerSiteNoticeRoutes } from "./routes/site-notices.js";
import { registerNextCenterRoutes } from "./routes/next-center.js";
import { registerOperationsCenterRoutes } from "./routes/operations-center.js";
import { registerEnterpriseCenterRoutes } from "./routes/enterprise-center.js";
import { registerDomainCenterRoutes } from "./routes/domain-center.js";
import { registerForbiddenWordRoutes } from "./routes/forbidden-words.js";
import { registerDomainMonitorRoutes } from "./routes/domain-monitor.js";
import { registerCommercialCenterRoutes } from "./routes/commercial-center.js";
import { registerProfileRoutes } from "./routes/profile.js";
import { registerEpayRoutes } from "./routes/epay.js";
import { registerPlatformUserRoutes } from "./routes/platform-users.js";
import type { OutboundHttpClient } from "./outbound-http.js";
import { requireUser } from "./auth.js";
import { sendUnifiedEmail } from "./mail-service.js";
import { buildAuthEmail } from "./auth-email.js";
import { runMaintenance } from "./maintenance-service.js";
import { registerAuthRoutes, type AuthEmailInput } from "./routes/auth.js";
import { resolveTenant } from "./tenant.js";
import { internalSecretMatches } from "./secret.js";

export interface BuildAppOptions {
  config: ApiConfig;
  prisma: PrismaClient;
  /** llx_platform 独立 client；未注入时回退 prisma（仅限开发/测试假客户端，
   * 生产由 loadConfig 强制 PLATFORM_DATABASE_URL 并在 server.ts 注入）。 */
  platformPrisma?: PrismaClient;
  redis?: Redis;
  checkDatabase?: () => Promise<void>;
  checkRedisConnection?: () => Promise<void>;
  sendAuthEmail?: (input: AuthEmailInput) => Promise<void>;
  /** 易支付商户通知出站客户端（测试注入；生产默认 SSRF 安全客户端）。 */
  epayOutbound?: OutboundHttpClient;
}

const createOrderSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  items: z
    .array(
      z.object({
        productId: z.string().min(1).max(128),
        quantity: z.number().int().min(1).max(10_000),
      }),
    )
    .min(1)
    .max(100),
});

function createOrderNo(): string {
  const date = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  return `LLX${date}${randomBytes(6).toString("hex").toUpperCase()}`;
}

function hashOrderRequest(email: string, items: Array<{ productId: string; quantity: number }>): string {
  const canonicalItems = [...items].sort((a, b) => a.productId.localeCompare(b.productId));
  return createHash("sha256")
    .update(JSON.stringify({ email, items: canonicalItems }))
    .digest("hex");
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const { config, prisma } = options;
  const platformPrisma = options.platformPrisma ?? prisma;
  const app = Fastify({
    trustProxy: config.trustProxy,
    logger: {
      level: config.logLevel,
      redact: {
        paths: [
          "req.headers.authorization",
          "req.headers.cookie",
          "req.headers['x-tenant-slug']",
          "req.headers['idempotency-key']",
        ],
        censor: "[REDACTED]",
      },
    },
  });

  // 空 JSON 体按空对象处理：DELETE 等无请求体的调用若带
  // content-type: application/json，Fastify 默认解析器会返回
  // FST_ERR_CTP_EMPTY_JSON_BODY 400，商品删除等操作因此失败。
  // 前台已改为无 body 时不带该头，这里再做服务端兜底，
  // 兼容其它客户端；非空非法 JSON 仍返回 400。
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (req, body, done) => {
      const text = typeof body === "string" ? body : body.toString("utf8");
      // 保留原始报文：LLX Pay 通知按原始字节验签，重序列化可能改字节。
      (req as { rawBody?: string }).rawBody = text;
      if (!text.trim()) return done(null, {});
      try {
        return done(null, JSON.parse(text));
      } catch {
        const error = new Error("请求体不是合法 JSON") as Error & { statusCode: number };
        error.statusCode = 400;
        return done(error, undefined);
      }
    },
  );

  // 表单回调解析：支付宝官方异步通知与易支付通道回调均为
  // application/x-www-form-urlencoded，Fastify 本身不带该解析器
  // （未注册时返回 415）。重复键保留为数组，由各回调处理层决定
  // 拒绝（支付宝通知防参数污染）或取首项（易支付 stringParams）。
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_req, body, done) => {
      const text = typeof body === "string" ? body : body.toString("utf8");
      const parsed: Record<string, string | string[]> = {};
      for (const [name, value] of new URLSearchParams(text)) {
        const existing = parsed[name];
        if (existing === undefined) parsed[name] = value;
        else if (Array.isArray(existing)) existing.push(value);
        else parsed[name] = [existing, value];
      }
      return done(null, parsed);
    },
  );

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
      },
    },
  });
  await app.register(cookie);
  await app.register(cors, {
    origin: config.corsOrigins,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  });
  // 多实例共享限流：提供 Redis 客户端时计数存 Redis（Lua 原子自增），
  // 所有 API 实例共享同一配额；无 Redis 时退化为单实例内存计数，
  // 仅适合开发/测试。生产必须共享计数，否则每实例独立配额可被
  // 负载均衡轮询放大，故生产缺 Redis 客户端直接拒绝启动。
  if (config.nodeEnv === "production" && !options.redis) {
    throw new Error(
      "Redis client is required in production for shared rate limiting across API instances",
    );
  }
  if (!options.redis) {
    app.log.warn("rate limiting uses in-memory store (single instance only); configure Redis for multi-instance deployments");
  }
  await app.register(rateLimit, {
    global: true,
    max: 300,
    timeWindow: "1 minute",
    ...(options.redis
      ? { redis: options.redis, nameSpace: "llx-rate-limit-" }
      : {}),
    // Redis 故障时不跳过限流（fail-closed）：跳过会让登录等敏感入口
    // 在故障窗口完全不限流；/ready 会同时报告 redis=error。
    skipOnError: false,
    // 必须返回带 statusCode 的 Error：返回普通对象会被全局错误处理
    // 当作未处理异常，限流响应错误地变成 500 而非 429。
    errorResponseBuilder: () =>
      new AppError(429, "RATE_LIMITED", "请求过于频繁，请稍后再试"),
  });

  app.setErrorHandler((error, req, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send({
        error: {
          code: "VALIDATION_ERROR",
          message: "请求参数不正确",
          details: error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        },
      });
    }

    if (error instanceof AppError) {
      return reply.code(error.statusCode).send({
        error: { code: error.code, message: error.message, details: error.details },
      });
    }

    const prismaCode =
      typeof error === "object" && error !== null && "code" in error
        ? String(error.code)
        : null;
    if (prismaCode === "P2002") {
      return reply.code(409).send({
        error: { code: "CONFLICT", message: "数据已存在或与现有记录冲突" },
      });
    }
    if (prismaCode === "P2025") {
      return reply.code(404).send({
        error: { code: "NOT_FOUND", message: "资源不存在" },
      });
    }
    // 连接池等待超时 / 事务超时属于暂时不可用：返回可重试的 503，
    // 前台结算据此用同一幂等键自动重试，而不是显示成网关 502。
    if (prismaCode === "P2024" || prismaCode === "P2028") {
      req.log.warn({ err: error }, "database temporarily unavailable");
      return reply.code(503).send({
        error: { code: "DATABASE_BUSY", message: "服务繁忙，请稍后重试" },
      });
    }

    const statusCode =
      typeof error === "object" && error !== null && "statusCode" in error
        ? Number(error.statusCode)
        : 500;
    if (statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({
        error: { code: "REQUEST_ERROR", message: "请求无法处理" },
      });
    }

    req.log.error({ err: error }, "unhandled api error");
    return reply.code(500).send({
      error: { code: "INTERNAL_ERROR", message: "服务器内部错误" },
    });
  });

  // 管理员 MFA 门禁：必须在全部业务路由注册之前挂载，覆盖三界面的
  // 管理入口——分站后台（/v1/admin、/v1/reseller、中央商品库）、
  // 总部平台（/v1/platform、/v1/commercial/platform、域名中心），
  // 以及店主订阅操作（/v1/commercial/my/stores、续费/升级订单）。
  // 普通客户前台与认证/MFA 设置接口不受影响。
  app.addHook("preHandler", async (req) => {
    if (!config.requireAdminMfa) return;
    const path = req.url.split("?")[0];
    const protectedPrefixes = [
      "/v1/admin/",
      "/v1/platform/",
      "/v1/domain-center",
      "/v1/commercial/platform/",
      "/v1/reseller/",
      "/v1/catalog/central",
      "/v1/commercial/my/stores/",
    ];
    const isSubscriptionOrder =
      req.method === "POST" && path === "/v1/commercial/subscription-orders";
    if (!isSubscriptionOrder && !protectedPrefixes.some((prefix) => path.startsWith(prefix))) {
      return;
    }
    let auth;
    try {
      auth = await requireUser(req, prisma);
    } catch {
      // 未登录交给路由本身返回 401，不在此处改变错误语义。
      return;
    }
    if (auth.user.mfaEnabled) return;
    const passkeyCount = await prisma.passkeyCredential.count({
      where: { userId: auth.user.id },
    });
    if (passkeyCount > 0) return;
    if (auth.platformAdmin) {
      throw new AppError(
        403,
        "ADMIN_MFA_SETUP_REQUIRED",
        "管理员必须先启用 TOTP MFA 或添加 Passkey，才能访问管理功能",
      );
    }
    // 目标店铺：当前 Host 解析的店铺 + 路径/请求体指定的店铺
    // （商业中心订阅操作不依赖当前店铺域名）。
    const tenantIds = new Set<string>();
    try {
      const tenant = await resolveTenant(req, prisma, config);
      tenantIds.add(tenant.id);
    } catch {
      // 当前域名未绑定店铺时只按目标店铺判定。
    }
    const pathTenantId = path.match(/^\/v1\/commercial\/my\/stores\/([^/]+)\//)?.[1];
    if (pathTenantId) tenantIds.add(decodeURIComponent(pathTenantId));
    const bodyTenantId = (req.body as { tenantId?: unknown } | null)?.tenantId;
    if (isSubscriptionOrder && typeof bodyTenantId === "string" && bodyTenantId) {
      tenantIds.add(bodyTenantId);
    }
    for (const tenantId of tenantIds) {
      const adminMembership = await withTenantTransaction(prisma, tenantId, (tx) =>
        tx.tenantMember.findFirst({
          where: {
            tenantId,
            userId: auth.user.id,
            status: "ACTIVE",
            role: { in: ["OWNER", "ADMIN"] },
          },
          select: { id: true },
        }),
      );
      if (adminMembership) {
        throw new AppError(
          403,
          "ADMIN_MFA_SETUP_REQUIRED",
          "管理员必须先启用 TOTP MFA 或添加 Passkey，才能访问管理功能",
        );
      }
    }
  });

  app.get("/health", async () => ({
    ok: true,
    service: "llx-store-api",
    version: "1.2.1",
  }));

  app.get("/ready", async (_req, reply) => {
    const checks: Record<string, "ok" | "disabled" | "error"> = {
      database: "ok",
      redis: config.redisUrl ? "ok" : "disabled",
    };

    try {
      if (options.checkDatabase) {
        await options.checkDatabase();
      } else {
        await prisma.$queryRaw`SELECT 1`;
      }
    } catch {
      checks.database = "error";
    }

    if (config.redisUrl) {
      try {
        if (options.checkRedisConnection) {
          await options.checkRedisConnection();
        } else if (options.redis) {
          await checkRedis(options.redis);
        } else {
          throw new Error("Redis client is not configured");
        }
      } catch {
        checks.redis = "error";
      }
    }

    const ready = checks.database === "ok" && checks.redis !== "error";
    return reply.code(ready ? 200 : 503).send({ ok: ready, checks });
  });

  app.post("/internal/maintenance/run", async (req) => {
    if (!internalSecretMatches(req.headers["x-llx-internal-secret"], config.workerInternalSecret)) {
      throw new AppError(401, "UNAUTHORIZED", "内部维护接口未授权");
    }
    return runMaintenance(prisma, config);
  });

  app.get("/v1/store", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const brand = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.tenantBrand.findUnique({ where: { tenantId: tenant.id } }),
    );
    return {
      tenant: {
        name: tenant.name,
        slug: tenant.slug,
        mode: tenant.mode,
        defaultCurrency: tenant.defaultCurrency,
        timezone: tenant.timezone,
      },
      brand,
    };
  });

  app.post(
    "/v1/orders",
    {
      config: {
        rateLimit: { max: 30, timeWindow: "1 minute" },
      },
    },
    async (req, reply) => {
      const tenant = await resolveTenant(req, prisma, config);
      const idempotencyKey = req.headers["idempotency-key"];
      if (typeof idempotencyKey !== "string" || idempotencyKey.length < 8 || idempotencyKey.length > 128) {
        throw badRequest("创建订单必须提供 8 到 128 个字符的 Idempotency-Key");
      }

      const body = createOrderSchema.parse(req.body);
      const aggregatedItems = aggregateOrderItems(body.items);
      const requestHash = hashOrderRequest(body.email, aggregatedItems);

      const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
        const existing = await tx.order.findUnique({
          where: {
            tenantId_idempotencyKey: {
              tenantId: tenant.id,
              idempotencyKey,
            },
          },
          select: {
            id: true,
            orderNo: true,
            status: true,
            totalMinor: true,
            currency: true,
            requestHash: true,
            expiresAt: true,
          },
        });

        if (existing) {
          if (existing.requestHash !== requestHash) {
            throw conflict("Idempotency-Key 已用于不同的订单请求");
          }
          const { requestHash: _ignored, ...order } = existing;
          return { order, created: false };
        }

        const products = await tx.product.findMany({
          where: {
            tenantId: tenant.id,
            status: "ACTIVE",
            id: { in: aggregatedItems.map((item) => item.productId) },
          },
        });
        const prepared = prepareOrderLines(aggregatedItems, products);

        for (const line of prepared.lines) {
          if (!line.requiresReservation) continue;
          const reserved = await tx.$executeRaw`
            UPDATE "Product"
            SET "reservedStock" = "reservedStock" + ${line.quantity},
                "updatedAt" = NOW()
            WHERE "tenantId" = ${tenant.id}
              AND "id" = ${line.product.id}
              AND "status" = 'ACTIVE'
              AND "stock" - "reservedStock" >= ${line.quantity}
          `;
          if (reserved !== 1) {
            throw badRequest(`商品库存不足：${line.product.sku}`);
          }

          await tx.inventoryLedger.create({
            data: {
              tenantId: tenant.id,
              productId: line.product.id,
              deltaReserved: line.quantity,
              reason: "ORDER_RESERVATION",
              referenceType: "IDEMPOTENCY_KEY",
              referenceId: idempotencyKey,
            },
          });
        }

        const accessToken = randomBytes(32).toString("base64url");
        const order = await tx.order.create({
          data: {
            tenantId: tenant.id,
            accessTokenHash: createHash("sha256").update(accessToken).digest("hex"),
            orderNo: createOrderNo(),
            email: body.email,
            status: "PENDING_PAYMENT",
            subtotalMinor: prepared.totalMinor,
            totalMinor: prepared.totalMinor,
            currency: prepared.currency,
            idempotencyKey,
            requestHash,
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            items: {
              create: prepared.lines.map((line) => ({
                productId: line.product.id,
                merchantId: line.product.merchantId ?? null,
                productSku: line.product.sku,
                productName: line.product.name,
                productKind: line.product.kind,
                fulfillmentMode: line.product.fulfillmentMode,
                quantity: line.quantity,
                unitPriceMinor: line.unitPriceMinor,
                lineTotalMinor: line.lineTotalMinor,
              })),
            },
          },
          select: {
            id: true,
            orderNo: true,
            status: true,
            totalMinor: true,
            currency: true,
            expiresAt: true,
          },
        });

        await reserveCardKeysForOrder(tx, tenant.id, order.id);

        await tx.orderEvent.create({
          data: {
            tenantId: tenant.id,
            orderId: order.id,
            toStatus: "PENDING_PAYMENT",
            actorType: "GUEST",
            reason: "订单创建",
          },
        });
        await tx.outboxEvent.create({
          data: {
            tenantId: tenant.id,
            aggregateType: "ORDER",
            aggregateId: order.id,
            eventType: "order.created",
            payload: { orderId: order.id, orderNo: order.orderNo },
          },
        });

        return { order: { ...order, accessToken }, created: true };
      });

      return reply.code(result.created ? 201 : 200).send(result.order);
    },
  );

  registerCatalogRoutes(app, prisma, config);
  registerCartRoutes(app, prisma, config);
  registerPaymentRoutes(app, prisma, config);
  registerFulfillmentRoutes(app, prisma, config);
  registerMembershipPluginRoutes(app, prisma, config);
  registerMultitenantRoutes(app, prisma, config);
  registerJobRoutes(app, prisma, config, platformPrisma);
  registerSecurityRoutes(app, prisma, config);
  registerStorageRoutes(app, prisma, config);
  registerCommerceRoutes(app, prisma, config);
  registerSupportRoutes(app, prisma, config);
  registerEngagementRoutes(app, prisma, config);
  registerLocalizationRoutes(app, prisma, config);
  registerAnalyticsRoutes(app, prisma, config, platformPrisma);
  registerCampaignRoutes(app, prisma, config);
  registerInteractiveRoutes(app, prisma, config);
  registerBusinessCenterRoutes(app, prisma, config);
  registerMerchantCenterRoutes(app, prisma, config);
  registerSiteNoticeRoutes(app, prisma, config);
  registerNextCenterRoutes(app, prisma, config);
  registerOperationsCenterRoutes(app, prisma, config);
  registerEnterpriseCenterRoutes(app, prisma, config);
  registerDomainMonitorRoutes(app, prisma, config);
  registerDomainCenterRoutes(app, prisma, config, platformPrisma);
  registerForbiddenWordRoutes(app, prisma);
  registerCommercialCenterRoutes(app, prisma, config, platformPrisma);

  if (
    config.nodeEnv === "production" &&
    !options.sendAuthEmail &&
    !(config.smtpHost && config.emailFrom)
  ) {
    app.log.error(
      "SMTP is not configured: medium/high-risk logins without MFA will be blocked with LOGIN_VERIFICATION_UNAVAILABLE until SMTP_HOST/EMAIL_FROM are set",
    );
  }
  registerAuthRoutes(
    app,
    prisma,
    config,
    options.sendAuthEmail ??
      // 认证邮件走全站统一发信邮箱（后台 SMTP 插件勾选统一后只用
      // 那一个，未设置时用环境变量发信配置）。
      (async ({ to, purpose, token }) => {
        const mail = buildAuthEmail(config.publicStorefrontUrl, purpose, token);
        await sendUnifiedEmail(prisma, config, { to, subject: mail.subject, text: mail.text, html: mail.html });
      }),
  );
  registerAdminRoutes(app, prisma, config, platformPrisma);
  registerAdminCatalogRoutes(app, prisma, config);
  registerProfileRoutes(app, prisma, config);
  registerEpayRoutes(app, prisma, platformPrisma, config, { outbound: options.epayOutbound });
  registerPlatformUserRoutes(app, prisma, platformPrisma);

  return app;
}
