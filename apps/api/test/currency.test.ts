import { describe, expect, it } from "vitest";
import { convertMinor, rateToMicro } from "../src/currency-service.js";

describe("汇率换算", () => {
  it("按微汇率换算最小货币单位", () => {
    expect(convertMinor(10000, rateToMicro(0.14))).toBe(1400);
    expect(convertMinor(1990, rateToMicro(21))).toBe(41790);
  });
});
