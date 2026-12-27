import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  requireTenantPermission,
  requireUser,
  writeTenantAudit,
} from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { badRequest, notFound } from "../errors.js";
import { resolveTenant } from "../tenant.js";

const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{1,62}$/, "slug 只能包含小写字母、数字和连字符");

const categorySchema = z.object({
  parentId: z.string().min(1).max(128).nullable().optional(),
  slug: slugSchema,
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).nullable().optional(),
  imageUrl: z.string().trim().url().max(2000).nullable().optional(),
  sortOrder: z.number().int().min(-10000).max(10000).default(0),
  active: z.boolean().default(true),
});

const updateProductSchema = z
  .object({
    categoryId: z.string().min(1).max(128).nullable().optional(),
    // 商家归属调整：null 改回店铺自营；指定时须为本店商家。
    merchantId: z.string().min(1).max(128).nullable().optional(),
    sku: z.string().trim().min(1).max(80).optional(),
    slug: slugSchema.optional(),
    kind: z.enum(["PHYSICAL", "CARD_KEY", "DIGITAL_FILE", "MEMBERSHIP", "SERVICE"]).optional(),
    fulfillmentMode: z.enum(["AUTO", "MANUAL", "SUPPLIER_API"]).optional(),
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(5000).nullable().optional(),
    status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]).optional(),
    priceMinor: z.number().int().nonnegative().max(2_147_483_647).optional(),
    compareAtPriceMinor: z.number().int().nonnegative().max(2_147_483_647).nullable().optional(),
    stock: z.number().int().nonnegative().max(2_147_483_647).optional(),
    sortOrder: z.number().int().min(-100000).max(100000).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, "至少提供一个要更新的字段");

const imageSchema = z.object({
  url: z.string().trim().url().max(2000),
  altText: z.string().trim().max(200).optional(),
  sortOrder: z.number().int().min(-10000).max(10000).default(0),
  isPrimary: z.boolean().default(false),
});

const variantSchema = z.object({
  sku: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(120),
  options: z.record(z.string(), z.string()).optional(),
  priceMinor: z.number().int().nonnegative().max(2_147_483_647),
  compareAtPriceMinor: z.number().int().nonnegative().max(2_147_483_647).nullable().optional(),
  stock: z.number().int().nonnegative().max(2_147_483_647).default(0),
  status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]).default("ACTIVE"),
  sortOrder: z.number().int().min(-10000).max(10000).default(0),
});

const couponSchema = z.object({
  code: z.string().trim().toUpperCase().min(2).max(80),
  name: z.string().trim().min(1).max(120),
  type: z.enum(["PERCENT", "FIXED"]),
  value: z.number().int().positive().max(2_147_483_647),
  currency: z.string().trim().toUpperCase().length(3).default("CNY"),
  minSubtotalMinor: z.number().int().nonnegative().default(0),
  maxDiscountMinor: z.number().int().positive().nullable().optional(),
  usageLimit: z.number().int().positive().nullable().optional(),
  startsAt: z.string().datetime().nullable().optional(),
  endsAt: z.string().datetime().nullable().optional(),
  active: z.boolean().default(true),
});

