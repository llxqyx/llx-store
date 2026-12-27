import { describe, expect, it } from "vitest";
import { describeDevice } from "../src/routes/security.js";

describe("登录设备识别", () => {
  it("识别常见设备", () => {
    expect(describeDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)")).toBe("iPhone");
    expect(describeDevice("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("Windows 电脑");
    expect(describeDevice(null)).toBe("未知设备");
  });
});
