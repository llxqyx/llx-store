import { createSign, createVerify } from "node:crypto";

/**
 * 支付宝开放平台 RSA2 签名与验签。
 *
 * RSA2 即 SHA256withRSA（PKCS#1 v1.5 填充），签名结果为 Base64。
 * 待签名串规则（官方文档《签名》/《异步通知说明》）：
 * - 参数按参数名 ASCII 字典序升序排列；
 * - 排除 sign 参数与空值参数；
 * - 请求签名保留 sign_type，异步通知验签同时排除 sign_type；
 * - 以 key=value 形式用 & 拼接，值使用原始值，不做 URL 编码。
 */

export type AlipayParams = Record<
  string,
  string | number | undefined | null
>;

export interface BuildSignContentOptions {
  /**
   * 是否排除 sign_type。异步通知验签必须为 true；
   * 发起请求签名时为 false（sign_type 参与签名）。
   */
  excludeSignType?: boolean;
}

/** 拼接待签名/待验签字符串。 */
export function buildSignContent(
  params: AlipayParams,
  options: BuildSignContentOptions = {},
): string {
  return Object.entries(params)
    .filter(([name, value]) => {
      if (name === "sign") return false;
      if (options.excludeSignType && name === "sign_type") return false;
      return value !== undefined && value !== null && value !== "";
    })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${String(value)}`)
    .join("&");
}

function wrapPem(label: string, base64: string): string {
  const lines = base64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

function normalizeKey(key: string, label: string): string {
  const text = key.trim();
  if (!text) throw new Error("支付宝密钥不能为空");
  if (text.includes("-----BEGIN")) return text;
  // 开放平台控制台导出的密钥为不带 PEM 头尾的 Base64 单行字符串，
  // 也可能包含换行；去掉全部空白后按 PEM 重新包装。
  const base64 = text.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new Error("支付宝密钥不是有效的 PEM 或 Base64 字符串");
  }
  return wrapPem(label, base64);
}

/**
 * 规范化应用私钥：接受 PKCS#8 PEM、PKCS#1 PEM，
 * 或开放平台导出的无头尾 Base64（按 PKCS#8 包装）。
 */
export function normalizePrivateKey(key: string): string {
  return normalizeKey(key, "PRIVATE KEY");
}

/**
 * 规范化支付宝公钥：接受 SPKI PEM，
 * 或开放平台导出的无头尾 Base64（按 SPKI 包装）。
 */
export function normalizePublicKey(key: string): string {
  return normalizeKey(key, "PUBLIC KEY");
}

/** 对待签名串做 RSA2 签名，返回 Base64 签名。 */
export function signContent(content: string, privateKey: string): string {
  const signer = createSign("RSA-SHA256");
  signer.update(content, "utf8");
  signer.end();
  return signer.sign(normalizePrivateKey(privateKey), "base64");
}

/**
 * 校验 Base64 签名。签名格式错误、密钥不匹配或内容被篡改均返回
 * false，不抛异常，调用方按验签失败处理即可。
 */
export function verifyContent(
  content: string,
  signature: string,
  publicKey: string,
): boolean {
  if (!signature || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature.trim())) {
    return false;
  }
  try {
    const verifier = createVerify("RSA-SHA256");
    verifier.update(content, "utf8");
    verifier.end();
    return verifier.verify(
      normalizePublicKey(publicKey),
      signature.trim(),
      "base64",
    );
  } catch {
    return false;
  }
}

/** 对参数集合签名（请求签名口径，sign_type 参与签名）。 */
export function signParams(params: AlipayParams, privateKey: string): string {
  return signContent(buildSignContent(params), privateKey);
}

/**
 * 校验参数集合中的 sign 字段。
 * options.excludeSignType 须与签名口径一致：请求为 false，
 * 异步通知为 true。
 */
export function verifyParams(
  params: AlipayParams,
  publicKey: string,
  options: BuildSignContentOptions = {},
): boolean {
  const signature = params.sign;
  if (typeof signature !== "string" || !signature) return false;
  return verifyContent(
    buildSignContent(params, options),
    signature,
    publicKey,
  );
}
