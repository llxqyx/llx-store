import { X509Certificate, createHash } from "node:crypto";

/**
 * 支付宝开放平台证书模式（公钥证书）支持。
 *
 * 证书模式与普通公钥模式的区别：
 * - 请求公共参数额外携带 app_cert_sn（应用公钥证书 SN）与
 *   alipay_root_cert_sn（支付宝根证书 SN），参与签名；
 * - 响应/通知验签使用支付宝公钥证书中的公钥，响应另带
 *   alipay_cert_sn 标识所用支付宝公钥证书；
 * - 应用私钥不变，仍为 RSA2 签名私钥。
 *
 * SN 计算口径（官方 SDK AlipaySignature.getCertSN）：
 * MD5(证书颁发者 DN（RFC1779 格式） + 证书序列号十进制字符串)，
 * 输出小写十六进制。根证书文件含多张证书时，只取签名算法为
 * SHA256withRSA 的证书 SN 以 "_" 连接（getRootCertSN 口径）。
 */

const SHA256_WITH_RSA_OID = "1.2.840.113549.1.1.11";

/** 从 PEM 文本中拆出全部证书块。 */
export function splitCertificates(pem: string): string[] {
  const blocks = pem.match(
    /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g,
  );
  return blocks ?? [];
}

function parseCertificate(pem: string): X509Certificate {
  return new X509Certificate(pem);
}

/**
 * Node 的 issuer 为多行 "C=CN\nO=...\nCN=..."（RFC2253 逆序），
 * 官方 SN 使用 Java getIssuerX500Principal().getName() 的
 * RFC1779 格式（与 RFC2253 相反的顺序、逗号连接）。
 */
function issuerRfc1779(cert: X509Certificate): string {
  return cert.issuer
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .reverse()
    .join(",");
}

/** 单张证书 SN。 */
export function certificateSn(pem: string): string {
  const cert = parseCertificate(pem);
  const serialDecimal = BigInt(`0x${cert.serialNumber}`).toString(10);
  return createHash("md5")
    .update(issuerRfc1779(cert) + serialDecimal, "utf8")
    .digest("hex");
}

/** 最小 DER 读取：返回 TLV 的标签、内容区间与总长。 */
function readTlv(
  buf: Buffer,
  offset: number,
): { tag: number; contentStart: number; contentEnd: number; end: number } {
  const tag = buf[offset];
  let index = offset + 1;
  let length = buf[index];
  index += 1;
  if (length & 0x80) {
    const lengthBytes = length & 0x7f;
    length = 0;
    for (let i = 0; i < lengthBytes; i += 1) {
      length = length * 256 + buf[index];
      index += 1;
    }
  }
  return {
    tag,
    contentStart: index,
    contentEnd: index + length,
    end: index + length,
  };
}

function decodeOid(buf: Buffer, start: number, end: number): string {
  const first = buf[start];
  const parts = [Math.floor(first / 40), first % 40];
  let value = 0;
  for (let i = start + 1; i < end; i += 1) {
    value = value * 128 + (buf[i] & 0x7f);
    if (!(buf[i] & 0x80)) {
      parts.push(value);
      value = 0;
    }
  }
  return parts.join(".");
}

/**
 * 证书签名算法 OID。Certificate ::= SEQUENCE { tbsCertificate,
 * signatureAlgorithm SEQUENCE { OID, ... }, signatureValue }。
 */
export function certificateSignatureOid(pem: string): string | null {
  try {
    const der = Buffer.from(
      pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""),
      "base64",
    );
    const cert = readTlv(der, 0);
    const tbs = readTlv(der, cert.contentStart);
    const algorithm = readTlv(der, tbs.end);
    const oid = readTlv(der, algorithm.contentStart);
    return decodeOid(der, oid.contentStart, oid.contentEnd);
  } catch {
    return null;
  }
}

/**
 * 支付宝根证书 SN：根证书文件可含多张证书，只取签名算法为
 * SHA256withRSA 的证书 SN 以 "_" 连接；无符合者时退回全部证书。
 */
export function rootCertificateSn(pem: string): string {
  const blocks = splitCertificates(pem);
  if (!blocks.length) throw new Error("支付宝根证书内容不合法：未找到证书块");
  const sha256Blocks = blocks.filter(
    (block) => certificateSignatureOid(block) === SHA256_WITH_RSA_OID,
  );
  return (sha256Blocks.length ? sha256Blocks : blocks)
    .map((block) => certificateSn(block))
    .join("_");
}

/** 从证书中提取 RSA 公钥 PEM（验签用）。 */
export function publicKeyFromCertificate(pem: string): string {
  const cert = parseCertificate(pem);
  return cert.publicKey.export({ type: "spki", format: "pem" }).toString();
}

export interface AlipayCertificateConfig {
  /** 应用公钥证书 PEM（appCertPublicKey_*.crt）。 */
  appCert: string;
  /** 支付宝公钥证书 PEM（alipayCertPublicKey_RSA2.crt）。 */
  alipayPublicCert: string;
  /** 支付宝根证书 PEM（alipayRootCert.crt，可含多张证书）。 */
  alipayRootCert: string;
}

export interface ResolvedAlipayCertificates {
  appCertSn: string;
  alipayRootCertSn: string;
  alipayCertSn: string;
  /** 支付宝公钥证书中的公钥 PEM，用于响应与通知验签。 */
  alipayPublicKey: string;
}

/** 解析并校验三张证书，计算 SN 与验签公钥。证书不合法时抛错。 */
export function resolveAlipayCertificates(
  config: AlipayCertificateConfig,
): ResolvedAlipayCertificates {
  const appBlocks = splitCertificates(config.appCert ?? "");
  const publicBlocks = splitCertificates(config.alipayPublicCert ?? "");
  if (appBlocks.length !== 1) {
    throw new Error("应用公钥证书不合法：应为一张 PEM 证书");
  }
  if (publicBlocks.length !== 1) {
    throw new Error("支付宝公钥证书不合法：应为一张 PEM 证书");
  }
  return {
    appCertSn: certificateSn(appBlocks[0]),
    alipayRootCertSn: rootCertificateSn(config.alipayRootCert ?? ""),
    alipayCertSn: certificateSn(publicBlocks[0]),
    alipayPublicKey: publicKeyFromCertificate(publicBlocks[0]),
  };
}

/** 校验单个证书字段是否可解析（配置完整性判断用，不抛错）。 */
export function isValidCertificate(pem: string): boolean {
  try {
    const blocks = splitCertificates(pem);
    if (!blocks.length) return false;
    for (const block of blocks) parseCertificate(block);
    return true;
  } catch {
    return false;
  }
}
