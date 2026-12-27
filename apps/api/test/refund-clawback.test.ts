import { describe, expect, it } from "vitest";
import { refundRatioBps } from "../src/refund-clawback-service.js";

describe("退款回收", () => {
  it("计算累计退款比例并封顶", () => {
    expect(refundRatioBps(2500, 10000)).toBe(2500);
    expect(refundRatioBps(10000, 10000)).toBe(10000);
    expect(refundRatioBps(12000, 10000)).toBe(10000);
  });
});
