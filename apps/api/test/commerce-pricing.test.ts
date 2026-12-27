import { describe, expect, it } from "vitest";
import { calculateCommercePricing } from "../src/commerce-pricing.js";

const settings = {
  shippingEnabled: true,
  defaultShippingMinor: 800,
  freeShippingThresholdMinor: 9900,
  shippingPerKgMinor: 200,
  remoteProvinces: ["新疆"],
  remoteSurchargeMinor: 1500,
  taxEnabled: true,
  taxRateBps: 600,
  pricesIncludeTax: true,
  taxOnShipping: true,
} as never;

describe("运费与税费", () => {
  it("地区规则、续重和含税拆分", () => {
    const result = calculateCommercePricing({
      subtotalMinor: 5000,
      discountMinor: 0,
      hasPhysical: true,
      physicalWeightGrams: 2500,
      address: { country: "CN", province: "上海" },
      settings,
      rules: [{ name: "上海运费", country: "CN", province: "上海", baseMinor: 600, freeThresholdMinor: 9900, perKgMinor: 100, priority: 10, active: true }] as never,
    });
    expect(result.shippingMinor).toBe(800);
    expect(result.taxMinor).toBe(Math.round((5800 * 600) / 10600));
    expect(result.totalMinor).toBe(5800);
  });

  it("满额包邮和偏远地区附加费", () => {
    const free = calculateCommercePricing({ subtotalMinor: 10000, discountMinor: 0, hasPhysical: true, physicalWeightGrams: 1000, address: { province: "新疆" }, settings, rules: [] });
    expect(free.shippingMinor).toBe(0);
    const remote = calculateCommercePricing({ subtotalMinor: 5000, discountMinor: 0, hasPhysical: true, physicalWeightGrams: 1000, address: { province: "新疆" }, settings, rules: [] });
    expect(remote.shippingMinor).toBe(2300);
  });

  it("未税价格额外加税，虚拟商品免运费", () => {
    const result = calculateCommercePricing({
      subtotalMinor: 10000,
      discountMinor: 0,
      hasPhysical: false,
      physicalWeightGrams: 0,
      settings: { ...(settings as object), pricesIncludeTax: false } as never,
      rules: [],
    });
    expect(result.shippingMinor).toBe(0);
    expect(result.taxMinor).toBe(600);
    expect(result.totalMinor).toBe(10600);
  });
});

describe("拼团砍价完整结算", () => {
  it("按优惠后商品金额判断包邮并计算总价", () => {
    const result = calculateCommercePricing({
      subtotalMinor: 12000,
      discountMinor: 3000,
      hasPhysical: true,
      physicalWeightGrams: 1000,
      address: { country: "CN", province: "上海" },
      settings,
      rules: [],
    });
    expect(result.shippingMinor).toBe(800);
    expect(result.totalMinor).toBe(9800);
  });
});
