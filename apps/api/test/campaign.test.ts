import { describe, expect, it } from "vitest";
import { campaignDiscount } from "../src/campaign-service.js";

describe("营销活动", () => {
  it("计算秒杀和满减优惠", () => {
    expect(campaignDiscount({ type: "FLASH_SALE", discountPercent: 0, discountMinor: 0, thresholdMinor: 0, salePriceMinor: 990 }, 1990, 1990, 1990, 1)).toBe(1000);
    expect(campaignDiscount({ type: "FULL_REDUCTION", discountPercent: 0, discountMinor: 2000, thresholdMinor: 10000, salePriceMinor: null }, 12000, 0, 0, 1)).toBe(2000);
  });
});
