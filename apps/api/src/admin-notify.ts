import { AppError } from "./errors.js";

// 管理员通知渠道：与用户通知完全分开。管理员自设企业微信/飞书/钉钉
// 群机器人 Webhook 或管理员邮箱，勾选要接收的事件；用户通知走站内
// 消息、订单邮件与个人通知偏好，不受这里影响。
export const ADMIN_NOTIFY_CHANNELS = {
  "notify-wecom": { channel: "WECOM", name: "企业微信通知", host: "qyapi.weixin.qq.com" },
  "notify-feishu": { channel: "FEISHU", name: "飞书通知", host: "open.feishu.cn" },
  "notify-dingtalk": { channel: "DINGTALK", name: "钉钉通知", host: "oapi.dingtalk.com" },
  "notify-admin-email": { channel: "ADMIN_EMAIL", name: "管理员邮箱通知", host: "" },
} as const;

export const ADMIN_NOTIFY_EVENTS = [
  "order.created",
  "order.paid",
  "payment.qr_proof_submitted",
  "order.refunded",
  "order.partially_refunded",
  "order.cancelled",
] as const;

export function adminNotifyPayload(channel: string, title: string, body: string): Record<string, unknown> {
  const text = `${title}\n${body}`;
  if (channel === "FEISHU") return { msg_type: "text", content: { text } };
  // 企业微信与钉钉群机器人均为 msgtype/text 结构。
  return { msgtype: "text", text: { content: text } };
}

export function assertAdminWebhookUrl(code: string, url: string): URL {
  const meta = ADMIN_NOTIFY_CHANNELS[code as keyof typeof ADMIN_NOTIFY_CHANNELS];
  if (!meta || !meta.host) throw new AppError(400, "ADMIN_NOTIFY_CHANNEL_INVALID", "该渠道不需要 Webhook 地址");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new AppError(400, "ADMIN_NOTIFY_WEBHOOK_INVALID", "Webhook 地址格式不正确");
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== meta.host) {
    throw new AppError(400, "ADMIN_NOTIFY_WEBHOOK_INVALID", `${meta.name} Webhook 必须是 https://${meta.host} 的官方群机器人地址`);
  }
  return parsed;
}

export async function sendAdminWebhook(input: {
  code: string;
  webhookUrl: string;
  title: string;
  body: string;
  fetchFn?: typeof fetch;
}): Promise<{ ok: true }> {
  const meta = ADMIN_NOTIFY_CHANNELS[input.code as keyof typeof ADMIN_NOTIFY_CHANNELS];
  if (!meta) throw new AppError(400, "ADMIN_NOTIFY_CHANNEL_INVALID", "未知管理员通知渠道");
  assertAdminWebhookUrl(input.code, input.webhookUrl);
  const doFetch = input.fetchFn ?? fetch;
  const response = await doFetch(input.webhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(adminNotifyPayload(meta.channel, input.title, input.body)),
  });
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  // 企业微信/钉钉 errcode=0，飞书 code=0 或 StatusCode=0。
  const code = data.errcode ?? data.code ?? data.StatusCode ?? 0;
  if (!response.ok || Number(code) !== 0) {
    const message = String(data.errmsg ?? data.msg ?? data.StatusMessage ?? `${meta.name}发送失败`);
    throw new AppError(502, "ADMIN_NOTIFY_SEND_FAILED", message);
  }
  return { ok: true };
}

export function adminNotifyEventsOf(config: unknown): string[] {
  if (!config || typeof config !== "object") return [...ADMIN_NOTIFY_EVENTS];
  const events = (config as Record<string, unknown>).events;
  if (typeof events === "string" && events.trim()) return events.split(",").map((x) => x.trim()).filter(Boolean);
  if (Array.isArray(events)) return events.filter((x): x is string => typeof x === "string");
  return [...ADMIN_NOTIFY_EVENTS];
}
