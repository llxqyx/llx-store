import { randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  requireTenantPermission,
  requireUser,
  writeTenantAudit,
  type TenantPermission,
} from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { AppError, badRequest, conflict, notFound } from "../errors.js";
import {
  MERCHANT_SCOPE,
  reviewMerchantApplication,
  SETTLEABLE_ORDER_STATUSES,
  freezeMerchant,
  generateMerchantSettlements,
  merchantBalances,
  merchantDomainUrl,
  merchantOrderItemWhere,
  provisionMerchantShop,
  serializeMerchant,
  serializeWithdrawal,
  unfreezeMerchant,
} from "../merchant-service.js";
import { encryptSecret } from "../secret.js";
import {
  buildObjectKey,
  createUploadUrl,
  normalizeContentType,
  sanitizeFilename,
  useLocalStorage,
  validateUpload,
} from "../storage-service.js";
import { finalizeStorageAsset } from "../storage-finalize.js";
import { resolveTenant } from "../tenant.js";
import { applyAutoDomainSslForShop } from "../domain-ssl-service.js";
import { isLegalBoilerplate } from "../domain-service.js";
import { generateCardKeys, importCardKeys, syncCardKeyStock } from "../card-key-service.js";

/**
 * 商家中心：平台内入驻商家工作台 + 店铺管理员商家管理。
 *
 * 商家≠分站：商家隶属当前店铺租户，只经营自己归属（Product.merchantId）
 * 的商品、查看含自有商品的订单、维护发货备注、查看结算佣金流水并申请
 * 提现；审核通过自动配置商家域名（.llxqy.online）与独立后台子租户，
 * 无套餐订阅。所有查询同时按 tenantId 与
 * merchantId 收窄，跨店/他人商家数据一律不可见（404 而非泄露存在性）。
 */

const text = (max = 200) => z.string().trim().min(1).max(max);
const optionalText = (max = 500) =>
  z.string().trim().max(max).optional().transform((v) => v || undefined);
const pageQuery = z.object({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
const cardKeyGenerateSchema = z.object({
  productId: text(128),
  variantId: text(128).optional(),
  quantity: z.number().int().min(1).max(1000),
  prefix: z.string().trim().max(20).regex(/^[A-Za-z0-9_-]*$/, "前缀只能包含字母、数字、连字符和下划线").optional(),
  length: z.number().int().min(8).max(64).default(16),
  charset: z.enum(["UPPER_DIGITS", "LETTERS_DIGITS", "DIGITS", "HEX"]).default("UPPER_DIGITS"),
  groupSize: z.number().int().min(0).max(16).default(4),
  separator: z.enum(["-", "_", ""]).default("-"),
  avoidAmbiguous: z.boolean().default(true),
  expiresAt: z.string().datetime().optional(),
  exportOnce: z.boolean().default(false),
});
const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{1,62}$/, "slug 只能包含小写字母、数字和连字符");

const productFields = {
  categoryId: z.string().min(1).max(128).nullable().optional(),
  sku: z.string().trim().min(1).max(80).optional(),
  slug: slugSchema.optional(),
  name: text(200),
  description: z.string().trim().max(5000).nullable().optional(),
  kind: z.enum(["PHYSICAL", "CARD_KEY", "DIGITAL_FILE", "MEMBERSHIP", "SERVICE"]).default("PHYSICAL"),
  fulfillmentMode: z.enum(["AUTO", "MANUAL", "SUPPLIER_API"]).default("MANUAL"),
  status: z.enum(["DRAFT", "ACTIVE"]).default("DRAFT"),
  priceMinor: z.number().int().nonnegative().max(2_147_483_647),
  compareAtPriceMinor: z.number().int().nonnegative().max(2_147_483_647).nullable().optional(),
  currency: z.string().trim().toUpperCase().length(3).default("CNY"),
  // stock 为 null 表示不限库存（与店铺后台规则一致，落库为哨兵值）。
  stock: z.number().int().nonnegative().max(2_147_483_647).nullable().default(0),
  // 商品图片只接受商家本人直传完成的资产 id（最多 9 张，第一张为主图）；
  // 不提供图片链接字段，传 imageUrl 会被 strict 模式拒绝。
  imageAssetIds: z
    .array(z.string().trim().min(1).max(128))
    .max(9)
    .refine((ids) => new Set(ids).size === ids.length, "商品图片不能重复")
    .optional(),
  // 工作台「提交上架」：商家商品直接上架，不经商品审核流。
  submitForReview: z.boolean().optional(),
  sortOrder: z.number().int().min(-100000).max(100000).default(0),
};
const createProductSchema = z.object(productFields).strict();
const updateProductSchema = z
  .object({
    ...productFields,
    name: text(200).optional(),
    kind: productFields.kind.optional(),
    fulfillmentMode: productFields.fulfillmentMode.optional(),
    status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]).optional(),
    priceMinor: productFields.priceMinor.optional(),
    currency: productFields.currency.optional(),
    stock: productFields.stock.optional(),
    imageAssetIds: productFields.imageAssetIds,
    submitForReview: productFields.submitForReview,
    sortOrder: productFields.sortOrder.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "至少提供一个要更新的字段");

