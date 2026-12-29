import type { PrismaClient } from "@prisma/client";
import type { ApiConfig } from "./config.js";
import { withTenantTransaction } from "./db.js";
import { sendEmail } from "./email-service.js";
import { decryptSecret } from "./secret.js";

/**
 * 全站统一发信邮箱。
 *
 * 总部后台「插件 → SMTP 邮件」勾选「设为全站统一发信邮箱」并启用后，
 * 所有邮件（注册验证、找回密码、登录验证码、商家申请邮箱验证码、
 * 支付成功、订单通知、管理员通知邮件）都只经这一个邮箱发送，
 * 不再各店各发。未设置统一邮箱时回落到服务器环境变量
 * SMTP_HOST/EMAIL_FROM（现有正式发信配置），保证不断信。
 */
export interface UnifiedMail {
  config: ApiConfig;
  fromName?: string;
  source: "plugin" | "env";
  fromEmail: string;
}

let cache: { at: number; value: UnifiedMail | null } | null = null;
const CACHE_MS = 30_000;

export function clearUnifiedMailCache(): void {
  cache = null;
}

async function loadUnifiedPluginMail(
  prisma: PrismaClient,
  config: ApiConfig,
): Promise<UnifiedMail | null> {
  // 总部租户 = 无父级的根租户（按创建时间）；逐个查其 SMTP 插件，
  // 只有勾选 unifiedSender 且启用、主机与发件邮箱齐全才算统一邮箱。
  const roots = await prisma.tenant.findMany({
    where: { parentTenantId: null },
    orderBy: { createdAt: "asc" },
    take: 20,
    select: { id: true },
  });
  for (const root of roots) {
    const plugin = await withTenantTransaction(prisma, root.id, (tx) =>
      tx.plugin.findFirst({ where: { tenantId: root.id, code: "smtp", enabled: true } }),
    ).catch(() => null);
    if (!plugin) continue;
    const cfg = (plugin.config ?? {}) as Record<string, unknown>;
    const unified = cfg.unifiedSender === true || cfg.unifiedSender === "true";
    const host = String(cfg.host ?? "").trim();
    const fromEmail = String(cfg.fromEmail ?? cfg.username ?? "").trim();
    if (!unified || !host || !fromEmail) continue;
    return {
      source: "plugin",
      fromEmail,
      fromName: String(cfg.fromName ?? "").trim() || undefined,
      config: {
        ...config,
        smtpHost: host,
        smtpPort: Number(cfg.port ?? 465) || 465,
        smtpSecure: String(cfg.secure ?? "true") === "true",
        smtpUser: String(cfg.username ?? "").trim() || undefined,
        smtpPassword: plugin.encryptedSecret
          ? decryptSecret(plugin.encryptedSecret, config.dataEncryptionKeyring, "plugin-secret")
          : undefined,
        emailFrom: fromEmail,
      },
    };
  }
  return null;
}

export async function resolveUnifiedMail(
  prisma: PrismaClient,
  config: ApiConfig,
): Promise<UnifiedMail> {
  if (cache && Date.now() - cache.at < CACHE_MS && cache.value) return cache.value;
  let pluginMail: UnifiedMail | null = null;
  try {
    pluginMail = await loadUnifiedPluginMail(prisma, config);
  } catch {
    pluginMail = null;
  }
  const value: UnifiedMail = pluginMail ?? {
    config,
    source: "env",
    fromEmail: config.emailFrom ?? "",
  };
  cache = { at: Date.now(), value };
  return value;
}

/** 所有系统邮件统一入口：只用统一发信邮箱（插件优先，其次环境配置）。 */
export async function sendUnifiedEmail(
  prisma: PrismaClient,
  config: ApiConfig,
  input: { to: string; subject: string; text: string; html?: string; fromName?: string },
): Promise<{ messageId?: string; mock?: boolean; source: "plugin" | "env" }> {
  const mail = await resolveUnifiedMail(prisma, config);
  const result = await sendEmail(mail.config, {
    ...input,
    fromName: input.fromName ?? mail.fromName,
  });
  return { ...result, source: mail.source };
}
