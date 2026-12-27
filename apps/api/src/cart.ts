import type { Coupon } from "@prisma/client";

export interface CartPricing {
  subtotalMinor: number;
  discountMinor: number;
  shippingMinor: number;
  taxMinor: number;
  totalMinor: number;
  couponError: string | null;
}

export function calculateDiscount(
  coupon: Pick<Coupon, "type" | "value" | "maxDiscountMinor">,
  subtotalMinor: number,
): number {
  const raw =
    coupon.type === "PERCENT"
      ? Math.floor((subtotalMinor * coupon.value) / 100)
      : coupon.value;
  const capped = coupon.maxDiscountMinor ? Math.min(raw, coupon.maxDiscountMinor) : raw;
  return Math.min(Math.max(capped, 0), subtotalMinor);
}

export function couponValidationError(
  coupon: Coupon | null,
  subtotalMinor: number,
  currency: string,
  now = new Date(),
): string | null {
  if (!coupon) return null;
  if (!coupon.active) return "优惠券已停用";
  if (coupon.currency !== currency) return "优惠券币种与购物车不一致";
  if (coupon.startsAt && coupon.startsAt > now) return "优惠券尚未生效";
  if (coupon.endsAt && coupon.endsAt <= now) return "优惠券已过期";
  if (coupon.usageLimit !== null && coupon.usedCount >= coupon.usageLimit) {
    return "优惠券已达到使用上限";
  }
  if (subtotalMinor < coupon.minSubtotalMinor) {
    return "购物车金额未达到优惠券使用门槛";
  }
  return null;
}

export function priceCart(
  lines: Array<{ unitPriceMinor: number; quantity: number }>,
  coupon: Coupon | null,
  currency: string,
): CartPricing {
  const subtotalMinor = lines.reduce(
    (sum, line) => sum + line.unitPriceMinor * line.quantity,
    0,
  );
  const couponError = couponValidationError(coupon, subtotalMinor, currency);
  const discountMinor = coupon && !couponError ? calculateDiscount(coupon, subtotalMinor) : 0;
  const shippingMinor = 0;
  const taxMinor = 0;
  return {
    subtotalMinor,
    discountMinor,
    shippingMinor,
    taxMinor,
    totalMinor: Math.max(subtotalMinor - discountMinor + shippingMinor + taxMinor, 0),
    couponError,
  };
}
