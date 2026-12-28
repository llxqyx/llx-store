import { createHash, randomBytes } from "node:crypto";
import type { Cart, Prisma, PrismaClient, Tenant, User } from "@prisma/client";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  createOpaqueToken,
  ensureTenantCustomer,
  hashToken,
  requireUser,
  type AuthContext,
} from "../auth.js";
import { priceCart } from "../cart.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { AppError, badRequest, conflict, notFound } from "../errors.js";
import { resolveTenant } from "../tenant.js";
import { calculateCommercePricing } from "../commerce-pricing.js";
import { adjustPoints } from "../points-service.js";
import { reserveCardKeysForOrder } from "../card-key-service.js";
import { convertMinor } from "../currency-service.js";
import { campaignDiscount, isCampaignActive } from "../campaign-service.js";
import { isValidReferralCode, normalizeReferralCode } from "../referral-service.js";

const CART_COOKIE = "llx_cart";
const addItemSchema = z.object({
  productId: z.string().min(1).max(128),
  variantId: z.string().min(1).max(128).nullable().optional(),
  quantity: z.number().int().min(1).max(10_000).default(1),
});
const updateItemSchema = z.object({ quantity: z.number().int().min(0).max(10_000) });
const couponSchema = z.object({ code: z.string().trim().min(1).max(80) });
/** 空字符串按未填写处理，避免可选字段传 "" 时整单校验失败。 */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => value || undefined);

const addressSchema = z.object({
  recipientName: z.string().trim().min(1).max(80),
  phone: z.string().trim().min(3).max(40),
  country: z.string().trim().toUpperCase().length(2).default("CN"),
  province: z.string().trim().min(1).max(80),
  city: z.string().trim().min(1).max(80),
  district: optionalText(80),
  addressLine: z.string().trim().min(1).max(300),
  postalCode: optionalText(20),
  isDefault: z.boolean().default(false),
});
export const checkoutSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254)
    .optional()
    .transform((value) => value || undefined)
    .pipe(z.string().email().max(254).optional()),
  addressId: optionalText(128),
  address: addressSchema.optional(),
  invoice: z
    .object({
      type: z.enum(["PERSONAL", "COMPANY"]),
      title: z.string().trim().min(1).max(200),
      taxId: z
        .string()
        .trim()
        .max(40)
        .optional()
        .transform((value) => value || undefined)
        .pipe(z.string().min(5).max(40).optional()),
      email: z.string().trim().toLowerCase().email().max(254).optional(),
    })
    .optional(),
  usePoints: z.number().int().nonnegative().default(0),
  referralCode: optionalText(40),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .max(3)
    .optional()
    .transform((value) => value || undefined)
    .pipe(z.string().length(3).optional()),
  locale: z.string().trim().max(20).default("zh-CN"),
});

/** 不限库存的哨兵值：后台库存留空时落库为该值，结算不预留库存。 */
export const UNLIMITED_STOCK = 999_999_999;

const cartInclude = {
  coupon: true,
  items: {
    orderBy: { createdAt: "asc" as const },
    include: {
      product: {
        include: {
          category: { select: { id: true, slug: true, name: true } },
          images: {
            orderBy: [{ isPrimary: "desc" as const }, { sortOrder: "asc" as const }],
            take: 1,
            select: { url: true, altText: true },
          },
        },
      },
      variant: true,
    },
  },
} satisfies Prisma.CartInclude;

type CartWithItems = Prisma.CartGetPayload<{ include: typeof cartInclude }>;