export function registerAdminCatalogRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  app.get("/v1/admin/categories", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.read");
    const categories = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.category.findMany({
        where: { tenantId: tenant.id },
        orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      }),
    );
    return { items: categories };
  });

  app.post("/v1/admin/categories", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const body = categorySchema.parse(req.body);
    const category = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      if (body.parentId) {
        const parent = await tx.category.findFirst({
          where: { id: body.parentId, tenantId: tenant.id },
          select: { id: true },
        });
        if (!parent) throw badRequest("父分类不存在或不属于当前店铺");
      }
      return tx.category.create({ data: { tenantId: tenant.id, ...body } });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "category.created", "Category", category.id, {
      slug: category.slug,
    });
    return reply.code(201).send(category);
  });

  app.patch("/v1/admin/categories/:categoryId", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const params = z.object({ categoryId: z.string().min(1).max(128) }).parse(req.params);
    const body = categorySchema.partial().parse(req.body);
    const category = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.category.findFirst({
        where: { id: params.categoryId, tenantId: tenant.id },
      });
      if (!existing) throw notFound("分类不存在");
      if (body.parentId === existing.id) throw badRequest("分类不能以自身为父分类");
      return tx.category.update({ where: { id: existing.id }, data: body });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "category.updated", "Category", category.id);
    return category;
  });

  app.get("/v1/admin/products/:productId", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.read");
    const params = z.object({ productId: z.string().min(1).max(128) }).parse(req.params);
    const product = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.product.findFirst({
        where: { id: params.productId, tenantId: tenant.id },
        include: {
          category: true,
          images: { orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }] },
          variants: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] },
        },
      }),
    );
    if (!product) throw notFound("商品不存在");
    return product;
  });

  app.patch("/v1/admin/products/:productId", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const params = z.object({ productId: z.string().min(1).max(128) }).parse(req.params);
    const body = updateProductSchema.parse(req.body);
    const product = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.product.findFirst({
        where: { id: params.productId, tenantId: tenant.id },
      });
      if (!existing) throw notFound("商品不存在");
      if (body.categoryId) {
        const category = await tx.category.findFirst({
          where: { id: body.categoryId, tenantId: tenant.id },
          select: { id: true },
        });
        if (!category) throw badRequest("商品分类不存在或不属于当前店铺");
      }
      if (body.merchantId) {
        const merchant = await tx.merchant.findFirst({
          where: { id: body.merchantId, tenantId: tenant.id },
          select: { id: true },
        });
        if (!merchant) throw badRequest("商家不存在或不属于当前店铺");
      }
      const priceMinor = body.priceMinor ?? existing.priceMinor;
      const compareAtPriceMinor =
        body.compareAtPriceMinor === undefined
          ? existing.compareAtPriceMinor
          : body.compareAtPriceMinor;
      if (compareAtPriceMinor !== null && compareAtPriceMinor < priceMinor) {
        throw badRequest("划线价不能低于售价");
      }
      if (body.stock !== undefined && body.stock < existing.reservedStock) {
        throw badRequest("库存不能低于已预留库存");
      }
      const updated = await tx.product.update({ where: { id: existing.id }, data: body });
      if (body.stock !== undefined && body.stock !== existing.stock) {
        await tx.inventoryLedger.create({
          data: {
            tenantId: tenant.id,
            productId: existing.id,
            deltaStock: body.stock - existing.stock,
            reason: "ADMIN_ADJUSTMENT",
            referenceType: "USER",
            referenceId: auth.user.id,
          },
        });
      }
      return updated;
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "product.updated", "Product", product.id, {
      status: product.status,
      priceMinor: product.priceMinor,
      stock: product.stock,
    });
    return product;
  });


  app.delete("/v1/admin/products/:productId", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const params = z.object({ productId: z.string().min(1).max(128) }).parse(req.params);
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const product = await tx.product.findFirst({
        where: { id: params.productId, tenantId: tenant.id },
        include: { _count: { select: { orderItems: true, cartItems: true, cardKeys: true, reviews: true, favorites: true } } },
      });
      if (!product) throw notFound("商品不存在");
      const referenced = product._count.orderItems + product._count.cartItems + product._count.cardKeys + product._count.reviews + product._count.favorites;
      if (referenced > 0 || product.reservedStock > 0) {
        const archived = await tx.product.update({ where: { id: product.id }, data: { status: "ARCHIVED" } });
        return { deleted: false, archived: true, product: archived, message: "商品已有订单或关联数据，已归档下架，历史记录保留" };
      }
      await tx.productImage.deleteMany({ where: { tenantId: tenant.id, productId: product.id } });
      await tx.inventoryLedger.deleteMany({ where: { tenantId: tenant.id, productId: product.id } });
      await tx.productVariant.deleteMany({ where: { tenantId: tenant.id, productId: product.id } });
      await tx.product.delete({ where: { id: product.id } });
      return { deleted: true, archived: false, product, message: "商品已删除" };
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, result.deleted ? "product.deleted" : "product.archived", "Product", params.productId);
    return result;
  });

  app.post("/v1/admin/products/:productId/images", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const params = z.object({ productId: z.string().min(1).max(128) }).parse(req.params);
    const body = imageSchema.parse(req.body);
    const image = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const product = await tx.product.findFirst({
        where: { id: params.productId, tenantId: tenant.id },
        select: { id: true },
      });
      if (!product) throw notFound("商品不存在");
      if (body.isPrimary) {
        await tx.productImage.updateMany({
          where: { tenantId: tenant.id, productId: product.id },
          data: { isPrimary: false },
        });
      }
      return tx.productImage.create({
        data: { tenantId: tenant.id, productId: product.id, ...body },
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "product.image_added", "ProductImage", image.id);
    return reply.code(201).send(image);
  });

  app.delete("/v1/admin/products/:productId/images/:imageId", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const params = z
      .object({
        productId: z.string().min(1).max(128),
        imageId: z.string().min(1).max(128),
      })
      .parse(req.params);
    await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.productImage.deleteMany({
        where: {
          id: params.imageId,
          productId: params.productId,
          tenantId: tenant.id,
        },
      }),
    );
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "product.image_deleted", "ProductImage", params.imageId);
    return { ok: true };
  });

  app.post("/v1/admin/products/:productId/variants", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const params = z.object({ productId: z.string().min(1).max(128) }).parse(req.params);
    const body = variantSchema.parse(req.body);
    if (body.compareAtPriceMinor && body.compareAtPriceMinor < body.priceMinor) {
      throw badRequest("规格划线价不能低于售价");
    }
    const variant = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const product = await tx.product.findFirst({
        where: { id: params.productId, tenantId: tenant.id },
        select: { id: true },
      });
      if (!product) throw notFound("商品不存在");
      return tx.productVariant.create({
        data: { tenantId: tenant.id, productId: product.id, ...body },
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "product.variant_created", "ProductVariant", variant.id, {
      sku: variant.sku,
    });
    return reply.code(201).send(variant);
  });

  app.patch("/v1/admin/products/:productId/variants/:variantId", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const params = z
      .object({
        productId: z.string().min(1).max(128),
        variantId: z.string().min(1).max(128),
      })
      .parse(req.params);
    const body = variantSchema.partial().parse(req.body);
    const variant = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.productVariant.findFirst({
        where: {
          id: params.variantId,
          productId: params.productId,
          tenantId: tenant.id,
        },
      });
      if (!existing) throw notFound("商品规格不存在");
      if (body.stock !== undefined && body.stock < existing.reservedStock) {
        throw badRequest("规格库存不能低于已预留库存");
      }
      const updated = await tx.productVariant.update({ where: { id: existing.id }, data: body });
      if (body.stock !== undefined && body.stock !== existing.stock) {
        await tx.inventoryLedger.create({
          data: {
            tenantId: tenant.id,
            productId: existing.productId,
            variantId: existing.id,
            deltaStock: body.stock - existing.stock,
            reason: "ADMIN_ADJUSTMENT",
            referenceType: "USER",
            referenceId: auth.user.id,
          },
        });
      }
      return updated;
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "product.variant_updated", "ProductVariant", variant.id);
    return variant;
  });

  app.get("/v1/admin/coupons", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.read");
    const coupons = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.coupon.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" } }),
    );
    return { items: coupons };
  });

  app.post("/v1/admin/coupons", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const body = couponSchema.parse(req.body);
    if (body.type === "PERCENT" && body.value > 100) {
      throw badRequest("百分比优惠券折扣不能超过 100%");
    }
    if (body.startsAt && body.endsAt && new Date(body.startsAt) >= new Date(body.endsAt)) {
      throw badRequest("优惠券结束时间必须晚于开始时间");
    }
    const coupon = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.coupon.create({
        data: {
          tenantId: tenant.id,
          ...body,
          startsAt: body.startsAt ? new Date(body.startsAt) : null,
          endsAt: body.endsAt ? new Date(body.endsAt) : null,
        },
      }),
    );
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "coupon.created", "Coupon", coupon.id, {
      code: coupon.code,
    });
    return reply.code(201).send(coupon);
  });

  app.patch("/v1/admin/coupons/:couponId", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const params = z.object({ couponId: z.string().min(1).max(128) }).parse(req.params);
    const body = couponSchema.partial().parse(req.body);
    const coupon = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.coupon.findFirst({
        where: { id: params.couponId, tenantId: tenant.id },
      });
      if (!existing) throw notFound("优惠券不存在");
      return tx.coupon.update({
        where: { id: existing.id },
        data: {
          ...body,
          startsAt:
            body.startsAt === undefined ? undefined : body.startsAt ? new Date(body.startsAt) : null,
          endsAt: body.endsAt === undefined ? undefined : body.endsAt ? new Date(body.endsAt) : null,
        },
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "coupon.updated", "Coupon", coupon.id, {
      code: coupon.code,
      active: coupon.active,
    });
    return coupon;
  });
}
