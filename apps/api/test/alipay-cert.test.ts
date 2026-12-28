import { describe, expect, it } from "vitest";
import {
  certificateSignatureOid,
  certificateSn,
  publicKeyFromCertificate,
  resolveAlipayCertificates,
  rootCertificateSn,
} from "../src/payment/alipay/cert.js";
import { AlipayClient } from "../src/payment/alipay/client.js";
import { parseAlipayProviderConfig } from "../src/payment-adapters.js";

/** 证书模式测试：本地自签测试证书，非真实支付宝证书。 */
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIDPzCCAiegAwIBAgIUeK0/KgJrXHJogcZG6ps2PO4ikMAwDQYJKoZIhvcNAQEL
BQAwLzELMAkGA1UEBhMCQ04xETAPBgNVBAoMCFRlc3QgT3JnMQ0wCwYDVQQDDARU
ZXN0MB4XDTI2MTIyODA0MTkzNVoXDTI3MTIyODA0MTkzNVowLzELMAkGA1UEBhMC
Q04xETAPBgNVBAoMCFRlc3QgT3JnMQ0wCwYDVQQDDARUZXN0MIIBIjANBgkqhkiG
9w0BAQEFAAOCAQ8AMIIBCgKCAQEAkl1AEadesxrgRilNzRG0RKlNSbG4dFHW8ds0
D1xyjP0A+bGKhxbZhET6z9Yj/1KgJgrw0U9cN6H2i2b3IusWdvmfc6RhvQHrl0kn
aqJW0ljtglxgdIxtAmoc2T34W8+Po049FBWtC/fLjQDnkceJPprMrOQHcegLFrOd
LlPsf4EdEFGqtEQmP7IODpMsy0vymzkMTvK1OAeg+K5YI5aZC9SCvkDS+Rw+QYS8
6fkOmEeGDofkJTKfsr+9wfYKpEq+j9Hhalr5v2scbxmr/NJEnuNe8j7g84AINYeL
gG0FQQYuONtXjkgQdxPLiGSMw4mYY+a5rNF5U16JbqeMqFidiQIDAQABo1MwUTAd
BgNVHQ4EFgQUr3B3G0xaP+iv2ssL9JH53/sZLJ8wHwYDVR0jBBgwFoAUr3B3G0xa
P+iv2ssL9JH53/sZLJ8wDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOC
AQEAI6j5/a27RlTvmh+T8a41hFCVOc9H4wlQbbVq5dtKcyjxBes3a/TU/Lsoazsm
tmQY8ohdMRb40sef2KOnPZbHAw5E9QVJiXUI5HAkngA9i4Ly66bnAXvTMQxNJkfv
0SSmYZiAeH/IrY5ba3DibOHWHc/EI8Jzih1Vsh9SZCOpOjnNjkMz3CYh6Y0rqPJH
43AQXG2bixf7G3EkZm5EorBdBODc2o6QAIS/YTmV1Z2dc+3RwRwPnwGQYDDhE6yb
FE7wzLHW+aPs7tZKDqu4Rd3qW4+TWG5hoTDs8b5UP7YrYKQqNiryT5H4SMHoonZf
wQQ8HsTy9cqkZAxXmTs8FOvKww==
-----END CERTIFICATE-----`;
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCSXUARp16zGuBG
KU3NEbREqU1Jsbh0Udbx2zQPXHKM/QD5sYqHFtmERPrP1iP/UqAmCvDRT1w3ofaL
Zvci6xZ2+Z9zpGG9AeuXSSdqolbSWO2CXGB0jG0CahzZPfhbz4+jTj0UFa0L98uN
AOeRx4k+msys5Adx6AsWs50uU+x/gR0QUaq0RCY/sg4OkyzLS/KbOQxO8rU4B6D4
rlgjlpkL1IK+QNL5HD5BhLzp+Q6YR4YOh+QlMp+yv73B9gqkSr6P0eFqWvm/axxv
Gav80kSe417yPuDzgAg1h4uAbQVBBi4421eOSBB3E8uIZIzDiZhj5rms0XlTXolu
p4yoWJ2JAgMBAAECggEAASeVKs58M8OBg2wt/fEmz+faATvSrbA7ltrY1UowaSZR
zKZ25kvq2V1F8T/KNuhq9QHfFneezZ2MeVsNlgvuuG+Nr3bbgocyWZYtJm0zbCNh
dEbQR/sXnQ5DPf98JxVDF9G1L6RgIhkJVQptyTuevIyyEqcV2/MtqzcthUEKO5NB
HTJbBVkzFQ9MDHXV9aozLMiGMMOuBiI5Q6y+kSYvkBH4OFYb3FpATAeM7WcSHYHJ
/o0h1ftuBdNmmRSjcNC/L4BBb/yuEVM7L5mRf0TzMgjbj8GpkJlRQma2t8T1qA3D
+Y9VhwUYL7Kj7EnthSSjHSCfVLo5+7pKVZmE7VhDAQKBgQDNhaBbKsDhLUfDnYfO
qQ57bVg9x3Ync8ZhSMZ5ounp/2KBSEdgyDfZagWDSd69Eq7wo/i/IqAF63MPQLSI
y/cKzmBsdbJ5BID8m7q0BeksVm9yBietk0gHwG2thsMXbBUxB7AB6c3+DBUQ7uWu
Ju2b6tbibFuyDVm3J6ojlslzKQKBgQC2UAfbUfH5LvJoRYbzbO5RjhbK65Lw5FFk
YSuWQubCunrGYoAIfhUX88v/OB6Eu53IP+mRZPqVMgua9IMbHwrpmxjaWCDM+6IS
ijVTpnj1IkyDJen7SvwoNbu6FY1+acbiyYblj187H9Ddypc6LpreYmo6m0tWZhGq
OTKgmCaDYQKBgE8AVqu0u3/TUAq5u0KNaau4VHsq+RghQNiUiPao0RHJwavAhO+H
BzDjuErHUn+LdwO5hBy0yp576zapwLv063mT6yzF8VzjhlGT6yjYPNF2SFCkXQwz
2TRhm8dgTg3q1hqKwfV6UlydeFuR+WgAPsX4d7GBxZ2j1CC7doNHqxhBAoGBAIkT
FUUukKuVQ8dodzXxciI5niOGCd47HINHmBkLRiulQAiHKNK50axHrtq+3BtaYSCe
BUQ/UzT4AsfIDgdHSNIpvf71Afx9OfeMmNnDMfDFkBePWySI1Zx6AiLAb7lbWKFN
erKBIM34dvc7iobBYcnQ3yQffP6CEcgV513d6B8hAoGBALFxq0Qh0JyBaLqa8tIT
InYqPhwvYwXzjU+mX29LISmQj2Eff50EB3FnPwdbm3rFkZHj5aM6zPpx+XRcT79X
MMVg1p3nSNlPpXngjVLsispb7/US7XpwW/le7ZzdVK+HTQ5Zc6f3+xlbe1HKTZ+E
X4It/X8uMOr458iX2xY/pEAo
-----END PRIVATE KEY-----`;