function serializeCart(cart: CartWithItems | null, currency = "CNY") {
  if (!cart) {
    return {
      id: null,
      currency,
      items: [],
      coupon: null,
      pricing: priceCart([], null, currency),
    };
  }

  const items = cart.items.map((item) => {
    const unitPriceMinor = item.variant?.priceMinor ?? item.product.priceMinor;
    const effectiveStock = item.variant?.stock ?? item.product.stock;
    const availableStock =
      item.product.kind === "SERVICE" ||
      item.product.kind === "MEMBERSHIP" ||
      effectiveStock >= UNLIMITED_STOCK
        ? null
        : Math.max(
            effectiveStock -
              (item.variant?.reservedStock ?? item.product.reservedStock),
            0,
          );
    return {
      id: item.id,
      productId: item.productId,
      variantId: item.variantId,
      quantity: item.quantity,
      unitPriceMinor,
      lineTotalMinor: unitPriceMinor * item.quantity,
      availableStock,
      product: {
        id: item.product.id,
        sku: item.product.sku,
        slug: item.product.slug,
        name: item.product.name,
        kind: item.product.kind,
        fulfillmentMode: item.product.fulfillmentMode,
        status: item.product.status,
        currency: item.product.currency,
        category: item.product.category,
        image: item.product.images[0] ?? null,
      },
      variant: item.variant
        ? {
            id: item.variant.id,
            sku: item.variant.sku,
            name: item.variant.name,
            options: item.variant.options,
            status: item.variant.status,
          }
        : null,
    };
  });

  return {
    id: cart.id,
    currency: cart.currency,
    items,
    coupon: cart.coupon
      ? {
          id: cart.coupon.id,
          code: cart.coupon.code,
          name: cart.coupon.name,
          type: cart.coupon.type,
          value: cart.coupon.value,
        }
      : null,
    pricing: priceCart(items, cart.coupon, cart.currency),
    expiresAt: cart.expiresAt,
    updatedAt: cart.updatedAt,
  };
}

async function optionalAuth(req: FastifyRequest, prisma: PrismaClient): Promise<AuthContext | null> {
  try {
    return await requireUser(req, prisma);
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 401) return null;
    throw error;
  }
}

function readGuestToken(req: FastifyRequest): string | null {
  const header = req.headers["x-cart-token"];
  if (typeof header === "string" && header.trim()) return header.trim();
  return (
    (req as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies?.[
      CART_COOKIE
    ] ?? null
  );
}

function setGuestCookie(reply: FastifyReply, token: string, config: ApiConfig): void {
  reply.setCookie(CART_COOKIE, token, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: "lax",
    path: "/",
    maxAge: 30 * 24 * 60 * 60,
  });
}

async function getTenantCustomerId(
  prisma: PrismaClient,
  tenant: Tenant,
  user: User,
): Promise<string> {
  await ensureTenantCustomer(prisma, tenant, user);
  const customer = await withTenantTransaction(prisma, tenant.id, (tx) =>
    tx.tenantCustomer.findUnique({
      where: { tenantId_userId: { tenantId: tenant.id, userId: user.id } },
      select: { id: true },
    }),
  );
  if (!customer) throw new Error("Tenant customer profile was not created");
  return customer.id;
}

async function findOrCreateCart(
  req: FastifyRequest,
  reply: FastifyReply,
  prisma: PrismaClient,
  config: ApiConfig,
  tenant: Tenant,
  auth: AuthContext | null,
  create: boolean,
): Promise<CartWithItems | null> {
  const guestToken = readGuestToken(req);
  const guestTokenHash = guestToken ? hashToken(guestToken) : null;
  const tenantCustomerId = auth ? await getTenantCustomerId(prisma, tenant, auth.user) : null;

  return withTenantTransaction(prisma, tenant.id, async (tx) => {
    let cart: Cart | null = null;

    if (tenantCustomerId) {
      cart = await tx.cart.findFirst({
        where: { tenantId: tenant.id, tenantCustomerId, status: "ACTIVE" },
        orderBy: { updatedAt: "desc" },
      });

      if (guestTokenHash) {
        const guestCart = await tx.cart.findFirst({
          where: { tenantId: tenant.id, guestTokenHash, status: "ACTIVE" },
          include: { items: true },
        });
        if (guestCart && guestCart.id !== cart?.id) {
          if (!cart) {
            cart = await tx.cart.update({
              where: { id: guestCart.id },
              data: { tenantCustomerId, guestTokenHash: null },
            });
          } else {
            for (const item of guestCart.items) {
              const existing = await tx.cartItem.findFirst({
                where: {
                  cartId: cart.id,
                  productId: item.productId,
                  variantId: item.variantId,
                },
              });
              if (existing) {
                await tx.cartItem.update({
                  where: { id: existing.id },
                  data: { quantity: Math.min(existing.quantity + item.quantity, 10_000) },
                });
              } else {
                await tx.cartItem.update({
                  where: { id: item.id },
                  data: { cartId: cart.id },
                });
              }
            }
            await tx.cart.update({
              where: { id: guestCart.id },
              data: { status: "ABANDONED", guestTokenHash: null },
            });
          }
        }
      }
    } else if (guestTokenHash) {
      cart = await tx.cart.findFirst({
        where: { tenantId: tenant.id, guestTokenHash, status: "ACTIVE" },
      });
    }

    if (!cart && create) {
      let tokenHash = guestTokenHash;
      if (!tenantCustomerId && !tokenHash) {
        const token = createOpaqueToken();
        tokenHash = hashToken(token);
        setGuestCookie(reply, token, config);
      }
      cart = await tx.cart.create({
        data: {
          tenantId: tenant.id,
          tenantCustomerId,
          guestTokenHash: tenantCustomerId ? null : tokenHash,
          currency: tenant.defaultCurrency,
          expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        },
      });
    }

    if (!cart) return null;
    return tx.cart.findUnique({ where: { id: cart.id }, include: cartInclude });
  });
}

