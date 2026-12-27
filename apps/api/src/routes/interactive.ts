import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { assertCsrf, ensureTenantCustomer, requireTenantPermission, requireUser } from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { badRequest, notFound } from "../errors.js";
import { bargainAmount, pickWeightedPrize } from "../interactive-service.js";
import { adjustPoints } from "../points-service.js";
import { resolveTenant } from "../tenant.js";
import { createInteractiveOrder } from "../interactive-order-service.js";

const checkoutSchema = z
  .object({
    addressId: z.string().min(1).max(128).optional(),
    address: z.record(z.string(), z.unknown()).optional(),
    couponCode: z.string().trim().min(1).max(80).optional(),
    usePoints: z.number().int().min(0).max(1000000).default(0),
  })
  .default({ usePoints: 0 });

async function resolveVariantPrice(
  tx: Parameters<Parameters<typeof withTenantTransaction>[2]>[0],
  tenantId: string,
  productId: string,
  variantId?: string,
) {
  const product = await tx.product.findFirst({
    where: { id: productId, tenantId, status: "ACTIVE" },
    include: { variants: { where: { status: "ACTIVE" }, orderBy: { createdAt: "asc" } } },
  });
  if (!product) throw notFound("商品不存在");
  const variant = variantId
    ? product.variants.find((item) => item.id === variantId)
    : product.variants.length === 1
      ? product.variants[0]
      : undefined;
  if (product.variants.length > 0 && !variant) throw badRequest("带规格商品必须先选择规格");
  return { product, variant, priceMinor: variant?.priceMinor ?? product.priceMinor };
}

