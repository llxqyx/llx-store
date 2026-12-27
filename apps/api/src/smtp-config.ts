/**
 * SMTP 配置校验（纯逻辑，不连接服务器、不发送邮件）。
 *
 * 校验只回答“这组配置是否自洽、能否交给 nodemailer 使用”，
 * 不证明真实送达。真实送达还需服务商账号、发件域名
 * SPF/DKIM/DMARC 与隔离环境实测，见 docs/未完成事项清单.md 第 4 项。
 * 校验结果只包含字段名与原因，绝不回显口令等秘密值。
 */
export interface SmtpConfigInput {
  host?: string;
  port?: number;
  /** true 表示隐式 TLS（通常 465）；false 表示明文起步、STARTTLS 升级（通常 587）。 */
  secure?: boolean;
  user?: string;
  password?: string;
  /** 发件人，如 "示例商城 <no-reply@example.com>" 或裸邮箱。 */
  from?: string;
  /** 生产环境时额外拒绝占位域名与明文端口。 */
  production?: boolean;
}

export interface SmtpConfigIssue {
  field: "host" | "port" | "secure" | "user" | "password" | "from";
  level: "error" | "warning";
  message: string;
}

export interface SmtpConfigValidation {
  ok: boolean;
  issues: SmtpConfigIssue[];
}

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const HOST_RE =
  /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const PLACEHOLDER_RE = /(^|\.)example\.(com|net|org)$|replace[-_]|your[-_]|placeholder/i;

export function extractEmailAddress(value: string): string {
  const match = value.match(/<([^>]+)>/);
  return (match?.[1] ?? value).trim();
}

export function validateSmtpConfig(input: SmtpConfigInput): SmtpConfigValidation {
  const issues: SmtpConfigIssue[] = [];
  const error = (field: SmtpConfigIssue["field"], message: string) =>
    issues.push({ field, level: "error", message });
  const warning = (field: SmtpConfigIssue["field"], message: string) =>
    issues.push({ field, level: "warning", message });

  const host = input.host?.trim() ?? "";
  if (!host) {
    error("host", "SMTP_HOST 未配置");
  } else if (/[\r\n\s]/.test(host) || (!HOST_RE.test(host) && host !== "localhost")) {
    error("host", "SMTP_HOST 不是合法主机名");
  } else if (input.production && PLACEHOLDER_RE.test(host)) {
    error("host", "SMTP_HOST 仍是占位值，生产环境拒绝使用");
  }

  const port = input.port ?? 587;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    error("port", "SMTP_PORT 必须是 1-65535 的整数");
  }

  const secure = input.secure ?? false;
  if (port === 465 && !secure) {
    error("secure", "465 端口通常为隐式 TLS，SMTP_SECURE 应为 true");
  }
  if (port === 587 && secure) {
    error("secure", "587 端口通常为 STARTTLS，SMTP_SECURE 应为 false");
  }
  if (port === 25) {
    if (input.production) {
      error("port", "生产环境拒绝使用 25 明文端口，请使用 465 或 587");
    } else {
      warning("port", "25 端口多为明文且常被云厂商封锁，仅适合本地模拟");
    }
  }
  if (!secure && port !== 587 && port !== 25 && host && host !== "localhost" && host !== "127.0.0.1") {
    warning("secure", "非本地主机未启用隐式 TLS，请确认服务商支持 STARTTLS 升级");
  }

  const user = input.user?.trim() ?? "";
  const hasPassword = Boolean(input.password);
  if (user && !hasPassword) {
    error("password", "已配置 SMTP_USER 但缺少 SMTP_PASSWORD（或后台加密保存的口令）");
  }
  if (!user && hasPassword) {
    error("user", "已配置 SMTP_PASSWORD 但缺少 SMTP_USER");
  }
  if (/[\r\n]/.test(user)) {
    error("user", "SMTP_USER 包含非法换行字符");
  }

  const from = input.from?.trim() ?? "";
  if (!from) {
    error("from", "EMAIL_FROM 未配置");
  } else if (/[\r\n]/.test(from)) {
    error("from", "EMAIL_FROM 包含非法换行字符");
  } else {
    const address = extractEmailAddress(from);
    if (!EMAIL_RE.test(address)) {
      error("from", "EMAIL_FROM 不是合法邮箱地址");
    } else if (input.production && PLACEHOLDER_RE.test(address.split("@")[1] ?? "")) {
      error("from", "EMAIL_FROM 仍是占位域名，生产环境拒绝使用");
    }
  }

  return { ok: !issues.some((issue) => issue.level === "error"), issues };
}
