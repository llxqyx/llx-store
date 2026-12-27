import nodemailer from "nodemailer";
import type { ApiConfig } from "./config.js";
import { AppError } from "./errors.js";
import { extractEmailAddress, validateSmtpConfig } from "./smtp-config.js";

/**
 * 邮件发送（与数据库解耦，便于本地模拟 SMTP 测试）。
 *
 * - EMAIL_MOCK 仅开发可用，生产拒绝；
 * - 未配置 SMTP_HOST/EMAIL_FROM 返回 501 EMAIL_NOT_CONFIGURED；
 * - 配置自相矛盾（端口与 TLS 模式不匹配、账号口令不成对、
 *   生产占位值等）返回 501 EMAIL_CONFIG_INVALID，附字段级原因，
 *   不回显口令；
 * - 本地模拟服务器只能证明 SMTP 协议交互正确，不证明真实送达。
 */
export async function sendEmail(
  config: ApiConfig,
  input: { to: string; subject: string; text: string; html?: string; fromName?: string },
): Promise<{ messageId?: string; mock?: boolean }> {
  if (config.emailMock) {
    if (config.nodeEnv === "production") {
      throw new AppError(500, "EMAIL_MOCK_FORBIDDEN", "生产环境不能使用邮件 Mock 模式");
    }
    return { messageId: `mock-${Date.now()}`, mock: true };
  }
  if (!config.smtpHost || !config.emailFrom) {
    throw new AppError(501, "EMAIL_NOT_CONFIGURED", "邮件尚未配置：请设置 SMTP_HOST 和 EMAIL_FROM");
  }
  const validation = validateSmtpConfig({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpSecure,
    user: config.smtpUser,
    password: config.smtpPassword,
    from: config.emailFrom,
    production: config.nodeEnv === "production",
  });
  if (!validation.ok) {
    const detail = validation.issues
      .filter((issue) => issue.level === "error")
      .map((issue) => issue.message)
      .join("；");
    throw new AppError(501, "EMAIL_CONFIG_INVALID", `SMTP 配置无效：${detail}`);
  }
  const transporter = nodemailer.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpSecure,
    auth:
      config.smtpUser && config.smtpPassword
        ? { user: config.smtpUser, pass: config.smtpPassword }
        : undefined,
  });
  const result = await transporter.sendMail({
    from: input.fromName
      ? `${input.fromName} <${extractEmailAddress(config.emailFrom)}>`
      : config.emailFrom,
    to: input.to,
    subject: input.subject,
    text: input.text,
    html: input.html,
  });
  return { messageId: result.messageId };
}