async function loadCart(prisma: PrismaClient, tenantId: string, cartId: string) {
  return withTenantTransaction(prisma, tenantId, (tx) =>
    tx.cart.findUnique({ where: { id: cartId }, include: cartInclude }),
  );
}

function createOrderNo(): string {
  const date = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  return `LLX${date}${randomBytes(6).toString("hex").toUpperCase()}`;
}

export function registerCartRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  app.get("/v1/cart", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await optionalAuth(req, prisma);
    const cart = await findOrCreateCart(req, reply, prisma, config, tenant, auth, false);
    return serializeCart(cart, tenant.defaultCurrency);
  });

  app.post("/v1/cart/items", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await optionalAuth(req, prisma);
    if (auth) assertCsrf(req, auth);
    const body = addItemSchema.parse(req.body);
    const cart = await findOrCreateCart(req, reply, prisma, config, tenant, auth, true);
    if (!cart) throw new Error("Cart was not created");

    await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const product = await tx.product.findFirst({
        where: { id: body.productId, tenantId: tenant.id, status: "ACTIVE" },
      });
      if (!product) throw notFound("商品不存在或已下架");
      if (product.currency !== cart.currency) {
        throw badRequest("购物车不能混合不同币种的商品");
      }

      let variant = null;
      if (body.variantId) {
        variant = await tx.productVariant.findFirst({
          where: {
            id: body.variantId,
            tenantId: tenant.id,
            productId: product.id,
            status: "ACTIVE",
          },
        });
        if (!variant) throw notFound("商品规格不存在或已下架");
      } else {
        const activeVariants = await tx.productVariant.count({
          where: { tenantId: tenant.id, productId: product.id, status: "ACTIVE" },
        });
        if (activeVariants > 0) throw badRequest("该商品需要选择规格");
      }

      const existing = await tx.cartItem.findFirst({
        where: { cartId: cart.id, productId: product.id, variantId: body.variantId ?? null },
      });
      const quantity = (existing?.quantity ?? 0) + body.quantity;
      if (quantity > 10_000) throw badRequest("购物车商品数量超过上限");

      if (product.kind !== "SERVICE" && product.kind !== "MEMBERSHIP") {
        const available =
          (variant?.stock ?? product.stock) - (variant?.reservedStock ?? product.reservedStock);
        if (quantity > available) throw badRequest("商品库存不足");
      }

      if (existing) {
        await tx.cartItem.update({ where: { id: existing.id }, data: { quantity } });
      } else {
        await tx.cartItem.create({
          data: {
            tenantId: tenant.id,
            cartId: cart.id,
            productId: product.id,
            variantId: body.variantId ?? null,
            quantity,
          },
        });
      }
      await tx.cart.update({
        where: { id: cart.id },
        data: { expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) },
      });
    });

    return reply.code(201).send(serializeCart(await loadCart(prisma, tenant.id, cart.id)));
  });

  app.patch("/v1/cart/items/:itemId", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await optionalAuth(req, prisma);
    if (auth) assertCsrf(req, auth);
    const params = z.object({ itemId: z.string().min(1).max(128) }).parse(req.params);
    const body = updateItemSchema.parse(req.body);
    const cart = await findOrCreateCart(req, reply, prisma, config, tenant, auth, false);
    if (!cart) throw notFound("购物车不存在");

    await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const item = await tx.cartItem.findFirst({
        where: { id: params.itemId, cartId: cart.id, tenantId: tenant.id },
        include: { product: true, variant: true },
      });
      if (!item) throw notFound("购物车商品不存在");
      if (body.quantity === 0) {
        await tx.cartItem.delete({ where: { id: item.id } });
        return;
      }
      if (item.product.kind !== "SERVICE" && item.product.kind !== "MEMBERSHIP") {
        const available =
          (item.variant?.stock ?? item.product.stock) -
          (item.variant?.reservedStock ?? item.product.reservedStock);
        if (body.quantity > available) throw badRequest("商品库存不足");
      }
      await tx.cartItem.update({ where: { id: item.id }, data: { quantity: body.quantity } });
    });

    return serializeCart(await loadCart(prisma, tenant.id, cart.id));
  });

  app.delete("/v1/cart/items/:itemId", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await optionalAuth(req, prisma);
    if (auth) assertCsrf(req, auth);
    const params = z.object({ itemId: z.string().min(1).max(128) }).parse(req.params);
    const cart = await findOrCreateCart(req, reply, prisma, config, tenant, auth, false);
    if (!cart) throw notFound("购物车不存在");
    await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.cartItem.deleteMany({
        where: { id: params.itemId, cartId: cart.id, tenantId: tenant.id },
      }),
    );
    return serializeCart(await loadCart(prisma, tenant.id, cart.id));
  });

  app.post("/v1/cart/coupon", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await optionalAuth(req, prisma);
    if (auth) assertCsrf(req, auth);
    const body = couponSchema.parse(req.body);
    const cart = await findOrCreateCart(req, reply, prisma, config, tenant, auth, true);
    if (!cart) throw new Error("Cart was not created");

    await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const coupon = await tx.coupon.findUnique({
        where: { tenantId_code: { tenantId: tenant.id, code: body.code.toUpperCase() } },
      });
      if (!coupon) throw notFound("优惠券不存在");
      await tx.cart.update({ where: { id: cart.id }, data: { couponId: coupon.id } });
    });

    const updated = await loadCart(prisma, tenant.id, cart.id);
    const serialized = serializeCart(updated);
    if (serialized.pricing.couponError) {
      throw badRequest(serialized.pricing.couponError);
    }
    return serialized;
  });

  app.delete("/v1/cart/coupon", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await optionalAuth(req, prisma);
    if (auth) assertCsrf(req, auth);
    const cart = await findOrCreateCart(req, reply, prisma, config, tenant, auth, false);
    if (!cart) return serializeCart(null, tenant.defaultCurrency);
    await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.cart.update({ where: { id: cart.id }, data: { couponId: null } }),
    );
    return serializeCart(await loadCart(prisma, tenant.id, cart.id));
  });

  app.post("/v1/checkout", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await optionalAuth(req, prisma);
    if (auth) assertCsrf(req, auth);
    const idempotencyKey = req.headers["idempotency-key"];
    if (
      typeof idempotencyKey !== "string" ||
      idempotencyKey.length < 8 ||
      idempotencyKey.length > 128
    ) {
      throw badRequest("结算必须提供 8 到 128 个字符的 Idempotency-Key");
    }
    const body = checkoutSchema.parse(req.body ?? {});
    const email = auth?.user.email ?? body.email;
    if (!email) throw badRequest("游客结算必须提供邮箱");
    const cart = await findOrCreateCart(req, reply, prisma, config, tenant, auth, false);
    if (!cart || cart.items.length === 0) {
      const existing = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.order.findUnique({
          where: { tenantId_idempotencyKey: { tenantId: tenant.id, idempotencyKey } },
          select: {
            id: true,
            orderNo: true,
            status: true,
            subtotalMinor: true,
            discountMinor: true,
            shippingMinor: true,
            taxMinor: true,
            totalMinor: true,
            currency: true,
            couponCode: true,
            email: true,
            expiresAt: true,
          },
        }),
      );
      if (existing && existing.email === email) {
        const { email: _ignored, ...order } = existing;
        return reply.code(200).send(order);
      }
      throw badRequest("购物车为空");
    }
    const tenantCustomerId = auth ? await getTenantCustomerId(prisma, tenant, auth.user) : null;
    const requestHash = createHash("sha256")
      .update(
        JSON.stringify({
          cartId: cart.id,
          email,
          addressId: body.addressId,
          address: body.address,
          items: cart.items.map((item) => [item.productId, item.variantId, item.quantity]),
          couponId: cart.couponId,
          referralCode: body.referralCode ? normalizeReferralCode(body.referralCode) : undefined,
          invoice: body.invoice,
        }),
      )
      .digest("hex");

    // 结算事务包含计价、活动、库存预留与建单多步查询，Prisma 默认
    // 5 秒事务超时在数据库繁忙时会整单失败，前台表现为结算 502/500。
    // 事务放宽到 20 秒、连接池等待 10 秒；前台超时重试复用幂等键。
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.order.findUnique({
        where: { tenantId_idempotencyKey: { tenantId: tenant.id, idempotencyKey } },
        select: {
          id: true,
          orderNo: true,
          status: true,
          subtotalMinor: true,
          discountMinor: true,
          shippingMinor: true,
          taxMinor: true,
          totalMinor: true,
          currency: true,
          couponCode: true,
          requestHash: true,
          expiresAt: true,
        },
      });
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw conflict("Idempotency-Key 已用于不同的结算请求");
        }
        const { requestHash: _ignored, ...order } = existing;
        return { order, created: false };
      }

      const currentCart = await tx.cart.findUnique({
        where: { id: cart.id },
        include: cartInclude,
      });
      if (!currentCart || currentCart.status !== "ACTIVE" || currentCart.items.length === 0) {
        throw badRequest("购物车已失效或为空");
      }

      // 推广码：可选填写，填了必须有效且启用；推广员不能用自己的码自购计佣。
      let referral: { code: string; commissionRateBps: number } | null = null;
      if (body.referralCode) {
        const code = normalizeReferralCode(body.referralCode);
        if (!isValidReferralCode(code)) throw badRequest("推广码格式不正确");
        const profile = await tx.referralProfile.findUnique({
          where: { tenantId_code: { tenantId: tenant.id, code } },
        });
        if (!profile || !profile.active) throw badRequest("推广码不存在或已停用");
        if (auth && profile.userId === auth.user.id) throw badRequest("不能使用自己的推广码下单");
        const promoter = await tx.user.findUnique({
          where: { id: profile.userId },
          select: { email: true },
        });
        if (promoter && promoter.email.toLowerCase() === email.toLowerCase()) {
          throw badRequest("不能使用自己的推广码下单");
        }
        referral = { code: profile.code, commissionRateBps: profile.commissionRateBps };
      }

      let shippingAddress: Prisma.InputJsonValue | undefined = body.address as
        | Prisma.InputJsonValue
        | undefined;
      if (body.addressId) {
        if (!tenantCustomerId) throw badRequest("游客不能使用已保存地址");
        const address = await tx.customerAddress.findFirst({
          where: { id: body.addressId, tenantId: tenant.id, tenantCustomerId },
        });
        if (!address) throw notFound("收货地址不存在");
        shippingAddress = {
          recipientName: address.recipientName,
          phone: address.phone,
          country: address.country,
          province: address.province,
          city: address.city,
          district: address.district,
          addressLine: address.addressLine,
          postalCode: address.postalCode,
        };
      }

      const hasPhysical = currentCart.items.some((item) => item.product.kind === "PHYSICAL");
      if (hasPhysical && !shippingAddress) {
        throw badRequest("实物商品结算必须提供收货地址");
      }

      const lines = currentCart.items.map((item) => ({
        item,
        unitPriceMinor: item.variant?.priceMinor ?? item.product.priceMinor,
        quantity: item.quantity,
      }));
      const basePricing = priceCart(lines, currentCart.coupon, currentCart.currency);
      if (basePricing.couponError) throw badRequest(basePricing.couponError);
      const campaigns = await tx.marketingCampaign.findMany({
        where: { tenantId: tenant.id, active: true },
      });
      let campaignDiscountMinor = 0;
      let selectedCampaign: (typeof campaigns)[number] | null = null;
      let selectedCampaignQuantity = 0;
      for (const campaign of campaigns) {
        if (!isCampaignActive(campaign)) continue;
        const matchingLines = campaign.productId
          ? lines.filter((line) => line.item.productId === campaign.productId)
          : lines;
        if (campaign.productId && matchingLines.length === 0) continue;
        const quantity = matchingLines.reduce((sum, line) => sum + line.quantity, 0);
        if (campaign.perUserLimit && quantity > campaign.perUserLimit) continue;
        if (campaign.stockLimit !== null && campaign.soldCount + quantity > campaign.stockLimit) continue;
        const productSubtotal = matchingLines.reduce(
          (sum, line) => sum + line.unitPriceMinor * line.quantity,
          0,
        );
        const discount = campaignDiscount(
          campaign,
          basePricing.subtotalMinor,
          campaign.productId ? productSubtotal : 0,
          matchingLines[0]?.unitPriceMinor ?? 0,
          quantity,
        );
        if (discount > campaignDiscountMinor) {
          campaignDiscountMinor = Math.min(discount, basePricing.subtotalMinor);
          selectedCampaign = campaign;
          selectedCampaignQuantity = quantity;
        }
      }
      const [commerceSettings, shippingRules] = await Promise.all([
        tx.tenantCommerceSettings.findUnique({ where: { tenantId: tenant.id } }),
        tx.shippingRule.findMany({ where: { tenantId: tenant.id, active: true } }),
      ]);
      if (body.invoice && commerceSettings && !commerceSettings.invoiceEnabled) {
        throw badRequest("该店铺暂未开启发票申请");
      }
      if (body.invoice?.type === "COMPANY" && !body.invoice.taxId) {
        throw badRequest("企业发票必须填写纳税人识别号");
      }
      let pointsUsed = 0;
      let pointsDiscountMinor = 0;
      if (body.usePoints > 0) {
        if (!auth) throw badRequest("登录后才能使用积分");
        const account = await tx.pointAccount.findUnique({
          where: { tenantId_userId: { tenantId: tenant.id, userId: auth.user.id } },
        });
        const maxPoints = Math.floor(basePricing.subtotalMinor * 0.2);
        pointsUsed = Math.min(body.usePoints, account?.balance ?? 0, maxPoints);
        if (pointsUsed <= 0) throw badRequest("积分余额不足");
        pointsDiscountMinor = pointsUsed;
      }
      const commercePricing = calculateCommercePricing({
        subtotalMinor: basePricing.subtotalMinor,
        discountMinor: basePricing.discountMinor + campaignDiscountMinor + pointsDiscountMinor,
        hasPhysical,
        physicalWeightGrams: currentCart.items
          .filter((item) => item.product.kind === "PHYSICAL")
          .reduce((sum, item) => sum + item.product.weightGrams * item.quantity, 0),
        address: shippingAddress as { country?: string; province?: string; city?: string } | undefined,
        settings: commerceSettings,
        rules: shippingRules,
      });
      const orderCurrency = body.currency ?? currentCart.currency;
      let exchangeRateMicro = 1_000_000;
      if (orderCurrency !== currentCart.currency) {
        const rate = await tx.exchangeRate.findUnique({
          where: {
            tenantId_baseCurrency_quoteCurrency: {
              tenantId: tenant.id,
              baseCurrency: currentCart.currency,
              quoteCurrency: orderCurrency,
            },
          },
        });
        if (!rate || !rate.active) throw badRequest("所选币种暂无可用汇率");
        exchangeRateMicro = rate.rateMicro;
      }
      const pricing = {
        ...basePricing,
        subtotalMinor: convertMinor(basePricing.subtotalMinor, exchangeRateMicro),
        discountMinor: convertMinor(basePricing.discountMinor + campaignDiscountMinor + pointsDiscountMinor, exchangeRateMicro),
        shippingMinor: convertMinor(commercePricing.shippingMinor, exchangeRateMicro),
        taxMinor: convertMinor(commercePricing.taxMinor, exchangeRateMicro),
        totalMinor: convertMinor(commercePricing.totalMinor, exchangeRateMicro),
      };

      for (const { item } of lines) {
        if (item.product.status !== "ACTIVE") throw badRequest(`商品已下架：${item.product.sku}`);
        if (item.variant && item.variant.status !== "ACTIVE") {
          throw badRequest(`商品规格已下架：${item.variant.sku}`);
        }
        if (item.product.kind === "SERVICE" || item.product.kind === "MEMBERSHIP") continue;
        // 不限库存不做预留，避免哨兵库存被预留数长期侵蚀。
        if ((item.variant?.stock ?? item.product.stock) >= UNLIMITED_STOCK) continue;

        const reserved = item.variant
          ? await tx.$executeRaw`
              UPDATE "ProductVariant"
              SET "reservedStock" = "reservedStock" + ${item.quantity}, "updatedAt" = NOW()
              WHERE "tenantId" = ${tenant.id}
                AND "id" = ${item.variant.id}
                AND "status" = 'ACTIVE'
                AND "stock" - "reservedStock" >= ${item.quantity}
            `
          : await tx.$executeRaw`
              UPDATE "Product"
              SET "reservedStock" = "reservedStock" + ${item.quantity}, "updatedAt" = NOW()
              WHERE "tenantId" = ${tenant.id}
                AND "id" = ${item.product.id}
                AND "status" = 'ACTIVE'
                AND "stock" - "reservedStock" >= ${item.quantity}
            `;
        if (reserved !== 1) throw badRequest(`商品库存不足：${item.variant?.sku ?? item.product.sku}`);

        await tx.inventoryLedger.create({
          data: {
            tenantId: tenant.id,
            productId: item.product.id,
            variantId: item.variantId,
            deltaReserved: item.quantity,
            reason: "ORDER_RESERVATION",
            referenceType: "IDEMPOTENCY_KEY",
            referenceId: idempotencyKey,
          },
        });
      }

      if (currentCart.coupon) {
        const updatedCoupon = await tx.$executeRaw`
          UPDATE "Coupon"
          SET "usedCount" = "usedCount" + 1, "updatedAt" = NOW()
          WHERE "tenantId" = ${tenant.id}
            AND "id" = ${currentCart.coupon.id}
            AND "active" = true
            AND ("usageLimit" IS NULL OR "usedCount" < "usageLimit")
        `;
        if (updatedCoupon !== 1) throw badRequest("优惠券已达到使用上限");
      }

      const accessToken = createOpaqueToken();
      const order = await tx.order.create({
        data: {
          tenantId: tenant.id,
          accessTokenHash: hashToken(accessToken),
          userId: auth?.user.id,
          tenantCustomerId,
          couponId: currentCart.couponId,
          couponCode: currentCart.coupon?.code,
          referralCode: referral?.code,
          referralRateBps: referral?.commissionRateBps,
          orderNo: createOrderNo(),
          email,
          shippingAddress,
          status: "PENDING_PAYMENT",
          subtotalMinor: pricing.subtotalMinor,
          discountMinor: pricing.discountMinor,
          pointsUsed,
          pointsDiscountMinor,
          campaignId: selectedCampaign?.id,
          campaignQuantity: selectedCampaignQuantity,
          shippingMinor: pricing.shippingMinor,
          taxMinor: pricing.taxMinor,
          shippingRuleName: commercePricing.shippingRuleName,
          taxRateBps: commercePricing.taxRateBps,
          pricesIncludeTax: commercePricing.pricesIncludeTax,
          totalMinor: pricing.totalMinor,
          currency: orderCurrency,
          baseCurrency: currentCart.currency,
          exchangeRateMicro,
          locale: body.locale,
          idempotencyKey,
          requestHash,
          expiresAt: new Date(Date.now() + 30 * 60 * 1000),
          items: {
            create: lines.map(({ item, unitPriceMinor }) => ({
              productId: item.product.id,
              merchantId: item.product.merchantId ?? null,
              variantId: item.variantId,
              productSku: item.variant?.sku ?? item.product.sku,
              productName: item.product.name,
              variantName: item.variant?.name,
              productKind: item.product.kind,
              fulfillmentMode: item.product.fulfillmentMode,
              quantity: item.quantity,
              unitPriceMinor: convertMinor(unitPriceMinor, exchangeRateMicro),
              lineTotalMinor: convertMinor(unitPriceMinor * item.quantity, exchangeRateMicro),
            })),
          },
        },
        select: {
          id: true,
          orderNo: true,
          status: true,
          subtotalMinor: true,
          discountMinor: true,
          shippingMinor: true,
          taxMinor: true,
          totalMinor: true,
          currency: true,
          couponCode: true,
          expiresAt: true,
        },
      });

      // 卡密商品下单即锁定具体卡密，不足回滚整单。
      await reserveCardKeysForOrder(tx, tenant.id, order.id);

      if (selectedCampaign) {
        await tx.marketingCampaign.update({
          where: { id: selectedCampaign.id },
          data: { soldCount: { increment: selectedCampaignQuantity } },
        });
      }
      if (pointsUsed > 0 && auth) {
        await adjustPoints(tx, {
          tenantId: tenant.id,
          userId: auth.user.id,
          points: -pointsUsed,
          type: "ORDER_REDEMPTION",
          orderId: order.id,
          description: `订单 ${order.orderNo} 积分抵扣`,
          dedupeKey: `order-points-use:${order.id}`,
        });
      }
      if (body.invoice) {
        await tx.invoiceRequest.create({
          data: {
            tenantId: tenant.id,
            orderId: order.id,
            type: body.invoice.type,
            title: body.invoice.title,
            taxId: body.invoice.taxId,
            email: body.invoice.email ?? email,
            amountMinor: pricing.totalMinor,
            currency: currentCart.currency,
          },
        });
      }
      await tx.orderEvent.create({
        data: {
          tenantId: tenant.id,
          orderId: order.id,
          toStatus: "PENDING_PAYMENT",
          actorType: auth ? "USER" : "GUEST",
          actorId: auth?.user.id,
          reason: "购物车结算创建订单",
        },
      });
      await tx.cart.update({ where: { id: currentCart.id }, data: { status: "CONVERTED" } });
      await tx.outboxEvent.create({
        data: {
          tenantId: tenant.id,
          aggregateType: "ORDER",
          aggregateId: order.id,
          eventType: "order.created",
          payload: { orderId: order.id, orderNo: order.orderNo, source: "cart" },
        },
      });

      return { order: { ...order, accessToken }, created: true };
    }, undefined, { maxWait: 10_000, timeout: 20_000 });

    return reply.code(result.created ? 201 : 200).send(result.order);
  });

  app.get("/v1/customer/addresses", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    const tenantCustomerId = await getTenantCustomerId(prisma, tenant, auth.user);
    const addresses = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.customerAddress.findMany({
        where: { tenantId: tenant.id, tenantCustomerId },
        orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
      }),
    );
    return { items: addresses };
  });

  app.post("/v1/customer/addresses", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const body = addressSchema.parse(req.body);
    const tenantCustomerId = await getTenantCustomerId(prisma, tenant, auth.user);
    const address = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      if (body.isDefault) {
        await tx.customerAddress.updateMany({
          where: { tenantId: tenant.id, tenantCustomerId },
          data: { isDefault: false },
        });
      }
      return tx.customerAddress.create({
        data: { tenantId: tenant.id, tenantCustomerId, ...body },
      });
    });
    return reply.code(201).send(address);
  });

  app.delete("/v1/customer/addresses/:addressId", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const params = z.object({ addressId: z.string().min(1).max(128) }).parse(req.params);
    const tenantCustomerId = await getTenantCustomerId(prisma, tenant, auth.user);
    await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.customerAddress.deleteMany({
        where: { id: params.addressId, tenantId: tenant.id, tenantCustomerId },
      }),
    );
    return { ok: true };
  });

  app.get("/v1/customer/orders", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    const tenantCustomerId = await getTenantCustomerId(prisma, tenant, auth.user);
    const orders = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.order.findMany({
        where: { tenantId: tenant.id, tenantCustomerId },
        orderBy: { createdAt: "desc" },
        take: 50,
        select: {
          id: true,
          orderNo: true,
          status: true,
          totalMinor: true,
          currency: true,
          couponCode: true,
          createdAt: true,
          expiresAt: true,
          items: {
            select: {
              id: true,
              productName: true,
              variantName: true,
              quantity: true,
              unitPriceMinor: true,
              lineTotalMinor: true,
            },
          },
        },
      }),
    );
    return { items: orders };
  });
}
