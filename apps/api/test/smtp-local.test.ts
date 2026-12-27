import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ApiConfig } from "../src/config.js";
import { sendEmail } from "../src/email-service.js";
import { validateSmtpConfig } from "../src/smtp-config.js";
// 模拟服务器是 scripts/lib 下的纯 JS，测试与运维脚本共用同一实现。
// @ts-ignore - .mjs 无类型声明，运行时由 vitest 直接加载
import { createMockSmtpServer } from "../../../scripts/lib/mock-smtp.mjs";

describe("SMTP 配置校验", () => {
  it("接受 465 隐式 TLS 与 587 STARTTLS 的自洽配置", () => {
    expect(
      validateSmtpConfig({
        host: "smtp.qq.com",
        port: 465,
        secure: true,
        user: "sender@qq.com",
        password: "auth-code",
        from: "林惜集团 <sender@qq.com>",
        production: true,
      }).ok,
    ).toBe(true);
    expect(
      validateSmtpConfig({
        host: "smtp.example-provider.com",
        port: 587,
        secure: false,
        user: "sender",
        password: "secret",
        from: "no-reply@llx-store.local",
      }).ok,
    ).toBe(true);
  });

  it("拒绝端口与 TLS 模式不匹配", () => {
    const a = validateSmtpConfig({
      host: "smtp.qq.com", port: 465, secure: false, from: "a@b.com",
    });
    expect(a.ok).toBe(false);
    expect(a.issues.some((i) => i.field === "secure")).toBe(true);
    const b = validateSmtpConfig({
      host: "smtp.qq.com", port: 587, secure: true, from: "a@b.com",
    });
    expect(b.ok).toBe(false);
  });

  it("拒绝账号口令不成对且不回显口令", () => {
    const result = validateSmtpConfig({
      host: "smtp.qq.com", port: 465, secure: true,
      password: "super-secret-value", from: "a@b.com",
    });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("super-secret-value");
  });

  it("生产拒绝占位主机、占位发件域名与 25 端口", () => {
    const result = validateSmtpConfig({
      host: "smtp.example.com", port: 25, secure: false,
      from: "no-reply@example.com", production: true,
    });
    expect(result.ok).toBe(false);
    expect(result.issues.filter((i) => i.level === "error").length).toBeGreaterThanOrEqual(3);
  });

  it("拒绝换行注入与非法发件地址", () => {
    expect(
      validateSmtpConfig({
        host: "smtp.qq.com", port: 465, secure: true,
        from: "a@b.com\r\nBcc: victim@b.com",
      }).ok,
    ).toBe(false);
    expect(
      validateSmtpConfig({ host: "smtp.qq.com", port: 465, secure: true, from: "not-an-email" }).ok,
    ).toBe(false);
  });
});

describe("SMTP 本地模拟发送", () => {
  let mock: Awaited<ReturnType<typeof createMockSmtpServer>>;
  const USER = "mock-user@llx-store.local";
  const PASSWORD = "mock-password-for-local-test-only";

  beforeAll(async () => {
    mock = await createMockSmtpServer({ user: USER, password: PASSWORD });
  });
  afterAll(async () => {
    await mock.close();
  });

  function config(overrides: Partial<ApiConfig> = {}): ApiConfig {
    return {
      nodeEnv: "test",
      emailMock: false,
      smtpHost: "127.0.0.1",
      smtpPort: mock.port,
      smtpSecure: false,
      smtpUser: USER,
      smtpPassword: PASSWORD,
      emailFrom: "林惜集团 <no-reply@llx-store.local>",
      ...overrides,
    } as ApiConfig;
  }

  it("经 AUTH 发送订单通知并被模拟服务器捕获", async () => {
    const result = await sendEmail(config(), {
      to: "customer@llx-store.local",
      subject: "【林惜集团】订单支付成功：LLX-TEST-001",
      text: "订单号：LLX-TEST-001",
      fromName: "林惜集团",
    });
    expect(result.messageId).toBeTruthy();
    expect(mock.messages).toHaveLength(1);
    const [message] = mock.messages;
    expect(message.authenticatedUser).toBe(USER);
    expect(message.mailFrom).toContain("no-reply@llx-store.local");
    expect(message.rcptTo.join(",")).toContain("customer@llx-store.local");
    const decoded = message.data
      .replace(/=\?UTF-8\?B\?([^?]+)\?=/g, (_: string, b64: string) =>
        Buffer.from(b64, "base64").toString("utf8"),
      )
      .replace(/\n[ \t]+/g, "");
    expect(decoded).toContain("订单支付成功");
    expect(decoded).toContain("LLX-TEST-001");
  });

  it("错误口令被模拟服务器拒绝", async () => {
    await expect(
      sendEmail(config({ smtpPassword: "wrong-password" }), {
        to: "customer@llx-store.local",
        subject: "should fail",
        text: "should fail",
      }),
    ).rejects.toThrow(/535|Authentication/i);
    expect(mock.messages).toHaveLength(1);
  });

  it("未配置返回 501 EMAIL_NOT_CONFIGURED，配置矛盾返回 EMAIL_CONFIG_INVALID", async () => {
    await expect(
      sendEmail(config({ smtpHost: undefined, emailFrom: undefined }), {
        to: "a@b.com", subject: "s", text: "t",
      }),
    ).rejects.toMatchObject({ code: "EMAIL_NOT_CONFIGURED", statusCode: 501 });
    await expect(
      sendEmail(config({ smtpPort: 465, smtpSecure: false }), {
        to: "a@b.com", subject: "s", text: "t",
      }),
    ).rejects.toMatchObject({ code: "EMAIL_CONFIG_INVALID", statusCode: 501 });
  });

  it("生产拒绝邮件 Mock", async () => {
    await expect(
      sendEmail(config({ nodeEnv: "production", emailMock: true }), {
        to: "a@b.com", subject: "s", text: "t",
      }),
    ).rejects.toMatchObject({ code: "EMAIL_MOCK_FORBIDDEN" });
  });
});
