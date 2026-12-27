import { createHash, randomBytes } from "node:crypto";
import { AppError } from "./errors.js";

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function buildOidcAuthorizationUrl(input: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  scope?: string;
  state: string;
  nonce?: string;
  codeChallenge: string;
}): string {
  const url = new URL(input.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", input.scope ?? "openid email profile");
  url.searchParams.set("state", input.state);
  if (input.nonce) url.searchParams.set("nonce", input.nonce);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export async function sendTelegramMessage(input: {
  botToken: string;
  chatId: string;
  text: string;
}): Promise<{ messageId?: number }> {
  const response = await fetch(`https://api.telegram.org/bot${input.botToken}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: input.chatId, text: input.text }),
  });
  const data = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    description?: string;
    result?: { message_id?: number };
  };
  if (!response.ok || !data.ok) {
    throw new AppError(502, "TELEGRAM_SEND_FAILED", data.description ?? "Telegram 消息发送失败");
  }
  return { messageId: data.result?.message_id };
}

export function stApiNotConfigured(): never {
  throw new AppError(
    501,
    "ST_API_NOT_CONFIGURED",
    "S+T API 尚未配置：请提供官方文档、GitHub 仓库、Bot 地址、API 地址或集成示例",
  );
}
