import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { assertCsrf, requireTenantPermission, requireUser } from "../auth.js";
import type { ApiConfig } from "../config.js";
import { convertMinor, supportedCurrencies, supportedLocales } from "../currency-service.js";
import { withTenantTransaction } from "../db.js";
import { notFound } from "../errors.js";
import { resolveTenant } from "../tenant.js";

export function registerLocalizationRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  app.get("/v1/localization", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [settings, rates] = await Promise.all([
        tx.tenantCommerceSettings.findUnique({ where: { tenantId: tenant.id } }),
        tx.exchangeRate.findMany({
          where: { tenantId: tenant.id, active: true },
          orderBy: { quoteCurrency: "asc" },
        }),
      ]);
      return { settings, rates };
    });
    return {
      defaultLocale: result.settings?.defaultLocale ?? "zh-CN",
      enabledLocales: result.settings?.enabledLocales ?? [...supportedLocales],
      baseCurrency: result.settings?.baseCurrency ?? tenant.defaultCurrency,
      enabledCurrencies: result.settings?.enabledCurrencies ?? [...supportedCurrencies],
      rates: result.rates.map((rate) => ({
        baseCurrency: rate.baseCurrency,
        quoteCurrency: rate.quoteCurrency,
        rate: rate.rateMicro / 1_000_000,
        rateMicro: rate.rateMicro,
        source: rate.source,
        updatedAt: rate.updatedAt,
      })),
    };
  });

  app.get("/v1/localization/convert", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const query = z
      .object({
        amountMinor: z.coerce.number().int().nonnegative(),
        from: z.string().length(3).default("CNY"),
        to: z.string().length(3),
      })
      .parse(req.query);
    if (query.from === query.to) {
      return { amountMinor: query.amountMinor, currency: query.to, rate: 1 };
    }
    const rate = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.exchangeRate.findUnique({
        where: {
          tenantId_baseCurrency_quoteCurrency: {
            tenantId: tenant.id,
            baseCurrency: query.from,
            quoteCurrency: query.to,
          },
        },
      }),
    );
    if (!rate || !rate.active) throw notFound("汇率不存在");
    return {
      amountMinor: convertMinor(query.amountMinor, rate.rateMicro),
      currency: query.to,
      rate: rate.rateMicro / 1_000_000,
    };
  });

  app.get("/v1/admin/localization", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const [settings, rates, translations, products] = await withTenantTransaction(
      prisma,
      tenant.id,
      async (tx) => {
        const [settings, rates, translations, products] = await Promise.all([
          tx.tenantCommerceSettings.findUnique({ where: { tenantId: tenant.id } }),
          tx.exchangeRate.findMany({ where: { tenantId: tenant.id }, orderBy: { quoteCurrency: "asc" } }),
          tx.productTranslation.findMany({
            where: { tenantId: tenant.id },
            include: { product: { select: { name: true, slug: true } } },
            orderBy: { updatedAt: "desc" },
            take: 100,
          }),
          tx.product.findMany({
            where: { tenantId: tenant.id },
            select: { id: true, name: true, slug: true },
            orderBy: { createdAt: "desc" },
            take: 100,
          }),
        ]);
        return [settings, rates, translations, products] as const;
      },
    );
    return { settings, rates, translations, products };
  });

  app.put("/v1/admin/localization/settings", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const body = z
      .object({
        defaultLocale: z.enum(supportedLocales),
        enabledLocales: z.array(z.enum(supportedLocales)).min(1),
        baseCurrency: z.enum(supportedCurrencies),
        enabledCurrencies: z.array(z.enum(supportedCurrencies)).min(1),
      })
      .parse(req.body);
    const settings = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.tenantCommerceSettings.upsert({
        where: { tenantId: tenant.id },
        create: { tenantId: tenant.id, ...body },
        update: body,
      }),
    );
    return { settings };
  });

  app.post("/v1/admin/exchange-rates", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const body = z
      .object({
        baseCurrency: z.enum(supportedCurrencies),
        quoteCurrency: z.enum(supportedCurrencies),
        rate: z.number().positive(),
        source: z.string().trim().max(40).default("MANUAL"),
      })
      .parse(req.body);
    const rate = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.exchangeRate.upsert({
        where: {
          tenantId_baseCurrency_quoteCurrency: {
            tenantId: tenant.id,
            baseCurrency: body.baseCurrency,
            quoteCurrency: body.quoteCurrency,
          },
        },
        create: {
          tenantId: tenant.id,
          baseCurrency: body.baseCurrency,
          quoteCurrency: body.quoteCurrency,
          rateMicro: Math.round(body.rate * 1_000_000),
          source: body.source,
        },
        update: {
          rateMicro: Math.round(body.rate * 1_000_000),
          source: body.source,
          active: true,
        },
      }),
    );
    return reply.code(201).send({ rate });
  });

  app.post("/v1/admin/product-translations", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "products.manage");
    const body = z
      .object({
        productId: z.string().min(1).max(128),
        locale: z.enum(supportedLocales),
        name: z.string().trim().min(1).max(200),
        description: z.string().trim().max(5000).optional(),
      })
      .parse(req.body);
    const translation = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const product = await tx.product.findFirst({
        where: { id: body.productId, tenantId: tenant.id },
      });
      if (!product) throw notFound("商品不存在");
      return tx.productTranslation.upsert({
        where: {
          tenantId_productId_locale: {
            tenantId: tenant.id,
            productId: body.productId,
            locale: body.locale,
          },
        },
        create: { tenantId: tenant.id, ...body },
        update: { name: body.name, description: body.description },
      });
    });
    return reply.code(201).send({ translation });
  });
}