export function registerMerchantCenterRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  /** 当前登录用户在当前店铺的商家身份；未入驻返回 404。 */
  async function requireMerchant(req: any): Promise<{ auth: any; tenant: any; merchant: any }> {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    const merchant = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.merchant.findFirst({ where: { tenantId: tenant.id, userId: auth.user.id } }),
    );
    if (!merchant) {
      throw notFound("你尚未在本店入驻为商家；如需独立域名与后台，请申请开通分站");
    }
    return { auth, tenant, merchant };
  }

  function assertMerchantActive(merchant: any): void {
    if (merchant.status === "FROZEN") {
      throw new AppError(403, "MERCHANT_FROZEN", "商家已被冻结，工作台只读；请联系店铺管理员");
    }
  }

  async function requireAnyAdminPermission(
    tenant: any,
    auth: any,
    permissions: TenantPermission[],
  ): Promise<void> {
    let lastError: unknown;
    for (const permission of permissions) {
      try {
        await requireTenantPermission(prisma, tenant, auth, permission);
        return;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  // 店铺管理员守卫：登录 + 当前店铺权限（settings.manage/finance.*），
  // 无权限 403；与其它后台路由同口径，静态守卫扫描按 admin(req 识别。
  async function admin(req: any, permissions: TenantPermission[]) {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireAnyAdminPermission(tenant, auth, permissions);
    return { auth, tenant };
  }

  // ------------------------------------------------------------------
  // 商家工作台
  // ------------------------------------------------------------------

  // 客户中心商家工作台入口：未入驻也返回 200（merchant 为 null），
  // 前端据 application 状态展示入驻申请/待审核/已冻结。
  app.get("/v1/merchant/profile", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [merchant, application] = await Promise.all([
        tx.merchant.findFirst({ where: { tenantId: tenant.id, userId: auth.user.id } }),
        tx.merchantApplication.findFirst({
          where: { tenantId: tenant.id, userId: auth.user.id },
          orderBy: { createdAt: "desc" },
        }),
      ]);
      const { matchedForbiddenWords: _hits, ...publicApplication } = application ?? {};
      return {
        merchant: merchant ? serializeMerchant(merchant) : null,
        application: application ? { ...publicApplication, scope: MERCHANT_SCOPE } : null,
        scope: MERCHANT_SCOPE,
      };
    });
    if (result.merchant?.hostname) {
      const domain = await prisma.tenantDomain.findUnique({
        where: { hostname: result.merchant.hostname },
        select: { seoTitle: true, seoDescription: true, shareImageUrl: true, sslStatus: true },
      }).catch(() => null);
      result.merchant = {
        ...result.merchant,
        shareTitle: domain?.seoTitle ?? null,
        shareDescription: isLegalBoilerplate(domain?.seoDescription) ? null : domain?.seoDescription ?? null,
        shareImageUrl: domain?.shareImageUrl ?? null,
        sslStatus: domain?.sslStatus ?? "PENDING",
        backendUrl: merchantDomainUrl(result.merchant.hostname, domain?.sslStatus, "/merchant-admin"),
        shopUrl: merchantDomainUrl(result.merchant.hostname, domain?.sslStatus, "/"),
      };
    }
    return result;
  });

  app.get("/v1/merchant/me", async (req) => {
    const { merchant } = await requireMerchant(req);
    return serializeMerchant(merchant);
  });

  /**
   * 校验商家直传图片资产：必须同租户、本人创建、已完成魔数/扫描/
   * 重编码进入 READY、公开图片。挪用他人/管理员资产、未完成资产
   * 与不存在统一报错，不泄露资产是否存在。返回按入参顺序的公开地址。
   */
  async function resolveOwnImageAssets(
    tx: any,
    tenantId: string,
    userId: string,
    assetIds: string[],
  ): Promise<Array<{ id: string; publicUrl: string }>> {
    if (!assetIds.length) return [];
    const assets = await tx.storageAsset.findMany({
      where: { tenantId, id: { in: assetIds } },
    });
    const byId = new Map<string, any>(assets.map((asset: any) => [asset.id, asset]));
    return assetIds.map((id) => {
      const asset = byId.get(id);
      if (
        !asset ||
        asset.createdById !== userId ||
        asset.kind !== "IMAGE" ||
        asset.visibility !== "PUBLIC" ||
        asset.status !== "READY" ||
        !asset.publicUrl
      ) {
        throw badRequest("商品图片无效或尚未上传完成，请重新上传图片后再保存");
      }
      return { id: asset.id, publicUrl: asset.publicUrl as string };
    });
  }

  async function replaceProductImages(
    tx: any,
    tenantId: string,
    productId: string,
    productName: string,
    images: Array<{ publicUrl: string }>,
  ): Promise<void> {
    await tx.productImage.deleteMany({ where: { tenantId, productId } });
    for (const [index, image] of images.entries()) {
      await tx.productImage.create({
        data: {
          tenantId,
          productId,
          url: image.publicUrl,
          altText: productName,
          isPrimary: index === 0,
          sortOrder: index,
        },
      });
    }
  }

  // 商家图片直传：声明校验 -> 直传 -> 完成复核（魔数/扫描/重编码与
  // 店铺商品图共用 storage-finalize）。商家没有店铺后台权限，不能走
  // /v1/admin/storage/*；资产归属当前租户且记录创建人，商品/店标
  // 引用时再校验本人资产，杜绝挪用。
  app.post(
    "/v1/merchant/uploads",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const { auth, tenant, merchant } = await requireMerchant(req);
      assertCsrf(req, auth);
      assertMerchantActive(merchant);
      const body = z
        .object({
          filename: z.string().trim().min(1).max(255),
          contentType: z.string().trim().min(1).max(120),
          sizeBytes: z.number().int().positive(),
        })
        .strict()
        .parse(req.body);
      const contentType = normalizeContentType(body.contentType);
      validateUpload({
        kind: "IMAGE",
        filename: body.filename,
        contentType,
        sizeBytes: body.sizeBytes,
        visibility: "PUBLIC",
      });
      const filename = sanitizeFilename(body.filename);
      const asset = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.storageAsset.create({
          data: {
            tenantId: tenant.id,
            kind: "IMAGE",
            visibility: "PUBLIC",
            status: "PENDING",
            bucket: useLocalStorage(config) ? "local-storage" : config.s3Bucket,
            objectKey: buildObjectKey({ tenantId: tenant.id, kind: "IMAGE", filename }),
            originalName: filename,
            contentType,
            sizeBytes: body.sizeBytes,
            createdById: auth.user.id,
          },
        }),
      );
      const uploadUrl = await createUploadUrl(config, asset);
      return reply.code(201).send({
        asset: { id: asset.id },
        uploadUrl,
        method: "PUT",
        expiresInSeconds: 900,
      });
    },
  );

  app.post(
    "/v1/merchant/uploads/:assetId/complete",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (req) => {
      const { auth, tenant, merchant } = await requireMerchant(req);
      assertCsrf(req, auth);
      assertMerchantActive(merchant);
      const params = z.object({ assetId: text(128) }).parse(req.params);
      const asset = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.storageAsset.findFirst({
          where: { id: params.assetId, tenantId: tenant.id },
        }),
      );
      if (!asset || asset.createdById !== auth.user.id || asset.kind !== "IMAGE") {
        throw notFound("图片文件不存在");
      }
      const finalized = await finalizeStorageAsset(prisma, config, asset);
      if (!finalized.publicUrl) {
        throw badRequest("图片上传完成但未返回访问地址，请重试");
      }
      return {
        asset: {
          id: finalized.id,
          publicUrl: finalized.publicUrl,
          contentType: finalized.contentType,
          sizeBytes: finalized.sizeBytes,
        },
      };
    },
  );

  // 商家设置：商家自维护资料/店标/公告/默认承运商/默认收款账号。
  // 佣金率、经营状态、联系邮箱不在商家可改范围（strict 拒绝未知字段）；
  // 店标只接受直传资产 id，默认收款账号加密存储且只回显末四位。
  app.get("/v1/merchant/settings", async (req) => {
    const { merchant } = await requireMerchant(req);
    const domain = merchant.hostname
      ? await prisma.tenantDomain.findUnique({
          where: { hostname: merchant.hostname },
          select: { seoTitle: true, seoDescription: true, shareImageUrl: true },
        }).catch(() => null)
      : null;
    return {
      ...serializeMerchant(merchant),
      shareTitle: domain?.seoTitle ?? null,
      shareDescription: isLegalBoilerplate(domain?.seoDescription) ? null : domain?.seoDescription ?? null,
      shareImageUrl: domain?.shareImageUrl ?? null,
    };
  });

  app.patch("/v1/merchant/settings", async (req) => {
    const { auth, tenant, merchant } = await requireMerchant(req);
    assertCsrf(req, auth);
    assertMerchantActive(merchant);
    const body = z
      .object({
        name: text(120).optional(),
        contactName: text(80).optional(),
        contactPhone: optionalText(40).nullable().optional(),
        businessScope: optionalText(500).nullable().optional(),
        announcement: optionalText(500).nullable().optional(),
        defaultCarrier: optionalText(80).nullable().optional(),
        // 店标直传资产 id；null 表示移除店标。不接受 logoUrl 链接字段。
        logoAssetId: z.string().trim().min(1).max(128).nullable().optional(),
        // 分享卡片（微信/QQ）：标题/介绍/分享图，写入商家域名 SEO；留空用店铺名/简介/店标。
        shareTitle: optionalText(120).nullable().optional(),
        shareDescription: optionalText(300).nullable().optional(),
        shareImageAssetId: z.string().trim().min(1).max(128).nullable().optional(),
        // 默认收款：整体设置或整体清除（null），不做部分更新，
        // 避免方式/户名/账号三者不一致。
        payout: z
          .object({
            method: z.enum(["BANK", "ALIPAY", "WECHAT"]),
            accountName: text(80),
            account: z.string().trim().min(4).max(64),
          })
          .strict()
          .nullable()
          .optional(),
      })
      .strict()
      .refine((value) => Object.keys(value).length > 0, "至少提供一个要更新的字段")
      .parse(req.body);
    if (isLegalBoilerplate(body.shareDescription)) {
      throw badRequest("分享介绍不能填写隐私政策或服务条款内容，请填写店铺介绍");
    }
    let resolvedShareImageUrl: string | null | undefined;
    const updated = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const data: Record<string, unknown> = {};
      if (body.name !== undefined) data.name = body.name;
      if (body.contactName !== undefined) data.contactName = body.contactName;
      if (body.contactPhone !== undefined) data.contactPhone = body.contactPhone ?? null;
      if (body.businessScope !== undefined) data.businessScope = body.businessScope ?? null;
      if (body.announcement !== undefined) data.announcement = body.announcement ?? null;
      if (body.defaultCarrier !== undefined) data.defaultCarrier = body.defaultCarrier ?? null;
      if (body.logoAssetId !== undefined) {
        data.logoUrl = body.logoAssetId
          ? (await resolveOwnImageAssets(tx, tenant.id, auth.user.id, [body.logoAssetId]))[0]
              .publicUrl
          : null;
      }
      if (body.payout !== undefined) {
        if (body.payout === null) {
          data.payoutMethod = null;
          data.payoutAccountName = null;
          data.encryptedPayoutAccount = null;
          data.payoutAccountLast4 = null;
        } else {
          data.payoutMethod = body.payout.method;
          data.payoutAccountName = body.payout.accountName;
          data.encryptedPayoutAccount = encryptSecret(
            body.payout.account,
            config.dataEncryptionKeyring,
            "merchant-payout-account",
          );
          data.payoutAccountLast4 = body.payout.account.slice(-4);
        }
      }
      const updatedMerchant = await tx.merchant.update({ where: { id: merchant.id }, data });
      if (
        merchant.hostname &&
        (body.shareTitle !== undefined ||
          body.shareDescription !== undefined ||
          body.shareImageAssetId !== undefined)
      ) {
        const shareImageUrl =
          body.shareImageAssetId === undefined
            ? undefined
            : body.shareImageAssetId
              ? (await resolveOwnImageAssets(tx, tenant.id, auth.user.id, [body.shareImageAssetId]))[0]
                  .publicUrl
              : null;
        resolvedShareImageUrl = shareImageUrl;
      }
      return updatedMerchant;
    });
    if (
      merchant.hostname &&
      (body.shareTitle !== undefined ||
        body.shareDescription !== undefined ||
        body.shareImageAssetId !== undefined)
    ) {
      // 商家域名记录归属商家子租户，平台租户事务的隔离规则会拦截；
      // 商家身份已校验，只按其自有 hostname 更新分享字段。
      await prisma.tenantDomain.updateMany({
        where: { hostname: merchant.hostname },
        data: {
          ...(body.shareTitle !== undefined ? { seoTitle: body.shareTitle ?? null } : {}),
          ...(body.shareDescription !== undefined
            ? { seoDescription: body.shareDescription ?? null }
            : {}),
          ...(resolvedShareImageUrl !== undefined ? { shareImageUrl: resolvedShareImageUrl } : {}),
        },
      });
    }
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant.settings_updated", "Merchant", merchant.id, {
      merchantId: merchant.id,
      changedFields: Object.keys(body),
    });
    const domain = updated.hostname
      ? await prisma.tenantDomain.findUnique({
          where: { hostname: updated.hostname },
          select: { seoTitle: true, seoDescription: true, shareImageUrl: true },
        }).catch(() => null)
      : null;
    return {
      ...serializeMerchant(updated),
      shareTitle: domain?.seoTitle ?? null,
      shareDescription: isLegalBoilerplate(domain?.seoDescription) ? null : domain?.seoDescription ?? null,
      shareImageUrl: domain?.shareImageUrl ?? null,
    };
  });

  app.get("/v1/merchant/overview", async (req) => {
    const { tenant, merchant } = await requireMerchant(req);
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [products, items, balances, pendingWithdrawals] = await Promise.all([
        tx.product.findMany({
          where: { tenantId: tenant.id, merchantId: merchant.id },
          select: { id: true, name: true, status: true, stock: true, priceMinor: true, currency: true },
        }),
        tx.orderItem.findMany({
          where: merchantOrderItemWhere(tenant.id, merchant.id),
          select: { orderId: true, productId: true, productName: true, lineTotalMinor: true, quantity: true },
          take: 5000,
        }),
        merchantBalances(tx, tenant.id, merchant.id),
        tx.merchantWithdrawal.count({
          where: { tenantId: tenant.id, merchantId: merchant.id, status: "PENDING" },
        }),
      ]);
      const orderIds = [...new Set(items.map((item: any) => item.orderId as string))];
      const orders = orderIds.length
        ? await tx.order.findMany({
            where: { tenantId: tenant.id, id: { in: orderIds } },
            select: { id: true, status: true, createdAt: true },
          })
        : [];
      const settleable = new Set(
        orders
          .filter((order: any) => SETTLEABLE_ORDER_STATUSES.includes(order.status))
          .map((order: any) => order.id),
      );
      const paidItems = items.filter((item: any) => settleable.has(item.orderId));
      const countBy = (status: string) =>
        products.filter((product: any) => product.status === status).length;
      // 客户中心工作台概览卡片口径：已付款订单的自有明细销售额。
      const now = new Date();
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
      const paidOrders = orders.filter((order: any) => settleable.has(order.id));
      const grossFor = (since: Date) => {
        const ids = new Set(
          paidOrders
            .filter((order: any) => new Date(order.createdAt) >= since)
            .map((order: any) => order.id),
        );
        return {
          orders: ids.size,
          salesMinor: items
            .filter((item: any) => ids.has(item.orderId))
            .reduce((sum: number, item: any) => sum + item.lineTotalMinor, 0),
        };
      };
      const today = grossFor(startOfToday);
      const month = grossFor(startOfMonth);
      const primaryBalance = balances.find((row) => row.currency === "CNY") ?? balances[0];
      const recentOrders = (await merchantOrders(tx, tenant.id, merchant.id)).slice(0, 5);
      // 近 7 日销售趋势（含今天，本地日期口径与今日/本月一致）。
      const trend = Array.from({ length: 7 }, (_, index) => {
        const day = new Date(startOfToday);
        day.setDate(day.getDate() - (6 - index));
        const next = new Date(day);
        next.setDate(next.getDate() + 1);
        const ids = new Set(
          paidOrders
            .filter((order: any) => {
              const at = new Date(order.createdAt);
              return at >= day && at < next;
            })
            .map((order: any) => order.id),
        );
        return {
          date: `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`,
          orders: ids.size,
          salesMinor: items
            .filter((item: any) => ids.has(item.orderId))
            .reduce((sum: number, item: any) => sum + item.lineTotalMinor, 0),
        };
      });
      // 热销商品（已付款明细聚合，前 5）与低库存提醒（在售且库存 <=5，
      // 不限库存哨兵值不计）。
      const topByProduct = new Map<string, { productId: string; name: string; quantity: number; salesMinor: number }>();
      for (const item of paidItems) {
        const row = topByProduct.get(item.productId) ?? {
          productId: item.productId,
          name: item.productName,
          quantity: 0,
          salesMinor: 0,
        };
        row.quantity += item.quantity;
        row.salesMinor += item.lineTotalMinor;
        topByProduct.set(item.productId, row);
      }
      const topProducts = [...topByProduct.values()]
        .sort((a, b) => b.salesMinor - a.salesMinor)
        .slice(0, 5);
      const lowStockProducts = products
        .filter((product: any) => product.status === "ACTIVE" && product.stock <= 5)
        .map((product: any) => ({ id: product.id, name: product.name, stock: product.stock }));
      const orderStatusCounts: Record<string, number> = {};
      for (const order of orders) {
        orderStatusCounts[order.status] = (orderStatusCounts[order.status] ?? 0) + 1;
      }
      return {
        trend,
        topProducts,
        lowStockProducts,
        orderStatusCounts,
        summary: {
          todaySalesMinor: today.salesMinor,
          todayOrders: today.orders,
          monthSalesMinor: month.salesMinor,
          monthOrders: month.orders,
          totalSalesMinor: paidItems.reduce(
            (sum: number, item: any) => sum + item.lineTotalMinor,
            0,
          ),
          totalOrders: orderIds.length,
          pendingShipOrders: orders.filter((order: any) => order.status === "PAID").length,
          productCount: products.length,
          onSaleProductCount: countBy("ACTIVE"),
          currency: primaryBalance?.currency ?? "CNY",
        },
        balance: {
          availableMinor: primaryBalance?.availableMinor ?? 0,
          frozenMinor: primaryBalance?.withdrawalHeldMinor ?? 0,
          pendingMinor: primaryBalance?.pendingSettlementNetMinor ?? 0,
          withdrawnMinor: primaryBalance?.withdrawalPaidMinor ?? 0,
          currency: primaryBalance?.currency ?? "CNY",
        },
        recentOrders,
        merchant: serializeMerchant(merchant),
        products: {
          total: products.length,
          active: countBy("ACTIVE"),
          draft: countBy("DRAFT"),
          archived: countBy("ARCHIVED"),
        },
        orders: {
          total: orderIds.length,
          paid: settleable.size,
          paidGrossMinor: paidItems.reduce(
            (sum: number, item: any) => sum + item.lineTotalMinor,
            0,
          ),
          paidItemCount: paidItems.reduce(
            (sum: number, item: any) => sum + item.quantity,
            0,
          ),
        },
        balances,
        pendingWithdrawals,
      };
    });
  });

  app.get("/v1/merchant/products", async (req) => {
    const { tenant, merchant } = await requireMerchant(req);
    const query = pageQuery
      .extend({
        status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]).optional(),
        q: z.string().trim().max(100).optional(),
      })
      .parse(req.query);
    const where: Record<string, unknown> = { tenantId: tenant.id, merchantId: merchant.id };
    if (query.status) where.status = query.status;
    if (query.q) where.name = { contains: query.q, mode: "insensitive" };
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [items, total] = await Promise.all([
        tx.product.findMany({
          where,
          include: {
            images: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] },
            category: { select: { id: true, name: true } },
          },
          orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }],
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
        tx.product.count({ where }),
      ]);
      return { items, total, page: query.page, pageSize: query.pageSize };
    });
  });

  app.post("/v1/merchant/products", async (req, reply) => {
    const { auth, tenant, merchant } = await requireMerchant(req);
    assertCsrf(req, auth);
    assertMerchantActive(merchant);
    const body = createProductSchema.parse(req.body);
    if (
      body.compareAtPriceMinor !== undefined &&
      body.compareAtPriceMinor !== null &&
      body.compareAtPriceMinor < body.priceMinor
    ) {
      throw badRequest("划线价不能低于售价");
    }
    const suffix = randomBytes(4).toString("hex");
    try {
      const product = await withTenantTransaction(prisma, tenant.id, async (tx) => {
        if (body.categoryId) {
          const category = await tx.category.findFirst({
            where: { id: body.categoryId, tenantId: tenant.id },
            select: { id: true },
          });
          if (!category) throw badRequest("商品分类不存在或不属于当前店铺");
        }
        const images = await resolveOwnImageAssets(
          tx, tenant.id, auth.user.id, body.imageAssetIds ?? [],
        );
        const created = await tx.product.create({
          data: {
            tenantId: tenant.id,
            merchantId: merchant.id,
            categoryId: body.categoryId ?? null,
            sku: body.sku ?? `MRC-${suffix.toUpperCase()}`,
            slug: body.slug ?? `mrc-${suffix}`,
            name: body.name,
            description: body.description ?? null,
            kind: body.kind,
            fulfillmentMode: body.fulfillmentMode,
            status: body.submitForReview ? "ACTIVE" : body.status,
            priceMinor: body.priceMinor,
            compareAtPriceMinor: body.compareAtPriceMinor ?? null,
            currency: body.currency,
            stock: body.stock ?? 999999999,
            sortOrder: body.sortOrder,
          },
        });
        await replaceProductImages(tx, tenant.id, created.id, created.name, images);
        return { ...created, images: images.map((image, index) => ({
          id: image.id, url: image.publicUrl, altText: created.name,
          isPrimary: index === 0, sortOrder: index,
        })) };
      });
      await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant_product.created", "Product", product.id, {
        merchantId: merchant.id,
        sku: product.sku,
      });
      return reply.code(201).send(product);
    } catch (error: any) {
      if (error?.code === "P2002") throw conflict("SKU 或 slug 已被本店商品占用，请更换后重试");
      throw error;
    }
  });

  async function ownProduct(tx: any, tenantId: string, merchantId: string, productId: string) {
    const product = await tx.product.findFirst({
      where: { id: productId, tenantId, merchantId },
      include: {
        images: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] },
        category: { select: { id: true, name: true } },
      },
    });
    if (!product) throw notFound("商品不存在或不属于你的商家");
    return product;
  }

  app.get("/v1/merchant/products/:id", async (req) => {
    const { tenant, merchant } = await requireMerchant(req);
    const params = z.object({ id: text(128) }).parse(req.params);
    return withTenantTransaction(prisma, tenant.id, (tx) =>
      ownProduct(tx, tenant.id, merchant.id, params.id),
    );
  });

  app.patch("/v1/merchant/products/:id", async (req) => {
    const { auth, tenant, merchant } = await requireMerchant(req);
    assertCsrf(req, auth);
    assertMerchantActive(merchant);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = updateProductSchema.parse(req.body);
    try {
      const product = await withTenantTransaction(prisma, tenant.id, async (tx) => {
        const existing = await ownProduct(tx, tenant.id, merchant.id, params.id);
        if (body.categoryId) {
          const category = await tx.category.findFirst({
            where: { id: body.categoryId, tenantId: tenant.id },
            select: { id: true },
          });
          if (!category) throw badRequest("商品分类不存在或不属于当前店铺");
        }
        const priceMinor = body.priceMinor ?? existing.priceMinor;
        const compareAtPriceMinor =
          body.compareAtPriceMinor === undefined
            ? existing.compareAtPriceMinor
            : body.compareAtPriceMinor;
        if (compareAtPriceMinor !== null && compareAtPriceMinor !== undefined && compareAtPriceMinor < priceMinor) {
          throw badRequest("划线价不能低于售价");
        }
        const nextStock = body.stock === undefined ? undefined : body.stock ?? 999999999;
        if (nextStock !== undefined && nextStock < existing.reservedStock) {
          throw badRequest("库存不能低于已预留库存");
        }
        const { imageAssetIds, submitForReview, stock: _stock, ...rest } = body;
        const images = imageAssetIds === undefined
          ? undefined
          : await resolveOwnImageAssets(tx, tenant.id, auth.user.id, imageAssetIds);
        const updated = await tx.product.update({
          where: { id: existing.id },
          data: {
            ...rest,
            ...(nextStock === undefined ? {} : { stock: nextStock }),
            ...(submitForReview ? { status: "ACTIVE" as const } : {}),
          },
        });
        if (images !== undefined) {
          await replaceProductImages(tx, tenant.id, existing.id, updated.name, images);
        }
        if (nextStock !== undefined && nextStock !== existing.stock) {
          await tx.inventoryLedger.create({
            data: {
              tenantId: tenant.id,
              productId: existing.id,
              deltaStock: nextStock - existing.stock,
              reason: "MERCHANT_ADJUSTMENT",
              referenceType: "MERCHANT",
              referenceId: merchant.id,
            },
          });
        }
        return images === undefined
          ? updated
          : { ...updated, images: images.map((image, index) => ({
              id: image.id, url: image.publicUrl, altText: updated.name,
              isPrimary: index === 0, sortOrder: index,
            })) };
      });
      await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant_product.updated", "Product", product.id, {
        merchantId: merchant.id,
        status: product.status,
      });
      return product;
    } catch (error: any) {
      if (error?.code === "P2002") throw conflict("SKU 或 slug 已被本店商品占用，请更换后重试");
      throw error;
    }
  });

  // submit/offline 为客户中心工作台别名：商家商品直接上架/下架，
  // 不经商品审核流（与 publish/unpublish 完全同义）。
  for (const [action, from, to] of [
    ["publish", ["DRAFT"], "ACTIVE"],
    ["submit", ["DRAFT"], "ACTIVE"],
    ["unpublish", ["ACTIVE", "ARCHIVED"], "DRAFT"],
    ["offline", ["ACTIVE", "ARCHIVED"], "DRAFT"],
  ] as const) {
    app.post(`/v1/merchant/products/:id/${action}`, async (req) => {
      const { auth, tenant, merchant } = await requireMerchant(req);
      assertCsrf(req, auth);
      assertMerchantActive(merchant);
      const params = z.object({ id: text(128) }).parse(req.params);
      const product = await withTenantTransaction(prisma, tenant.id, async (tx) => {
        const existing = await ownProduct(tx, tenant.id, merchant.id, params.id);
        if (!(from as readonly string[]).includes(existing.status)) {
          throw conflict(
            to === "ACTIVE"
              ? `商品状态为 ${existing.status}，只有下架（DRAFT）商品可上架`
              : `商品状态为 ${existing.status}，无需下架`,
          );
        }
        return tx.product.update({ where: { id: existing.id }, data: { status: to } });
      });
      await writeTenantAudit(
        prisma,
        tenant.id,
        auth.user.id,
        to === "ACTIVE" ? "merchant_product.published" : "merchant_product.unpublished",
        "Product",
        product.id,
        { merchantId: merchant.id },
      );
      return product;
    });
  }

  app.delete("/v1/merchant/products/:id", async (req) => {
    const { auth, tenant, merchant } = await requireMerchant(req);
    assertCsrf(req, auth);
    assertMerchantActive(merchant);
    const params = z.object({ id: text(128) }).parse(req.params);
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const product = await ownProduct(tx, tenant.id, merchant.id, params.id);
      const [orderItemCount, cartItemCount] = await Promise.all([
        tx.orderItem.count({ where: { tenantId: tenant.id, productId: product.id } }),
        tx.cartItem.count({ where: { tenantId: tenant.id, productId: product.id } }),
      ]);
      if (orderItemCount + cartItemCount > 0 || product.reservedStock > 0) {
        const archived = await tx.product.update({
          where: { id: product.id },
          data: { status: "ARCHIVED" },
        });
        return {
          deleted: false,
          archived: true,
          product: archived,
          message: "商品已有订单或关联数据，已归档下架，历史记录保留",
        };
      }
      await tx.productImage.deleteMany({ where: { tenantId: tenant.id, productId: product.id } });
      await tx.inventoryLedger.deleteMany({ where: { tenantId: tenant.id, productId: product.id } });
      await tx.productVariant.deleteMany({ where: { tenantId: tenant.id, productId: product.id } });
      await tx.product.delete({ where: { id: product.id } });
      return { deleted: true, archived: false, product, message: "商品已删除" };
    });
    await writeTenantAudit(
      prisma,
      tenant.id,
      auth.user.id,
      result.deleted ? "merchant_product.deleted" : "merchant_product.archived",
      "Product",
      params.id,
      { merchantId: merchant.id },
    );
    return result;
  });

  /** 商家订单视图：只含自有明细与自有小计，不暴露整单金额与他人商品。 */
  function presentMerchantOrder(order: any, items: any[], note: any) {
    return {
      id: order.id,
      orderNo: order.orderNo,
      status: order.status,
      email: order.email,
      shippingAddress: order.shippingAddress ?? null,
      currency: order.currency,
      merchantSubtotalMinor: items.reduce((sum, item) => sum + item.lineTotalMinor, 0),
      // 工作台别名：totalMinor 在商家视图中即自有明细小计，不含他人商品。
      totalMinor: items.reduce((sum, item) => sum + item.lineTotalMinor, 0),
      merchantAmountMinor: items.reduce((sum, item) => sum + item.lineTotalMinor, 0),
      buyerEmail: order.email,
      carrier: note?.carrier ?? null,
      trackingNo: note?.trackingNumber ?? null,
      items: items.map((item) => ({
        id: item.id,
        productId: item.productId,
        productSku: item.productSku,
        productName: item.productName,
        variantName: item.variantName ?? null,
        quantity: item.quantity,
        unitPriceMinor: item.unitPriceMinor,
        lineTotalMinor: item.lineTotalMinor,
      })),
      shippingNote: note
        ? { note: note.note, carrier: note.carrier, trackingNumber: note.trackingNumber, updatedAt: note.updatedAt }
        : null,
      paidAt: order.paidAt ?? null,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    };
  }

  async function merchantOrders(tx: any, tenantId: string, merchantId: string) {
    const items = await tx.orderItem.findMany({
      where: merchantOrderItemWhere(tenantId, merchantId),
      orderBy: { createdAt: "desc" },
      take: 5000,
    });
    const byOrder = new Map<string, any[]>();
    for (const item of items) {
      byOrder.set(item.orderId, [...(byOrder.get(item.orderId) ?? []), item]);
    }
    const orderIds = [...byOrder.keys()];
    const [orders, notes] = await Promise.all([
      orderIds.length
        ? tx.order.findMany({
            where: { tenantId, id: { in: orderIds } },
            orderBy: { createdAt: "desc" },
          })
        : [],
      tx.merchantOrderNote.findMany({ where: { tenantId, merchantId } }),
    ]);
    const noteByOrder = new Map(notes.map((note: any) => [note.orderId, note]));
    return orders.map((order: any) =>
      presentMerchantOrder(order, byOrder.get(order.id) ?? [], noteByOrder.get(order.id)),
    );
  }

  // 商家卡密库存：只管自己商品，导入/生成后自动同步可售库存。
  app.get("/v1/merchant/card-keys/summary", async (req) => {
    const { tenant, merchant } = await requireMerchant(req);
    const items = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const products = await tx.product.findMany({
        where: { tenantId: tenant.id, merchantId: merchant.id, kind: "CARD_KEY" },
        select: { id: true, name: true, sku: true, stock: true, reservedStock: true, status: true },
        orderBy: { createdAt: "desc" },
      });
      const groups = products.length
        ? await tx.cardKey.groupBy({
            by: ["productId", "variantId", "status"],
            where: { tenantId: tenant.id, productId: { in: products.map((item) => item.id) } },
            _count: { _all: true },
          })
        : [];
      return products.map((product) => ({
        ...product,
        counts: Object.fromEntries(
          groups
            .filter((group) => group.productId === product.id)
            .map((group) => [group.status, group._count._all]),
        ),
      }));
    });
    return { items };
  });

  app.post("/v1/merchant/card-keys/import", async (req, reply) => {
    const { auth, tenant, merchant } = await requireMerchant(req);
    assertCsrf(req, auth);
    assertMerchantActive(merchant);
    const body = z.object({
      productId: text(128),
      variantId: text(128).optional(),
      values: z.array(z.string().trim().min(4).max(500)).min(1).max(1000),
      expiresAt: z.string().datetime().optional(),
    }).parse(req.body);
    const result = await withTenantTransaction(prisma, tenant.id, (tx) =>
      importCardKeys(tx, config, tenant.id, { ...body, merchantId: merchant.id }),
    );
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant.card_keys.imported", "Product", body.productId, result);
    return reply.code(201).send(result);
  });

  app.post("/v1/merchant/card-keys/generate", async (req, reply) => {
    const { auth, tenant, merchant } = await requireMerchant(req);
    assertCsrf(req, auth);
    assertMerchantActive(merchant);
    const body = cardKeyGenerateSchema.parse(req.body);
    const result = await withTenantTransaction(prisma, tenant.id, (tx) =>
      generateCardKeys(tx, config, tenant.id, { ...body, merchantId: merchant.id }),
    );
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant.card_keys.generated", "Product", body.productId, {
      generated: result.generated,
      prefix: body.prefix ?? null,
      length: body.length,
      exportedOnce: body.exportOnce,
    });
    return reply.code(201).send(result);
  });

  app.post("/v1/merchant/card-keys/delete-unused", async (req) => {
    const { auth, tenant, merchant } = await requireMerchant(req);
    assertCsrf(req, auth);
    assertMerchantActive(merchant);
    const body = z.object({ productId: text(128) }).parse(req.body);
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const product = await tx.product.findFirst({
        where: { id: body.productId, tenantId: tenant.id, merchantId: merchant.id },
        select: { id: true },
      });
      if (!product) throw notFound("商品不存在");
      const deleted = await tx.cardKey.deleteMany({
        where: { tenantId: tenant.id, productId: body.productId, status: "AVAILABLE", orderItemId: null },
      });
      const variants = await tx.productVariant.findMany({
        where: { tenantId: tenant.id, productId: body.productId },
        select: { id: true },
      });
      await syncCardKeyStock(tx, tenant.id, body.productId, null);
      for (const variant of variants) await syncCardKeyStock(tx, tenant.id, body.productId, variant.id);
      return deleted;
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant.card_keys.deleted_unused", "Product", body.productId, { count: result.count });
    return { deleted: result.count };
  });

  app.get("/v1/merchant/orders", async (req) => {
    const { tenant, merchant } = await requireMerchant(req);
    const query = pageQuery
      .extend({
        status: z
          .enum(["PENDING_PAYMENT", "PAID", "PROCESSING", "FULFILLED", "CANCELLED", "EXPIRED", "REFUNDED", "PARTIALLY_REFUNDED"])
          .optional(),
        q: z.string().trim().max(100).optional(),
      })
      .parse(req.query);
    const all = await withTenantTransaction(prisma, tenant.id, (tx) =>
      merchantOrders(tx, tenant.id, merchant.id),
    );
    let filtered = query.status ? all.filter((order: any) => order.status === query.status) : all;
    if (query.q) {
      const keyword = query.q.toLowerCase();
      filtered = filtered.filter(
        (order: any) =>
          order.orderNo.toLowerCase().includes(keyword) ||
          order.email.toLowerCase().includes(keyword),
      );
    }
    const start = (query.page - 1) * query.pageSize;
    return {
      items: filtered.slice(start, start + query.pageSize),
      total: filtered.length,
      page: query.page,
      pageSize: query.pageSize,
    };
  });

  app.get("/v1/merchant/orders/:id", async (req) => {
    const { tenant, merchant } = await requireMerchant(req);
    const params = z.object({ id: text(128) }).parse(req.params);
    const all = await withTenantTransaction(prisma, tenant.id, (tx) =>
      merchantOrders(tx, tenant.id, merchant.id),
    );
    const order = all.find((item: any) => item.id === params.id);
    if (!order) throw notFound("订单不存在或不含你的商品");
    return order;
  });

  app.put("/v1/merchant/orders/:id/shipping-note", async (req) => {
    const { auth, tenant, merchant } = await requireMerchant(req);
    assertCsrf(req, auth);
    assertMerchantActive(merchant);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z
      .object({
        note: optionalText(1000),
        carrier: optionalText(80),
        trackingNumber: optionalText(80),
      })
      .strict()
      .refine((value) => Object.keys(value).length > 0, "至少填写备注、承运商或运单号之一")
      .parse(req.body);
    const note = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const ownItem = await tx.orderItem.findFirst({
        where: { ...merchantOrderItemWhere(tenant.id, merchant.id), orderId: params.id },
        select: { id: true },
      });
      if (!ownItem) throw notFound("订单不存在或不含你的商品");
      const existing = await tx.merchantOrderNote.findFirst({
        where: { tenantId: tenant.id, merchantId: merchant.id, orderId: params.id },
      });
      const data = {
        note: body.note ?? null,
        carrier: body.carrier ?? null,
        trackingNumber: body.trackingNumber ?? null,
      };
      return existing
        ? tx.merchantOrderNote.update({ where: { id: existing.id }, data })
        : tx.merchantOrderNote.create({
            data: { tenantId: tenant.id, merchantId: merchant.id, orderId: params.id, ...data },
          });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant_order.shipping_note", "Order", params.id, {
      merchantId: merchant.id,
      hasTrackingNumber: Boolean(note.trackingNumber),
    });
    return note;
  });

  // 工作台「发货」别名：只登记承运商/运单号到商家发货备注，
  // 不改变订单状态与平台履约流程（订单只读 + 发货备注）。
  app.post("/v1/merchant/orders/:id/ship", async (req) => {
    const { auth, tenant, merchant } = await requireMerchant(req);
    assertCsrf(req, auth);
    assertMerchantActive(merchant);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z
      .object({
        note: optionalText(1000),
        carrier: optionalText(80),
        trackingNo: optionalText(80),
        trackingNumber: optionalText(80),
      })
      .strict()
      .parse(req.body ?? {});
    const note = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const ownItem = await tx.orderItem.findFirst({
        where: { ...merchantOrderItemWhere(tenant.id, merchant.id), orderId: params.id },
        select: { id: true },
      });
      if (!ownItem) throw notFound("订单不存在或不含你的商品");
      const existing = await tx.merchantOrderNote.findFirst({
        where: { tenantId: tenant.id, merchantId: merchant.id, orderId: params.id },
      });
      const data = {
        note: body.note ?? existing?.note ?? null,
        // 未填承运商时用设置页默认承运商，商家日常发货少填一项。
        carrier: body.carrier ?? existing?.carrier ?? merchant.defaultCarrier ?? null,
        trackingNumber: body.trackingNumber ?? body.trackingNo ?? existing?.trackingNumber ?? null,
      };
      return existing
        ? tx.merchantOrderNote.update({ where: { id: existing.id }, data })
        : tx.merchantOrderNote.create({
            data: { tenantId: tenant.id, merchantId: merchant.id, orderId: params.id, ...data },
          });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant_order.shipping_note", "Order", params.id, {
      merchantId: merchant.id,
      hasTrackingNumber: Boolean(note.trackingNumber),
    });
    return { ...note, trackingNo: note.trackingNumber };
  });

  app.get("/v1/merchant/settlements", async (req) => {
    const { tenant, merchant } = await requireMerchant(req);
    const query = pageQuery
      .extend({ status: z.enum(["PENDING", "APPROVED", "REJECTED"]).optional() })
      .parse(req.query);
    const where: Record<string, unknown> = { tenantId: tenant.id, merchantId: merchant.id };
    if (query.status) where.status = query.status;
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [items, total, balances] = await Promise.all([
        tx.merchantSettlement.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
        tx.merchantSettlement.count({ where }),
        merchantBalances(tx, tenant.id, merchant.id),
      ]);
      const primary = balances.find((row) => row.currency === "CNY") ?? balances[0];
      return {
        items,
        total,
        page: query.page,
        pageSize: query.pageSize,
        balances,
        summary: {
          availableMinor: primary?.availableMinor ?? 0,
          frozenMinor: primary?.withdrawalHeldMinor ?? 0,
          pendingMinor: primary?.pendingSettlementNetMinor ?? 0,
          withdrawnMinor: primary?.withdrawalPaidMinor ?? 0,
          currency: primary?.currency ?? "CNY",
        },
      };
    });
  });

  /** 结算佣金流水：结算单（收入/佣金/净额）与提现（支出）合并时间线。 */
  app.get("/v1/merchant/ledger", async (req) => {
    const { tenant, merchant } = await requireMerchant(req);
    const query = pageQuery.parse(req.query);
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [settlements, withdrawals, balances] = await Promise.all([
        tx.merchantSettlement.findMany({
          where: { tenantId: tenant.id, merchantId: merchant.id },
          orderBy: { createdAt: "desc" },
          take: 500,
        }),
        tx.merchantWithdrawal.findMany({
          where: { tenantId: tenant.id, merchantId: merchant.id },
          orderBy: { createdAt: "desc" },
          take: 500,
        }),
        merchantBalances(tx, tenant.id, merchant.id),
      ]);
      const entries = [
        ...settlements.map((item: any) => ({
          id: item.id,
          type: "SETTLEMENT",
          status: item.status,
          orderNo: item.orderNo,
          grossMinor: item.grossMinor,
          commissionRateBps: item.commissionRateBps,
          commissionMinor: item.commissionMinor,
          amountMinor: item.netMinor,
          currency: item.currency,
          createdAt: item.createdAt,
        })),
        ...withdrawals.map((item: any) => ({
          id: item.id,
          type: "WITHDRAWAL",
          status: item.status,
          orderNo: null,
          grossMinor: null,
          commissionRateBps: null,
          commissionMinor: null,
          amountMinor: -item.amountMinor,
          currency: item.currency,
          createdAt: item.createdAt,
        })),
      ].sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
      const start = (query.page - 1) * query.pageSize;
      return {
        items: entries.slice(start, start + query.pageSize),
        total: entries.length,
        page: query.page,
        pageSize: query.pageSize,
        balances,
      };
    });
  });

  app.get("/v1/merchant/withdrawals", async (req) => {
    const { tenant, merchant } = await requireMerchant(req);
    const query = pageQuery
      .extend({
        status: z.enum(["PENDING", "APPROVED", "PAID", "REJECTED", "CANCELLED"]).optional(),
      })
      .parse(req.query);
    const where: Record<string, unknown> = { tenantId: tenant.id, merchantId: merchant.id };
    if (query.status) where.status = query.status;
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [items, total, balances] = await Promise.all([
        tx.merchantWithdrawal.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
        tx.merchantWithdrawal.count({ where }),
        merchantBalances(tx, tenant.id, merchant.id),
      ]);
      return {
        items: items.map(serializeWithdrawal),
        total,
        page: query.page,
        pageSize: query.pageSize,
        balances,
      };
    });
  });

  app.post("/v1/merchant/withdrawals", async (req, reply) => {
    const { auth, tenant, merchant } = await requireMerchant(req);
    assertCsrf(req, auth);
    assertMerchantActive(merchant);
    // 兼容工作台字段命名（method/accountName/accountNo），归一后统一校验。
    // 收款信息三者要么全填（本次指定账号），要么全不填（复用设置页的
    // 默认收款账号，服务端复制密文不解密）；部分填写直接拒绝。
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const payoutInput = {
      payoutMethod: raw.payoutMethod ?? raw.method,
      payoutAccountName: raw.payoutAccountName ?? raw.accountName,
      payoutAccount: raw.payoutAccount ?? raw.accountNo,
    };
    const filled = Object.values(payoutInput).filter(
      (value) => value !== undefined && value !== null && value !== "",
    ).length;
    if (filled !== 0 && filled !== 3) {
      throw badRequest("收款方式、收款人姓名与收款账号须同时填写，或全部留空使用默认收款账号");
    }
    const useDefaultPayout = filled === 0;
    if (
      useDefaultPayout &&
      !(merchant.payoutMethod && merchant.payoutAccountName &&
        merchant.encryptedPayoutAccount && merchant.payoutAccountLast4)
    ) {
      throw badRequest("尚未设置默认收款账号，请填写本次收款信息，或先到设置页保存默认收款账号");
    }
    const body = z
      .object({
        amountMinor: z.number().int().positive().max(2_147_483_647),
        currency: z.string().trim().toUpperCase().length(3).default("CNY"),
        payoutMethod: z.enum(["BANK", "ALIPAY", "WECHAT"]),
        payoutAccountName: text(80),
        payoutAccount: z.string().trim().min(4).max(64).optional(),
      })
      .strict()
      .parse({
        amountMinor: raw.amountMinor,
        currency: raw.currency,
        payoutMethod: useDefaultPayout ? merchant.payoutMethod : payoutInput.payoutMethod,
        payoutAccountName: useDefaultPayout
          ? merchant.payoutAccountName
          : payoutInput.payoutAccountName,
        payoutAccount: useDefaultPayout ? undefined : payoutInput.payoutAccount,
      });
    const withdrawal = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      // 同商家提现串行化，防止并发申请共同超支可提现余额。
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`merchant-withdrawal:${tenant.id}:${merchant.id}`}))`;
      const balances = await merchantBalances(tx, tenant.id, merchant.id);
      const available =
        balances.find((row) => row.currency === body.currency)?.availableMinor ?? 0;
      if (body.amountMinor > available) {
        throw badRequest(
          `可提现余额不足：${body.currency} 可提现 ${available} 分，申请 ${body.amountMinor} 分`,
        );
      }
      return tx.merchantWithdrawal.create({
        data: {
          tenantId: tenant.id,
          merchantId: merchant.id,
          amountMinor: body.amountMinor,
          currency: body.currency,
          payoutMethod: body.payoutMethod,
          payoutAccountName: body.payoutAccountName,
          encryptedPayoutAccount: body.payoutAccount
            ? encryptSecret(
                body.payoutAccount,
                config.dataEncryptionKeyring,
                "merchant-payout-account",
              )
            : merchant.encryptedPayoutAccount,
          payoutAccountLast4: body.payoutAccount
            ? body.payoutAccount.slice(-4)
            : merchant.payoutAccountLast4,
          status: "PENDING",
        },
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant_withdrawal.requested", "MerchantWithdrawal", withdrawal.id, {
      merchantId: merchant.id,
      amountMinor: withdrawal.amountMinor,
      currency: withdrawal.currency,
    });
    return reply.code(201).send(serializeWithdrawal(withdrawal));
  });

  app.post("/v1/merchant/withdrawals/:id/cancel", async (req) => {
    const { auth, tenant, merchant } = await requireMerchant(req);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const withdrawal = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.merchantWithdrawal.findFirst({
        where: { id: params.id, tenantId: tenant.id, merchantId: merchant.id },
      });
      if (!existing) throw notFound("提现申请不存在");
      if (existing.status !== "PENDING") {
        throw conflict(`提现状态为 ${existing.status}，只有待审核申请可取消`);
      }
      return tx.merchantWithdrawal.update({
        where: { id: existing.id },
        data: { status: "CANCELLED" },
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant_withdrawal.cancelled", "MerchantWithdrawal", withdrawal.id, {
      merchantId: merchant.id,
    });
    return serializeWithdrawal(withdrawal);
  });

  // ------------------------------------------------------------------
  // 店铺管理员：商家列表/详情/配置/冻结恢复/结算与提现审核
  // ------------------------------------------------------------------

  // 后台商家管理页别名接口（与下方主接口同义同权限）：
  // stats/applications/review/commission/settlements/withdrawals。
  app.get("/v1/admin/merchants/stats", async (req) => {
    const { tenant } = await admin(req, ["settings.manage", "finance.read"]);
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const since30d = new Date(Date.now() - 30 * 24 * 3600 * 1000);
      const [
        merchants, pendingApplications, settlements, pendingWithdrawals,
        productCount, onSaleProductCount, orderItems, pendingSettlements,
        paidWithdrawals, recentSettlements, withDomain,
      ] = await Promise.all([
        tx.merchant.findMany({ where: { tenantId: tenant.id }, select: { status: true } }),
        tx.merchantApplication.count({ where: { tenantId: tenant.id, status: "PENDING" } }),
        tx.merchantSettlement.findMany({
          where: { tenantId: tenant.id, status: "APPROVED" },
          select: { grossMinor: true, commissionMinor: true, netMinor: true },
        }),
        tx.merchantWithdrawal.findMany({
          where: { tenantId: tenant.id, status: "PENDING" },
          select: { amountMinor: true },
        }),
        tx.product.count({ where: { tenantId: tenant.id, merchantId: { not: null } } }),
        tx.product.count({ where: { tenantId: tenant.id, merchantId: { not: null }, status: "ACTIVE" } }),
        tx.orderItem.findMany({
          where: { tenantId: tenant.id, OR: [{ merchantId: { not: null } }, { product: { merchantId: { not: null } } }] },
          select: { orderId: true },
          take: 20000,
        }),
        tx.merchantSettlement.findMany({
          where: { tenantId: tenant.id, status: "PENDING" },
          select: { netMinor: true, grossMinor: true },
        }),
        tx.merchantWithdrawal.aggregate({
          where: { tenantId: tenant.id, status: "PAID" },
          _sum: { amountMinor: true },
          _count: true,
        }),
        tx.merchantSettlement.findMany({
          where: { tenantId: tenant.id, status: "APPROVED", createdAt: { gte: since30d } },
          select: { grossMinor: true },
        }),
        tx.merchant.count({ where: { tenantId: tenant.id, hostname: { not: null } } }),
      ]);
      return {
        totalMerchants: merchants.length,
        activeMerchants: merchants.filter((m: any) => m.status === "ACTIVE").length,
        frozenMerchants: merchants.filter((m: any) => m.status === "FROZEN").length,
        merchantsWithDomain: withDomain,
        pendingApplications,
        productCount,
        onSaleProductCount,
        orderCount: new Set(orderItems.map((x: any) => x.orderId)).size,
        totalSalesMinor: settlements.reduce((sum: number, x: any) => sum + x.grossMinor, 0),
        sales30dMinor: recentSettlements.reduce((sum: number, x: any) => sum + x.grossMinor, 0),
        totalCommissionMinor: settlements.reduce((sum: number, x: any) => sum + x.commissionMinor, 0),
        totalNetMinor: settlements.reduce((sum: number, x: any) => sum + x.netMinor, 0),
        pendingSettlements: pendingSettlements.length,
        pendingSettlementNetMinor: pendingSettlements.reduce((sum: number, x: any) => sum + x.netMinor, 0),
        pendingWithdrawals: pendingWithdrawals.length,
        pendingWithdrawalMinor: pendingWithdrawals.reduce((sum: number, x: any) => sum + x.amountMinor, 0),
        paidWithdrawals: paidWithdrawals._count ?? 0,
        paidWithdrawalMinor: paidWithdrawals._sum?.amountMinor ?? 0,
        currency: "CNY",
        scope: MERCHANT_SCOPE,
      };
    });
  });

  app.get("/v1/admin/merchants/applications", async (req) => {
    const { tenant } = await admin(req, ["settings.manage", "finance.read"]);
    const query = pageQuery
      .extend({
        status: z.enum(["PENDING", "APPROVED", "REJECTED", "FROZEN"]).optional(),
        q: z.string().trim().max(100).optional(),
      })
      .parse(req.query);
    const where: Record<string, unknown> = { tenantId: tenant.id };
    if (query.status) where.status = query.status;
    if (query.q) where.name = { contains: query.q, mode: "insensitive" };
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [items, total, merchants] = await Promise.all([
        tx.merchantApplication.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
        tx.merchantApplication.count({ where }),
        tx.merchant.findMany({ where: { tenantId: tenant.id } }),
      ]);
      const byApplication = new Map(merchants.map((m: any) => [m.applicationId, m]));
      return {
        items: items.map((item: any) => ({
          ...item,
          scope: MERCHANT_SCOPE,
          merchantId: byApplication.get(item.id)?.id ?? null,
          commissionRateBps: byApplication.get(item.id)?.commissionRateBps ?? null,
        })),
        total,
        page: query.page,
        pageSize: query.pageSize,
      };
    });
  });

  app.post("/v1/admin/merchants/applications/:id/review", async (req) => {
    const { auth, tenant } = await admin(req, ["settings.manage"]);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z
      .object({
        decision: z.enum(["APPROVED", "REJECTED", "FROZEN", "PENDING"]).optional(),
        status: z.enum(["APPROVED", "REJECTED", "FROZEN", "PENDING"]).optional(),
        reviewNote: optionalText(500),
        commissionRateBps: z.number().int().min(0).max(10000).optional(),
      })
      .strict()
      .refine((value) => value.decision ?? value.status, "必须提供审核决定")
      .parse(req.body);
    const { application, merchant, shop } = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.merchantApplication.findFirst({
        where: { id: params.id, tenantId: tenant.id },
      });
      if (!existing) throw notFound("商家申请不存在");
      const applicant = existing.userId
        ? await tx.user.findUnique({ where: { id: existing.userId }, select: { email: true } })
        : null;
      return reviewMerchantApplication(tx, {
        tenantId: tenant.id,
        parentTenant: tenant,
        application: existing,
        status: (body.decision ?? body.status) as "PENDING" | "APPROVED" | "REJECTED" | "FROZEN",
        reviewNote: body.reviewNote,
        commissionRateBps: body.commissionRateBps,
        reviewerUserId: auth.user.id,
        applicantEmail: applicant?.email ?? existing.contactEmail,
        wildcardSslReady: config.wildcardSslReady,
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant_application.reviewed", "MerchantApplication", application.id, {
      status: application.status,
      merchantId: merchant?.id ?? null,
    });
    const sslCheck = await applyAutoDomainSslForShop(prisma, shop, {
      certPath: config.wildcardSslCertPath ?? null,
      declaredReady: config.wildcardSslReady,
      actorId: auth.user.id,
    });
    return {
      ...application,
      scope: MERCHANT_SCOPE,
      merchant: merchant ? serializeMerchant(merchant) : null,
      shop: shop
        ? { ...shop, sslStatus: sslCheck?.status ?? "PENDING", sslDetail: sslCheck?.detail ?? null }
        : shop,
    };
  });

  app.patch("/v1/admin/merchants/:id/commission", async (req) => {
    const { auth, tenant } = await admin(req, ["settings.manage"]);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z
      .object({ commissionRateBps: z.number().int().min(0).max(10000) })
      .strict()
      .parse(req.body);
    const merchant = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.merchant.findFirst({ where: { id: params.id, tenantId: tenant.id } });
      if (!existing) throw notFound("商家不存在");
      return tx.merchant.update({
        where: { id: existing.id },
        data: { commissionRateBps: body.commissionRateBps },
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant.commission_updated", "Merchant", merchant.id, {
      commissionRateBps: merchant.commissionRateBps,
    });
    return serializeMerchant(merchant);
  });

  app.get("/v1/admin/merchants", async (req) => {
    const { tenant } = await admin(req, ["settings.manage", "finance.read"]);
    const query = pageQuery
      .extend({
        status: z.enum(["ACTIVE", "FROZEN"]).optional(),
        q: z.string().trim().max(100).optional(),
      })
      .parse(req.query);
    const where: Record<string, unknown> = { tenantId: tenant.id };
    if (query.status) where.status = query.status;
    if (query.q) {
      where.OR = [
        { name: { contains: query.q, mode: "insensitive" } },
        { contactName: { contains: query.q, mode: "insensitive" } },
        { contactEmail: { contains: query.q, mode: "insensitive" } },
        { hostname: { contains: query.q, mode: "insensitive" } },
      ];
    }
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [items, total] = await Promise.all([
        tx.merchant.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
        tx.merchant.count({ where }),
      ]);
      const enriched = [];
      for (const merchant of items) {
        const [productCount, onSaleProductCount, balances, orderItems, sales] = await Promise.all([
          tx.product.count({ where: { tenantId: tenant.id, merchantId: merchant.id } }),
          tx.product.count({ where: { tenantId: tenant.id, merchantId: merchant.id, status: "ACTIVE" } }),
          merchantBalances(tx, tenant.id, merchant.id),
          tx.orderItem.findMany({
            where: merchantOrderItemWhere(tenant.id, merchant.id),
            select: { orderId: true },
            take: 5000,
          }),
          tx.merchantSettlement.aggregate({
            where: { tenantId: tenant.id, merchantId: merchant.id, status: "APPROVED" },
            _sum: { grossMinor: true, commissionMinor: true, netMinor: true },
          }),
        ]);
        enriched.push({
          ...serializeMerchant(merchant),
          productCount,
          onSaleProductCount,
          orderCount: new Set(orderItems.map((x: any) => x.orderId)).size,
          totalSalesMinor: sales._sum?.grossMinor ?? 0,
          totalCommissionMinor: sales._sum?.commissionMinor ?? 0,
          availableBalanceMinor: balances.reduce((sum: number, b: any) => sum + b.availableMinor, 0),
          currency: balances[0]?.currency ?? "CNY",
          balances,
        });
      }
      return { items: enriched, total, page: query.page, pageSize: query.pageSize };
    });
  });

  async function withMerchantNames(tx: any, tenantId: string, rows: any[]): Promise<any[]> {
    const merchants = await tx.merchant.findMany({
      where: { tenantId },
      select: { id: true, name: true },
    });
    const nameById = new Map(merchants.map((m: any) => [m.id, m.name]));
    return rows.map((row) => ({ ...row, merchantName: nameById.get(row.merchantId) ?? null }));
  }

  async function transitionWithdrawal(
    tx: any,
    tenantId: string,
    withdrawalId: string,
    status: "APPROVED" | "REJECTED" | "PAID",
    reviewNote: string | undefined,
    reviewerUserId: string,
  ): Promise<any> {
    const existing = await tx.merchantWithdrawal.findFirst({
      where: { id: withdrawalId, tenantId },
    });
    if (!existing) throw notFound("提现申请不存在");
    const allowed: Record<string, string[]> = {
      PENDING: ["APPROVED", "REJECTED"],
      APPROVED: ["PAID", "REJECTED"],
    };
    if (!(allowed[existing.status] ?? []).includes(status)) {
      throw conflict(
        `提现状态为 ${existing.status}，不能流转到 ${status}；须先审核通过，线下打款后再标记已打款`,
      );
    }
    const updated = await tx.merchantWithdrawal.updateMany({
      where: { id: existing.id, tenantId, status: existing.status },
      data: {
        status,
        reviewNote: reviewNote ?? existing.reviewNote ?? null,
        reviewedByUserId: reviewerUserId,
        reviewedAt: new Date(),
        paidAt: status === "PAID" ? new Date() : existing.paidAt ?? null,
      },
    });
    if (updated.count !== 1) throw conflict("提现申请已被他人处理，请刷新后查看");
    return tx.merchantWithdrawal.findFirstOrThrow({ where: { id: existing.id, tenantId } });
  }

  async function adminMerchant(tx: any, tenantId: string, merchantId: string) {
    const merchant = await tx.merchant.findFirst({ where: { id: merchantId, tenantId } });
    if (!merchant) throw notFound("商家不存在");
    return merchant;
  }

  app.get("/v1/admin/merchants/:id", async (req) => {
    const { tenant } = await admin(req, ["settings.manage", "finance.read"]);
    const params = z.object({ id: text(128) }).parse(req.params);
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const merchant = await adminMerchant(tx, tenant.id, params.id);
      const [products, settlements, withdrawals, balances, orderItemCount, application, orders] =
        await Promise.all([
          tx.product.findMany({
            where: { tenantId: tenant.id, merchantId: merchant.id },
            orderBy: { createdAt: "desc" },
            take: 100,
            include: { images: { orderBy: { sortOrder: "asc" }, take: 1 } },
          }),
          tx.merchantSettlement.findMany({
            where: { tenantId: tenant.id, merchantId: merchant.id },
            orderBy: { createdAt: "desc" },
            take: 100,
          }),
          tx.merchantWithdrawal.findMany({
            where: { tenantId: tenant.id, merchantId: merchant.id },
            orderBy: { createdAt: "desc" },
            take: 100,
          }),
          merchantBalances(tx, tenant.id, merchant.id),
          tx.orderItem.count({ where: merchantOrderItemWhere(tenant.id, merchant.id) }),
          merchant.applicationId
            ? tx.merchantApplication.findFirst({ where: { id: merchant.applicationId, tenantId: tenant.id } })
            : null,
          merchantOrders(tx, tenant.id, merchant.id),
        ]);
      // 独立后台/域名：子租户与主域名记录（域名表无 RLS，按 shopTenantId 精确查）。
      let shop: any = null;
      let domain: any = null;
      if (merchant.shopTenantId) {
        [shop, domain] = await Promise.all([
          tx.tenant.findUnique({
            where: { id: merchant.shopTenantId },
            select: { id: true, slug: true, name: true, status: true, createdAt: true },
          }),
          tx.tenantDomain.findFirst({
            where: { tenantId: merchant.shopTenantId, isPrimary: true },
            select: {
              id: true, hostname: true, domainStatus: true, verificationStatus: true,
              sslStatus: true, sslExpiresAt: true, activatedAt: true, frozenAt: true,
            },
          }),
        ]);
      }
      const approved = settlements.filter((s: any) => s.status === "APPROVED");
      return {
        merchant: serializeMerchant(merchant),
        application,
        shop,
        domain,
        backendUrl: merchant.hostname
          ? merchantDomainUrl(merchant.hostname, domain?.sslStatus, "/merchant-admin")
          : null,
        shopUrl: merchant.hostname ? merchantDomainUrl(merchant.hostname, domain?.sslStatus, "/") : null,
        products,
        orders: orders.slice(0, 50),
        settlements,
        withdrawals: withdrawals.map(serializeWithdrawal),
        balances,
        orderItemCount,
        stats: {
          productCount: products.length,
          onSaleProductCount: products.filter((p: any) => p.status === "ACTIVE").length,
          draftProductCount: products.filter((p: any) => p.status === "DRAFT").length,
          archivedProductCount: products.filter((p: any) => p.status === "ARCHIVED").length,
          orderCount: orders.length,
          paidOrderCount: orders.filter((o: any) =>
            ["PAID", "PROCESSING", "FULFILLED"].includes(o.status)).length,
          totalSalesMinor: approved.reduce((sum: number, s: any) => sum + s.grossMinor, 0),
          totalCommissionMinor: approved.reduce((sum: number, s: any) => sum + s.commissionMinor, 0),
          totalNetMinor: approved.reduce((sum: number, s: any) => sum + s.netMinor, 0),
          pendingSettlementCount: settlements.filter((s: any) => s.status === "PENDING").length,
          pendingWithdrawalCount: withdrawals.filter((w: any) => w.status === "PENDING").length,
          availableBalanceMinor: balances.reduce((sum: number, b: any) => sum + b.availableMinor, 0),
          currency: balances[0]?.currency ?? "CNY",
        },
      };
    });
  });

  app.patch("/v1/admin/merchants/:id", async (req) => {
    const { auth, tenant } = await admin(req, ["settings.manage"]);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z
      .object({
        name: text(120).optional(),
        contactName: text(80).optional(),
        contactEmail: z.string().trim().email().optional(),
        contactPhone: optionalText(40),
        businessScope: optionalText(500),
        announcement: optionalText(1000),
        defaultCarrier: optionalText(80),
        commissionRateBps: z.number().int().min(0).max(10000).optional(),
      })
      .strict()
      .refine((value) => Object.keys(value).length > 0, "至少提供一个要更新的字段")
      .parse(req.body);
    const merchant = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await adminMerchant(tx, tenant.id, params.id);
      const data: Record<string, unknown> = { ...body };
      // 可空字段显式传空字符串时 optionalText 转 undefined，这里落为 null 清空；
      // 未传的字段不出现在 body 中，不会被误清。
      for (const key of ["contactPhone", "businessScope", "announcement", "defaultCarrier"]) {
        if (key in (req.body as Record<string, unknown>)) data[key] = body[key as keyof typeof body] ?? null;
      }
      return tx.merchant.update({ where: { id: existing.id }, data });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant.updated", "Merchant", merchant.id, {
      commissionRateBps: merchant.commissionRateBps,
    });
    return serializeMerchant(merchant);
  });

  for (const action of ["freeze", "unfreeze"] as const) {
    app.post(`/v1/admin/merchants/:id/${action}`, async (req) => {
      const { auth, tenant } = await admin(req, ["settings.manage"]);
      assertCsrf(req, auth);
      const params = z.object({ id: text(128) }).parse(req.params);
      const body = z.object({ reason: optionalText(500) }).strict().parse(req.body ?? {});
      const merchant = await withTenantTransaction(prisma, tenant.id, async (tx) => {
        const existing = await adminMerchant(tx, tenant.id, params.id);
        if (action === "freeze") {
          if (existing.status === "FROZEN") throw conflict("商家已处于冻结状态");
          return freezeMerchant(tx, tenant.id, existing, body.reason);
        }
        if (existing.status !== "FROZEN") throw conflict("商家未被冻结，无需恢复");
        return unfreezeMerchant(tx, tenant.id, existing);
      });
      await writeTenantAudit(
        prisma,
        tenant.id,
        auth.user.id,
        action === "freeze" ? "merchant.frozen" : "merchant.unfrozen",
        "Merchant",
        merchant.id,
        { reason: body.reason ?? null },
      );
      return serializeMerchant(merchant);
    });
  }

  // 商家商品（总部查看/上下架/归档）：只动该商家归属商品，不改价格库存。
  app.get("/v1/admin/merchants/:id/products", async (req) => {
    const { tenant } = await admin(req, ["settings.manage", "finance.read"]);
    const params = z.object({ id: text(128) }).parse(req.params);
    const query = pageQuery
      .extend({
        status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]).optional(),
        q: z.string().trim().max(100).optional(),
      })
      .parse(req.query);
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const merchant = await adminMerchant(tx, tenant.id, params.id);
      const where: Record<string, unknown> = { tenantId: tenant.id, merchantId: merchant.id };
      if (query.status) where.status = query.status;
      if (query.q) where.name = { contains: query.q, mode: "insensitive" };
      const [items, total] = await Promise.all([
        tx.product.findMany({
          where,
          orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }],
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
          include: { images: { orderBy: { sortOrder: "asc" }, take: 1 } },
        }),
        tx.product.count({ where }),
      ]);
      return { items, total, page: query.page, pageSize: query.pageSize };
    });
  });

  app.post("/v1/admin/merchants/:id/products/:productId/status", async (req) => {
    const { auth, tenant } = await admin(req, ["settings.manage"]);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128), productId: text(128) }).parse(req.params);
    const body = z.object({ status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]) }).strict().parse(req.body);
    const product = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const merchant = await adminMerchant(tx, tenant.id, params.id);
      if (body.status === "ACTIVE" && merchant.status === "FROZEN") {
        throw conflict("商家已冻结，不能上架其商品；请先恢复商家");
      }
      const existing = await tx.product.findFirst({
        where: { id: params.productId, tenantId: tenant.id, merchantId: merchant.id },
      });
      if (!existing) throw notFound("商品不存在或不属于该商家");
      return tx.product.update({ where: { id: existing.id }, data: { status: body.status } });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant_product.status_changed", "Product", product.id, {
      merchantId: params.id,
      status: product.status,
    });
    return product;
  });

  // 商家订单（总部查看/处理）：只含该商家明细小计；可代填发货备注。
  app.get("/v1/admin/merchants/:id/orders", async (req) => {
    const { tenant } = await admin(req, ["settings.manage", "finance.read"]);
    const params = z.object({ id: text(128) }).parse(req.params);
    const query = pageQuery
      .extend({
        status: z
          .enum(["PENDING_PAYMENT", "PAID", "PROCESSING", "FULFILLED", "CANCELLED", "EXPIRED", "REFUNDED", "PARTIALLY_REFUNDED"])
          .optional(),
        q: z.string().trim().max(100).optional(),
      })
      .parse(req.query);
    const all = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const merchant = await adminMerchant(tx, tenant.id, params.id);
      return merchantOrders(tx, tenant.id, merchant.id);
    });
    let filtered = query.status ? all.filter((o: any) => o.status === query.status) : all;
    if (query.q) {
      const kw = query.q.toLowerCase();
      filtered = filtered.filter(
        (o: any) => o.orderNo.toLowerCase().includes(kw) || o.email.toLowerCase().includes(kw),
      );
    }
    const start = (query.page - 1) * query.pageSize;
    return {
      items: filtered.slice(start, start + query.pageSize),
      total: filtered.length,
      page: query.page,
      pageSize: query.pageSize,
    };
  });

  app.put("/v1/admin/merchants/:id/orders/:orderId/shipping-note", async (req) => {
    const { auth, tenant } = await admin(req, ["settings.manage"]);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128), orderId: text(128) }).parse(req.params);
    const body = z
      .object({
        note: optionalText(1000),
        carrier: optionalText(80),
        trackingNumber: optionalText(80),
      })
      .strict()
      .refine((value) => Object.keys(value).length > 0, "至少填写备注、承运商或运单号之一")
      .parse(req.body);
    const note = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const merchant = await adminMerchant(tx, tenant.id, params.id);
      const ownItem = await tx.orderItem.findFirst({
        where: { ...merchantOrderItemWhere(tenant.id, merchant.id), orderId: params.orderId },
        select: { id: true },
      });
      if (!ownItem) throw notFound("订单不存在或不含该商家商品");
      const existing = await tx.merchantOrderNote.findFirst({
        where: { tenantId: tenant.id, merchantId: merchant.id, orderId: params.orderId },
      });
      const data = {
        note: body.note ?? existing?.note ?? null,
        carrier: body.carrier ?? existing?.carrier ?? null,
        trackingNumber: body.trackingNumber ?? existing?.trackingNumber ?? null,
      };
      return existing
        ? tx.merchantOrderNote.update({ where: { id: existing.id }, data })
        : tx.merchantOrderNote.create({
            data: { tenantId: tenant.id, merchantId: merchant.id, orderId: params.orderId, ...data },
          });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant_order.shipping_note_admin", "Order", params.orderId, {
      merchantId: params.id,
      hasTrackingNumber: Boolean(note.trackingNumber),
    });
    return note;
  });

  // 商家域名/独立后台：存量商家补生成；改前缀同步商家、申请与主域名记录。
  app.post("/v1/admin/merchants/:id/domain/provision", async (req) => {
    const { auth, tenant } = await admin(req, ["settings.manage"]);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const merchant = await adminMerchant(tx, tenant.id, params.id);
      if (merchant.shopTenantId && merchant.hostname) {
        return { merchant, shop: null, alreadyProvisioned: true };
      }
      const application = merchant.applicationId
        ? await tx.merchantApplication.findFirst({ where: { id: merchant.applicationId, tenantId: tenant.id } })
        : null;
      if (!application) throw conflict("该商家无入驻申请记录，无法自动生成域名与独立后台");
      const provisioned = await provisionMerchantShop(tx, {
        parentTenant: tenant,
        application,
        merchant,
        applicantEmail: merchant.contactEmail,
        wildcardSslReady: config.wildcardSslReady,
      });
      return { merchant: provisioned.merchant, shop: provisioned.shop, alreadyProvisioned: false };
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant.domain_provisioned", "Merchant", params.id, {
      hostname: result.merchant.hostname ?? null,
      alreadyProvisioned: result.alreadyProvisioned,
    });
    const sslCheck = result.alreadyProvisioned
      ? null
      : await applyAutoDomainSslForShop(prisma, result.shop, {
          certPath: config.wildcardSslCertPath ?? null,
          declaredReady: config.wildcardSslReady,
          actorId: auth.user.id,
        });
    return {
      merchant: serializeMerchant(result.merchant),
      shop: result.shop
        ? { ...result.shop, sslStatus: sslCheck?.status ?? "PENDING", sslDetail: sslCheck?.detail ?? null }
        : result.shop,
      alreadyProvisioned: result.alreadyProvisioned,
      backendUrl: result.merchant.hostname
        ? merchantDomainUrl(result.merchant.hostname, sslCheck?.status, "/merchant-admin")
        : null,
    };
  });

  app.patch("/v1/admin/merchants/:id/domain", async (req) => {
    const { auth, tenant } = await admin(req, ["settings.manage"]);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z
      .object({
        prefix: z
          .string()
          .trim()
          .toLowerCase()
          .regex(/^[a-z0-9][a-z0-9-]{1,30}$/, "域名前缀只能包含小写字母、数字和连字符（2-31 位）"),
      })
      .strict()
      .parse(req.body);
    const merchant = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await adminMerchant(tx, tenant.id, params.id);
      if (!existing.shopTenantId || !existing.hostname) {
        throw conflict("商家尚未生成域名与独立后台，请先补生成");
      }
      const suffix = existing.domainSuffix ?? existing.hostname.split(".").slice(1).join(".");
      const hostname = `${body.prefix}.${suffix}`;
      if (hostname === existing.hostname) return existing;
      const [domainTaken, merchantTaken, applicationTaken] = await Promise.all([
        tx.tenantDomain.findFirst({ where: { hostname, tenantId: { not: existing.shopTenantId } }, select: { id: true } }),
        tx.merchant.findFirst({ where: { hostname, id: { not: existing.id } }, select: { id: true } }),
        tx.merchantApplication.findFirst({
          where: { hostname, id: { not: existing.applicationId ?? "" } },
          select: { id: true },
        }),
      ]);
      if (domainTaken || merchantTaken || applicationTaken) {
        throw conflict(`商家域名「${hostname}」已被占用，请换一个前缀`);
      }
      await tx.tenantDomain.updateMany({
        where: { tenantId: existing.shopTenantId, hostname: existing.hostname },
        data: { hostname },
      });
      if (existing.applicationId) {
        await tx.merchantApplication.update({
          where: { id: existing.applicationId },
          data: { domainPrefix: body.prefix, hostname },
        });
      }
      return tx.merchant.update({ where: { id: existing.id }, data: { hostname } });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant.domain_changed", "Merchant", merchant.id, {
      hostname: merchant.hostname,
    });
    return serializeMerchant(merchant);
  });

  // 删除商家：无订单/结算/提现时可删（含其商品与独立店铺、域名），
  // 删除后申请置为已拒绝并释放域名，用户可重新申请；有订单或财务
  // 历史一律拒绝并提示冻结，避免误删财务与订单历史。
  app.delete("/v1/admin/merchants/:id", async (req) => {
    const { auth, tenant } = await admin(req, ["settings.manage"]);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const removed = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const merchant = await adminMerchant(tx, tenant.id, params.id);
      const [products, orderItems, settlements, withdrawals] = await Promise.all([
        tx.product.count({ where: { tenantId: tenant.id, merchantId: merchant.id } }),
        tx.orderItem.count({ where: merchantOrderItemWhere(tenant.id, merchant.id) }),
        tx.merchantSettlement.count({ where: { tenantId: tenant.id, merchantId: merchant.id } }),
        tx.merchantWithdrawal.count({ where: { tenantId: tenant.id, merchantId: merchant.id } }),
      ]);
      if (orderItems || settlements || withdrawals) {
        throw conflict(
          `该商家已有经营数据（订单明细 ${orderItems}、结算 ${settlements}、提现 ${withdrawals}），不能删除；请冻结商家保留历史记录`,
        );
      }
      if (products) {
        const ownProducts = await tx.product.findMany({
          where: { tenantId: tenant.id, merchantId: merchant.id },
          select: { id: true, reservedStock: true },
        });
        for (const product of ownProducts) {
          const cartItems = await tx.cartItem.count({
            where: { tenantId: tenant.id, productId: product.id },
          });
          if (cartItems > 0 || product.reservedStock > 0) {
            // 有购物车占用等关联时归档并解除商家归属，不阻断商家删除。
            await tx.product.update({
              where: { id: product.id },
              data: { status: "ARCHIVED", merchantId: null },
            });
            continue;
          }
          await tx.productImage.deleteMany({ where: { tenantId: tenant.id, productId: product.id } });
          await tx.inventoryLedger.deleteMany({ where: { tenantId: tenant.id, productId: product.id } });
          await tx.productVariant.deleteMany({ where: { tenantId: tenant.id, productId: product.id } });
          await tx.product.delete({ where: { id: product.id } });
        }
      }
      if (merchant.shopTenantId) {
        const shopProductCount = await tx.product.count({ where: { tenantId: merchant.shopTenantId } });
        const shopOrderCount = await tx.order.count({ where: { tenantId: merchant.shopTenantId } });
        if (shopOrderCount) {
          throw conflict("商家独立店铺已有订单，不能删除；请冻结商家");
        }
        if (shopProductCount) {
          await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${merchant.shopTenantId}, true)`;
          const shopProducts = await tx.product.findMany({
            where: { tenantId: merchant.shopTenantId },
            select: { id: true },
          });
          for (const product of shopProducts) {
            await tx.productImage.deleteMany({ where: { tenantId: merchant.shopTenantId, productId: product.id } });
            await tx.inventoryLedger.deleteMany({ where: { tenantId: merchant.shopTenantId, productId: product.id } });
            await tx.productVariant.deleteMany({ where: { tenantId: merchant.shopTenantId, productId: product.id } });
            await tx.product.delete({ where: { id: product.id } });
          }
          await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenant.id}, true)`;
        }
        await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${merchant.shopTenantId}, true)`;
        await tx.tenantDomain.deleteMany({ where: { tenantId: merchant.shopTenantId } });
        await tx.tenantBrand.deleteMany({ where: { tenantId: merchant.shopTenantId } });
        await tx.tenantMember.deleteMany({ where: { tenantId: merchant.shopTenantId } });
        await tx.auditLog.deleteMany({ where: { tenantId: merchant.shopTenantId } });
        // 独立店铺经营中还会产生顾客、分类、广告/跑马灯、购物车、积分等
        // 关联行，只删上面四张表时删租户会撞外键报 500。这里按目录查出
        // 全部带 tenantId 的表逐表清理（财务/订单类已在上面拦截，不在此列）；
        // 表间外键顺序不一，用保存点逐表试删、多轮推进。
        const rawTx = tx as unknown as {
          $queryRawUnsafe?: (sql: string, ...values: unknown[]) => Promise<Array<{ table_name?: unknown }>>;
          $executeRawUnsafe?: (sql: string, ...values: unknown[]) => Promise<number>;
        };
        if (typeof rawTx.$queryRawUnsafe === "function" && typeof rawTx.$executeRawUnsafe === "function") {
          const protectedTables = new Set([
            "Order", "OrderItem", "QrPayment", "Payment", "FinanceLedgerEntry",
            "FundSplit", "FundAccount", "MerchantSettlement", "MerchantWithdrawal",
            "SubscriptionReminder", "StoreSubscription",
            "Tenant", "Merchant",
          ]);
          const rows = await rawTx.$queryRawUnsafe(
            `SELECT table_name FROM information_schema.columns
             WHERE table_schema = 'public' AND column_name = 'tenantId'`,
          );
          const tables = rows
            .map((row) => row.table_name)
            .filter((name): name is string =>
              typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(name) && !protectedTables.has(name),
            );
          // 财务/支付类只要有记录就拒绝删除，提示冻结保留历史。
          const protectedRows = await rawTx.$queryRawUnsafe(
            `SELECT table_name FROM information_schema.columns
             WHERE table_schema = 'public' AND column_name = 'tenantId'
               AND table_name = ANY($1::text[])`,
            [...protectedTables].filter((name) => name !== "Tenant" && name !== "Merchant"),
          );
          for (const row of protectedRows) {
            const name = row.table_name;
            if (typeof name !== "string" || !/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) continue;
            const counted = await rawTx.$queryRawUnsafe(
              `SELECT COUNT(*)::int AS cnt FROM "${name}" WHERE "tenantId" = $1`,
              merchant.shopTenantId,
            ) as unknown as Array<{ cnt?: unknown }>;
            if (Number(counted[0]?.cnt ?? 0) > 0) {
              throw conflict("商家独立店铺已有订单或财务记录，不能删除；请冻结商家保留历史记录");
            }
          }
          let pending = [...tables];
          for (let pass = 0; pass < 12 && pending.length; pass += 1) {
            const failed: string[] = [];
            for (const name of pending) {
              await rawTx.$executeRawUnsafe(`SAVEPOINT merchant_delete_cleanup`);
              try {
                await rawTx.$executeRawUnsafe(
                  `DELETE FROM "${name}" WHERE "tenantId" = $1`,
                  merchant.shopTenantId,
                );
                await rawTx.$executeRawUnsafe(`RELEASE SAVEPOINT merchant_delete_cleanup`);
              } catch {
                await rawTx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT merchant_delete_cleanup`);
                await rawTx.$executeRawUnsafe(`RELEASE SAVEPOINT merchant_delete_cleanup`);
                failed.push(name);
              }
            }
            if (failed.length === pending.length) break;
            pending = failed;
          }
        }
        await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenant.id}, true)`;
      }
      await tx.advertisement.deleteMany({ where: { tenantId: tenant.id, merchantId: merchant.id } });
      await tx.paymentProviderConfig.updateMany({
        where: { tenantId: tenant.id, merchantId: merchant.id },
        data: { merchantId: null },
      });
      await tx.merchantOrderNote.deleteMany({ where: { tenantId: tenant.id, merchantId: merchant.id } });
      await tx.merchant.delete({ where: { id: merchant.id } });
      if (merchant.shopTenantId) {
        await tx.tenant.delete({ where: { id: merchant.shopTenantId } });
      }
      if (merchant.applicationId) {
        const application = await tx.merchantApplication.findFirst({
          where: { id: merchant.applicationId, tenantId: tenant.id },
        });
        if (application) {
          await tx.merchantApplication.update({
            where: { id: application.id },
            data: {
              status: "REJECTED",
              reviewNote: "商家已被管理员删除",
              ...(application.hostname && !String(application.hostname).includes(".released.")
                ? { hostname: `${application.hostname}.released.${application.id}` }
                : {}),
            },
          });
        }
      }
      return { id: merchant.id, name: merchant.name, hostname: merchant.hostname };
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant.deleted", "Merchant", removed.id, {
      name: removed.name,
      hostname: removed.hostname,
    });
    return { deleted: true, ...removed };
  });

  app.post("/v1/admin/merchants/:id/settlements/generate", async (req, reply) => {
    const { auth, tenant } = await admin(req, ["settings.manage", "finance.manage"]);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z.object({ orderId: text(128).optional() }).strict().parse(req.body ?? {});
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const merchant = await adminMerchant(tx, tenant.id, params.id);
      return generateMerchantSettlements(tx, { tenantId: tenant.id, merchant, orderId: body.orderId });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant_settlement.generated", "Merchant", params.id, {
      created: result.created.length,
      skipped: result.skippedOrderIds.length,
    });
    return reply.code(201).send({
      created: result.created,
      createdCount: result.created.length,
      skippedOrderIds: result.skippedOrderIds,
      scope: MERCHANT_SCOPE,
    });
  });

  app.get("/v1/admin/merchant-settlements", async (req) => {
    const { tenant } = await admin(req, ["settings.manage", "finance.read"]);
    const query = pageQuery
      .extend({
        status: z.enum(["PENDING", "APPROVED", "REJECTED"]).optional(),
        merchantId: text(128).optional(),
      })
      .parse(req.query);
    const where: Record<string, unknown> = { tenantId: tenant.id };
    if (query.status) where.status = query.status;
    if (query.merchantId) where.merchantId = query.merchantId;
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [items, total] = await Promise.all([
        tx.merchantSettlement.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
        tx.merchantSettlement.count({ where }),
      ]);
      return { items, total, page: query.page, pageSize: query.pageSize };
    });
  });

  app.patch("/v1/admin/merchant-settlements/:id", async (req) => {
    const { auth, tenant } = await admin(req, ["settings.manage", "finance.manage"]);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z
      .object({
        status: z.enum(["APPROVED", "REJECTED"]),
        reviewNote: optionalText(500),
      })
      .strict()
      .parse(req.body);
    const settlement = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.merchantSettlement.findFirst({
        where: { id: params.id, tenantId: tenant.id },
      });
      if (!existing) throw notFound("结算单不存在");
      if (existing.status !== "PENDING") {
        throw conflict(`结算单状态为 ${existing.status}，已审核结算不可重复审核`);
      }
      const updated = await tx.merchantSettlement.updateMany({
        where: { id: existing.id, tenantId: tenant.id, status: "PENDING" },
        data: {
          status: body.status,
          reviewNote: body.reviewNote ?? null,
          reviewedByUserId: auth.user.id,
          reviewedAt: new Date(),
        },
      });
      if (updated.count !== 1) throw conflict("结算单已被他人审核，请刷新后查看");
      return tx.merchantSettlement.findFirstOrThrow({ where: { id: existing.id, tenantId: tenant.id } });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant_settlement.reviewed", "MerchantSettlement", settlement.id, {
      status: settlement.status,
      netMinor: settlement.netMinor,
    });
    return settlement;
  });

  app.get("/v1/admin/merchant-withdrawals", async (req) => {
    const { tenant } = await admin(req, ["settings.manage", "finance.read"]);
    const query = pageQuery
      .extend({
        status: z.enum(["PENDING", "APPROVED", "PAID", "REJECTED", "CANCELLED"]).optional(),
        merchantId: text(128).optional(),
      })
      .parse(req.query);
    const where: Record<string, unknown> = { tenantId: tenant.id };
    if (query.status) where.status = query.status;
    if (query.merchantId) where.merchantId = query.merchantId;
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [items, total] = await Promise.all([
        tx.merchantWithdrawal.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
        tx.merchantWithdrawal.count({ where }),
      ]);
      return {
        items: items.map(serializeWithdrawal),
        total,
        page: query.page,
        pageSize: query.pageSize,
      };
    });
  });

  app.patch("/v1/admin/merchant-withdrawals/:id", async (req) => {
    const { auth, tenant } = await admin(req, ["settings.manage", "finance.manage"]);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z
      .object({
        status: z.enum(["APPROVED", "REJECTED", "PAID"]),
        reviewNote: optionalText(500),
      })
      .strict()
      .parse(req.body);
    const withdrawal = await withTenantTransaction(prisma, tenant.id, (tx) =>
      transitionWithdrawal(tx, tenant.id, params.id, body.status, body.reviewNote, auth.user.id),
    );
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant_withdrawal.reviewed", "MerchantWithdrawal", withdrawal.id, {
      status: withdrawal.status,
      amountMinor: withdrawal.amountMinor,
    });
    return serializeWithdrawal(withdrawal);
  });

  // 后台商家管理页别名：结算/提现列表（带商家名）与提现审核/标记打款。
  app.get("/v1/admin/merchants/settlements", async (req) => {
    const { tenant } = await admin(req, ["settings.manage", "finance.read"]);
    const query = pageQuery
      .extend({
        status: z.enum(["PENDING", "APPROVED", "REJECTED"]).optional(),
        merchantId: text(128).optional(),
        q: z.string().trim().max(100).optional(),
      })
      .parse(req.query);
    const where: Record<string, unknown> = { tenantId: tenant.id };
    if (query.status) where.status = query.status;
    if (query.merchantId) where.merchantId = query.merchantId;
    if (query.q) where.orderNo = { contains: query.q, mode: "insensitive" };
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [items, total] = await Promise.all([
        tx.merchantSettlement.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
        tx.merchantSettlement.count({ where }),
      ]);
      return {
        items: await withMerchantNames(tx, tenant.id, items),
        total,
        page: query.page,
        pageSize: query.pageSize,
      };
    });
  });

  app.get("/v1/admin/merchants/withdrawals", async (req) => {
    const { tenant } = await admin(req, ["settings.manage", "finance.read"]);
    const query = pageQuery
      .extend({
        status: z.enum(["PENDING", "APPROVED", "PAID", "REJECTED", "CANCELLED"]).optional(),
        merchantId: text(128).optional(),
        q: z.string().trim().max(100).optional(),
      })
      .parse(req.query);
    const where: Record<string, unknown> = { tenantId: tenant.id };
    if (query.status) where.status = query.status;
    if (query.merchantId) where.merchantId = query.merchantId;
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [items, total] = await Promise.all([
        tx.merchantWithdrawal.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
        tx.merchantWithdrawal.count({ where }),
      ]);
      const named = await withMerchantNames(tx, tenant.id, items);
      return {
        items: named.map((item: any) => ({ ...serializeWithdrawal(item), merchantName: item.merchantName })),
        total,
        page: query.page,
        pageSize: query.pageSize,
      };
    });
  });

  app.post("/v1/admin/merchants/withdrawals/:id/review", async (req) => {
    const { auth, tenant } = await admin(req, ["settings.manage", "finance.manage"]);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z
      .object({
        decision: z.enum(["APPROVED", "REJECTED"]),
        reviewNote: optionalText(500),
      })
      .strict()
      .parse(req.body);
    const withdrawal = await withTenantTransaction(prisma, tenant.id, (tx) =>
      transitionWithdrawal(tx, tenant.id, params.id, body.decision, body.reviewNote, auth.user.id),
    );
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant_withdrawal.reviewed", "MerchantWithdrawal", withdrawal.id, {
      status: withdrawal.status,
      amountMinor: withdrawal.amountMinor,
    });
    return serializeWithdrawal(withdrawal);
  });

  app.post("/v1/admin/merchants/withdrawals/:id/paid", async (req) => {
    const { auth, tenant } = await admin(req, ["settings.manage", "finance.manage"]);
    assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z.object({ note: optionalText(500), reviewNote: optionalText(500) }).strict().parse(req.body ?? {});
    const withdrawal = await withTenantTransaction(prisma, tenant.id, (tx) =>
      transitionWithdrawal(tx, tenant.id, params.id, "PAID", body.reviewNote ?? body.note, auth.user.id),
    );
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "merchant_withdrawal.paid", "MerchantWithdrawal", withdrawal.id, {
      amountMinor: withdrawal.amountMinor,
    });
    return serializeWithdrawal(withdrawal);
  });
}
