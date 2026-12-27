import { describe, expect, it } from "vitest";
import { calculateResellerEarnings } from "../src/reseller-service.js";

describe("多租户与分销结算", () => {
  it("计算分销利润和平台费后的佣金", () => {
    expect(
      calculateResellerEarnings({
        salePriceMinor: 1990,
        wholesaleMinor: 1200,
        quantity: 2,
        commissionBps: 1000,
      }),
    ).toEqual({
      saleMinor: 3980,
      wholesaleMinor: 2400,
      profitMinor: 1580,
      commissionMinor: 1422,
    });
  });

  it("无平台费时分销商获得全部利润", () => {
    expect(
      calculateResellerEarnings({
        salePriceMinor: 2500,
        wholesaleMinor: 1200,
        quantity: 1,
        commissionBps: 0,
      }).commissionMinor,
    ).toBe(1300);
  });
});
