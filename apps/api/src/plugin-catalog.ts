import { ADMIN_NOTIFY_EVENTS } from "./admin-notify.js";

// 插件市场目录代码与插件配置记录（Plugin 表）代码的对应关系。
// 历史上两者命名不一致（如市场 mail-smtp / login-google，配置记录
// smtp / google），且部分市场插件（支付、发货、营销等）根本没有
// 配置记录，导致后台点「在本页配置」找不到表单、无法填写保存。
// 这里统一映射：安装或读取已安装插件时，按映射补齐配置记录，
// 已有配置一律不覆盖。
export type PluginConfigType = "TELEGRAM" | "ST_API" | "GOOGLE_OIDC" | "QQ_LOGIN" | "LLX_ID" | "CUSTOM";

export interface PluginConfigTarget {
  code: string;
  name: string;
  type: PluginConfigType;
  config: Record<string, string>;
}

const notifyConfig = () => ({ events: ADMIN_NOTIFY_EVENTS.join(","), recipients: "" });

export const PLUGIN_CONFIG_TARGETS: Record<string, PluginConfigTarget> = {
  "payment-epay": { code: "payment-epay", name: "易支付", type: "CUSTOM", config: {} },
  "payment-qr": { code: "payment-qr", name: "码支付", type: "CUSTOM", config: {} },
  "mail-smtp": { code: "smtp", name: "SMTP 邮件", type: "CUSTOM", config: {} },
  "notify-wecom": { code: "notify-wecom", name: "企业微信通知", type: "CUSTOM", config: notifyConfig() },
  "notify-feishu": { code: "notify-feishu", name: "飞书通知", type: "CUSTOM", config: notifyConfig() },
  "notify-dingtalk": { code: "notify-dingtalk", name: "钉钉通知", type: "CUSTOM", config: notifyConfig() },
  "notify-admin-email": { code: "notify-admin-email", name: "管理员邮箱通知", type: "CUSTOM", config: notifyConfig() },
  "telegram-shop": { code: "telegram-shop", name: "Telegram 商城", type: "TELEGRAM", config: { chatId: "", shopUrl: "", syncLimit: "20" } },
  "auto-delivery": { code: "auto-delivery", name: "自动发货", type: "CUSTOM", config: {} },
  logistics: { code: "logistics", name: "物流查询", type: "CUSTOM", config: {} },
  "login-google": { code: "google", name: "Google 登录", type: "GOOGLE_OIDC", config: {} },
  "login-qq": { code: "qq", name: "QQ 登录", type: "QQ_LOGIN", config: {} },
  "login-llx-id": { code: "llx-id", name: "LLX ID 登录", type: "LLX_ID", config: {} },
  "payment-alipay": { code: "payment-alipay", name: "支付宝", type: "CUSTOM", config: {} },
  "payment-wechat": { code: "payment-wechat", name: "微信支付", type: "CUSTOM", config: {} },
  "marketing-coupons": { code: "marketing-coupons", name: "优惠券", type: "CUSTOM", config: {} },
  "marketing-points": { code: "marketing-points", name: "积分会员", type: "CUSTOM", config: {} },
  "domain-monitor": { code: "domain-monitor", name: "域名监控", type: "CUSTOM", config: {} },
  "support-tickets": { code: "support-tickets", name: "客服工单", type: "CUSTOM", config: {} },
  "open-api": { code: "open-api", name: "开放 API", type: "CUSTOM", config: {} },
};

export function pluginConfigTarget(catalogCode: string): PluginConfigTarget {
  return PLUGIN_CONFIG_TARGETS[catalogCode] ?? { code: catalogCode, name: catalogCode, type: "CUSTOM", config: {} };
}

// 配置记录代码反查市场目录代码（保存配置启用/停用时同步安装状态）。
export function catalogCodesForPluginCode(pluginCode: string): string[] {
  const codes = Object.entries(PLUGIN_CONFIG_TARGETS)
    .filter(([, target]) => target.code === pluginCode)
    .map(([catalogCode]) => catalogCode);
  return codes.length ? codes : [pluginCode];
}

// 为已安装的市场插件补齐配置记录（不存在才创建，默认停用待填写；
// 已存在时不改名称、启用状态、参数与密钥）。
export async function ensureInstalledPluginConfigs(
  tx: any,
  tenantId: string,
  installations: Array<{ pluginCode: string }>,
): Promise<void> {
  const seen = new Set<string>();
  for (const installation of installations) {
    const target = pluginConfigTarget(installation.pluginCode);
    if (seen.has(target.code)) continue;
    seen.add(target.code);
    await tx.plugin.upsert({
      where: { tenantId_code: { tenantId, code: target.code } },
      update: {},
      create: {
        tenantId,
        code: target.code,
        name: target.name,
        type: target.type,
        enabled: false,
        config: target.config as never,
      },
    });
  }
}
