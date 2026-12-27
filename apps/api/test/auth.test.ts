import { describe, expect, it } from "vitest";
import {
  hashPassword,
  hashToken,
  normalizeEmail,
  permissionsForPlatformRole,
  permissionsForTenantRole,
  verifyPassword,
} from "../src/auth.js";
import { loadConfig } from "../src/config.js";

describe("身份与权限基础", () => {
  it("使用 Argon2id 哈希并验证密码", async () => {
    const hash = await hashPassword("CorrectHorse123");
    expect(hash.startsWith("$argon2id$")).toBe(true);
    await expect(verifyPassword(hash, "CorrectHorse123")).resolves.toBe(true);
    await expect(verifyPassword(hash, "WrongHorse123")).resolves.toBe(false);
    await expect(verifyPassword(null, "CorrectHorse123")).resolves.toBe(false);
  });

  it("规范化邮箱并只保存令牌哈希", () => {
    expect(normalizeEmail("  User@Example.COM ")).toBe("user@example.com");
    expect(hashToken("secret-token")).toHaveLength(64);
    expect(hashToken("secret-token")).not.toContain("secret-token");
  });

  it("租户角色权限符合最小权限原则", () => {
    expect(permissionsForTenantRole("OWNER")).toContain("members.manage");
    expect(permissionsForTenantRole("OPERATOR")).toContain("products.manage");
    expect(permissionsForTenantRole("OPERATOR")).not.toContain("members.manage");
    expect(permissionsForTenantRole("SUPPORT")).not.toContain("products.manage");
    expect(permissionsForTenantRole("FINANCE")).toContain("finance.read");
  });

  it("平台支持角色不能管理租户", () => {
    expect(permissionsForPlatformRole("SUPER_ADMIN")).toContain("platform.tenants.manage");
    expect(permissionsForPlatformRole("SUPPORT")).not.toContain("platform.tenants.manage");
  });

  it("生产环境拒绝暴露开发认证令牌", () => {
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://llx:password@localhost:5432/llx_store",
        REDIS_URL: "redis://localhost:6379",
        APP_SECRET: "12345678901234567890123456789012",
        EXPOSE_DEV_AUTH_TOKENS: "true",
      }),
    ).toThrow("EXPOSE_DEV_AUTH_TOKENS");
  });
});
