import type { Coupon } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { calculateDiscount, couponValidationError, priceCart } from "../src/cart.js";

function coupon(overrides: Partial<Coupon> = {}): Coupon {
  return {
    id: "coupon-1",
    tenantId: "tenant-1",
    code: "WELCOME10",
    name: "新客 9 折",
    type: "PERCENT",
    value: 10,
    currency: "CNY",
    minSubtotalMinor: 1000,
    maxDiscountMinor: 5000,
    usageLimit: null,
    usedCount: 0,
    startsAt: null,
    endsAt: null,
    active: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe("购物车与优惠券计价", () => {
  it("计算百分比优惠并应用封顶", () => {
    expect(calculateDiscount(coupon(), 10_000)).toBe(1000);
    expect(calculateDiscount(coupon(), 100_000)).toBe(5000);
  });

  it("固定金额优惠不超过小计", () => {
    expect(calculateDiscount(coupon({ type: "FIXED", value: 2000, maxDiscountMinor: null }), 1500)).toBe(1500);
  });

  it("校验优惠券门槛、币种、期限和次数", () => {
    expect(couponValidationError(coupon(), 999, "CNY")).toContain("门槛");
    expect(couponValidationError(coupon(), 1000, "USD")).toContain("币种");
    expect(couponValidationError(coupon({ endsAt: new Date("2020-01-01") }), 1000, "CNY")).toContain("过期");
    expect(couponValidationError(coupon({ usageLimit: 2, usedCount: 2 }), 1000, "CNY")).toContain("上限");
  });

  it("生成购物车小计、优惠和合计", () => {
    const pricing = priceCart(
      [
        { unitPriceMinor: 1990, quantity: 2 },
        { unitPriceMinor: 2900, quantity: 1 },
      ],
      coupon(),
      "CNY",
    );
    expect(pricing).toMatchObject({
      subtotalMinor: 6880,
      discountMinor: 688,
      totalMinor: 6192,
      couponError: null,
    });
  });
});
