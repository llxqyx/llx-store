import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

/**
 * 数据加密密钥环（与内部鉴权、存储签名、认证哈希密钥完全分离）。
 *
 * 密文格式：
 * - v2（当前写入格式）：`v2.<keyId>.<iv>.<tag>.<ciphertext>`，
 *   AES-256-GCM，密钥由 HKDF-SHA256 从 keyId 对应的密钥材料派生，
 *   AAD 绑定格式版本、keyId 与调用方上下文（purpose），密文不能在
 *   不同字段用途之间移植，改 keyId 段也会导致认证失败。
 * - v1（历史格式，仅解密）：`v1.<iv>.<tag>.<ciphertext>`，密钥为
 *   sha256(`llx-store-secret:<APP_SECRET>`)。只有配置了遗留
 *   APP_SECRET（legacySecret）时才能解密；新写入永不产生 v1。
 *
 * 轮换：把新密钥设为当前密钥（新 keyId），旧密钥放入 previousKeys，
 * 新写入自动使用新密钥，旧密文仍可解密；可配合 reencryptSecret
 * 批量重加密后移除旧密钥与遗留 APP_SECRET。
 */
export interface EncryptionKeyring {
  currentKeyId: string;
  keys: Readonly<Record<string, string>>;
  /** 遗留 APP_SECRET，仅用于解密 v1 历史密文，永不用于新加密。 */
  legacySecret?: string;
}

const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

export function assertValidKeyId(keyId: string): void {
  if (!KEY_ID_PATTERN.test(keyId)) {
    throw new Error(
      `Invalid encryption key id "${keyId}": use 1-32 chars of [A-Za-z0-9_-], starting alphanumeric`,
    );
  }
}

export function createEncryptionKeyring(input: {
  currentKeyId: string;
  currentKey: string;
  previousKeys?: Record<string, string>;
  legacySecret?: string;
}): EncryptionKeyring {
  assertValidKeyId(input.currentKeyId);
  if (input.currentKey.length < 32) {
    throw new Error("DATA_ENCRYPTION_KEY must be at least 32 characters");
  }
  const keys: Record<string, string> = { ...input.previousKeys };
  for (const [keyId, material] of Object.entries(keys)) {
    assertValidKeyId(keyId);
    if (material.length < 32) {
      throw new Error(`Previous encryption key "${keyId}" must be at least 32 characters`);
    }
    if (keyId === input.currentKeyId) {
      throw new Error(
        `DATA_ENCRYPTION_PREVIOUS_KEYS must not repeat the current key id "${keyId}"`,
      );
    }
  }
  keys[input.currentKeyId] = input.currentKey;
  const materials = Object.values(keys);
  if (new Set(materials).size !== materials.length) {
    throw new Error("Encryption keys must be distinct per key id");
  }
  if (input.legacySecret && materials.includes(input.legacySecret)) {
    throw new Error("DATA_ENCRYPTION_KEY must differ from the legacy APP_SECRET");
  }
  return { currentKeyId: input.currentKeyId, keys, legacySecret: input.legacySecret };
}

/** 解析 `id1=secret1;id2=secret2` 形式的旧密钥列表（密钥本身不得含分号）。 */
export function parsePreviousEncryptionKeys(
  raw: string | undefined,
): Record<string, string> {
  if (!raw?.trim()) return {};
  const result: Record<string, string> = {};
  for (const entry of raw.split(";")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf("=");
    if (separator <= 0) {
      throw new Error(
        "DATA_ENCRYPTION_PREVIOUS_KEYS must use the format keyId=secret;keyId2=secret2",
      );
    }
    const keyId = trimmed.slice(0, separator).trim();
    const material = trimmed.slice(separator + 1);
    assertValidKeyId(keyId);
    if (result[keyId]) {
      throw new Error(`DATA_ENCRYPTION_PREVIOUS_KEYS repeats key id "${keyId}"`);
    }
    result[keyId] = material;
  }
  return result;
}

function deriveKey(keyId: string, material: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(material, "utf8"),
      Buffer.from("llx-store-data-encryption", "utf8"),
      Buffer.from(`v2:${keyId}`, "utf8"),
      32,
    ),
  );
}