export function registerInteractiveRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  app.get("/v1/interactive", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const now = new Date();
    const [groups, lotteries, products] = await withTenantTransaction(
      prisma,
      tenant.id,
      async (tx) => {
        const [groups, lotteries, products] = await Promise.all([
          tx.groupBuy.findMany({
            // 店铺前台只展示自营商品拼团，商家商品不进主站前台。
            where: { tenantId: tenant.id, status: "OPEN", expiresAt: { gt: now }, product: { merchantId: null } },
            include: { product: { select: { name: true, slug: true, priceMinor: true } } },
            orderBy: { createdAt: "desc" },
            take: 20,
          }),
          tx.lottery.findMany({
            where: { tenantId: tenant.id, active: true, startsAt: { lte: now }, endsAt: { gt: now } },
            include: { prizes: true },
            orderBy: { createdAt: "desc" },
          }),
          tx.product.findMany({
            where: { tenantId: tenant.id, status: "ACTIVE", merchantId: null },
            select: {
              id: true,
              name: true,
              slug: true,
              priceMinor: true,
              kind: true,
              variants: {
                where: { status: "ACTIVE" },
                select: { id: true, name: true, sku: true, priceMinor: true, stock: true, reservedStock: true },
                orderBy: { createdAt: "asc" },
              },
            },
            orderBy: { createdAt: "desc" },
            take: 20,
          }),
        ]);
        return [groups, lotteries, products] as const;
      },
    );
    return { groups, lotteries, products };
  });

  app.get("/v1/customer/interactive", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    const [groups, bargains, draws] = await withTenantTransaction(
      prisma,
      tenant.id,
      async (tx) => {
        const [groups, bargains, draws] = await Promise.all([
          tx.groupBuyMember.findMany({
            where: { tenantId: tenant.id, userId: auth.user.id },
            include: {
              groupBuy: {
                include: { product: { select: { name: true, slug: true } } },
              },
            },
            orderBy: { createdAt: "desc" },
          }),
          tx.bargain.findMany({
            where: { tenantId: tenant.id, userId: auth.user.id },
            include: {
              product: { select: { name: true, slug: true } },
              helps: true,
            },
            orderBy: { createdAt: "desc" },
          }),
          tx.lotteryDraw.findMany({
            where: { tenantId: tenant.id, userId: auth.user.id },
            include: { lottery: { select: { name: true } }, prize: true },
            orderBy: { createdAt: "desc" },
            take: 20,
          }),
        ]);
        return [groups, bargains, draws] as const;
      },
    );
    return { groups, bargains, draws };
  });

  app.post("/v1/group-buys", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const body = z
      .object({
        productId: z.string().min(1).max(128),
        variantId: z.string().min(1).max(128).optional(),
        requiredCount: z.number().int().min(2).max(100).default(2),
        discountPercent: z.number().int().min(1).max(90).default(20),
      })
      .parse(req.body);
    const group = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const { product, variant, priceMinor } = await resolveVariantPrice(
        tx,
        tenant.id,
        body.productId,
        body.variantId,
      );
      const created = await tx.groupBuy.create({
        data: {
          tenantId: tenant.id,
          productId: product.id,
          variantId: variant?.id,
          leaderUserId: auth.user.id,
          groupPriceMinor: Math.floor((priceMinor * (100 - body.discountPercent)) / 100),
          requiredCount: body.requiredCount,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      });
      await tx.groupBuyMember.create({
        data: { tenantId: tenant.id, groupBuyId: created.id, userId: auth.user.id },
      });
      return created;
    });
    return reply.code(201).send({ group });
  });

  app.post("/v1/group-buys/:groupId/join", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const params = z.object({ groupId: z.string().min(1).max(128) }).parse(req.params);
    const group = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.groupBuy.findFirst({
        where: { id: params.groupId, tenantId: tenant.id },
      });
      if (!existing || existing.status !== "OPEN" || existing.expiresAt <= new Date()) {
        throw badRequest("拼团已结束");
      }
      const member = await tx.groupBuyMember.findUnique({
        where: {
          tenantId_groupBuyId_userId: {
            tenantId: tenant.id,
            groupBuyId: existing.id,
            userId: auth.user.id,
          },
        },
      });
      if (member) return existing;
      await tx.groupBuyMember.create({
        data: { tenantId: tenant.id, groupBuyId: existing.id, userId: auth.user.id },
      });
      const joinedCount = existing.joinedCount + 1;
      return tx.groupBuy.update({
        where: { id: existing.id },
        data: {
          joinedCount,
          status: joinedCount >= existing.requiredCount ? "SUCCEEDED" : "OPEN",
        },
      });
    });
    return { group };
  });

  app.post("/v1/bargains", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const body = z.object({ productId: z.string().min(1).max(128), variantId: z.string().min(1).max(128).optional() }).parse(req.body);
    const bargain = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const { product, variant, priceMinor } = await resolveVariantPrice(
        tx,
        tenant.id,
        body.productId,
        body.variantId,
      );
      return tx.bargain.create({
        data: {
          tenantId: tenant.id,
          productId: product.id,
          variantId: variant?.id,
          userId: auth.user.id,
          originalMinor: priceMinor,
          floorMinor: Math.floor(priceMinor * 0.5),
          currentMinor: priceMinor,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      });
    });
    return reply.code(201).send({ bargain });
  });

  app.post("/v1/bargains/:bargainId/help", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const params = z.object({ bargainId: z.string().min(1).max(128) }).parse(req.params);
    const bargain = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.bargain.findFirst({
        where: { id: params.bargainId, tenantId: tenant.id },
      });
      if (!existing || existing.status !== "OPEN" || existing.expiresAt <= new Date()) {
        throw badRequest("砍价已结束");
      }
      const helped = await tx.bargainHelp.findUnique({
        where: {
          tenantId_bargainId_helperUserId: {
            tenantId: tenant.id,
            bargainId: existing.id,
            helperUserId: auth.user.id,
          },
        },
      });
      if (helped) throw badRequest("你已经帮砍过了");
      const amountMinor = bargainAmount(existing.currentMinor, existing.floorMinor);
      await tx.bargainHelp.create({
        data: {
          tenantId: tenant.id,
          bargainId: existing.id,
          helperUserId: auth.user.id,
          amountMinor,
        },
      });
      const currentMinor = existing.currentMinor - amountMinor;
      return tx.bargain.update({
        where: { id: existing.id },
        data: {
          currentMinor,
          status: currentMinor <= existing.floorMinor ? "COMPLETED" : "OPEN",
        },
      });
    });
    return { bargain };
  });


  app.post("/v1/group-buys/:groupId/order", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await ensureTenantCustomer(prisma, tenant, auth.user);
    const params = z.object({ groupId: z.string().min(1).max(128) }).parse(req.params);
    const checkout = checkoutSchema.parse(req.body ?? {});
    const order = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const member = await tx.groupBuyMember.findFirst({
        where: { tenantId: tenant.id, groupBuyId: params.groupId, userId: auth.user.id },
        include: { groupBuy: true },
      });
      if (!member) throw badRequest("你还没有参加这个拼团");
      if (member.groupBuy.status !== "SUCCEEDED") throw badRequest("拼团成功后才能生成优惠订单");
      if (member.orderId) {
        return tx.order.findFirstOrThrow({ where: { id: member.orderId, tenantId: tenant.id } });
      }
      const customer = await tx.tenantCustomer.findUniqueOrThrow({
        where: { tenantId_userId: { tenantId: tenant.id, userId: auth.user.id } },
      });
      const created = await createInteractiveOrder(tx, {
        tenantId: tenant.id,
        tenantCustomerId: customer.id,
        userId: auth.user.id,
        email: auth.user.email,
        productId: member.groupBuy.productId,
        variantId: member.groupBuy.variantId,
        checkout,
        specialPriceMinor: member.groupBuy.groupPriceMinor,
        sourceType: "GROUP_BUY",
        sourceId: member.groupBuy.id,
      });
      await tx.groupBuyMember.update({ where: { id: member.id }, data: { orderId: created.id } });
      return created;
    });
    return reply.code(201).send({ order });
  });

  app.post("/v1/bargains/:bargainId/order", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await ensureTenantCustomer(prisma, tenant, auth.user);
    const params = z.object({ bargainId: z.string().min(1).max(128) }).parse(req.params);
    const checkout = checkoutSchema.parse(req.body ?? {});
    const order = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const bargain = await tx.bargain.findFirst({
        where: { id: params.bargainId, tenantId: tenant.id, userId: auth.user.id },
      });
      if (!bargain) throw notFound("砍价不存在");
      if (bargain.orderId) {
        return tx.order.findFirstOrThrow({ where: { id: bargain.orderId, tenantId: tenant.id } });
      }
      if (bargain.expiresAt <= new Date() && bargain.status === "OPEN") throw badRequest("砍价已过期");
      const customer = await tx.tenantCustomer.findUniqueOrThrow({
        where: { tenantId_userId: { tenantId: tenant.id, userId: auth.user.id } },
      });
      const created = await createInteractiveOrder(tx, {
        tenantId: tenant.id,
        tenantCustomerId: customer.id,
        userId: auth.user.id,
        email: auth.user.email,
        productId: bargain.productId,
        variantId: bargain.variantId,
        checkout,
        specialPriceMinor: bargain.currentMinor,
        sourceType: "BARGAIN",
        sourceId: bargain.id,
      });
      await tx.bargain.update({
        where: { id: bargain.id },
        data: { orderId: created.id, status: "ORDER_CREATED" },
      });
      return created;
    });
    return reply.code(201).send({ order });
  });

  app.post("/v1/lotteries/:lotteryId/draw", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const params = z.object({ lotteryId: z.string().min(1).max(128) }).parse(req.params);
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const lottery = await tx.lottery.findFirst({
        where: { id: params.lotteryId, tenantId: tenant.id, active: true },
        include: { prizes: true },
      });
      if (!lottery || lottery.startsAt > new Date() || lottery.endsAt <= new Date()) {
        throw badRequest("抽奖活动未开始或已结束");
      }
      if (lottery.pointsCost > 0) {
        await adjustPoints(tx, {
          tenantId: tenant.id,
          userId: auth.user.id,
          points: -lottery.pointsCost,
          type: "LOTTERY_DRAW",
          description: `${lottery.name} 抽奖消耗`,
        });
      }
      const available = lottery.prizes.filter(
        (prize) => prize.stock === null || prize.wonCount < prize.stock,
      );
      const prize = pickWeightedPrize(available);
      const draw = await tx.lotteryDraw.create({
        data: {
          tenantId: tenant.id,
          lotteryId: lottery.id,
          prizeId: prize?.id,
          userId: auth.user.id,
        },
      });
      if (prize) {
        await tx.lotteryPrize.update({
          where: { id: prize.id },
          data: { wonCount: { increment: 1 } },
        });
        if (prize.type === "COUPON") {
          const code = prize.couponCode ?? `WIN${draw.id.slice(-8).toUpperCase()}`;
          await tx.coupon.upsert({
            where: { tenantId_code: { tenantId: tenant.id, code } },
            update: {},
            create: {
              tenantId: tenant.id,
              code,
              name: prize.name,
              type: "PERCENT",
              value: 10,
              currency: "CNY",
              usageLimit: 1,
              endsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
            },
          });
        }
        if (prize.type === "PRODUCT" && prize.productId) {
          const product = await tx.product.findFirst({ where: { id: prize.productId, tenantId: tenant.id } });
          const customer = await tx.tenantCustomer.findUnique({
            where: { tenantId_userId: { tenantId: tenant.id, userId: auth.user.id } },
          });
          if (product && customer) {
            await tx.order.create({
              data: {
                tenantId: tenant.id,
                userId: auth.user.id,
                tenantCustomerId: customer.id,
                accessTokenHash: `lottery-${draw.id}`,
                orderNo: `LLXWIN${draw.id.slice(-10).toUpperCase()}`,
                email: auth.user.email,
                status: "PROCESSING",
                subtotalMinor: product.priceMinor,
                discountMinor: product.priceMinor,
                totalMinor: 0,
                currency: product.currency,
                baseCurrency: product.currency,
                sourceType: "LOTTERY_PRIZE",
                sourceId: draw.id,
                idempotencyKey: `lottery-prize:${draw.id}`,
                requestHash: draw.id,
                paidAt: new Date(),
                items: { create: { productId: product.id, merchantId: product.merchantId ?? null, productSku: product.sku, productName: product.name, productKind: product.kind, fulfillmentMode: product.fulfillmentMode, quantity: 1, unitPriceMinor: product.priceMinor, lineTotalMinor: product.priceMinor } },
              },
            });
          }
        }
        if (prize.type === "POINTS" && prize.points > 0) {
          await adjustPoints(tx, {
            tenantId: tenant.id,
            userId: auth.user.id,
            points: prize.points,
            type: "LOTTERY_PRIZE",
            description: `${lottery.name} 中奖：${prize.name}`,
            dedupeKey: `lottery-draw:${draw.id}`,
          });
        }
      }
      return { draw, prize };
    });
    return result;
  });

  app.get("/v1/admin/interactive", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const [groups, bargains, lotteries] = await withTenantTransaction(
      prisma,
      tenant.id,
      async (tx) => {
        const [groups, bargains, lotteries] = await Promise.all([
          tx.groupBuy.findMany({
            where: { tenantId: tenant.id },
            include: { product: { select: { name: true } } },
            orderBy: { createdAt: "desc" },
            take: 50,
          }),
          tx.bargain.findMany({
            where: { tenantId: tenant.id },
            include: { product: { select: { name: true } }, helps: true },
            orderBy: { createdAt: "desc" },
            take: 50,
          }),
          tx.lottery.findMany({
            where: { tenantId: tenant.id },
            include: { prizes: true, draws: true },
            orderBy: { createdAt: "desc" },
          }),
        ]);
        return [groups, bargains, lotteries] as const;
      },
    );
    return { groups, bargains, lotteries };
  });

  app.post("/v1/admin/lotteries", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const body = z
      .object({
        name: z.string().trim().min(1).max(120),
        description: z.string().trim().max(1000).optional(),
        pointsCost: z.number().int().nonnegative().default(10),
        startsAt: z.coerce.date(),
        endsAt: z.coerce.date(),
        prizeName: z.string().trim().min(1).max(120),
        prizeType: z.enum(["POINTS", "COUPON", "PRODUCT"]).default("POINTS"),
        couponCode: z.string().trim().max(80).optional(),
        productId: z.string().trim().max(128).optional(),
        prizePoints: z.number().int().nonnegative().default(50),
        prizeWeight: z.number().int().positive().default(10),
      })
      .parse(req.body);
    if (body.endsAt <= body.startsAt) throw badRequest("抽奖结束时间必须晚于开始时间");
    const lottery = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const created = await tx.lottery.create({
        data: {
          tenantId: tenant.id,
          name: body.name,
          description: body.description,
          pointsCost: body.pointsCost,
          startsAt: body.startsAt,
          endsAt: body.endsAt,
        },
      });
      await tx.lotteryPrize.createMany({
        data: [
          {
            tenantId: tenant.id,
            lotteryId: created.id,
            name: body.prizeName,
            type: body.prizeType,
            points: body.prizePoints,
            couponCode: body.couponCode,
            productId: body.productId,
            weight: body.prizeWeight,
          },
          {
            tenantId: tenant.id,
            lotteryId: created.id,
            name: "谢谢参与",
            type: "NONE",
            points: 0,
            weight: 90,
          },
        ],
      });
      return created;
    });
    return reply.code(201).send({ lottery });
  });
}
