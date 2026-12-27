import { describe, expect, it } from "vitest";
import {
  isValidReferralCode,
  normalizeReferralCode,
  referralCommissionMinor,
  summarizeReferralOrders,
} from "../src/referral-service.js";

describe("推广员推广码与佣金", () => {
  it("推广码统一大写并校验格式", () => {
    expect(normalizeReferralCode(" linxi-01 ")).toBe("LINXI-01");
    expect(isValidReferralCode("LINXI-01")).toBe(true);
    expect(isValidReferralCode("ab")).toBe(false);
    expect(isValidReferralCode("推广码")).toBe(false);
  });

  it("佣金按下单时费率向下取整到分", () => {
    expect(referralCommissionMinor(10000, 500)).toBe(500);
    expect(referralCommissionMinor(9999, 500)).toBe(499);
    expect(referralCommissionMinor(10000, 0)).toBe(0);
  });

  it("只统计已支付订单，退款与待支付不计佣", () => {
    const summary = summarizeReferralOrders([
      { status: "PAID", totalMinor: 10000, referralRateBps: 500 },
      { status: "FULFILLED", totalMinor: 20000, referralRateBps: 1000 },
      { status: "REFUNDED", totalMinor: 50000, referralRateBps: 500 },
      { status: "PENDING_PAYMENT", totalMinor: 50000, referralRateBps: 500 },
      { status: "PARTIALLY_REFUNDED", totalMinor: 50000, referralRateBps: 500 },
    ]);
    expect(summary).toEqual({ paidOrders: 2, paidAmountMinor: 30000, commissionMinor: 2500 });
  });
});