function legacyKey(legacySecret: string): Buffer {
  // 与拆分前完全一致的历史派生，仅供 v1 密文解密兼容。
  return createHash("sha256").update(`llx-store-secret:${legacySecret}`).digest();
}

function aadFor(keyId: string, context: string | undefined): Buffer {
  return Buffer.from(`llx-store:secret:v2:${keyId}:${context ?? ""}`, "utf8");
}

export function encryptSecret(
  plaintext: string,
  keyring: EncryptionKeyring,
  context?: string,
): string {
  const keyId = keyring.currentKeyId;
  const material = keyring.keys[keyId];
  if (!material) throw new Error(`Encryption key "${keyId}" is not configured`);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(keyId, material), iv);
  cipher.setAAD(aadFor(keyId, context));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    "v2",
    keyId,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

export function decryptSecret(
  encrypted: string,
  keyring: EncryptionKeyring,
  context?: string,
): string {
  const parts = encrypted.split(".");
  if (parts[0] === "v1") {
    const [, ivValue, tagValue, ciphertextValue] = parts;
    if (parts.length !== 4 || !ivValue || !tagValue || !ciphertextValue) {
      throw new Error("Encrypted secret format is invalid");
    }
    if (!keyring.legacySecret) {
      throw new Error(
        "Legacy v1 ciphertext cannot be decrypted: APP_SECRET (legacy decryption only) is not configured",
      );
    }
    return decryptAesGcm(legacyKey(keyring.legacySecret), ivValue, tagValue, ciphertextValue);
  }
  if (parts[0] === "v2") {
    const [, keyId, ivValue, tagValue, ciphertextValue] = parts;
    if (parts.length !== 5 || !keyId || !ivValue || !tagValue || !ciphertextValue) {
      throw new Error("Encrypted secret format is invalid");
    }
    const material = keyring.keys[keyId];
    if (!material) {
      throw new Error(`Encryption key "${keyId}" is not configured`);
    }
    return decryptAesGcm(
      deriveKey(keyId, material),
      ivValue,
      tagValue,
      ciphertextValue,
      aadFor(keyId, context),
    );
  }
  throw new Error("Encrypted secret format is invalid");
}

function decryptAesGcm(
  key: Buffer,
  ivValue: string,
  tagValue: string,
  ciphertextValue: string,
  aad?: Buffer,
): string {
  const iv = Buffer.from(ivValue, "base64url");
  const tag = Buffer.from(tagValue, "base64url");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error("Encrypted secret format is invalid");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextValue, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

/** 密文是否应重加密：v1 历史格式，或 v2 但不是当前 keyId。 */
export function needsReencryption(encrypted: string, keyring: EncryptionKeyring): boolean {
  const parts = encrypted.split(".");
  if (parts[0] === "v1") return true;
  if (parts[0] === "v2") return parts[1] !== keyring.currentKeyId;
  return true;
}

/** 用当前密钥与上下文重新加密（轮换/迁移历史密文时使用）。 */
export function reencryptSecret(
  encrypted: string,
  keyring: EncryptionKeyring,
  context?: string,
): string {
  return encryptSecret(decryptSecret(encrypted, keyring, context), keyring, context);
}

/**
 * 认证相关哈希（IP/邮箱审计哈希、登录挑战、恢复码）统一走
 * AUTH_HASH_KEY 的 HMAC-SHA256，与加密/签名/内部密钥分离。
 */
export function authHash(authHashKey: string, value: string): string {
  return createHmac("sha256", authHashKey).update(value).digest("hex");
}

/** 拆分前的历史哈希 sha256(`<APP_SECRET>:<value>`)，仅供过渡期比对旧记录。 */
export function legacyAuthHash(legacySecret: string, value: string): string {
  return createHash("sha256").update(`${legacySecret}:${value}`).digest("hex");
}

/** 内部接口密钥定长比较：先哈希再 timingSafeEqual，不泄露长度差异。 */
export function internalSecretMatches(
  provided: string | string[] | undefined,
  expected: string,
): boolean {
  if (typeof provided !== "string" || provided.length === 0) return false;
  const actual = createHash("sha256").update(provided).digest();
  const wanted = createHash("sha256").update(expected).digest();
  return timingSafeEqual(actual, wanted);
}
