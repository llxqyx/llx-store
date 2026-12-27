import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  ensureTenantCustomer,
  requireTenantPermission,
  requireUser,
  writeTenantAudit,
} from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { badRequest, notFound } from "../errors.js";
import { adjustPoints } from "../points-service.js";
import { resolveTenant } from "../tenant.js";

export function registerEngagementRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  app.get("/v1/products/:slug/reviews", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const params = z.object({ slug: z.string().min(1).max(160) }).parse(req.params);
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const product = await tx.product.findFirst({
        where: { tenantId: tenant.id, slug: params.slug },
      });
      if (!product) throw notFound("商品不存在");
      const reviews = await tx.productReview.findMany({
        where: { tenantId: tenant.id, productId: product.id, status: "APPROVED" },
        orderBy: { createdAt: "desc" },
        take: 100,
        include: { user: { select: { displayName: true, email: true } } },
      });
      const averageRating =
        reviews.length > 0
          ? reviews.reduce((sum, review) => sum + review.rating, 0) / reviews.length
          : 0;
      return { reviews, averageRating, reviewCount: reviews.length };
    });
    return result;
  });

  app.post("/v1/products/:slug/reviews", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const params = z.object({ slug: z.string().min(1).max(160) }).parse(req.params);
    const body = z
      .object({
        rating: z.number().int().min(1).max(5),
        title: z.string().trim().max(120).optional(),
        body: z.string().trim().min(2).max(5000),
        orderNo: z.string().trim().max(80).optional(),
      })
      .parse(req.body);
    await ensureTenantCustomer(prisma, tenant, auth.user);
    const review = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const product = await tx.product.findFirst({
        where: { tenantId: tenant.id, slug: params.slug },
      });
      if (!product) throw notFound("商品不存在");
      const customer = await tx.tenantCustomer.findUniqueOrThrow({
        where: { tenantId_userId: { tenantId: tenant.id, userId: auth.user.id } },
      });
      const orderItem = await tx.orderItem.findFirst({
        where: {
          tenantId: tenant.id,
          productId: product.id,
          order: {
            userId: auth.user.id,
            status: { in: ["PAID", "PROCESSING", "FULFILLED"] },
            ...(body.orderNo ? { orderNo: body.orderNo } : {}),
          },
        },
        include: { order: true },
        orderBy: { createdAt: "desc" },
      });
      if (!orderItem) throw badRequest("只有购买过该商品的客户才能评价");
      const existing = await tx.productReview.findFirst({
        where: { tenantId: tenant.id, userId: auth.user.id, orderItemId: orderItem.id },
      });
      if (existing) {
        return tx.productReview.update({
          where: { id: existing.id },
          data: { rating: body.rating, title: body.title, body: body.body, status: "APPROVED" },
        });
      }
      const created = await tx.productReview.create({
        data: {
          tenantId: tenant.id,
          tenantCustomerId: customer.id,
          userId: auth.user.id,
          productId: product.id,
          orderId: orderItem.orderId,
          orderItemId: orderItem.id,
          rating: body.rating,
          title: body.title,
          body: body.body,
          verifiedPurchase: true,
        },
      });
      await adjustPoints(tx, {
        tenantId: tenant.id,
        userId: auth.user.id,
        points: 10,
        type: "REVIEW_REWARD",
        orderId: orderItem.orderId,
        description: "评价奖励",
        dedupeKey: `review:${created.id}`,
      });
      return created;
    });
    return reply.code(201).send({ review });
  });

  app.get("/v1/customer/engagement", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [favorites, reviews, account, entries] = await Promise.all([
        tx.favorite.findMany({
          where: { tenantId: tenant.id, userId: auth.user.id },
          orderBy: { createdAt: "desc" },
          include: {
            product: {
              select: { id: true, slug: true, name: true, priceMinor: true, currency: true },
            },
          },
        }),
        tx.productReview.findMany({
          where: { tenantId: tenant.id, userId: auth.user.id },
          orderBy: { createdAt: "desc" },
          include: { product: { select: { slug: true, name: true } } },
        }),
        tx.pointAccount.findUnique({
          where: { tenantId_userId: { tenantId: tenant.id, userId: auth.user.id } },
        }),
        tx.pointEntry.findMany({
          where: { tenantId: tenant.id, userId: auth.user.id },
          orderBy: { createdAt: "desc" },
          take: 100,
        }),
      ]);
      return { favorites, reviews, points: account, pointEntries: entries };
    });
    return result;
  });

  app.post("/v1/products/:slug/favorite", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const params = z.object({ slug: z.string().min(1).max(160) }).parse(req.params);
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const product = await tx.product.findFirst({
        where: { tenantId: tenant.id, slug: params.slug },
      });
      if (!product) throw notFound("商品不存在");
      const existing = await tx.favorite.findUnique({
        where: {
          tenantId_userId_productId: {
            tenantId: tenant.id,
            userId: auth.user.id,
            productId: product.id,
          },
        },
      });
      if (existing) {
        await tx.favorite.delete({ where: { id: existing.id } });
        return { favorited: false };
      }
      await tx.favorite.create({
        data: { tenantId: tenant.id, userId: auth.user.id, productId: product.id },
      });
      return { favorited: true };
    });
    return result;
  });

  app.get("/v1/admin/engagement", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    await requireTenantPermission(prisma, tenant, auth, "products.read");
    const [reviews, pointAccounts] = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [reviews, pointAccounts] = await Promise.all([
        tx.productReview.findMany({
          where: { tenantId: tenant.id },
          orderBy: { createdAt: "desc" },
          take: 100,
          include: {
            user: { select: { email: true } },
            product: { select: { name: true, slug: true } },
          },
        }),
        tx.pointAccount.findMany({
          where: { tenantId: tenant.id },
          orderBy: { balance: "desc" },
          take: 100,
          include: { user: { select: { email: true } } },
        }),
      ]);
      return [reviews, pointAccounts] as const;
    });
    return { reviews, pointAccounts };
  });

  app.patch("/v1/admin/reviews/:reviewId", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const params = z.object({ reviewId: z.string().min(1).max(128) }).parse(req.params);
    const body = z
      .object({
        status: z.enum(["PENDING", "APPROVED", "HIDDEN"]).optional(),
        adminReply: z.string().trim().max(2000).optional(),
      })
      .parse(req.body);
    const review = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.productReview.findFirst({
        where: { id: params.reviewId, tenantId: tenant.id },
      });
      if (!existing) throw notFound("评价不存在");
      return tx.productReview.update({ where: { id: existing.id }, data: body });
    });
    return { review };
  });

  app.post("/v1/admin/points/adjust", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const body = z
      .object({
        email: z.string().trim().toLowerCase().email(),
        points: z.number().int().refine((value) => value !== 0),
        description: z.string().trim().max(200).optional(),
      })
      .parse(req.body);
    const user = await prisma.user.findUnique({ where: { email: body.email } });
    if (!user) throw notFound("用户不存在");
    const entry = await withTenantTransaction(prisma, tenant.id, (tx) =>
      adjustPoints(tx, {
        tenantId: tenant.id,
        userId: user.id,
        points: body.points,
        type: "ADMIN_ADJUSTMENT",
        description: body.description ?? "管理员调整积分",
      }),
    );
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "points.adjusted", "PointEntry", entry.id, {
      userId: user.id,
      points: body.points,
    });
    return { entry };
  });
}
