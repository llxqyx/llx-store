import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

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

describe("loadConfig", () => {
  it("解析开发环境配置", () => {
    const config = loadConfig({
      ...baseEnv,
      NODE_ENV: "development",
      ALLOW_DEV_TENANT_HEADER: "true",
      CORS_ORIGINS: "http://localhost:3000, http://127.0.0.1:3000",
    });

    expect(config.allowDevTenantHeader).toBe(true);
    expect(config.corsOrigins).toEqual([
      "http://localhost:3000",
      "http://127.0.0.1:3000",
    ]);
  });

  it("拒绝生产环境启用开发租户 Header", () => {
    expect(() =>
      loadConfig({
        ...baseEnv,
        NODE_ENV: "production",
        ALLOW_DEV_TENANT_HEADER: "true",
      }),
    ).toThrow("ALLOW_DEV_TENANT_HEADER");
  });

  it("生产环境要求 llx_app 与 llx_platform 双运行时账号", () => {
    const { PLATFORM_DATABASE_URL: _platform, ...withoutPlatform } = baseEnv;
    expect(() =>
      loadConfig({ ...withoutPlatform, NODE_ENV: "production" }),
    ).toThrow("PLATFORM_DATABASE_URL");
    const { APP_DATABASE_URL: _app, ...withoutApp } = baseEnv;
    expect(() => loadConfig({ ...withoutApp, NODE_ENV: "production" })).toThrow(
      "APP_DATABASE_URL",
    );
    const config = loadConfig({ ...baseEnv, NODE_ENV: "production" });
    expect(config.platformDatabaseUrl).toContain("llx_platform");
  });

  it("运行时权限监控：生产默认 60s 且禁止禁用", () => {
    const config = loadConfig({ ...baseEnv, NODE_ENV: "production" });
    expect(config.dbRoleMonitorIntervalMs).toBe(60000);
    expect(config.dbRoleMonitorOnViolation).toBe("alert");
    expect(() =>
      loadConfig({
        ...baseEnv,
        NODE_ENV: "production",
        DB_ROLE_MONITOR_INTERVAL_MS: "0",
      }),
    ).toThrow("DB_ROLE_MONITOR_INTERVAL_MS");
    expect(() =>
      loadConfig({ ...baseEnv, DB_ROLE_MONITOR_INTERVAL_MS: "500" }),
    ).toThrow("DB_ROLE_MONITOR_INTERVAL_MS");
    const exitConfig = loadConfig({
      ...baseEnv,
      NODE_ENV: "production",
      DB_ROLE_MONITOR_INTERVAL_MS: "30000",
      DB_ROLE_MONITOR_ON_VIOLATION: "exit",
    });
    expect(exitConfig.dbRoleMonitorIntervalMs).toBe(30000);
    expect(exitConfig.dbRoleMonitorOnViolation).toBe("exit");
  });

  it("拒绝过短的 APP_SECRET", () => {
    expect(() => loadConfig({ ...baseEnv, APP_SECRET: "short" })).toThrow();
  });
});
