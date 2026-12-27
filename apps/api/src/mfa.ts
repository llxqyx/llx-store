import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(secret: string): Buffer {
  const normalized = secret.replace(/[\s=-]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of normalized) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error("Invalid base32 secret");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function totpCode(secret: string, at = new Date(), periodSeconds = 30): string {
  const counter = Math.floor(at.getTime() / 1000 / periodSeconds);
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", base32Decode(secret)).update(counterBuffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}

/**
 * 校验 TOTP 并返回命中的时间步计数器（counter），未命中返回 null。
 * 原子核销以 (userId, counter) 唯一约束为准：同一时间步的代码无论
 * 并发提交多少次、走登录还是停用 MFA 等入口，都只能成功一次。
 * 注意相邻时间步可能偶然生成相同 6 位码，此时 counter 不同、视为不同码。
 */
export function matchTotpCounter(
  secret: string,
  code: string,
  at = new Date(),
  periodSeconds = 30,
): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const current = Math.floor(at.getTime() / 1000 / periodSeconds);
  for (const counter of [current - 1, current, current + 1]) {
    const expected = totpCode(secret, new Date(counter * periodSeconds * 1000), periodSeconds);
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(code))) return counter;
  }
  return null;
}

export function verifyTotp(secret: string, code: string, at = new Date()): boolean {
  return matchTotpCounter(secret, code, at) !== null;
}

export function otpauthUrl(email: string, secret: string, issuer = "LLX Store"): string {
  const label = encodeURIComponent(`${issuer}:${email}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: "6",
    period: "30",
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

export function generateRecoveryCodes(count = 8): string[] {
  return Array.from({ length: count }, () => {
    const raw = randomBytes(6).toString("hex").toUpperCase();
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
  });
}

/** 恢复码哈希：AUTH_HASH_KEY 的 HMAC-SHA256（与加密/签名密钥分离）。 */
export function hashRecoveryCode(code: string, authHashKey: string): string {
  return createHmac("sha256", authHashKey)
    .update(`mfa-recovery:${code.replace(/[\s-]/g, "").toUpperCase()}`)
    .digest("hex");
}

/** 拆分前的历史恢复码哈希，仅供过渡期核销旧恢复码。 */
export function legacyHashRecoveryCode(code: string, legacySecret: string): string {
  return createHash("sha256")
    .update(`${legacySecret}:mfa-recovery:${code.replace(/[\s-]/g, "").toUpperCase()}`)
    .digest("hex");
}