describe("支付宝证书模式 SN", () => {
  it("SN 为 32 位小写十六进制且稳定", () => {
    const sn = certificateSn(TEST_CERT);
    expect(sn).toMatch(/^[0-9a-f]{32}$/);
    expect(certificateSn(TEST_CERT)).toBe(sn);
  });
  it("签名算法 OID 为 SHA256withRSA，根证书 SN 含该证书", () => {
    expect(certificateSignatureOid(TEST_CERT)).toBe("1.2.840.113549.1.1.11");
    expect(rootCertificateSn(TEST_CERT + "\n" + TEST_CERT)).toBe(
      `${certificateSn(TEST_CERT)}_${certificateSn(TEST_CERT)}`,
    );
  });
  it("从证书提取公钥并解析三证书", () => {
    expect(publicKeyFromCertificate(TEST_CERT)).toContain("BEGIN PUBLIC KEY");
    const resolved = resolveAlipayCertificates({
      appCert: TEST_CERT,
      alipayPublicCert: TEST_CERT,
      alipayRootCert: TEST_CERT,
    });
    expect(resolved.appCertSn).toBe(certificateSn(TEST_CERT));
    expect(resolved.alipayPublicKey).toContain("BEGIN PUBLIC KEY");
  });
  it("客户端证书模式请求携带 app_cert_sn 与 alipay_root_cert_sn", () => {
    const client = new AlipayClient({
      appId: "2021000000000000",
      privateKey: TEST_KEY,
      certificates: {
        appCert: TEST_CERT,
        alipayPublicCert: TEST_CERT,
        alipayRootCert: TEST_CERT,
      },
    });
    const params = client.buildSignedParams("alipay.trade.query", {
      out_trade_no: "T1",
    });
    expect(params.app_cert_sn).toBe(certificateSn(TEST_CERT));
    expect(params.alipay_root_cert_sn).toBe(certificateSn(TEST_CERT));
    expect(params.sign).toBeTruthy();
  });
  it("配置解析证书模式不要求支付宝公钥并提取验签公钥", () => {
    const parsed = parseAlipayProviderConfig({
      signMode: "cert",
      appId: "2021000000000000",
      sellerId: "2088000000000000",
      appCert: TEST_CERT,
      alipayPublicCert: TEST_CERT,
      alipayRootCert: TEST_CERT,
    });
    expect(parsed.signMode).toBe("cert");
    expect(parsed.certificates).not.toBeNull();
    expect(parsed.alipayPublicKey).toContain("BEGIN PUBLIC KEY");
    expect(parsed.missing).toEqual([]);
  });
});
