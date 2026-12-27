import { describe, expect, it } from "vitest";
import { bargainAmount, pickWeightedPrize } from "../src/interactive-service.js";

describe("互动营销", () => {
  it("砍价不超过底价且抽奖按权重返回奖品", () => {
    expect(bargainAmount(1000, 500)).toBeLessThanOrEqual(500);
    expect(pickWeightedPrize([{ name: "积分", weight: 1 }])?.name).toBe("积分");
  });
});
