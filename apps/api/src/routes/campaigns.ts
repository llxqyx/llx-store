import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { assertCsrf, requireTenantPermission, requireUser } from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { badRequest, notFound } from "../errors.js";
import { resolveTenant } from "../tenant.js";

export function registerCampaignRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  app.get("/v1/campaigns", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const now = new Date();
    const campaigns = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.marketingCampaign.findMany({
        where: {
          tenantId: tenant.id,
          active: true,
          startsAt: { lte: now },
          endsAt: { gt: now },
        },
        include: {
          product: {
            select: {
              id: true, slug: true, name: true, priceMinor: true, currency: true, merchantId: true,
              images: { orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }], take: 1, select: { url: true, altText: true } },
            },
          },
        },
        orderBy: { endsAt: "asc" },
      }),
    );
    return {
      items: campaigns
        // 店铺前台活动区只展示自营商品活动，商家商品活动不进主站前台。
        .filter((campaign) => !campaign.product?.merchantId)
        .filter((campaign) => campaign.stockLimit === null || campaign.soldCount < campaign.stockLimit)
        .map((campaign) => ({
          ...campaign,
          remainingStock:
            campaign.stockLimit === null
              ? null
              : Math.max(campaign.stockLimit - campaign.soldCount, 0),
        })),
    };
  });

  app.get("/v1/admin/campaigns", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const [campaigns, products] = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [campaigns, products] = await Promise.all([
        tx.marketingCampaign.findMany({
          where: { tenantId: tenant.id },
          include: { product: { select: { name: true, slug: true } } },
          orderBy: { createdAt: "desc" },
        }),
        tx.product.findMany({
          where: { tenantId: tenant.id },
          select: { id: true, name: true, slug: true, priceMinor: true },
          orderBy: { createdAt: "desc" },
          take: 100,
        }),
      ]);
      return [campaigns, products] as const;
    });
    return { campaigns, products };
  });

  app.post("/v1/admin/campaigns", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const body = z
      .object({
        productId: z.string().min(1).max(128).optional(),
        name: z.string().trim().min(1).max(120),
        description: z.string().trim().max(1000).optional(),
        type: z.enum(["FLASH_SALE", "PERCENT_OFF", "FULL_REDUCTION"]),
        discountPercent: z.number().int().min(0).max(100).default(0),
        discountMinor: z.number().int().nonnegative().default(0),
        thresholdMinor: z.number().int().nonnegative().default(0),
        salePriceMinor: z.number().int().nonnegative().optional(),
        stockLimit: z.number().int().positive().optional(),
        perUserLimit: z.number().int().positive().optional(),
        startsAt: z.coerce.date(),
        endsAt: z.coerce.date(),
      })
      .parse(req.body);
    if (body.endsAt <= body.startsAt) throw badRequest("活动结束时间必须晚于开始时间");
    if (body.type === "FLASH_SALE" && (!body.productId || body.salePriceMinor === undefined)) {
      throw badRequest("秒杀活动必须选择商品并填写秒杀价");
    }
    const campaign = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      if (body.productId) {
        const product = await tx.product.findFirst({
          where: { id: body.productId, tenantId: tenant.id },
        });
        if (!product) throw notFound("商品不存在");
      }
      return tx.marketingCampaign.create({
        data: { tenantId: tenant.id, ...body },
      });
    });
    return reply.code(201).send({ campaign });
  });

  app.patch("/v1/admin/campaigns/:campaignId", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const params = z.object({ campaignId: z.string().min(1).max(128) }).parse(req.params);
    const body = z.object({ active: z.boolean() }).parse(req.body);
    const campaign = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.marketingCampaign.findFirst({
        where: { id: params.campaignId, tenantId: tenant.id },
      });
      if (!existing) throw notFound("活动不存在");
      return tx.marketingCampaign.update({
        where: { id: existing.id },
        data: { active: body.active },
      });
    });
    return { campaign };
  });
}
