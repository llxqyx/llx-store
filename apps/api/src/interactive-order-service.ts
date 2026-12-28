import { createHash, randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { hashToken } from "./auth.js";
import { calculateDiscount, couponValidationError } from "./cart.js";
import { calculateCommercePricing } from "./commerce-pricing.js";
import { badRequest, notFound } from "./errors.js";
import { adjustPoints } from "./points-service.js";
import { reserveCardKeysForOrder } from "./card-key-service.js";

type Tx = Prisma.TransactionClient;

function createOrderNo() {
  const date = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  return `LLX${date}${randomBytes(6).toString("hex").toUpperCase()}`;
}

export interface InteractiveCheckoutInput {
  addressId?: string;
  address?: Record<string, unknown>;
  couponCode?: string;
  usePoints?: number;
}

export async function createInteractiveOrder(
  tx: Tx,
  input: {
    tenantId: string;
    tenantCustomerId: string;
    userId: string;
    email: string;
    productId: string;
    variantId?: string | null;
    specialPriceMinor: number;
    sourceType: "GROUP_BUY" | "BARGAIN";
    sourceId: string;
    checkout?: InteractiveCheckoutInput;
  },
) {
  const existing = await tx.order.findFirst({
    where: {
      tenantId: input.tenantId,
      userId: input.userId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
    },
  });
  if (existing) return existing;

  const product = await tx.product.findFirst({
    where: { id: input.productId, tenantId: input.tenantId, status: "ACTIVE" },
    include: { variants: { where: { status: "ACTIVE" }, orderBy: { createdAt: "asc" } } },
  });
  if (!product) throw notFound("商品不存在或已下架");
  const variant = input.variantId
    ? product.variants.find((item) => item.id === input.variantId)
    : product.variants.length === 1
      ? product.variants[0]
      : undefined;
  if (product.variants.length > 0 && !variant) {
    throw badRequest("带规格商品必须先选择规格");
  }
  const basePriceMinor = variant?.priceMinor ?? product.priceMinor;
  if (input.specialPriceMinor < 0 || input.specialPriceMinor > basePriceMinor) {
    throw badRequest("优惠价格无效");
  }

  let shippingAddress: Prisma.InputJsonValue | undefined = input.checkout?.address as
    | Prisma.InputJsonValue
    | undefined;
  if (input.checkout?.addressId) {
    const address = await tx.customerAddress.findFirst({
      where: {
        id: input.checkout.addressId,
        tenantId: input.tenantId,
        tenantCustomerId: input.tenantCustomerId,
      },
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
  if (product.kind === "PHYSICAL" && !shippingAddress) {
    throw badRequest("实物商品生成优惠订单必须提供收货地址");
  }

  const coupon = input.checkout?.couponCode
    ? await tx.coupon.findFirst({
        where: {
          tenantId: input.tenantId,
          code: input.checkout.couponCode.trim().toUpperCase(),
        },
      })
    : null;
  if (input.checkout?.couponCode && !coupon) throw badRequest("优惠券不存在");
  const couponError = couponValidationError(coupon, input.specialPriceMinor, product.currency);
  if (couponError) throw badRequest(couponError);
  const couponDiscountMinor = coupon
    ? calculateDiscount(coupon, input.specialPriceMinor)
    : 0;

  let pointsUsed = 0;
  if ((input.checkout?.usePoints ?? 0) > 0) {
    const account = await tx.pointAccount.findUnique({
      where: { tenantId_userId: { tenantId: input.tenantId, userId: input.userId } },
    });
    const maxPoints = Math.floor(input.specialPriceMinor * 0.2);
    pointsUsed = Math.min(input.checkout?.usePoints ?? 0, account?.balance ?? 0, maxPoints);
    if (pointsUsed <= 0) throw badRequest("积分余额不足");
  }
  const pointsDiscountMinor = pointsUsed;
  const discountMinor =
    basePriceMinor - input.specialPriceMinor + couponDiscountMinor + pointsDiscountMinor;

  const [commerceSettings, shippingRules] = await Promise.all([
    tx.tenantCommerceSettings.findUnique({ where: { tenantId: input.tenantId } }),
    tx.shippingRule.findMany({ where: { tenantId: input.tenantId, active: true } }),
  ]);
  const pricing = calculateCommercePricing({
    subtotalMinor: basePriceMinor,
    discountMinor,
    hasPhysical: product.kind === "PHYSICAL",
    physicalWeightGrams: product.kind === "PHYSICAL" ? product.weightGrams : 0,
    address: shippingAddress as { country?: string; province?: string; city?: string } | undefined,
    settings: commerceSettings,
    rules: shippingRules,
  });

  if (product.kind !== "SERVICE" && product.kind !== "MEMBERSHIP") {
    const reserved = variant
      ? await tx.$executeRaw`
          UPDATE "ProductVariant"
          SET "reservedStock" = "reservedStock" + 1, "updatedAt" = NOW()
          WHERE "tenantId" = ${input.tenantId}
            AND "id" = ${variant.id}
            AND "status" = 'ACTIVE'
            AND "stock" - "reservedStock" >= 1
        `
      : await tx.$executeRaw`
          UPDATE "Product"
          SET "reservedStock" = "reservedStock" + 1, "updatedAt" = NOW()
          WHERE "tenantId" = ${input.tenantId}
            AND "id" = ${product.id}
            AND "status" = 'ACTIVE'
            AND "stock" - "reservedStock" >= 1
        `;
    if (reserved !== 1) throw badRequest("商品库存不足");
    await tx.inventoryLedger.create({
      data: {
        tenantId: input.tenantId,
        productId: product.id,
        variantId: variant?.id,
        deltaReserved: 1,
        reason: input.sourceType === "GROUP_BUY" ? "GROUP_BUY_RESERVATION" : "BARGAIN_RESERVATION",
        referenceType: input.sourceType,
        referenceId: input.sourceId,
      },
    });
  }

  if (coupon) {
    const updated = await tx.$executeRaw`
      UPDATE "Coupon"
      SET "usedCount" = "usedCount" + 1, "updatedAt" = NOW()
      WHERE "tenantId" = ${input.tenantId}
        AND "id" = ${coupon.id}
        AND "active" = true
        AND ("usageLimit" IS NULL OR "usedCount" < "usageLimit")
    `;
    if (updated !== 1) throw badRequest("优惠券已达到使用上限");
  }

  const idempotencyKey = `${input.sourceType.toLowerCase()}:${input.sourceId}:${input.userId}`;
  const requestHash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const order = await tx.order.create({
    data: {
      tenantId: input.tenantId,
      userId: input.userId,
      tenantCustomerId: input.tenantCustomerId,
      couponId: coupon?.id,
      couponCode: coupon?.code,
      accessTokenHash: hashToken(randomBytes(32).toString("hex")),
      orderNo: createOrderNo(),
      email: input.email,
      shippingAddress,
      status: "PENDING_PAYMENT",
      subtotalMinor: basePriceMinor,
      discountMinor,
      shippingMinor: pricing.shippingMinor,
      taxMinor: pricing.taxMinor,
      pointsUsed,
      pointsDiscountMinor,
      shippingRuleName: pricing.shippingRuleName,
      taxRateBps: pricing.taxRateBps,
      pricesIncludeTax: pricing.pricesIncludeTax,
      totalMinor: pricing.totalMinor,
      currency: product.currency,
      baseCurrency: product.currency,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      idempotencyKey,
      requestHash,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      items: {
        create: {
          productId: product.id,
          merchantId: product.merchantId ?? null,
          variantId: variant?.id,
          productSku: variant?.sku ?? product.sku,
          productName: product.name,
          variantName: variant?.name,
          productKind: product.kind,
          fulfillmentMode: product.fulfillmentMode,
          quantity: 1,
          unitPriceMinor: basePriceMinor,
          lineTotalMinor: basePriceMinor,
        },
      },
    },
  });

  await reserveCardKeysForOrder(tx, input.tenantId, order.id);

  if (pointsUsed > 0) {
    await adjustPoints(tx, {
      tenantId: input.tenantId,
      userId: input.userId,
      points: -pointsUsed,
      type: "ORDER_REDEMPTION",
      orderId: order.id,
      description: `订单 ${order.orderNo} 积分抵扣`,
      dedupeKey: `order-points-use:${order.id}`,
    });
  }
  await tx.orderEvent.create({
    data: {
      tenantId: input.tenantId,
      orderId: order.id,
      toStatus: "PENDING_PAYMENT",
      actorType: "USER",
      actorId: input.userId,
      reason: input.sourceType === "GROUP_BUY" ? "拼团成功生成优惠订单" : "砍价完成生成优惠订单",
    },
  });
  await tx.outboxEvent.create({
    data: {
      tenantId: input.tenantId,
      aggregateType: "ORDER",
      aggregateId: order.id,
      eventType: "order.created",
      payload: { orderId: order.id, orderNo: order.orderNo, sourceType: input.sourceType },
    },
  });
  return order;
}
