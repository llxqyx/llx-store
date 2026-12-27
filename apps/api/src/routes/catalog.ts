import type { Prisma, PrismaClient, Product } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { notFound } from "../errors.js";
import { resolveTenant } from "../tenant.js";
import { convertMinor } from "../currency-service.js";

const productQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  category: z.string().trim().max(80).optional(),
  kind: z.enum(["PHYSICAL", "CARD_KEY", "DIGITAL_FILE", "MEMBERSHIP", "SERVICE"]).optional(),
  sort: z.enum(["newest", "price_asc", "price_desc", "name_asc"]).default("newest"),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(24),
  locale: z.string().trim().max(20).optional(),
  currency: z.string().trim().length(3).optional(),
});

const productInclude = {
  category: { select: { id: true, slug: true, name: true } },
  images: {
    orderBy: [{ isPrimary: "desc" as const }, { sortOrder: "asc" as const }],
    select: { id: true, url: true, altText: true, sortOrder: true, isPrimary: true },
  },
  variants: {
    where: { status: "ACTIVE" as const },
    orderBy: [{ sortOrder: "asc" as const }, { createdAt: "asc" as const }],
    select: {
      id: true,
      sku: true,
      name: true,
      options: true,
      priceMinor: true,
      compareAtPriceMinor: true,
      stock: true,
      reservedStock: true,
      status: true,
      sortOrder: true,
    },
  },
} satisfies Prisma.ProductInclude;

type CatalogProduct = Prisma.ProductGetPayload<{ include: typeof productInclude }>;

export function serializeProduct(
  product: CatalogProduct & { translations?: Array<{ name: string; description: string | null }> },
  options?: { currency?: string; rateMicro?: number },
) {
  const { stock, reservedStock, variants, translations, ...rest } = product;
  const translation = translations?.[0];
  const displayCurrency = options?.currency ?? product.currency;
  const rateMicro = options?.rateMicro ?? 1_000_000;
  return {
    ...rest,
    name: translation?.name ?? product.name,
    description: translation?.description ?? product.description,
    displayCurrency,
    displayPriceMinor: convertMinor(product.priceMinor, rateMicro),
    exchangeRateMicro: rateMicro,
    availableStock:
      product.kind === "SERVICE" || product.kind === "MEMBERSHIP" || stock >= 999999999
        ? null
        : Math.max(stock - reservedStock, 0),
    variants: variants.map(({ stock: variantStock, reservedStock: variantReserved, ...variant }) => ({
      ...variant,
      displayPriceMinor: convertMinor(variant.priceMinor, rateMicro),
      availableStock:
        product.kind === "SERVICE" || product.kind === "MEMBERSHIP" || variantStock >= 999999999 || stock >= 999999999
          ? null
          : Math.max(variantStock - variantReserved, 0),
    })),
  };
}

export function registerCatalogRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  app.get("/v1/categories", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const categories = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.category.findMany({
        where: { tenantId: tenant.id, active: true },
        orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
        select: {
          id: true,
          parentId: true,
          slug: true,
          name: true,
          description: true,
          imageUrl: true,
          sortOrder: true,
          _count: { select: { products: { where: { status: "ACTIVE" } } } },
        },
      }),
    );
    return {
      items: categories.map(({ _count, ...category }) => ({
        ...category,
        productCount: _count.products,
      })),
    };
  });

  app.get("/v1/products", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const query = productQuerySchema.parse(req.query);

    const where: Prisma.ProductWhereInput = {
      tenantId: tenant.id,
      status: "ACTIVE",
      ...(query.kind ? { kind: query.kind } : {}),
      ...(query.category ? { category: { slug: query.category, active: true } } : {}),
      ...(query.q
        ? {
            OR: [
              { name: { contains: query.q, mode: "insensitive" } },
              { description: { contains: query.q, mode: "insensitive" } },
              { sku: { contains: query.q, mode: "insensitive" } },
              { variants: { some: { sku: { contains: query.q, mode: "insensitive" } } } },
            ],
          }
        : {}),
    };

    const orderBy: Prisma.ProductOrderByWithRelationInput[] =
      query.sort === "price_asc"
        ? [{ priceMinor: "asc" }]
        : query.sort === "price_desc"
          ? [{ priceMinor: "desc" }]
          : query.sort === "name_asc"
            ? [{ name: "asc" }]
            : [{ sortOrder: "asc" }, { createdAt: "asc" }];

    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [total, products, rate] = await Promise.all([
        tx.product.count({ where }),
        tx.product.findMany({
          where,
          include: {
            ...productInclude,
            translations: query.locale ? { where: { locale: query.locale } } : false,
          },
          orderBy,
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
        query.currency && query.currency !== tenant.defaultCurrency
          ? tx.exchangeRate.findUnique({
              where: {
                tenantId_baseCurrency_quoteCurrency: {
                  tenantId: tenant.id,
                  baseCurrency: tenant.defaultCurrency,
                  quoteCurrency: query.currency,
                },
              },
            })
          : null,
      ]);
      return { total, products, rate };
    });

    return {
      items: result.products.map((product) =>
        serializeProduct(product as never, {
          currency: query.currency,
          rateMicro: result.rate?.rateMicro,
        }),
      ),
      pagination: {
        page: query.page,
        pageSize: query.pageSize,
        total: result.total,
        totalPages: Math.max(Math.ceil(result.total / query.pageSize), 1),
      },
    };
  });

  app.get("/v1/products/:slug", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const params = z.object({ slug: z.string().trim().min(1).max(120) }).parse(req.params);
    const query = z
      .object({
        locale: z.string().trim().max(20).optional(),
        currency: z.string().trim().length(3).optional(),
      })
      .parse(req.query);
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [product, rate] = await Promise.all([
        tx.product.findFirst({
          where: { tenantId: tenant.id, slug: params.slug, status: "ACTIVE" },
          include: {
            ...productInclude,
            translations: query.locale ? { where: { locale: query.locale } } : false,
          },
        }),
        query.currency && query.currency !== tenant.defaultCurrency
          ? tx.exchangeRate.findUnique({
              where: {
                tenantId_baseCurrency_quoteCurrency: {
                  tenantId: tenant.id,
                  baseCurrency: tenant.defaultCurrency,
                  quoteCurrency: query.currency,
                },
              },
            })
          : null,
      ]);
      return { product, rate };
    });
    if (!result.product) throw notFound("商品不存在或已下架");
    return serializeProduct(result.product as never, {
      currency: query.currency,
      rateMicro: result.rate?.rateMicro,
    });
  });
}
