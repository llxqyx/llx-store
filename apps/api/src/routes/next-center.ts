import { createHash, randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { assertCsrf, requireTenantPermission, requireUser, writeTenantAudit } from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { AppError, badRequest, conflict, notFound } from "../errors.js";
import {
  isValidReferralCode,
  normalizeReferralCode,
  summarizeReferralOrders,
} from "../referral-service.js";
import { encryptSecret } from "../secret.js";
import { resolveTenantImageUrl } from "../tenant-image-asset.js";
import { resolveTenant } from "../tenant.js";
import { deliverTenantWebhook } from "../webhook-delivery.js";
import { ensureInstalledPluginConfigs, pluginConfigTarget } from "../plugin-catalog.js";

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
    // 仓库库存/推广员页需要名称与统计：一次带回仓库、商品简表，
    // 库存行补仓库名/商品名，推广员补账号邮箱与已支付订单佣金统计。
    const enriched = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [warehouses, products] = await Promise.all([
        tx.warehouse.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "asc" }, take: 100 }),
        tx.product.findMany({
          where: { tenantId: tenant.id },
          orderBy: { updatedAt: "desc" },
          take: 300,
          select: { id: true, name: true, sku: true, stock: true, status: true },
        }),
      ]);
      const warehouseName = new Map(warehouses.map((w) => [w.id, w.name]));
      const productName = new Map(products.map((p) => [p.id, p.name]));
      const stocks = warehouseStocks.map((s) => ({
        ...s,
        warehouseName: warehouseName.get(s.warehouseId) ?? s.warehouseId,
        productName: productName.get(s.productId) ?? s.productId,
        lowStock: s.quantity <= s.warningQuantity,
      }));
      const referralRows = [];
      for (const profile of referrals) {
        const [user, orders] = await Promise.all([
          tx.user.findUnique({ where: { id: profile.userId }, select: { email: true, displayName: true } }),
          tx.order.findMany({
            where: { tenantId: tenant.id, referralCode: profile.code },
            select: { status: true, totalMinor: true, referralRateBps: true },
            take: 5000,
          }),
        ]);
        referralRows.push({
          ...profile,
          email: user?.email ?? null,
          displayName: user?.displayName ?? null,
          ...summarizeReferralOrders(orders),
          attributedOrders: orders.length,
        });
      }
      return { warehouses, products, stocks, referralRows };
    });
    return {
      organizationUnits, brands, inventoryMovements, developerApps, apiUsageLogs,
      webhookDeliveries, pluginItems, pluginInstallations, financeApprovals,
      warehouseStocks: enriched.stocks,
      warehouses: enriched.warehouses,
      products: enriched.products,
      referrals: enriched.referralRows,
    };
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
      // 安装即建配置记录，安装后点「在本页配置」能直接展开表单填写保存。
      await ensureInstalledPluginConfigs(tx, tenantId, [{ pluginCode: body.pluginCode }]);
      const target = pluginConfigTarget(body.pluginCode);
      const plugin = await tx.plugin.findUnique({ where: { tenantId_code: { tenantId, code: target.code } }, select: { enabled: true } });
      // 市场 active 与插件 enabled 保持一致：未配置启用前不显示已启用。
      return tx.pluginInstallation.upsert({ where: { tenantId_pluginCode: { tenantId, pluginCode: body.pluginCode } }, create: { tenantId, pluginCode: body.pluginCode, active: Boolean(plugin?.enabled), permissions: body.permissions ?? "" }, update: { active: Boolean(plugin?.enabled), permissions: body.permissions ?? "" } });
    });
  // 推广员：按已注册用户邮箱开通（不让管理员填内部 userId），
  // 推广码不填自动生成；同一用户在本店只能有一个推广码。
  create("/v1/admin/next-center/referrals", z.object({
    email: z.string().trim().toLowerCase().email().max(254),
    code: z.string().trim().max(40).optional(),
    commissionRateBps: z.number().int().min(0).max(10000).default(500),
  }), async (tx, tenantId, body) => {
    const user = await tx.user.findUnique({ where: { email: body.email }, select: { id: true } });
    if (!user) throw notFound("该邮箱尚未注册，请先让对方注册账号再开通推广员");
    const existing = await tx.referralProfile.findUnique({ where: { tenantId_userId: { tenantId, userId: user.id } } });
    if (existing) throw conflict(`该用户已是推广员（推广码 ${existing.code}），可在列表中修改`);
    let code = body.code ? normalizeReferralCode(body.code) : "";
    if (code && !isValidReferralCode(code)) throw badRequest("推广码只能用 3-40 位字母、数字、- 或 _");
    if (!code) {
      for (let attempt = 0; attempt < 10 && !code; attempt += 1) {
        const candidate = `LLX${randomBytes(3).toString("hex").toUpperCase()}`;
        if (!await tx.referralProfile.findUnique({ where: { tenantId_code: { tenantId, code: candidate } } })) code = candidate;
      }
      if (!code) throw conflict("推广码生成失败，请重试或手动填写推广码");
    } else if (await tx.referralProfile.findUnique({ where: { tenantId_code: { tenantId, code } } })) {
      throw conflict("该推广码已被使用，请换一个");
    }
    return tx.referralProfile.create({
      data: { tenantId, userId: user.id, code, commissionRateBps: body.commissionRateBps },
    });
  });

  app.patch("/v1/admin/next-center/referrals/:id", async (req) => {
    const { auth, tenant } = await admin(req);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z.object({
      code: z.string().trim().max(40).optional(),
      commissionRateBps: z.number().int().min(0).max(10000).optional(),
      active: z.boolean().optional(),
    }).parse(req.body);
    const item = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.referralProfile.findFirst({ where: { id: params.id, tenantId: tenant.id } });
      if (!existing) throw notFound("推广员不存在");
      const data: { code?: string; commissionRateBps?: number; active?: boolean } = {};
      if (body.code !== undefined) {
        const code = normalizeReferralCode(body.code);
        if (!isValidReferralCode(code)) throw badRequest("推广码只能用 3-40 位字母、数字、- 或 _");
        if (code !== existing.code) {
          const used = await tx.referralProfile.findUnique({ where: { tenantId_code: { tenantId: tenant.id, code } } });
          if (used) throw conflict("该推广码已被使用，请换一个");
          const attributed = await tx.order.count({ where: { tenantId: tenant.id, referralCode: existing.code } });
          if (attributed > 0) throw conflict("该推广码已有归因订单，不能改码；可停用后为该用户重新开通");
        }
        data.code = code;
      }
      if (body.commissionRateBps !== undefined) data.commissionRateBps = body.commissionRateBps;
      if (body.active !== undefined) data.active = body.active;
      return tx.referralProfile.update({ where: { id: existing.id }, data });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "referral.updated", "referral", item.id);
    return item;
  });

  app.delete("/v1/admin/next-center/referrals/:id", async (req, reply) => {
    const { auth, tenant } = await admin(req);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.referralProfile.findFirst({ where: { id: params.id, tenantId: tenant.id } });
      if (!existing) throw notFound("推广员不存在");
      const attributed = await tx.order.count({ where: { tenantId: tenant.id, referralCode: existing.code } });
      if (attributed > 0) throw conflict("该推广员已有归因订单，不能删除；请停用以保留佣金记录");
      await tx.referralProfile.delete({ where: { id: existing.id } });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "referral.deleted", "referral", params.id);
    return reply.code(204).send();
  });
  create("/v1/admin/next-center/inventory-adjustments", z.object({ warehouseId: text(128), productId: text(128), type: z.enum(["INBOUND", "OUTBOUND", "TRANSFER", "COUNT", "ADJUSTMENT"]), quantity: z.number().int(), warningQuantity: z.number().int().min(0).default(5), reference: optionalText(160), note: optionalText(500) }),
    async (tx, tenantId, body, userId) => {
      // 跨店引用防护：仓库与商品必须属于当前店铺。
      if (!await tx.warehouse.findFirst({ where: { id: body.warehouseId, tenantId } })) throw notFound("仓库不存在或不属于当前店铺");
      if (!await tx.product.findFirst({ where: { id: body.productId, tenantId } })) throw notFound("商品不存在或不属于当前店铺");
      const existing = await tx.warehouseStock.findUnique({ where: { tenantId_warehouseId_productId_variantId: { tenantId, warehouseId: body.warehouseId, productId: body.productId, variantId: "" } } });
      const quantity = (existing?.quantity ?? 0) + body.quantity;
      if (quantity < 0) throw badRequest(`库存不足：当前 ${existing?.quantity ?? 0} 件，不能减少 ${-body.quantity} 件`);
      const stock = await tx.warehouseStock.upsert({
        where: { tenantId_warehouseId_productId_variantId: { tenantId, warehouseId: body.warehouseId, productId: body.productId, variantId: "" } },
        create: { tenantId, warehouseId: body.warehouseId, productId: body.productId, quantity, warningQuantity: body.warningQuantity },
        update: { quantity, warningQuantity: body.warningQuantity },
      });
      await tx.inventoryMovement.create({ data: { tenantId, warehouseId: body.warehouseId, productId: body.productId, type: body.type, quantity: body.quantity, reference: body.reference, note: body.note, createdBy: userId } });
      return stock;
    });
  // 仓库调拨：同一事务内扣源仓、入目标仓并写两条流水，源仓不足整单拒绝。
  create("/v1/admin/next-center/inventory-transfers", z.object({
    fromWarehouseId: text(128), toWarehouseId: text(128), productId: text(128),
    quantity: z.number().int().positive(), note: optionalText(500),
  }), async (tx, tenantId, body, userId) => {
    if (body.fromWarehouseId === body.toWarehouseId) throw badRequest("调出仓与调入仓不能相同");
    for (const warehouseId of [body.fromWarehouseId, body.toWarehouseId]) {
      if (!await tx.warehouse.findFirst({ where: { id: warehouseId, tenantId, active: true } })) {
        throw notFound("仓库不存在、已停用或不属于当前店铺");
      }
    }
    if (!await tx.product.findFirst({ where: { id: body.productId, tenantId } })) throw notFound("商品不存在或不属于当前店铺");
    const source = await tx.warehouseStock.findUnique({
      where: { tenantId_warehouseId_productId_variantId: { tenantId, warehouseId: body.fromWarehouseId, productId: body.productId, variantId: "" } },
    });
    if (!source || source.quantity < body.quantity) {
      throw badRequest(`调出仓库存不足：当前 ${source?.quantity ?? 0} 件，需调拨 ${body.quantity} 件`);
    }
    const reference = `transfer-${Date.now()}-${randomBytes(4).toString("hex")}`;
    const from = await tx.warehouseStock.update({
      where: { id: source.id },
      data: { quantity: source.quantity - body.quantity },
    });
    const target = await tx.warehouseStock.findUnique({
      where: { tenantId_warehouseId_productId_variantId: { tenantId, warehouseId: body.toWarehouseId, productId: body.productId, variantId: "" } },
    });
    const to = await tx.warehouseStock.upsert({
      where: { tenantId_warehouseId_productId_variantId: { tenantId, warehouseId: body.toWarehouseId, productId: body.productId, variantId: "" } },
      create: { tenantId, warehouseId: body.toWarehouseId, productId: body.productId, quantity: body.quantity, warningQuantity: source.warningQuantity },
      update: { quantity: (target?.quantity ?? 0) + body.quantity },
    });
    await tx.inventoryMovement.createMany({
      data: [
        { tenantId, warehouseId: body.fromWarehouseId, productId: body.productId, type: "TRANSFER_OUT", quantity: -body.quantity, reference: `${reference}-out`, note: body.note, createdBy: userId },
        { tenantId, warehouseId: body.toWarehouseId, productId: body.productId, type: "TRANSFER_IN", quantity: body.quantity, reference: `${reference}-in`, note: body.note, createdBy: userId },
      ],
    });
    return { id: reference, from, to };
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
      const updated = await tx.pluginInstallation.update({ where: { id: existing.id }, data: body  });
      // 市场启停同步插件 enabled，两处状态一致。
      await ensureInstalledPluginConfigs(tx, tenant.id, [{ pluginCode: existing.pluginCode }]);
      const target = pluginConfigTarget(existing.pluginCode);
      await tx.plugin.updateMany({ where: { tenantId: tenant.id, code: target.code }, data: { enabled: body.active } });
      return updated;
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

  app.get("/v1/admin/next-center/export/finance-approvals.csv", async (req, reply) => {
    const { tenant } = await admin(req);
    const items = await withTenantTransaction(prisma, tenant.id, (tx) => tx.financeApproval.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 1000 }));
    const typeLabel: Record<string, string> = { WITHDRAWAL: "提现", REFUND: "退款", SETTLEMENT: "结算", ADJUSTMENT: "调整", LARGE_TRANSACTION: "大额交易" };
    const statusLabel: Record<string, string> = { PENDING: "待审批", APPROVED: "已批准", REJECTED: "已拒绝" };
    const csv = ["类型,金额分,关联编号,原因,状态,审批备注,创建时间", ...items.map((x) => [typeLabel[x.type] ?? x.type, x.amountMinor, x.reference ?? "", x.reason ?? "", statusLabel[x.status] ?? x.status, x.reviewNote ?? "", x.createdAt.toISOString()].map((v) => `"${String(v).replaceAll('"', '""')}"`).join(","))].join("\n");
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
