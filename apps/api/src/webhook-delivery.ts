import { createHmac, timingSafeEqual } from "node:crypto";
import type { ApiConfig } from "./config.js";
import {
  assertOutboundUrlAllowed,
  defaultOutboundHttp,
  type OutboundPolicy,
} from "./outbound-http.js";
import { decryptSecret } from "./secret.js";

/**
 * 租户 Webhook 投递：目标地址由租户管理员配置，属于不可信输入，
 * 一律经 outbound-http 的 SSRF 防护发出（https、公网地址、DNS
 * 全量校验 + IP 钉住、不跟随重定向），并以端点密钥做 HMAC 签名。
 *
 * 签名格式（接收方验签说明）：
 *   x-llx-timestamp: <unix 秒>
 *   x-llx-signature: t=<unix 秒>,v1=<hex>
 *   v1 = HMAC-SHA256(端点密钥, "<unix 秒>.<原始请求体>")
 * 接收方应校验时间戳偏差（建议 ±300 秒）并用定长比较验签，
 * 再按 x-llx-delivery-id 做幂等去重。
 */
export function tenantWebhookPolicy(config: ApiConfig): OutboundPolicy {
  const production = config.nodeEnv === "production";
  return {
    // 明文 http 与私有目标仅供非生产本地联调；生产在 loadConfig
    // 已拒绝 WEBHOOK_ALLOW_PRIVATE_TARGETS=true，此处再兜底。
    allowHttp: !production,
    allowPrivate: !production && config.webhookAllowPrivateTargets,
    allowedPorts: production ? [443] : undefined,
  };
}

/** 创建/更新端点时的同步校验（协议、主机名形态、IP 字面量、端口）。 */
export function validateTenantWebhookUrl(url: string, config: ApiConfig): void {
  assertOutboundUrlAllowed(url, tenantWebhookPolicy(config));
}

export function signWebhookPayload(
  secret: string,
  timestampSeconds: number,
  body: string,
): string {
  const signature = createHmac("sha256", secret)
    .update(`${timestampSeconds}.${body}`)
    .digest("hex");
  return `t=${timestampSeconds},v1=${signature}`;
}

/** 接收方验签参考实现（供测试与接收方文档对照）。 */
export function verifyWebhookSignature(input: {
  secret: string;
  signatureHeader: string | undefined;
  body: string;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): boolean {
  if (!input.signatureHeader) return false;
  const fields = new Map<string, string>();
  for (const part of input.signatureHeader.split(",")) {
    const [key, ...rest] = part.trim().split("=");
    if (key && rest.length > 0) fields.set(key, rest.join("="));
  }
  const timestamp = Number(fields.get("t"));
  const provided = fields.get("v1");
  if (!Number.isInteger(timestamp) || !provided) return false;
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > (input.toleranceSeconds ?? 300)) return false;
  const expected = createHmac("sha256", input.secret)
    .update(`${timestamp}.${input.body}`)
    .digest("hex");
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export interface WebhookEndpointTarget {
  url: string;
  encryptedSecret: string | null;
}

export interface WebhookDeliveryPayload {
  id: string;
  event: string;
  payload: string;
}

/**
 * 投递一条 Webhook。端点未配置签名密钥时失败关闭（不发送无签名
 * 请求）；存量无密钥端点须由管理员补设密钥或重建后才能投递。
 * 返回接收方 HTTP 状态码；网络/SSRF 校验失败抛错，调用方落库记录。
 */
export async function deliverTenantWebhook(
  config: ApiConfig,
  endpoint: WebhookEndpointTarget,
  delivery: WebhookDeliveryPayload,
): Promise<{ status: number }> {
  if (!endpoint.encryptedSecret) {
    throw new Error("Webhook 端点未配置签名密钥，已拒绝无签名投递");
  }
  const secret = decryptSecret(
    endpoint.encryptedSecret,
    config.dataEncryptionKeyring,
    "webhook-secret",
  );
  const timestamp = Math.floor(Date.now() / 1000);
  const client = config.outboundHttp ?? defaultOutboundHttp;
  const response = await client.request(
    {
      method: "POST",
      url: endpoint.url,
      headers: {
        "content-type": "application/json",
        "x-llx-event": delivery.event,
        "x-llx-delivery-id": delivery.id,
        "x-llx-timestamp": String(timestamp),
        "x-llx-signature": signWebhookPayload(secret, timestamp, delivery.payload),
      },
      body: delivery.payload,
      timeoutMs: 10_000,
      maxResponseBytes: 64 * 1024,
    },
    tenantWebhookPolicy(config),
  );
  return { status: response.status };
}

/** 运维告警 Webhook 签名头（ALERT_WEBHOOK_SECRET 配置时使用）。 */
export function alertWebhookHeaders(
  config: ApiConfig,
  body: string,
): Record<string, string> {
  if (!config.alertWebhookSecret) return {};
  const timestamp = Math.floor(Date.now() / 1000);
  return {
    "x-llx-timestamp": String(timestamp),
    "x-llx-signature": signWebhookPayload(config.alertWebhookSecret, timestamp, body),
  };
}
