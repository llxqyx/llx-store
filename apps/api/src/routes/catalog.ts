import type { Prisma, PrismaClient, Product } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { notFound } from "../errors.js";
import { resolveHostShopContext, resolveTenant } from "../tenant.js";
import { convertMinor } from "../currency-service.js";

/**
 * 商品展示隔离：店铺前台（主站/分站首页、搜索、分类）只展示店铺自营商品
 * （Product.merchantId 为 NULL）；入驻商家商品只在该商家的店铺页展示，
 * 即请求显式带 merchantId 时才返回，且商家须为本店 ACTIVE 商家。
 * 商家商品详情同样必须带对应 merchantId，无商家上下文一律 404，
 * 避免商家商品混入主站前台或被主站链接直接打开。
 */
const merchantIdSchema = z.string().trim().min(1).max(128);

const productQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  category: z.string().trim().max(80).optional(),
  merchantId: merchantIdSchema.optional(),
  kind: z.enum(["PHYSICAL", "CARD_KEY", "DIGITAL_FILE", "MEMBERSHIP", "SERVICE"]).optional(),
  sort: z.enum(["newest", "price_asc", "price_desc", "name_asc"]).default("newest"),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(24),
  locale: z.string().trim().max(20).optional(),
  currency: z.string().trim().length(3).optional(),
});

const productInclude = {
  category: { select: { id: true, slug: true, name: true } },
  merchant: { select: { id: true, name: true } },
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

/** 商家上下文校验：必须是当前店铺内 ACTIVE 商家，否则按不存在处理。 */
async function requireActiveMerchant(
  tx: Prisma.TransactionClient,
  tenantId: string,
  merchantId: string,
): Promise<void> {
  const merchant = await tx.merchant.findFirst({
    where: { id: merchantId, tenantId, status: "ACTIVE" },
    select: { id: true },
  });
  if (!merchant) throw notFound("商家店铺不存在或已停用");
}

export function registerCatalogRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  // 商家店铺页公开信息：只给展示字段，不暴露联系人邮箱/电话等入驻资料。
  // 商家不存在、已冻结或不属于当前店铺域名时一律 404。
  // 入驻商家公开列表：供站点地图与页脚内链使用，只给展示字段。
  // 商家域名下只返回该商家自己，不把其他商家串到本店域名下。
  app.get("/v1/merchants", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const host = await resolveHostShopContext(req, prisma);
    const items = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.merchant.findMany({
        where: {
          tenantId: tenant.id,
          status: "ACTIVE",
          ...(host.merchant ? { id: host.merchant.id } : {}),
        },
        select: { id: true, name: true, businessScope: true, hostname: true, updatedAt: true },
        orderBy: { createdAt: "asc" },
        take: 500,
      }),
    );
    return { items };
  });

  app.get("/v1/merchants/:merchantId", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const params = z.object({ merchantId: merchantIdSchema }).parse(req.params);
    const merchant = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const row = await tx.merchant.findFirst({
        where: { id: params.merchantId, tenantId: tenant.id, status: "ACTIVE" },
        select: { id: true, name: true, businessScope: true, logoUrl: true, createdAt: true },
      });
      if (!row) return null;
      const productCount = await tx.product.count({
        where: { tenantId: tenant.id, merchantId: row.id, status: "ACTIVE" },
      });
      return { ...row, productCount };
    });
    if (!merchant) throw notFound("商家店铺不存在或已停用");
    return merchant;
  });

  app.get("/v1/categories", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const query = z.object({ merchantId: merchantIdSchema.optional() }).parse(req.query);
    const host = await resolveHostShopContext(req, prisma);
    const merchantId = host.merchant?.id ?? query.merchantId;
    if (host.merchant && query.merchantId && query.merchantId !== host.merchant.id) throw notFound("商家店铺不存在或已停用");
    const categories = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      // 商家店铺页分类计数只算该商家商品；主站只算自营商品。
      if (merchantId) await requireActiveMerchant(tx, tenant.id, merchantId);
      return tx.category.findMany({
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
          _count: {
            select: {
              products: {
                where: { status: "ACTIVE", merchantId: merchantId ?? null },
              },
            },
          },
        },
      });
    });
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
    const host = await resolveHostShopContext(req, prisma);
    const merchantId = host.merchant?.id ?? query.merchantId;
    if (host.merchant && query.merchantId && query.merchantId !== host.merchant.id) throw notFound("商家店铺不存在或已停用");

    const where: Prisma.ProductWhereInput = {
      tenantId: tenant.id,
      status: "ACTIVE",
      // 无商家上下文 = 店铺前台，只展示自营商品；有 merchantId = 商家店铺页。
      merchantId: merchantId ?? null,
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
      if (merchantId) await requireActiveMerchant(tx, tenant.id, merchantId);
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
        merchantId: merchantIdSchema.optional(),
      })
      .parse(req.query);
    const host = await resolveHostShopContext(req, prisma);
    const merchantId = host.merchant?.id ?? query.merchantId;
    if (host.merchant && query.merchantId && query.merchantId !== host.merchant.id) throw notFound("商家店铺不存在或已停用");
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      if (merchantId) await requireActiveMerchant(tx, tenant.id, merchantId);
      const [product, rate] = await Promise.all([
        tx.product.findFirst({
          // 商家商品必须带对应 merchantId 才能打开；主站上下文只打开自营商品。
          where: {
            tenantId: tenant.id,
            slug: params.slug,
            status: "ACTIVE",
            merchantId: merchantId ?? null,
          },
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
