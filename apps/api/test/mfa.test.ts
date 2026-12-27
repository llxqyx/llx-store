import { describe, expect, it } from "vitest";
import {
  base32Decode,
  base32Encode,
  generateRecoveryCodes,
  hashRecoveryCode,
  otpauthUrl,
  totpCode,
  verifyTotp,
} from "../src/mfa.js";

describe("TOTP MFA", () => {
  it("base32 编解码往返一致", () => {
    const value = Buffer.from("llx-store-mfa-secret");
    expect(base32Decode(base32Encode(value)).equals(value)).toBe(true);
  });

  it("生成并验证当前 TOTP 代码", () => {
    const secret = base32Encode(Buffer.from("12345678901234567890"));
    const at = new Date("2026-12-24T00:00:00.000Z");
    const code = totpCode(secret, at);
    expect(code).toMatch(/^\d{6}$/);
    expect(verifyTotp(secret, code, at)).toBe(true);
    expect(verifyTotp(secret, "000000", at)).toBe(code === "000000");
  });

  it("生成 otpauth 地址和恢复码哈希", () => {
    const url = otpauthUrl("admin@example.com", "JBSWY3DPEHPK3PXP");
    expect(url).toContain("otpauth://totp/");
    expect(url).toContain("issuer=LLX+Store");
    const codes = generateRecoveryCodes(8);
    expect(codes).toHaveLength(8);
    expect(new Set(codes).size).toBe(8);
    expect(hashRecoveryCode(codes[0], "app-secret")).not.toContain(codes[0]);
  });
});
