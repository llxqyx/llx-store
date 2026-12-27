import { api } from "./api";

function base64UrlToBuffer(value: string): ArrayBuffer {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
  return bytes.buffer;
}

function bufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function registerPasskey(name = "Passkey"): Promise<void> {
  if (!window.PublicKeyCredential) throw new Error("当前浏览器不支持 Passkey");
  const options = await api<Record<string, unknown>>(
    "/v1/auth/passkeys/registration/options",
    { method: "POST", body: "{}" },
  );
  const credential = (await navigator.credentials.create({
    publicKey: {
      ...(options as Record<string, unknown>),
      challenge: base64UrlToBuffer(String(options.challenge)),
      user: {
        ...(options.user as Record<string, unknown>),
        id: base64UrlToBuffer(String((options.user as Record<string, unknown>).id)),
      },
      excludeCredentials: ((options.excludeCredentials as Array<Record<string, unknown>>) ?? []).map(
        (item) => ({ ...item, id: base64UrlToBuffer(String(item.id)) }),
      ),
    } as PublicKeyCredentialCreationOptions,
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("Passkey 注册已取消");
  const response = credential.response as AuthenticatorAttestationResponse;
  await api("/v1/auth/passkeys/registration/verify", {
    method: "POST",
    body: JSON.stringify({
      name,
      response: {
        id: credential.id,
        rawId: bufferToBase64Url(credential.rawId),
        type: credential.type,
        response: {
          clientDataJSON: bufferToBase64Url(response.clientDataJSON),
          attestationObject: bufferToBase64Url(response.attestationObject),
          transports: response.getTransports?.() ?? [],
        },
        clientExtensionResults: credential.getClientExtensionResults(),
      },
    }),
  });
}

export async function loginWithPasskey(email?: string): Promise<void> {
  if (!window.PublicKeyCredential) throw new Error("当前浏览器不支持 Passkey");
  const options = await api<Record<string, unknown>>(
    "/v1/auth/passkeys/authentication/options",
    { method: "POST", body: JSON.stringify({ email: email || undefined }) },
  );
  const credential = (await navigator.credentials.get({
    publicKey: {
      ...(options as Record<string, unknown>),
      challenge: base64UrlToBuffer(String(options.challenge)),
      allowCredentials: ((options.allowCredentials as Array<Record<string, unknown>>) ?? []).map(
        (item) => ({ ...item, id: base64UrlToBuffer(String(item.id)) }),
      ),
    } as PublicKeyCredentialRequestOptions,
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("Passkey 登录已取消");
  const response = credential.response as AuthenticatorAssertionResponse;
  await api("/v1/auth/passkeys/authentication/verify", {
    method: "POST",
    body: JSON.stringify({
      email: email || undefined,
      response: {
        id: credential.id,
        rawId: bufferToBase64Url(credential.rawId),
        type: credential.type,
        response: {
          clientDataJSON: bufferToBase64Url(response.clientDataJSON),
          authenticatorData: bufferToBase64Url(response.authenticatorData),
          signature: bufferToBase64Url(response.signature),
          userHandle: response.userHandle ? bufferToBase64Url(response.userHandle) : undefined,
        },
        clientExtensionResults: credential.getClientExtensionResults(),
      },
    }),
  });
}
