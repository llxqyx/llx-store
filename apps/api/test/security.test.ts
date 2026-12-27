import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { testKeyring } from "./helpers/test-config.js";
import { decryptSecret, encryptSecret } from "../src/secret.js";

const baseEnv = {
  DATABASE_URL: "postgresql://llx:password@localhost:5432/llx_store",
  APP_DATABASE_URL: "postgresql://llx_app:app-password@localhost:5432/llx_store",
  PLATFORM_DATABASE_URL: "postgresql://llx_platform:platform-password@localhost:5432/llx_store",
  REDIS_URL: "redis://localhost:6379",
  APP_SECRET: "12345678901234567890123456789012",
  WORKER_INTERNAL_SECRET: "test-worker-internal-secret-0123456789",
  DATA_ENCRYPTION_KEY: "test-data-encryption-key-0123456789",
  STORAGE_SIGNING_KEY: "test-storage-signing-key-0123456789",
  AUTH_HASH_KEY: "test-auth-hash-key-0123456789012345",
};

describe("Phase 8 安全审查", () => {
  it("生产环境拒绝开发认证令牌暴露", () => {
    expect(() =>
      loadConfig({ ...baseEnv, NODE_ENV: "production", EXPOSE_DEV_AUTH_TOKENS: "true" }),
    ).toThrow("EXPOSE_DEV_AUTH_TOKENS");
  });

  it("生产环境拒绝 Mock 支付密钥", () => {
    expect(() =>
      loadConfig({ ...baseEnv, NODE_ENV: "production", MOCK_PAYMENT_SECRET: "mock-secret" }),
    ).toThrow("MOCK_PAYMENT_SECRET");
  });

  it("生产环境要求 Redis", () => {
    const { REDIS_URL: _redisUrl, ...withoutRedis } = baseEnv;
    expect(() => loadConfig({ ...withoutRedis, NODE_ENV: "production" })).toThrow("REDIS_URL");
  });

  it("生产环境默认启用 Secure Cookie", () => {
    const config = loadConfig({ ...baseEnv, NODE_ENV: "production" });
    expect(config.cookieSecure).toBe(true);
    expect(config.allowDevTenantHeader).toBe(false);
  });

  it("密钥使用认证加密且篡改会被拒绝", () => {
    const encrypted = encryptSecret("provider-secret-value", testKeyring(baseEnv.APP_SECRET), "payment-provider-secret");
    expect(encrypted).not.toContain("provider-secret-value");
    expect(decryptSecret(encrypted, testKeyring(baseEnv.APP_SECRET), "payment-provider-secret")).toBe("provider-secret-value");
    const tamperIndex = encrypted.length - 5;
    const tampered =
      encrypted.slice(0, tamperIndex) +
      (encrypted[tamperIndex] === "A" ? "B" : "A") +
      encrypted.slice(tamperIndex + 1);
    expect(() => decryptSecret(tampered, testKeyring(baseEnv.APP_SECRET), "payment-provider-secret")).toThrow();
  });
});
