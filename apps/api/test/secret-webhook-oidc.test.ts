import {
  createCipheriv,
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig, parseOidcAdminAllowlist, type ApiConfig } from "../src/config.js";
import {
  clearOidcCaches,
  resolveOidcIssuer,
  signOidcState,
  verifyIdToken,
  verifyOidcState,
  type OidcDiscovery,
} from "../src/oidc.js";
import {
  assertOutboundUrlAllowed,
  createOutboundHttpClient,
  isBlockedIp,
  OutboundBlockedError,
  resolvePinnedAddress,
  type OutboundHttpClient,
} from "../src/outbound-http.js";
import {
  createEncryptionKeyring,
  decryptSecret,
  encryptSecret,
  internalSecretMatches,
  needsReencryption,
  parsePreviousEncryptionKeys,
  reencryptSecret,
} from "../src/secret.js";
import {
  deliverTenantWebhook,
  signWebhookPayload,
  validateTenantWebhookUrl,
  verifyWebhookSignature,
} from "../src/webhook-delivery.js";
import { createFakePrisma } from "./helpers/fake-prisma.js";
import {
  TEST_AUTH_HASH_KEY,
  TEST_DATA_ENCRYPTION_KEY,
  TEST_LEGACY_SECRET,
  testKeyring,
  testSecretFields,
} from "./helpers/test-config.js";

/**
 * P0/P1：密钥拆分、版本化 envelope、Webhook SSRF+HMAC、OIDC 严格校验。
 * 全部使用内存假 Prisma 与注入的假出站客户端/本机回环服务，
 * 不访问真实网络与生产环境。
 */

const SPLIT_ENV = {
  DATABASE_URL: "postgresql://llx:password@localhost:5432/llx_store",
  APP_DATABASE_URL: "postgresql://llx_app:password@localhost:5432/llx_store",
  PLATFORM_DATABASE_URL:
    "postgresql://llx_platform:password@localhost:5432/llx_store",
  REDIS_URL: "redis://localhost:6379",
  WORKER_INTERNAL_SECRET: "worker-internal-secret-0123456789abcd",
  DATA_ENCRYPTION_KEY: "data-encryption-key-0123456789abcdef",
  STORAGE_SIGNING_KEY: "storage-signing-key-0123456789abcdef",
  AUTH_HASH_KEY: "auth-hash-key-0123456789abcdefghijkl",
};

function baseConfig(overrides: Partial<ApiConfig> = {}): ApiConfig {
  return {
    nodeEnv: "test",
    host: "127.0.0.1",
    port: 4000,
    databaseUrl: "postgresql://llx:password@localhost:5432/llx_store",
    ...testSecretFields(),
    corsOrigins: ["http://localhost:3000"],
    allowDevTenantHeader: true,
    exposeDevAuthTokens: true,
    sessionTtlDays: 30,
    cookieSecure: false,
    trustProxy: false,
    logLevel: "silent",
    emailMock: true,
    smtpPort: 587,
    smtpSecure: false,
    publicStorefrontUrl: "http://localhost:3300",
    requireAdminMfa: false,
    webauthnRpId: "localhost",
    webauthnRpName: "LLX Store",
    webauthnOrigin: "http://localhost:3300",
    storageMock: true,
    s3Region: "auto",
    s3ForcePathStyle: false,
    localStorageDir: "./storage-test",
    publicApiUrl: "http://localhost:4000",
    domainSystemSuffix: "example.com",
    ...overrides,
  };
}

