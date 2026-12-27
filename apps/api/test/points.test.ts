import { describe, expect, it } from "vitest";
import { pointsForAmount } from "../src/points-service.js";

describe("积分", () => {
  it("消费一元得一积分", () => {
    expect(pointsForAmount(1990)).toBe(19);
    expect(pointsForAmount(99)).toBe(0);
  });
});
