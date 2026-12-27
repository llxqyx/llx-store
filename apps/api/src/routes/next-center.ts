import { createHash, randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { assertCsrf, requireTenantPermission, requireUser, writeTenantAudit } from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { AppError, notFound } from "../errors.js";
import { encryptSecret } from "../secret.js";
import { resolveTenantImageUrl } from "../tenant-image-asset.js";
import { resolveTenant } from "../tenant.js";
import { deliverTenantWebhook } from "../webhook-delivery.js";
import { ensureInstalledPluginConfigs } from "../plugin-catalog.js";

const text = (max = 200) => z.string().trim().min(1).max(max);
const optionalText = (max = 500) => z.string().trim().max(max).optional().transform((v) => v || undefined);
const pluginCatalog = [
  ["payment-epay", "易支付", "支付", "易支付配置与回调处理"],
  ["payment-qr", "码支付", "支付", "收款码与人工确认到账"],
  ["mail-smtp", "SMTP 邮件", "邮件", "订单与支付邮件通知"],
  ["notify-wecom", "企业微信通知", "管理员通知", "新订单、付款凭证等管理员提醒到企业微信群"],
  ["notify-feishu", "飞书通知", "管理员通知", "管理员提醒到飞书群"],
  ["notify-dingtalk", "钉钉通知", "管理员通知", "管理员提醒到钉钉群"],
  ["notify-admin-email", "管理员邮箱通知", "管理员通知", "管理员提醒发送到自设邮箱"],
  ["telegram-shop", "Telegram 商城", "商城", "把在售商品同步到 Telegram 频道/群"],
  ["auto-delivery", "自动发货", "发货", "卡密与数字商品自动交付"],
  ["logistics", "物流查询", "物流", "物流单号与轨迹管理"],
  ["login-google", "Google 登录", "登录", "Google OIDC 登录配置"],
  ["login-qq", "QQ 登录", "登录", "QQ 互联登录配置"],
  ["login-llx-id", "LLX ID 登录", "登录", "LLX 统一账号 OIDC 登录"],
  ["payment-alipay", "支付宝", "支付", "支付宝官方支付（需商户资质联调）"],
  ["payment-wechat", "微信支付", "支付", "微信支付官方支付（需商户资质联调）"],
  ["marketing-coupons", "优惠券", "营销", "优惠券创建与核销"],
  ["marketing-points", "积分会员", "营销", "积分、会员计划与等级"],
  ["domain-monitor", "域名监控", "运维", "DNS、SSL 与网站可用性监控"],
  ["support-tickets", "客服工单", "客服", "工单回复与售后处理"],
  ["open-api", "开放 API", "开发", "API Key、Webhook 与调用日志"],
] as const;

export function registerNextCenterRoutes(app: FastifyInstance, prisma: PrismaClient, config: ApiConfig): void {
  async function admin(req: FastifyRequest) {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    return { auth, tenant };
  }

  app.get("/v1/admin/next-center", async (req) => {
    const { tenant } = await admin(req);
    for (const [code, name, category, description] of pluginCatalog) {
      await prisma.pluginCatalogItem.upsert({ where: { code }, create: { code, name, category, description }, update: { name, category, description } });
    }
    const [organizationUnits, brands, warehouseStocks, inventoryMovements, developerApps, apiUsageLogs, webhookDeliveries, pluginItems, pluginInstallations, referrals, financeApprovals] = await withTenantTransaction(prisma, tenant.id, async (tx) => [
      await tx.organizationUnit.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
      await tx.productBrand.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
      await tx.warehouseStock.findMany({ where: { tenantId: tenant.id }, orderBy: { updatedAt: "desc" }, take: 100 }),
      await tx.inventoryMovement.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
      await tx.developerApp.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
      await tx.apiUsageLog.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
      await tx.webhookDelivery.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
      await tx.pluginCatalogItem.findMany({ where: { active: true }, orderBy: { category: "asc" } }),
      await tx.pluginInstallation.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" } }),
      await tx.referralProfile.findMany({ where: { tenantId: tenant.id }, orderBy: { totalAmountMinor: "desc" }, take: 100 }),
      await tx.financeApproval.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
    ]);
    return { organizationUnits, brands, warehouseStocks, inventoryMovements, developerApps, apiUsageLogs, webhookDeliveries, pluginItems, pluginInstallations, referrals, financeApprovals };
  });

  const create = (path: string, schema: z.ZodTypeAny, handler: (tx: any, tenantId: string, body: any, userId: string) => Promise<any>) => {
    app.post(path, async (req, reply) => {
      const { auth, tenant } = await admin(req);
      assertCsrf(req, auth);
      const body = schema.parse(req.body);
      const item = await withTenantTransaction(prisma, tenant.id, (tx) => handler(tx, tenant.id, body, auth.user.id));
      await writeTenantAudit(prisma, tenant.id, auth.user.id, "next_center.created", path, item.id ?? tenant.id);
      return reply.code(201).send(item);
    });
  };

  create("/v1/admin/next-center/organization-units", z.object({ name: text(120), type: z.enum(["DEPARTMENT", "POSITION", "ROLE"]).default("DEPARTMENT"), managerEmail: z.string().email().optional(), permissions: optionalText(1000) }),
    (tx, tenantId, body) => tx.organizationUnit.create({ data: { tenantId, ...body, permissions: body.permissions ?? "" } }));
  // 品牌 Logo 只能直接上传：只接受本店直传资产 id，不接受图片链接。
  create("/v1/admin/next-center/brands", z.object({ name: text(120), logoAssetId: z.string().trim().min(1).max(128).nullable().optional(), description: optionalText(500) }).strict(),
    async (tx, tenantId, body) => {
      const existing = await tx.productBrand.findUnique({ where: { tenantId_name: { tenantId, name: body.name } } });
      const logoUrl = body.logoAssetId === undefined
        ? existing?.logoUrl ?? null
        : body.logoAssetId === null
          ? null
          : await resolveTenantImageUrl(tx, tenantId, body.logoAssetId);
      const data = { name: body.name, description: body.description, logoUrl };
      return tx.productBrand.upsert({ where: { tenantId_name: { tenantId, name: body.name } }, create: { tenantId, ...data }, update: data });
    });
  create("/v1/admin/next-center/developer-apps", z.object({ ownerEmail: z.string().email(), name: text(120), description: optionalText(500), status: z.enum(["PENDING", "APPROVED", "REJECTED", "DISABLED"]).default("PENDING") }),
    (tx, tenantId, body) => tx.developerApp.create({ data: { tenantId, ...body } }));
  create("/v1/admin/next-center/plugin-installations", z.object({ pluginCode: text(80), permissions: optionalText(500) }),
    async (tx, tenantId, body) => {
      const installation = await tx.pluginInstallation.upsert({ where: { tenantId_pluginCode: { tenantId, pluginCode: body.pluginCode } }, create: { tenantId, pluginCode: body.pluginCode, permissions: body.permissions ?? "" }, update: { active: true, permissions: body.permissions ?? "" } });
      // 安装即建配置记录，安装后点「在本页配置」能直接展开表单填写保存。
      await ensureInstalledPluginConfigs(tx, tenantId, [{ pluginCode: body.pluginCode }]);
      return installation;
    });
  create("/v1/admin/next-center/referrals", z.object({ userId: text(128), code: text(40), commissionRateBps: z.number().int().min(0).max(10000).default(500) }),
    (tx, tenantId, body) => tx.referralProfile.upsert({ where: { tenantId_userId: { tenantId, userId: body.userId } }, create: { tenantId, ...body }, update: body }));
  create("/v1/admin/next-center/inventory-adjustments", z.object({ warehouseId: text(128), productId: text(128), type: z.enum(["INBOUND", "OUTBOUND", "TRANSFER", "COUNT", "ADJUSTMENT"]), quantity: z.number().int(), warningQuantity: z.number().int().min(0).default(5), reference: optionalText(160), note: optionalText(500) }),
    async (tx, tenantId, body, userId) => {
      // 跨店引用防护：仓库与商品必须属于当前店铺。
      if (!await tx.warehouse.findFirst({ where: { id: body.warehouseId, tenantId } })) throw notFound("仓库不存在或不属于当前店铺");
      if (!await tx.product.findFirst({ where: { id: body.productId, tenantId } })) throw notFound("商品不存在或不属于当前店铺");
      const existing = await tx.warehouseStock.findUnique({ where: { tenantId_warehouseId_productId_variantId: { tenantId, warehouseId: body.warehouseId, productId: body.productId, variantId: "" } } });
      const quantity = Math.max(0, (existing?.quantity ?? 0) + body.quantity);
      const stock = await tx.warehouseStock.upsert({
        where: { tenantId_warehouseId_productId_variantId: { tenantId, warehouseId: body.warehouseId, productId: body.productId, variantId: "" } },
        create: { tenantId, warehouseId: body.warehouseId, productId: body.productId, quantity, warningQuantity: body.warningQuantity },
        update: { quantity, warningQuantity: body.warningQuantity },
      });
      await tx.inventoryMovement.create({ data: { tenantId, warehouseId: body.warehouseId, productId: body.productId, type: body.type, quantity: body.quantity, reference: body.reference, note: body.note, createdBy: userId } });
      return stock;
    });
  create("/v1/admin/next-center/products/batch-status", z.object({ productIds: z.array(text(128)).min(1).max(200), status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]) }),
    async (tx, tenantId, body) => {
      const result = await tx.product.updateMany({ where: { tenantId, id: { in: body.productIds } }, data: { status: body.status } });
      return { id: tenantId, updated: result.count };
    });
  create("/v1/admin/next-center/card-keys/generate", z.object({ productId: text(128), prefix: text(30).default("LLX"), count: z.number().int().min(1).max(500) }),
    async (tx, tenantId, body) => {
      let generated = 0;
      await (async () => {
        const product = await tx.product.findFirst({ where: { id: body.productId, tenantId } });
        if (!product) throw notFound("商品不存在");
        for (let i = 0; i < body.count; i += 1) {
          const value = `${body.prefix}-${randomBytes(9).toString("hex").toUpperCase()}`;
          await tx.cardKey.create({ data: { tenantId, productId: product.id, encryptedValue: encryptSecret(value, config.dataEncryptionKeyring, "card-key"), valueHash: createHash("sha256").update(value).digest("hex") } });
          generated += 1;
        }
      });
      return { id: body.productId, generated };
    });

  app.patch("/v1/admin/next-center/developer-apps/:id", async (req) => {
    const { auth, tenant } = await admin(req);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z.object({ status: z.enum(["PENDING", "APPROVED", "REJECTED", "DISABLED"]) }).parse(req.body);
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.developerApp.findFirst({ where: { id: params.id, tenantId: tenant.id  } });
      if (!existing) throw notFound("开发者应用不存在");
      return tx.developerApp.update({ where: { id: existing.id }, data: body  });
    });
  });


  create("/v1/admin/next-center/finance-approvals", z.object({ type: z.enum(["WITHDRAWAL", "REFUND", "SETTLEMENT", "ADJUSTMENT", "LARGE_TRANSACTION"]), amountMinor: z.number().int().positive(), reference: optionalText(160), reason: optionalText(500) }),
    (tx, tenantId, body) => tx.financeApproval.create({ data: { tenantId, ...body } }));

  app.patch("/v1/admin/next-center/finance-approvals/:id", async (req) => {
    const { auth, tenant } = await admin(req);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z.object({ status: z.enum(["APPROVED", "REJECTED"]), reviewNote: optionalText(500) }).parse(req.body);
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.financeApproval.findFirst({ where: { id: params.id, tenantId: tenant.id, status: "PENDING"  } });
      if (!existing) throw notFound("待审批记录不存在");
      return tx.financeApproval.update({ where: { id: existing.id }, data: { ...body, reviewerId: auth.user.id }  });
    });
  });

  app.patch("/v1/admin/next-center/plugin-installations/:id", async (req) => {
    const { auth, tenant } = await admin(req);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z.object({ active: z.boolean() }).parse(req.body);
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.pluginInstallation.findFirst({ where: { id: params.id, tenantId: tenant.id  } });
      if (!existing) throw notFound("插件安装记录不存在");
      return tx.pluginInstallation.update({ where: { id: existing.id }, data: body  });
    });
  });

  app.post("/v1/admin/next-center/webhook-deliveries/:id/retry", async (req) => {
    const { auth, tenant } = await admin(req);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const { delivery, endpoint } = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const deliveryRow = await tx.webhookDelivery.findFirst({ where: { id: params.id, tenantId: tenant.id } });
      if (!deliveryRow) throw notFound("Webhook 投递记录不存在");
      const endpointRow = await tx.webhookEndpoint.findFirst({ where: { id: deliveryRow.endpointId, tenantId: tenant.id, active: true } });
      if (!endpointRow) throw notFound("Webhook 地址不存在或已停用");
      return { delivery: deliveryRow, endpoint: endpointRow };
    });
    try {
      // SSRF 防护 + HMAC 签名投递（见 webhook-delivery.ts）：
      // 私有/保留地址、重定向、无签名密钥一律拒绝发送。
      const { status } = await deliverTenantWebhook(config, endpoint, delivery);
      const ok = status >= 200 && status < 300;
      return withTenantTransaction(prisma, tenant.id, (tx) => tx.webhookDelivery.update({ where: { id: delivery.id }, data: { status: ok ? "DELIVERED" : "FAILED", attempts: { increment: 1 }, lastError: ok ? null : `HTTP ${status}`, nextRetryAt: ok ? null : new Date(Date.now() + 300000) } }));
    } catch (error) {
      return withTenantTransaction(prisma, tenant.id, (tx) => tx.webhookDelivery.update({ where: { id: delivery.id }, data: { status: "FAILED", attempts: { increment: 1 }, lastError: error instanceof Error ? error.message : "投递失败", nextRetryAt: new Date(Date.now() + 300000) } }));
    }
  });

  app.get("/v1/admin/next-center/export/products.csv", async (req, reply) => {
    const { tenant } = await admin(req);
    const items = await withTenantTransaction(prisma, tenant.id, (tx) => tx.product.findMany({ where: { tenantId: tenant.id }, take: 1000, select: { sku: true, name: true, status: true, priceMinor: true, currency: true, stock: true } }));
    const csv = ["SKU,商品名称,状态,价格分,币种,库存", ...items.map((x) => [x.sku, x.name, x.status, x.priceMinor, x.currency, x.stock].map((v) => `"${String(v).replaceAll('"', '""')}"`).join(","))].join("\n");
    return reply.header("content-type", "text/csv; charset=utf-8").send(csv);
  });

  app.get("/v1/admin/next-center/export/orders.csv", async (req, reply) => {
    const { tenant } = await admin(req);
    const items = await withTenantTransaction(prisma, tenant.id, (tx) => tx.order.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 1000, select: { orderNo: true, email: true, status: true, totalMinor: true, currency: true, createdAt: true } }));
    const csv = ["订单号,邮箱,状态,金额分,币种,创建时间", ...items.map((x) => [x.orderNo, x.email, x.status, x.totalMinor, x.currency, x.createdAt.toISOString()].map((v) => `"${String(v).replaceAll('"', '""')}"`).join(","))].join("\n");
    return reply.header("content-type", "text/csv; charset=utf-8").send(csv);
  });

  app.post("/v1/browse-history", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    const body = z.object({ productId: text(128) }).parse(req.body);
    const item = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      // 只能记录当前分站已上架商品，他店/未上架商品一律 404。
      const product = await tx.product.findFirst({ where: { id: body.productId, tenantId: tenant.id, status: "ACTIVE" }, select: { id: true } });
      if (!product) throw notFound("商品不存在");
      return tx.browseHistory.upsert({ where: { tenantId_userId_productId: { tenantId: tenant.id, userId: auth.user.id, productId: body.productId } }, create: { tenantId: tenant.id, userId: auth.user.id, productId: body.productId }, update: { viewedAt: new Date() } });
    });
    return reply.code(201).send(item);
  });

  app.get("/v1/browse-history/mine", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    return { items: await withTenantTransaction(prisma, tenant.id, (tx) => tx.browseHistory.findMany({ where: { tenantId: tenant.id, userId: auth.user.id }, orderBy: { viewedAt: "desc" }, take: 50 })) };
  });

  app.post("/v1/store-favorites/toggle", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    const body = z.object({ storeTenantId: text(128) }).parse(req.body);
    const targetStore = await prisma.tenant.findUnique({ where: { id: body.storeTenantId }, select: { id: true, status: true } });
    if (!targetStore || targetStore.status !== "ACTIVE") throw notFound("店铺不存在");
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.storeFavorite.findUnique({ where: { tenantId_userId_storeTenantId: { tenantId: tenant.id, userId: auth.user.id, storeTenantId: body.storeTenantId } } });
      if (existing) {
        await tx.storeFavorite.delete({ where: { id: existing.id } });
        return { favorite: false };
      }
      await tx.storeFavorite.create({ data: { tenantId: tenant.id, userId: auth.user.id, storeTenantId: body.storeTenantId } });
      return { favorite: true };
    });
  });

  async function openApi(req: FastifyRequest, scope: string) {
    const tenant = await resolveTenant(req, prisma, config);
    const header = req.headers["x-api-key"];
    const plain = Array.isArray(header) ? header[0] : header;
    if (!plain) throw new AppError(401, "API_KEY_REQUIRED", "缺少 API Key");
    // Host 已解析租户：查键、更新 lastUsedAt、写使用日志在同一租户事务内，
    // 他店密钥在 RLS 下不可见，结果同为 401。
    await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const key = await tx.apiKey.findFirst({ where: { keyHash: createHash("sha256").update(plain).digest("hex"), tenantId: tenant.id } });
      if (!key || !key.active || (key.expiresAt && key.expiresAt <= new Date())) throw new AppError(401, "API_KEY_INVALID", "API Key 无效或已撤销");
      if (!key.scopes.split(",").map((x) => x.trim()).includes(scope)) throw new AppError(403, "API_SCOPE_DENIED", "API Key 没有该权限");
      await tx.apiKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } });
      await tx.apiUsageLog.create({ data: { tenantId: tenant.id, apiKeyId: key.id, method: req.method, path: req.url, statusCode: 200 } });
    });
    return tenant;
  }

  app.get("/v1/open/products", async (req) => {
    const tenant = await openApi(req, "products.read");
    const items = await withTenantTransaction(prisma, tenant.id, (tx) => tx.product.findMany({ where: { tenantId: tenant.id, status: "ACTIVE" }, take: 100, select: { id: true, sku: true, slug: true, name: true, priceMinor: true, currency: true, stock: true, reservedStock: true, status: true } }));
    return { items };
  });
  app.get("/v1/open/orders", async (req) => {
    const tenant = await openApi(req, "orders.read");
    const items = await withTenantTransaction(prisma, tenant.id, (tx) => tx.order.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100, select: { id: true, orderNo: true, email: true, status: true, totalMinor: true, currency: true, createdAt: true } }));
    return { items };
  });
  app.get("/v1/open/inventory", async (req) => {
    const tenant = await openApi(req, "inventory.read");
    return { items: await withTenantTransaction(prisma, tenant.id, (tx) => tx.warehouseStock.findMany({ where: { tenantId: tenant.id }, take: 200 })) };
  });
}