/** 按拆分前算法构造 v1 历史密文，验证兼容解密。 */
function legacyEncrypt(plaintext: string, appSecret: string): string {
  const key = createHash("sha256")
    .update(`llx-store-secret:${appSecret}`)
    .digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return [
    "v1",
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

describe("版本化 AES-GCM envelope", () => {
  it("新写入为 v2 且带 keyId，往返解密一致", () => {
    const keyring = testKeyring();
    const encrypted = encryptSecret("card-key-value", keyring, "card-key");
    expect(encrypted.startsWith("v2.k1.")).toBe(true);
    expect(encrypted).not.toContain("card-key-value");
    expect(decryptSecret(encrypted, keyring, "card-key")).toBe("card-key-value");
    expect(needsReencryption(encrypted, keyring)).toBe(false);
  });

  it("AAD 上下文不符、keyId 篡改、密文篡改均拒绝", () => {
    const keyring = testKeyring();
    const encrypted = encryptSecret("secret-value", keyring, "plugin-secret");
    expect(() => decryptSecret(encrypted, keyring, "card-key")).toThrow();
    expect(() => decryptSecret(encrypted, keyring)).toThrow();
    const parts = encrypted.split(".");
    parts[1] = "k9";
    expect(() => decryptSecret(parts.join("."), keyring, "plugin-secret")).toThrow(
      /not configured/,
    );
    const tampered = `${encrypted.slice(0, -2)}${encrypted.endsWith("A") ? "B" : "A"}${encrypted.slice(-1)}`;
    expect(() => decryptSecret(tampered, keyring, "plugin-secret")).toThrow();
  });

  it("v1 历史密文仅凭遗留 APP_SECRET 解密，并可重加密为 v2", () => {
    const legacy = legacyEncrypt("old-provider-secret", TEST_LEGACY_SECRET);
    const withLegacy = testKeyring();
    expect(decryptSecret(legacy, withLegacy, "payment-provider-secret")).toBe(
      "old-provider-secret",
    );
    expect(needsReencryption(legacy, withLegacy)).toBe(true);
    const upgraded = reencryptSecret(legacy, withLegacy, "payment-provider-secret");
    expect(upgraded.startsWith("v2.k1.")).toBe(true);
    const withoutLegacy = createEncryptionKeyring({
      currentKeyId: "k1",
      currentKey: TEST_DATA_ENCRYPTION_KEY,
    });
    expect(decryptSecret(upgraded, withoutLegacy, "payment-provider-secret")).toBe(
      "old-provider-secret",
    );
    expect(() => decryptSecret(legacy, withoutLegacy)).toThrow(/Legacy v1/);
  });

  it("密钥轮换：旧 keyId 密文可读，新写入用新 keyId", () => {
    const oldRing = createEncryptionKeyring({
      currentKeyId: "k1",
      currentKey: "old-data-encryption-key-0123456789ab",
    });
    const oldCiphertext = encryptSecret("value", oldRing, "card-key");
    const rotated = createEncryptionKeyring({
      currentKeyId: "k2",
      currentKey: "new-data-encryption-key-0123456789ab",
      previousKeys: { k1: "old-data-encryption-key-0123456789ab" },
    });
    expect(decryptSecret(oldCiphertext, rotated, "card-key")).toBe("value");
    expect(needsReencryption(oldCiphertext, rotated)).toBe(true);
    expect(encryptSecret("value", rotated, "card-key").startsWith("v2.k2.")).toBe(
      true,
    );
    expect(() =>
      createEncryptionKeyring({
        currentKeyId: "k2",
        currentKey: "new-data-encryption-key-0123456789ab",
        previousKeys: { k2: "old-data-encryption-key-0123456789ab" },
      }),
    ).toThrow(/must not repeat/);
  });

  it("旧密钥列表解析与格式错误", () => {
    expect(
      parsePreviousEncryptionKeys(
        "k0=old-key-material-0123456789abcdef;k-1=older-key-material-0123456789abc",
      ),
    ).toEqual({
      k0: "old-key-material-0123456789abcdef",
      "k-1": "older-key-material-0123456789abc",
    });
    expect(parsePreviousEncryptionKeys(undefined)).toEqual({});
    expect(() => parsePreviousEncryptionKeys("no-separator")).toThrow();
    expect(() =>
      parsePreviousEncryptionKeys("k0=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;k0=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
    ).toThrow(/repeats/);
  });
});

describe("拆分密钥配置", () => {
  it("生产四把拆分密钥齐全时启动，遗留 APP_SECRET 可并存", () => {
    const config = loadConfig({
      ...SPLIT_ENV,
      NODE_ENV: "production",
      APP_SECRET: TEST_LEGACY_SECRET,
    });
    expect(config.workerInternalSecret).toBe(SPLIT_ENV.WORKER_INTERNAL_SECRET);
    expect(config.dataEncryptionKeyring.currentKeyId).toBe("k1");
    expect(config.legacyAppSecret).toBe(TEST_LEGACY_SECRET);
    expect(config.secretsDerivedFromLegacy).toBe(false);
  });

  it("生产只有 APP_SECRET 或缺任一拆分密钥时拒绝启动", () => {
    const { WORKER_INTERNAL_SECRET: _w, DATA_ENCRYPTION_KEY: _d, STORAGE_SIGNING_KEY: _s, AUTH_HASH_KEY: _a, ...rest } = SPLIT_ENV;
    expect(() =>
      loadConfig({ ...rest, NODE_ENV: "production", APP_SECRET: TEST_LEGACY_SECRET }),
    ).toThrow(/WORKER_INTERNAL_SECRET/);
    const { AUTH_HASH_KEY: _auth, ...withoutAuth } = SPLIT_ENV;
    expect(() =>
      loadConfig({ ...withoutAuth, NODE_ENV: "production", APP_SECRET: TEST_LEGACY_SECRET }),
    ).toThrow(/AUTH_HASH_KEY/);
  });

  it("拆分密钥两两相同或与遗留密钥相同拒绝启动", () => {
    expect(() =>
      loadConfig({
        ...SPLIT_ENV,
        NODE_ENV: "production",
        STORAGE_SIGNING_KEY: SPLIT_ENV.DATA_ENCRYPTION_KEY,
      }),
    ).toThrow(/must differ/);
    expect(() =>
      loadConfig({
        ...SPLIT_ENV,
        NODE_ENV: "production",
        APP_SECRET: SPLIT_ENV.WORKER_INTERNAL_SECRET,
      }),
    ).toThrow(/must differ/);
    expect(() =>
      loadConfig({
        ...SPLIT_ENV,
        NODE_ENV: "production",
        ALERT_WEBHOOK_SECRET: SPLIT_ENV.AUTH_HASH_KEY,
      }),
    ).toThrow(/must differ/);
  });

  it("非生产仅 APP_SECRET 时 HKDF 派生四把不同密钥且历史密文可解", () => {
    const config = loadConfig({
      DATABASE_URL: SPLIT_ENV.DATABASE_URL,
      NODE_ENV: "test",
      APP_SECRET: TEST_LEGACY_SECRET,
    });
    expect(config.secretsDerivedFromLegacy).toBe(true);
    const values = [
      config.workerInternalSecret,
      config.storageSigningKey,
      config.authHashKey,
      config.dataEncryptionKeyring.keys.k1,
    ];
    expect(new Set(values).size).toBe(4);
    expect(values).not.toContain(TEST_LEGACY_SECRET);
    const legacy = legacyEncrypt("historical", TEST_LEGACY_SECRET);
    expect(decryptSecret(legacy, config.dataEncryptionKeyring)).toBe("historical");
    const fresh = encryptSecret("fresh", config.dataEncryptionKeyring, "card-key");
    expect(fresh.startsWith("v2.k1.")).toBe(true);
  });

  it("生产禁止 WEBHOOK_ALLOW_PRIVATE_TARGETS，OIDC 白名单格式校验", () => {
    expect(() =>
      loadConfig({
        ...SPLIT_ENV,
        NODE_ENV: "production",
        WEBHOOK_ALLOW_PRIVATE_TARGETS: "true",
      }),
    ).toThrow(/WEBHOOK_ALLOW_PRIVATE_TARGETS/);
    expect(() =>
      loadConfig({ ...SPLIT_ENV, OIDC_ALLOWED_ISSUERS: "http://id.example.com" }),
    ).toThrow(/OIDC_ALLOWED_ISSUERS/);
    const config = loadConfig({
      ...SPLIT_ENV,
      OIDC_ALLOWED_ISSUERS: "https://id.example.com/, https://sso.example.com",
    });
    expect(config.oidcAllowedIssuers).toEqual([
      "https://id.example.com",
      "https://sso.example.com",
    ]);
  });

  it("内部密钥定长比较", () => {
    expect(internalSecretMatches("abc", "abc")).toBe(true);
    expect(internalSecretMatches("abd", "abc")).toBe(false);
    expect(internalSecretMatches(undefined, "abc")).toBe(false);
    expect(internalSecretMatches(["abc"], "abc")).toBe(false);
    expect(internalSecretMatches("", "abc")).toBe(false);
  });

  it("Worker 源码只持有 WORKER_INTERNAL_SECRET，不引用数据密钥", async () => {
    const source = await readFile(
      new URL("../../worker/src/index.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain("WORKER_INTERNAL_SECRET");
    expect(source).not.toMatch(/config\.APP_SECRET|APP_SECRET:\s*z\./);
    expect(source).not.toContain("DATA_ENCRYPTION_KEY");
    expect(source).not.toContain("STORAGE_SIGNING_KEY");
    expect(source).not.toContain("AUTH_HASH_KEY");
  });
});

describe("出站 SSRF 防护", () => {
  it("私有/保留地址判定（IPv4/IPv6/映射/NAT64）", () => {
    for (const ip of [
      "127.0.0.1", "10.0.0.5", "172.16.1.1", "192.168.1.1", "169.254.169.254",
      "100.64.0.1", "0.0.0.0", "198.18.0.1", "224.0.0.1", "255.255.255.255",
      "::1", "::", "fe80::1", "fd00::1", "ff02::1", "2001:db8::1",
      "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::a9fe:a9fe", "2002:7f00:1::1",
    ]) {
      expect(isBlockedIp(ip), ip).toBe(true);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "::ffff:808:808"]) {
      expect(isBlockedIp(ip), ip).toBe(false);
    }
    expect(isBlockedIp("not-an-ip")).toBe(true);
  });

  it("URL 同步校验：协议/凭据/localhost/内网字面量/端口", () => {
    const policy = { allowedPorts: [443] };
    expect(() => assertOutboundUrlAllowed("http://hooks.example.com/x", policy)).toThrow(OutboundBlockedError);
    expect(() => assertOutboundUrlAllowed("https://user:pass@hooks.example.com/x", policy)).toThrow(/用户名或密码/);
    expect(() => assertOutboundUrlAllowed("https://localhost/x", policy)).toThrow();
    expect(() => assertOutboundUrlAllowed("https://foo.local/x", policy)).toThrow();
    expect(() => assertOutboundUrlAllowed("https://metadata.google.internal/x", policy)).toThrow();
    expect(() => assertOutboundUrlAllowed("https://169.254.169.254/latest/meta-data", policy)).toThrow();
    expect(() => assertOutboundUrlAllowed("https://[::1]/x", policy)).toThrow();
    expect(() => assertOutboundUrlAllowed("https://intranet/x", policy)).toThrow();
    expect(() => assertOutboundUrlAllowed("https://hooks.example.com:8443/x", policy)).toThrow(/端口/);
    expect(assertOutboundUrlAllowed("https://hooks.example.com/x", policy).hostname).toBe("hooks.example.com");
    expect(
      assertOutboundUrlAllowed("http://127.0.0.1:9000/x", { allowHttp: true, allowPrivate: true }).port,
    ).toBe("9000");
  });

  it("DNS 全量校验：混合解析到内网整体拒绝", async () => {
    await expect(
      resolvePinnedAddress("hooks.example.com", {}, async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ]),
    ).rejects.toThrow(OutboundBlockedError);
    await expect(
      resolvePinnedAddress("hooks.example.com", {}, async () => {
        throw new Error("ENOTFOUND");
      }),
    ).rejects.toThrow(/解析失败/);
    await expect(
      resolvePinnedAddress("hooks.example.com", {}, async () => [
        { address: "93.184.216.34", family: 4 },
      ]),
    ).resolves.toEqual({ address: "93.184.216.34", family: 4 });
  });

  describe("真实本机连接（IP 钉住/不重定向/体积上限）", () => {
    let server: Server | undefined;
    afterEach(async () => {
      if (server) await new Promise((resolve) => server?.close(resolve));
      server = undefined;
    });

    async function startServer(handler: RequestListener) {
      server = createServer(handler);
      await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no port");
      return address.port;
    }

    it("连接钉住已校验 IP，Host 仍为原域名；3xx 不跟随", async () => {
      let seenHost: string | undefined;
      const port = await startServer((req, res) => {
        seenHost = req.headers.host;
        if (req.url === "/redirect") {
          res.writeHead(302, { location: "http://127.0.0.1/admin" });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      const client = createOutboundHttpClient(async () => [
        { address: "127.0.0.1", family: 4 },
      ]);
      const policy = { allowHttp: true, allowPrivate: true };
      const ok = await client.request(
        { method: "GET", url: `http://hooks.example.com:${port}/hook` },
        policy,
      );
      expect(ok.status).toBe(200);
      expect(seenHost).toBe(`hooks.example.com:${port}`);
      const redirect = await client.request(
        { method: "GET", url: `http://hooks.example.com:${port}/redirect` },
        policy,
      );
      expect(redirect.status).toBe(302);
    });

    it("响应体超限拒绝", async () => {
      const port = await startServer((_req, res) => {
        res.writeHead(200);
        res.end("x".repeat(4096));
      });
      const client = createOutboundHttpClient(async () => [
        { address: "127.0.0.1", family: 4 },
      ]);
      await expect(
        client.request(
          {
            method: "GET",
            url: `http://hooks.example.com:${port}/big`,
            maxResponseBytes: 1024,
          },
          { allowHttp: true, allowPrivate: true },
        ),
      ).rejects.toThrow(/响应体过大/);
    });
  });
});

describe("Webhook HMAC 签名与投递", () => {
  it("签名往返、篡改与过期拒绝", () => {
    const body = JSON.stringify({ event: "order.paid", id: "o-1" });
    const header = signWebhookPayload("whsec_test", 1_700_000_000, body);
    expect(
      verifyWebhookSignature({
        secret: "whsec_test",
        signatureHeader: header,
        body,
        nowSeconds: 1_700_000_100,
      }),
    ).toBe(true);
    expect(
      verifyWebhookSignature({
        secret: "whsec_test",
        signatureHeader: header,
        body: `${body} `,
        nowSeconds: 1_700_000_100,
      }),
    ).toBe(false);
    expect(
      verifyWebhookSignature({
        secret: "whsec_test",
        signatureHeader: header,
        body,
        nowSeconds: 1_700_001_000,
      }),
    ).toBe(false);
    expect(
      verifyWebhookSignature({ secret: "whsec_test", signatureHeader: undefined, body }),
    ).toBe(false);
  });

  it("投递带签名头且策略禁止私有目标；无密钥失败关闭", async () => {
    const captured: Array<{ input: unknown; policy: unknown }> = [];
    const fakeClient: OutboundHttpClient = {
      async request(input, policy) {
        captured.push({ input, policy });
        return { status: 204, headers: {}, body: "" };
      },
    };
    const config = baseConfig({ nodeEnv: "production", outboundHttp: fakeClient });
    const endpoint = {
      url: "https://hooks.example.com/llx",
      encryptedSecret: encryptSecret("whsec_endpoint", config.dataEncryptionKeyring, "webhook-secret"),
    };
    const delivery = { id: "delivery-1", event: "order.paid", payload: '{"id":"o-1"}' };
    await expect(deliverTenantWebhook(config, endpoint, delivery)).resolves.toEqual({ status: 204 });
    const { input, policy } = captured[0] as {
      input: { headers: Record<string, string>; body: string };
      policy: { allowPrivate: boolean; allowHttp: boolean; allowedPorts: number[] };
    };
    expect(policy).toEqual({ allowHttp: false, allowPrivate: false, allowedPorts: [443] });
    expect(input.headers["x-llx-delivery-id"]).toBe("delivery-1");
    expect(
      verifyWebhookSignature({
        secret: "whsec_endpoint",
        signatureHeader: input.headers["x-llx-signature"],
        body: input.body,
      }),
    ).toBe(true);

    await expect(
      deliverTenantWebhook(config, { url: endpoint.url, encryptedSecret: null }, delivery),
    ).rejects.toThrow(/未配置签名密钥/);
    expect(captured).toHaveLength(1);
  });

  it("生产端点 URL 校验拒绝 http/内网/非 443 端口", () => {
    const config = baseConfig({ nodeEnv: "production" });
    expect(() => validateTenantWebhookUrl("http://hooks.example.com/x", config)).toThrow();
    expect(() => validateTenantWebhookUrl("https://127.0.0.1/x", config)).toThrow();
    expect(() => validateTenantWebhookUrl("https://hooks.example.com:8443/x", config)).toThrow();
    expect(() => validateTenantWebhookUrl("https://hooks.example.com/x", config)).not.toThrow();
  });
});

describe("OIDC 严格校验", () => {
  const keyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicJwk = {
    ...keyPair.publicKey.export({ format: "jwk" }),
    kid: "oidc-key-1",
    use: "sig",
    alg: "RS256",
  };
  const discovery: OidcDiscovery = {
    issuer: "https://accounts.google.com",
    authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
    userinfoEndpoint: "https://openidconnect.googleapis.com/v1/userinfo",
    jwksUri: "https://www.googleapis.com/oauth2/v3/certs",
  };

  function signIdToken(
    claims: Record<string, unknown>,
    header: Record<string, unknown> = { alg: "RS256", kid: "oidc-key-1", typ: "JWT" },
  ): string {
    const now = Math.floor(Date.now() / 1000);
    const encodedHeader = Buffer.from(JSON.stringify(header)).toString("base64url");
    const encodedClaims = Buffer.from(
      JSON.stringify({
        iss: "https://accounts.google.com",
        aud: "client-id",
        exp: now + 600,
        iat: now,
        nonce: "nonce-1",
        sub: "subject-1",
        email: "owner@example.com",
        email_verified: true,
        ...claims,
      }),
    ).toString("base64url");
    const signature = cryptoSign(
      "sha256",
      Buffer.from(`${encodedHeader}.${encodedClaims}`),
      keyPair.privateKey,
    ).toString("base64url");
    return `${encodedHeader}.${encodedClaims}.${signature}`;
  }

  function configWithJwks(): ApiConfig {
    clearOidcCaches();
    return baseConfig({
      outboundHttp: {
        async request() {
          return { status: 200, headers: {}, body: JSON.stringify({ keys: [publicJwk] }) };
        },
      },
    });
  }

  it("总部管理员白名单解析与 state 入口（intent）签名往返", () => {
    expect(parseOidcAdminAllowlist(undefined)).toEqual([]);
    expect(parseOidcAdminAllowlist(" LLXQY, sub-1 ,llxqy,,")).toEqual(["llxqy", "sub-1"]);
    const signed = signOidcState(
      {
        state: "s1",
        nonce: "n1",
        verifier: "v1",
        code: "llx-id",
        tenantId: "t1",
        intent: "admin",
        exp: Math.floor(Date.now() / 1000) + 600,
      },
      "test-auth-hash-key",
    );
    expect(verifyOidcState(signed, "test-auth-hash-key")?.intent).toBe("admin");
    expect(verifyOidcState(signed, "wrong-key")).toBeNull();
  });

  it("合法 id_token 通过；声明篡改/错误 aud/nonce/过期/alg=none 拒绝", async () => {
    const config = configWithJwks();
    const verify = (idToken: string) =>
      verifyIdToken({ idToken, discovery, clientId: "client-id", nonce: "nonce-1", config });
    await expect(verify(signIdToken({}))).resolves.toMatchObject({
      sub: "subject-1",
      email: "owner@example.com",
      emailVerified: true,
    });
    const [h, , sig] = signIdToken({}).split(".");
    const forgedClaims = Buffer.from(
      JSON.stringify({
        iss: "https://accounts.google.com", aud: "client-id",
        exp: Math.floor(Date.now() / 1000) + 600, iat: Math.floor(Date.now() / 1000),
        nonce: "nonce-1", sub: "subject-1", email: "victim@example.com", email_verified: true,
      }),
    ).toString("base64url");
    await expect(verify(`${h}.${forgedClaims}.${sig}`)).rejects.toThrow(/签名/);
    await expect(verify(signIdToken({ aud: "other-client" }))).rejects.toThrow(/audience/);
    await expect(verify(signIdToken({ nonce: "nonce-2" }))).rejects.toThrow(/nonce/);
    await expect(
      verify(signIdToken({ exp: Math.floor(Date.now() / 1000) - 3600 })),
    ).rejects.toThrow(/过期/);
    await expect(
      verify(signIdToken({}, { alg: "none", kid: "oidc-key-1" })),
    ).rejects.toThrow(/算法/);
    await expect(
      verify(signIdToken({}, { alg: "HS256", kid: "oidc-key-1" })),
    ).rejects.toThrow(/算法/);
    await expect(verify(signIdToken({ iss: "https://evil.example.com" }))).rejects.toThrow(/issuer/);
  });

  it("issuer 策略：Google 固定，LLX ID 生产无白名单禁用、白名单外拒绝", () => {
    const prod = baseConfig({ nodeEnv: "production" });
    expect(resolveOidcIssuer("GOOGLE_OIDC", { issuer: "https://evil.example.com" }, prod)).toBe(
      "https://accounts.google.com",
    );
    expect(() => resolveOidcIssuer("LLX_ID", { issuer: "https://id.example.com" }, prod)).toThrow(
      /白名单/,
    );
    const prodAllowlisted = baseConfig({
      nodeEnv: "production",
      oidcAllowedIssuers: ["https://id.example.com"],
    });
    expect(resolveOidcIssuer("LLX_ID", { issuer: "https://id.example.com/" }, prodAllowlisted)).toBe(
      "https://id.example.com",
    );
    expect(() =>
      resolveOidcIssuer("LLX_ID", { issuer: "https://evil.example.com" }, prodAllowlisted),
    ).toThrow(/白名单/);
    expect(() =>
      resolveOidcIssuer("LLX_ID", { issuer: "https://127.0.0.1" }, prodAllowlisted),
    ).toThrow();
  });

  it("state Cookie 签名：伪造/过期拒绝", () => {
    const payload = {
      state: "s1", nonce: "n1", verifier: "v1", code: "google",
      tenantId: "tenant-1", exp: Math.floor(Date.now() / 1000) + 600,
    };
    const signed = signOidcState(payload, TEST_AUTH_HASH_KEY);
    expect(verifyOidcState(signed, TEST_AUTH_HASH_KEY)).toEqual(payload);
    expect(verifyOidcState(signed, "another-auth-hash-key-0123456789ab")).toBeNull();
    const [encoded] = signed.split(".");
    expect(verifyOidcState(`${encoded}.forged`, TEST_AUTH_HASH_KEY)).toBeNull();
    expect(
      verifyOidcState(
        signOidcState({ ...payload, exp: Math.floor(Date.now() / 1000) - 1 }, TEST_AUTH_HASH_KEY),
        TEST_AUTH_HASH_KEY,
      ),
    ).toBeNull();
    expect(verifyOidcState(JSON.stringify(payload), TEST_AUTH_HASH_KEY)).toBeNull();
  });
});

describe("路由级：Webhook 创建与 OIDC 入口", () => {
  const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
  afterEach(async () => {
    while (openApps.length) await openApps.pop()?.close();
    clearOidcCaches();
  });

  async function harness(overrides: Partial<ApiConfig> = {}) {
    const config = baseConfig(overrides);
    const fake = createFakePrisma();
    fake.seed("tenant", [
      { id: "tenant-1", slug: "shop-a", name: "店铺A", status: "ACTIVE", mode: "INDEPENDENT", defaultCurrency: "CNY", timezone: "Asia/Shanghai" },
    ]);
    fake.seed("user", [
      { id: "user-1", email: "owner@example.com", passwordHash: "x", displayName: "Owner", status: "ACTIVE", emailVerifiedAt: new Date() },
    ]);
    fake.seed("session", [
      {
        id: "session-1", userId: "user-1",
        tokenHash: createHash("sha256").update("test-token").digest("hex"),
        expiresAt: new Date(Date.now() + 86_400_000), revokedAt: null, lastSeenAt: new Date(),
      },
    ]);
    fake.seed("tenantDomain", [
      {
        id: "domain-1", tenantId: "tenant-1", hostname: "shop.example.com",
        domainStatus: "ACTIVE", verificationStatus: "VERIFIED", expiresAt: null,
      },
    ]);
    fake.seed("tenantMember", [
      { id: "member-1", tenantId: "tenant-1", userId: "user-1", role: "OWNER", status: "ACTIVE" },
    ]);
    // 生产形态 buildApp 要求 Redis 客户端（共享限流）；注入最小假实现。
    const counters = new Map<string, number>();
    const fakeRedis: Record<string, unknown> = {
      status: "ready",
      defineCommand(name: string) {
        fakeRedis[name] = (
          key: string,
          timeWindow: number,
          _max: number,
          _ce: boolean,
          _eb: boolean,
          cb: (err: Error | null, result: [number, number]) => void,
        ) => {
          const current = (counters.get(key) ?? 0) + 1;
          counters.set(key, current);
          cb(null, [current, timeWindow]);
        };
      },
    };
    const app = await buildApp({
      config,
      prisma: fake.prisma,
      redis: fakeRedis as never,
      checkDatabase: async () => undefined,
      checkRedisConnection: async () => undefined,
    });
    openApps.push(app);
    const adminHeaders = {
      authorization: "Bearer test-token",
      "x-tenant-slug": "shop-a",
      host: "shop.example.com",
    };
    return { app, config, fake, adminHeaders };
  }

  it("创建 Webhook：内网 URL 拒绝；公网 URL 自动生成密钥且不回显密文", async () => {
    const { app, fake, adminHeaders } = await harness({ nodeEnv: "production" });
    const blocked = await app.inject({
      method: "POST",
      url: "/v1/admin/business-center/webhooks",
      headers: adminHeaders,
      payload: { name: "内网", url: "https://169.254.169.254/latest/meta-data" },
    });
    expect(blocked.statusCode).toBe(400);
    expect(blocked.json().error.code).toBe("WEBHOOK_URL_BLOCKED");

    const created = await app.inject({
      method: "POST",
      url: "/v1/admin/business-center/webhooks",
      headers: adminHeaders,
      payload: { name: "订单通知", url: "https://hooks.example.com/llx" },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json();
    expect(body.plainSecret).toMatch(/^whsec_/);
    expect(body.encryptedSecret).toBeUndefined();
    expect(body.hasSecret).toBe(true);
    const stored = fake.tables.webhookEndpoint[0];
    expect(stored.encryptedSecret.startsWith("v2.k1.")).toBe(true);
    expect(stored.encryptedSecret).not.toContain(body.plainSecret);
  });

  it("OIDC start 忽略租户填写的端点，使用发现文档并带 nonce", async () => {
    const requested: string[] = [];
    const fakeClient: OutboundHttpClient = {
      async request(input) {
        requested.push(input.url);
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            issuer: "https://accounts.google.com",
            authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
            token_endpoint: "https://oauth2.googleapis.com/token",
            jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
          }),
        };
      },
    };
    const { app, config, fake } = await harness({ outboundHttp: fakeClient });
    fake.seed("plugin", [
      {
        id: "plugin-1", tenantId: "tenant-1", code: "google", name: "Google",
        type: "GOOGLE_OIDC", enabled: true,
        encryptedSecret: encryptSecret("client-secret", config.dataEncryptionKeyring, "plugin-secret"),
        config: {
          clientId: "client-id",
          redirectUri: "https://shop.example.com/callback",
          authorizationEndpoint: "https://169.254.169.254/authorize",
          tokenEndpoint: "https://169.254.169.254/token",
        },
      },
    ]);
    const response = await app.inject({
      method: "GET",
      url: "/v1/auth/providers/google/start",
      headers: { "x-tenant-slug": "shop-a" },
    });
    expect(response.statusCode).toBe(200);
    const url = new URL(response.json().authorizationUrl);
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("nonce")).toBeTruthy();
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(requested).toEqual([
      "https://accounts.google.com/.well-known/openid-configuration",
    ]);
    const cookie = response.headers["set-cookie"];
    expect(String(cookie)).toContain("llx_oidc_state=");
    expect(String(cookie)).not.toContain("verifier");
  });

  it("OIDC callback 伪造 state Cookie 拒绝且不建会话", async () => {
    const { app, fake } = await harness();
    fake.seed("plugin", [
      {
        id: "plugin-1", tenantId: "tenant-1", code: "google", name: "Google",
        type: "GOOGLE_OIDC", enabled: true, encryptedSecret: "v2.k1.x.y.z",
        config: { clientId: "client-id", redirectUri: "https://shop.example.com/callback" },
      },
    ]);
    const forged = encodeURIComponent(
      JSON.stringify({ state: "s1", verifier: "v1", code: "google" }),
    );
    const response = await app.inject({
      method: "GET",
      url: "/v1/auth/providers/google/callback?code=auth-code&state=s1",
      headers: { "x-tenant-slug": "shop-a", cookie: `llx_oidc_state=${forged}` },
    });
    expect(response.statusCode).toBe(400);
    expect(fake.tables.session).toHaveLength(1);
  });

  it("生产 LLX ID 无白名单时 start 禁用（501）", async () => {
    const { app, config, fake } = await harness({ nodeEnv: "production" });
    fake.seed("plugin", [
      {
        id: "plugin-1", tenantId: "tenant-1", code: "llx-id", name: "LLX ID",
        type: "LLX_ID", enabled: true,
        encryptedSecret: encryptSecret("client-secret", config.dataEncryptionKeyring, "plugin-secret"),
        config: {
          issuer: "https://id.example.com",
          clientId: "client-id",
          redirectUri: "https://shop.example.com/callback",
        },
      },
    ]);
    const response = await app.inject({
      method: "GET",
      url: "/v1/auth/providers/llx-id/start",
      headers: { "x-tenant-slug": "shop-a", host: "shop.example.com" },
    });
    expect(response.statusCode).toBe(501);
    expect(response.json().error.code).toBe("IDENTITY_PROVIDER_NOT_CONFIGURED");
  });
});
