import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import {
  canTransitionQrState,
  signQrCallback,
  verifyQrCallbackSignature,
  type QrCallbackPayload,
} from "../src/qr-payment-service.js";
import { createFakePrisma, type FakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 扫码支付状态机 / 私有截图 / 监听设备 / HMAC 回调四层幂等集成测试。
 * 真实 Fastify 路由 + 内存假 Prisma（回调事务串行化 + 快照回滚，
 * 唯一约束抛 P2002）。真实 PostgreSQL 的锁/部分索引/RLS 行为由隔离
 * PG 演练单独验证，见 docs/支付回调幂等报告.md。
 */

const OWNER_TOKEN = "token-owner-qr-000000000000001";
const OPERATOR_TOKEN = "token-operator-qr-000000000001";
const ORDER_ACCESS_TOKEN = "order-access-token-qr-00000001";

const baseConfig: ApiConfig = {
  nodeEnv: "test",
  host: "127.0.0.1",
  port: 4000,
  databaseUrl: "postgresql://llx:password@localhost:5432/llx_store",
  ...testSecretFields(),
  corsOrigins: ["http://localhost:3000"],
  allowDevTenantHeader: true,
  exposeDevAuthTokens: false,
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
  listenerToken: "legacy-listener-token-0123456789abcdef",
};

const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
const tempDirs: string[] = [];
afterEach(async () => {
  while (openApps.length) await openApps.pop()?.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Harness {
  app: Awaited<ReturnType<typeof buildApp>>;
  fake: FakePrisma;
}

async function harness(): Promise<Harness> {
  const fake = createFakePrisma();
  const storageDir = mkdtempSync(join(tmpdir(), "llx-qr-proof-"));
  tempDirs.push(storageDir);
  const future = new Date(Date.now() + 30 * 60 * 1000);
  fake.seed("user", [
    { id: "user-owner", email: "owner@example.com", passwordHash: null, displayName: "店主", status: "ACTIVE", emailVerifiedAt: new Date(), mfaEnabled: false, lastLoginAt: null },
    { id: "user-operator", email: "op@example.com", passwordHash: null, displayName: "运营", status: "ACTIVE", emailVerifiedAt: new Date(), mfaEnabled: false, lastLoginAt: null },
  ]);
  fake.seed("session", [
    { id: "session-owner", userId: "user-owner", tokenHash: hashToken(OWNER_TOKEN), expiresAt: new Date(Date.now() + 86_400_000), revokedAt: null, lastSeenAt: new Date(), ipHash: null, userAgent: "vitest" },
    { id: "session-operator", userId: "user-operator", tokenHash: hashToken(OPERATOR_TOKEN), expiresAt: new Date(Date.now() + 86_400_000), revokedAt: null, lastSeenAt: new Date(), ipHash: null, userAgent: "vitest" },
  ]);
  fake.seed("tenant", [
    { id: "tenant-1", slug: "shop-a", name: "店铺A", mode: "INDEPENDENT", status: "ACTIVE", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-1/", depth: 0 },
    { id: "tenant-2", slug: "shop-b", name: "店铺B", mode: "INDEPENDENT", status: "ACTIVE", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-2/", depth: 0 },
  ]);
  fake.seed("tenantMember", [
    { id: "member-owner", tenantId: "tenant-1", userId: "user-owner", email: "owner@example.com", role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
    { id: "member-operator", tenantId: "tenant-1", userId: "user-operator", email: "op@example.com", role: "OPERATOR", status: "ACTIVE", acceptedAt: new Date() },
  ]);
  fake.seed("paymentProviderConfig", [
    { id: "provider-qr-1", tenantId: "tenant-1", code: "qr-alipay", name: "支付宝扫码", type: "QR_CODE", enabled: true, merchantId: null, encryptedSecret: null, config: { qrCodeUrl: "https://example.com/qr.png" } },
    { id: "provider-qr-2", tenantId: "tenant-2", code: "qr-alipay", name: "乙店扫码", type: "QR_CODE", enabled: true, merchantId: null, encryptedSecret: null, config: { qrCodeUrl: "https://example.com/qr2.png" } },
  ]);
  fake.seed("order", [
    {
      id: "order-1", tenantId: "tenant-1", orderNo: "LLX-QR-1", email: "buyer@example.com",
      status: "PENDING_PAYMENT", totalMinor: 1000, currency: "CNY", userId: null,
      tenantCustomerId: null, accessTokenHash: hashToken(ORDER_ACCESS_TOKEN),
      idempotencyKey: "order-key-1", requestHash: "hash-1", expiresAt: future, pointsEarned: 0,
    },
    {
      id: "order-2", tenantId: "tenant-1", orderNo: "LLX-QR-2", email: "buyer2@example.com",
      status: "PENDING_PAYMENT", totalMinor: 2000, currency: "CNY", userId: null,
      tenantCustomerId: null, accessTokenHash: hashToken(ORDER_ACCESS_TOKEN),
      idempotencyKey: "order-key-2", requestHash: "hash-2", expiresAt: future, pointsEarned: 0,
    },
  ]);
  fake.seed("payment", [
    {
      id: "payment-1", tenantId: "tenant-1", orderId: "order-1", providerConfigId: "provider-qr-1",
      provider: "qr-alipay", amountMinor: 1000, refundedMinor: 0, currency: "CNY",
      status: "PENDING", qrState: "AWAITING_SUBMISSION", qrStateVersion: 0,
      idempotencyKey: "pay-key-1", expiresAt: future,
    },
    {
      id: "payment-2", tenantId: "tenant-1", orderId: "order-2", providerConfigId: "provider-qr-1",
      provider: "qr-alipay", amountMinor: 2000, refundedMinor: 0, currency: "CNY",
      status: "PENDING", qrState: "AWAITING_SUBMISSION", qrStateVersion: 0,
      idempotencyKey: "pay-key-2", expiresAt: future,
    },
  ]);
  const app = await buildApp({
    config: { ...baseConfig, localStorageDir: storageDir },
    prisma: fake.prisma,
    checkDatabase: async () => undefined,
    checkRedisConnection: async () => undefined,
  });
  openApps.push(app);
  return { app, fake };
}

function adminHeaders(token = OWNER_TOKEN) {
  return { authorization: `Bearer ${token}`, "x-tenant-slug": "shop-a" };
}

async function registerDevice(h: Harness, name = "监听电脑") {
  const res = await h.app.inject({
    method: "POST",
    url: "/v1/admin/qr-listener-devices",
    headers: adminHeaders(),
    payload: { name, providerConfigId: "provider-qr-1" },
  });
  expect(res.statusCode).toBe(201);
  const body = res.json();
  return { device: body.device, secret: body.secret as string };
}

let nonceSequence = 0;
function deviceHeaders(
  device: { id: string; keyId: string },
  secret: string,
  signedPayload: unknown,
  options: { nonce?: string; timestamp?: string; signature?: string; keyId?: string } = {},
) {
  const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1000));
  const nonce = options.nonce ?? `nonce-${++nonceSequence}-${Date.now()}-abcdefgh`;
  const signature =
    options.signature ??
    signQrCallback(signedPayload as QrCallbackPayload, secret, timestamp, nonce);
  return {
    "x-tenant-slug": "shop-a",
    "x-llx-device-id": device.id,
    "x-llx-key-id": options.keyId ?? device.keyId,
    "x-llx-timestamp": timestamp,
    "x-llx-nonce": nonce,
    "x-llx-signature": signature,
  };
}

function callbackPayload(overrides: Partial<QrCallbackPayload> = {}): QrCallbackPayload {
  return {
    eventId: "evt-qr-1",
    eventType: "qr_payment.received",
    paymentId: "payment-1",
    orderNo: "LLX-QR-1",
    providerTradeId: "trade-qr-1",
    amountMinor: 1000,
    currency: "CNY",
    reference: "LLX-QR-1",
    occurredAt: new Date().toISOString(),
    ...overrides,
  };
}

function postCallback(
  h: Harness,
  device: { id: string; keyId: string },
  secret: string,
  payload: QrCallbackPayload,
  options: Parameters<typeof deviceHeaders>[3] = {},
) {
  return h.app.inject({
    method: "POST",
    url: "/v1/listener/device/qr-callbacks",
    headers: deviceHeaders(device, secret, payload, options),
    payload,
  });
}

async function submitProof(h: Harness, reference = "LLX-QR-1", paymentId = "payment-1", orderNo = "LLX-QR-1") {
  return h.app.inject({
    method: "POST",
    url: `/v1/orders/${orderNo}/payments/${paymentId}/qr-proof`,
    headers: { "x-tenant-slug": "shop-a" },
    payload: { accessToken: ORDER_ACCESS_TOKEN, qrReference: reference },
  });
}

function paymentRow(fake: FakePrisma, id = "payment-1") {
  return fake.tables.payment?.find((row) => row.id === id);
}
function orderRow(fake: FakePrisma, id = "order-1") {
  return fake.tables.order?.find((row) => row.id === id);
}
function accounting(fake: FakePrisma) {
  return {
    orderStatus: orderRow(fake)?.status,
    paymentStatus: paymentRow(fake)?.status,
    qrState: paymentRow(fake)?.qrState,
    outboxPaid: (fake.tables.outboxEvent ?? []).filter((row) => row.eventType === "order.paid").length,
    orderEvents: (fake.tables.orderEvent ?? []).length,
  };
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
  "base64",
);

describe("扫码支付状态机定义", () => {
  it("合法/非法流转与终态", () => {
    expect(canTransitionQrState("AWAITING_SUBMISSION", "USER_SUBMITTED")).toBe(true);
    expect(canTransitionQrState("USER_SUBMITTED", "VERIFYING")).toBe(true);
    expect(canTransitionQrState("VERIFYING", "REVIEW_REQUIRED")).toBe(true);
    expect(canTransitionQrState("REVIEW_REQUIRED", "CONFIRMED")).toBe(true);
    expect(canTransitionQrState("REJECTED", "REVIEW_REQUIRED")).toBe(true);
    expect(canTransitionQrState("CONFIRMED", "REVIEW_REQUIRED")).toBe(false);
    expect(canTransitionQrState("CONFIRMED", "USER_SUBMITTED")).toBe(false);
    expect(canTransitionQrState("AWAITING_SUBMISSION", "CONFIRMED")).toBe(false);
  });

  it("HMAC 签名绑定时间戳与 nonce，篡改任一即失败", () => {
    const payload = callbackPayload();
    const signature = signQrCallback(payload, "device-secret", "1766583000", "nonce-abcdefgh123456");
    expect(verifyQrCallbackSignature(payload, "device-secret", signature, "1766583000", "nonce-abcdefgh123456")).toBe(true);
    expect(verifyQrCallbackSignature({ ...payload, amountMinor: 1 }, "device-secret", signature, "1766583000", "nonce-abcdefgh123456")).toBe(false);
    expect(verifyQrCallbackSignature(payload, "device-secret", signature, "1766583001", "nonce-abcdefgh123456")).toBe(false);
    expect(verifyQrCallbackSignature(payload, "device-secret", signature, "1766583000", "nonce-other-12345678")).toBe(false);
    expect(verifyQrCallbackSignature(payload, "wrong-secret", signature, "1766583000", "nonce-abcdefgh123456")).toBe(false);
  });
});

describe("客户提交凭证与私有截图", () => {
  it("提交凭证进入 USER_SUBMITTED，外部截图链接被拒绝", async () => {
    const h = await harness();
    const legacy = await h.app.inject({
      method: "POST",
      url: "/v1/orders/LLX-QR-1/payments/payment-1/qr-proof",
      headers: { "x-tenant-slug": "shop-a" },
      payload: { accessToken: ORDER_ACCESS_TOKEN, qrReference: "LLX-QR-1", qrProofUrl: "https://evil.example/x.png" },
    });
    expect(legacy.statusCode).toBe(400);
    expect(paymentRow(h.fake)?.qrState).toBe("AWAITING_SUBMISSION");

    const res = await submitProof(h);
    expect(res.statusCode).toBe(200);
    expect(res.json().qrState).toBe("USER_SUBMITTED");
    expect(paymentRow(h.fake)).toMatchObject({ qrState: "USER_SUBMITTED", qrStateVersion: 1 });
    expect(paymentRow(h.fake)?.qrSubmittedAt).toBeTruthy();
  });

  it("截图私有上传全流程：创建-直传-校验 READY-提交-管理员签名查看", async () => {
    const h = await harness();
    const created = await h.app.inject({
      method: "POST",
      url: "/v1/orders/LLX-QR-1/payments/payment-1/qr-proof/asset",
      headers: { "x-tenant-slug": "shop-a" },
      payload: {
        accessToken: ORDER_ACCESS_TOKEN,
        filename: "proof.png",
        contentType: "image/png",
        sizeBytes: PNG_1X1.length,
      },
    });
    expect(created.statusCode).toBe(201);
    const { assetId, uploadUrl, visibility } = created.json();
    expect(visibility).toBe("PRIVATE");
    const uploadPath = new URL(uploadUrl, "http://localhost:4000").pathname + new URL(uploadUrl, "http://localhost:4000").search;
    const uploaded = await h.app.inject({
      method: "PUT",
      url: uploadPath,
      headers: { "content-type": "image/png", "content-length": String(PNG_1X1.length) },
      payload: PNG_1X1,
    });
    expect(uploaded.statusCode, uploaded.body).toBe(200);
    const completed = await h.app.inject({
      method: "POST",
      url: "/v1/orders/LLX-QR-1/payments/payment-1/qr-proof/complete",
      headers: { "x-tenant-slug": "shop-a" },
      payload: { accessToken: ORDER_ACCESS_TOKEN, assetId },
    });
    expect(completed.statusCode).toBe(200);
    expect(completed.json().asset).toMatchObject({ status: "READY", visibility: "PRIVATE" });
    const assetRow = h.fake.tables.storageAsset?.find((row) => row.id === assetId);
    expect(assetRow).toMatchObject({ kind: "QR_PROOF", visibility: "PRIVATE", status: "READY", publicUrl: null });
    expect(assetRow?.sha256).toMatch(/^[0-9a-f]{64}$/);

    const submitted = await h.app.inject({
      method: "POST",
      url: "/v1/orders/LLX-QR-1/payments/payment-1/qr-proof",
      headers: { "x-tenant-slug": "shop-a" },
      payload: { accessToken: ORDER_ACCESS_TOKEN, qrReference: "LLX-QR-1", qrProofAssetId: assetId },
    });
    expect(submitted.statusCode).toBe(200);
    expect(paymentRow(h.fake)).toMatchObject({ qrState: "USER_SUBMITTED", qrProofAssetId: assetId });

    // 公开资产接口不得读到私有截图。
    const publicRead = await h.app.inject({ method: "GET", url: `/v1/storage/public/${assetId}` });
    expect(publicRead.statusCode).toBe(404);
    // 管理员换取短时签名地址。
    const proof = await h.app.inject({
      method: "GET",
      url: "/v1/admin/qr-payments/payment-1/proof",
      headers: adminHeaders(),
    });
    expect(proof.statusCode).toBe(200);
    expect(proof.json()).toMatchObject({ kind: "PRIVATE_ASSET", expiresInSeconds: 900 });
    expect(proof.json().downloadUrl).toContain("/v1/storage/private/");
    // 无财务权限的运营不能查看截图。
    const forbidden = await h.app.inject({
      method: "GET",
      url: "/v1/admin/qr-payments/payment-1/proof",
      headers: adminHeaders(OPERATOR_TOKEN),
    });
    expect(forbidden.statusCode).toBe(403);
  });

  it("伪装截图（声明 PNG 实为 HTML）在完成校验被拒绝且不 READY", async () => {
    const h = await harness();
    const html = Buffer.from("<html><script>alert(1)</script></html>");
    const created = await h.app.inject({
      method: "POST",
      url: "/v1/orders/LLX-QR-1/payments/payment-1/qr-proof/asset",
      headers: { "x-tenant-slug": "shop-a" },
      payload: {
        accessToken: ORDER_ACCESS_TOKEN,
        filename: "proof.png",
        contentType: "image/png",
        sizeBytes: html.length,
      },
    });
    const { assetId, uploadUrl } = created.json();
    const uploadPath = new URL(uploadUrl, "http://localhost:4000").pathname + new URL(uploadUrl, "http://localhost:4000").search;
    const uploaded = await h.app.inject({
      method: "PUT",
      url: uploadPath,
      headers: { "content-type": "image/png", "content-length": String(html.length) },
      payload: html,
    });
    expect(uploaded.statusCode).toBe(400);
    const completed = await h.app.inject({
      method: "POST",
      url: "/v1/orders/LLX-QR-1/payments/payment-1/qr-proof/complete",
      headers: { "x-tenant-slug": "shop-a" },
      payload: { accessToken: ORDER_ACCESS_TOKEN, assetId },
    });
    expect(completed.statusCode).toBe(400);
    const assetRow = h.fake.tables.storageAsset?.find((row) => row.id === assetId);
    expect(assetRow?.status).not.toBe("READY");
    // 未 READY 的截图不能提交。
    const submitted = await h.app.inject({
      method: "POST",
      url: "/v1/orders/LLX-QR-1/payments/payment-1/qr-proof",
      headers: { "x-tenant-slug": "shop-a" },
      payload: { accessToken: ORDER_ACCESS_TOKEN, qrReference: "LLX-QR-1", qrProofAssetId: assetId },
    });
    expect(submitted.statusCode).toBe(400);
    expect(paymentRow(h.fake)?.qrState).toBe("AWAITING_SUBMISSION");
  });

  it("只传截图不填流水号/备注可直接提交待核验，不自动确认", async () => {
    const h = await harness();
    h.fake.seed("storageAsset", [
      {
        id: "asset-proof-1", tenantId: "tenant-1", kind: "QR_PROOF", visibility: "PRIVATE",
        status: "READY", orderId: "order-1", bucket: "local-storage",
        objectKey: "qr-proof/test.png", originalName: "proof.png",
        contentType: "image/png", sizeBytes: 68, sha256: "a".repeat(64), publicUrl: null,
      },
    ]);
    const submitted = await h.app.inject({
      method: "POST",
      url: "/v1/orders/LLX-QR-1/payments/payment-1/qr-proof",
      headers: { "x-tenant-slug": "shop-a" },
      payload: { accessToken: ORDER_ACCESS_TOKEN, qrProofAssetId: "asset-proof-1" },
    });
    expect(submitted.statusCode, submitted.body).toBe(200);
    expect(submitted.json()).toMatchObject({
      qrState: "USER_SUBMITTED", hasQrProofAsset: true, hasQrReference: false,
    });
    // 备注为空可辨识；截图不自动认定成功，订单/支付单仍待核验。
    expect(paymentRow(h.fake)).toMatchObject({
      qrState: "USER_SUBMITTED", qrProofAssetId: "asset-proof-1", qrReference: null, status: "PENDING",
    });
    expect(orderRow(h.fake)?.status).toBe("PENDING_PAYMENT");
    // 后台待核验列表可辨识截图有、备注空。
    const adminList = await h.app.inject({
      method: "GET",
      url: "/v1/admin/qr-payments",
      headers: adminHeaders(),
    });
    expect(adminList.statusCode).toBe(200);
    const item = (adminList.json().items as Array<Record<string, unknown>>)
      .find((row) => row.id === "payment-1");
    expect(item).toMatchObject({ qrReference: null, hasProof: true, hasReference: false });
  });

  it("没截图没备注也可提交待核验，空字符串备注按未填处理", async () => {
    const h = await harness();
    const submitted = await h.app.inject({
      method: "POST",
      url: "/v1/orders/LLX-QR-1/payments/payment-1/qr-proof",
      headers: { "x-tenant-slug": "shop-a" },
      payload: { accessToken: ORDER_ACCESS_TOKEN, qrReference: "   " },
    });
    expect(submitted.statusCode, submitted.body).toBe(200);
    expect(submitted.json()).toMatchObject({
      qrState: "USER_SUBMITTED", hasQrProofAsset: false, hasQrReference: false,
    });
    expect(paymentRow(h.fake)).toMatchObject({ qrState: "USER_SUBMITTED", qrReference: null, status: "PENDING" });
    expect(orderRow(h.fake)?.status).toBe("PENDING_PAYMENT");
  });

  it("流水号与他单重复提交转 REVIEW_REQUIRED，不自动确认", async () => {
    const h = await harness();
    expect((await submitProof(h, "SHARED-REF")).statusCode).toBe(200);
    const second = await submitProof(h, "SHARED-REF", "payment-2", "LLX-QR-2");
    expect(second.statusCode).toBe(200);
    expect(second.json().qrState).toBe("REVIEW_REQUIRED");
    expect(paymentRow(h.fake, "payment-2")?.qrState).toBe("REVIEW_REQUIRED");
    expect(orderRow(h.fake, "order-2")?.status).toBe("PENDING_PAYMENT");
  });
});

describe("监听设备注册/轮换/撤销", () => {
  it("注册返回一次性密钥且不落明文，列表不回显密钥", async () => {
    const h = await harness();
    const { device, secret } = await registerDevice(h);
    expect(secret.length).toBeGreaterThanOrEqual(32);
    const row = h.fake.tables.qrListenerDevice?.find((item) => item.id === device.id);
    expect(row?.encryptedSecret).not.toContain(secret);
    const list = await h.app.inject({
      method: "GET",
      url: "/v1/admin/qr-listener-devices",
      headers: adminHeaders(),
    });
    expect(list.statusCode).toBe(200);
    expect(JSON.stringify(list.json())).not.toContain(secret);
    expect(JSON.stringify(list.json())).not.toContain("encryptedSecret");
    // 无 finance.manage 的运营不能注册设备。
    const forbidden = await h.app.inject({
      method: "POST",
      url: "/v1/admin/qr-listener-devices",
      headers: adminHeaders(OPERATOR_TOKEN),
      payload: { name: "x", providerConfigId: "provider-qr-1" },
    });
    expect(forbidden.statusCode).toBe(403);
    // 不能绑定他店网关。
    const cross = await h.app.inject({
      method: "POST",
      url: "/v1/admin/qr-listener-devices",
      headers: adminHeaders(),
      payload: { name: "x", providerConfigId: "provider-qr-2" },
    });
    expect(cross.statusCode).toBe(400);
  });

  it("轮换后旧密钥立即失效，新密钥可用；撤销后全部拒绝", async () => {
    const h = await harness();
    await submitProof(h);
    const { device, secret } = await registerDevice(h);
    const poll = (dev: { id: string; keyId: string }, sec: string) =>
      h.app.inject({
        method: "GET",
        url: "/v1/listener/device/qr-payments",
        headers: deviceHeaders(dev, sec, { action: "poll" }),
      });
    expect((await poll(device, secret)).statusCode).toBe(200);

    const rotated = await h.app.inject({
      method: "POST",
      url: `/v1/admin/qr-listener-devices/${device.id}/rotate`,
      headers: adminHeaders(),
      payload: {},
    });
    expect(rotated.statusCode).toBe(200);
    const newDevice = rotated.json().device;
    const newSecret = rotated.json().secret as string;
    expect(newDevice.keyId).not.toBe(device.keyId);
    expect(newDevice.secretVersion).toBe(2);
    expect((await poll(device, secret)).statusCode).toBe(401);
    expect((await poll(newDevice, newSecret)).statusCode).toBe(200);

    const revoked = await h.app.inject({
      method: "POST",
      url: `/v1/admin/qr-listener-devices/${device.id}/revoke`,
      headers: adminHeaders(),
      payload: {},
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().device.status).toBe("REVOKED");
    expect((await poll(newDevice, newSecret)).statusCode).toBe(401);
    // 重复撤销幂等。
    const again = await h.app.inject({
      method: "POST",
      url: `/v1/admin/qr-listener-devices/${device.id}/revoke`,
      headers: adminHeaders(),
      payload: {},
    });
    expect(again.statusCode).toBe(200);
    // 已撤销不能轮换。
    const rotateRevoked = await h.app.inject({
      method: "POST",
      url: `/v1/admin/qr-listener-devices/${device.id}/rotate`,
      headers: adminHeaders(),
      payload: {},
    });
    expect(rotateRevoked.statusCode).toBe(409);
  });

  it("撤销认领设备释放 VERIFYING 回 USER_SUBMITTED", async () => {
    const h = await harness();
    await submitProof(h);
    const { device, secret } = await registerDevice(h);
    const claimPayload = { action: "claim", paymentId: "payment-1" };
    const claimed = await h.app.inject({
      method: "POST",
      url: "/v1/listener/device/qr-payments/payment-1/claim",
      headers: deviceHeaders(device, secret, claimPayload),
      payload: {},
    });
    expect(claimed.statusCode).toBe(200);
    expect(paymentRow(h.fake)?.qrState).toBe("VERIFYING");
    await h.app.inject({
      method: "POST",
      url: `/v1/admin/qr-listener-devices/${device.id}/revoke`,
      headers: adminHeaders(),
      payload: {},
    });
    expect(paymentRow(h.fake)).toMatchObject({ qrState: "USER_SUBMITTED", qrVerifyClaimedByDeviceId: null });
  });
});

describe("设备回调确认与四层幂等", () => {
  it("一致回调 USER_SUBMITTED->VERIFYING->CONFIRMED 入账一次", async () => {
    const h = await harness();
    await submitProof(h);
    const { device, secret } = await registerDevice(h);
    const res = await postCallback(h, device, secret, callbackPayload());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ outcome: "CONFIRMED", duplicate: false, qrState: "CONFIRMED" });
    expect(accounting(h.fake)).toEqual({
      orderStatus: "PAID",
      paymentStatus: "PAID",
      qrState: "CONFIRMED",
      outboxPaid: 1,
      orderEvents: 1,
    });
    const states = (h.fake.tables.paymentLog ?? [])
      .filter((row) => row.event === "qr.state_changed")
      .map((row) => row.detail?.to);
    expect(states).toEqual(["USER_SUBMITTED", "VERIFYING", "CONFIRMED"]);
    expect(h.fake.tables.qrCallbackEvent).toHaveLength(1);
    expect(h.fake.tables.qrCallbackNonce).toHaveLength(1);
  });

  it("同 eventId 新 nonce 重试返回 DUPLICATE，精确重放亦然，账务只一次", async () => {
    const h = await harness();
    await submitProof(h);
    const { device, secret } = await registerDevice(h);
    const payload = callbackPayload();
    const firstHeaders = deviceHeaders(device, secret, payload);
    const first = await h.app.inject({
      method: "POST", url: "/v1/listener/device/qr-callbacks", headers: firstHeaders, payload,
    });
    expect(first.json().outcome).toBe("CONFIRMED");
    // 精确重放（同 nonce/时间戳/签名）。
    const replay = await h.app.inject({
      method: "POST", url: "/v1/listener/device/qr-callbacks", headers: firstHeaders, payload,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ outcome: "CONFIRMED", duplicate: true });
    // 规范重试（新 nonce/时间戳/签名，同 eventId）。
    const retry = await postCallback(h, device, secret, payload);
    expect(retry.json()).toMatchObject({ outcome: "CONFIRMED", duplicate: true });
    expect(accounting(h.fake).outboxPaid).toBe(1);
    expect(h.fake.tables.qrCallbackEvent).toHaveLength(1);
  });

  it("同 eventId 不同内容拒绝；nonce 复用于其他事件拒绝", async () => {
    const h = await harness();
    await submitProof(h);
    const { device, secret } = await registerDevice(h);
    const payload = callbackPayload();
    const nonce = "nonce-fixed-abcdefgh123456";
    expect((await postCallback(h, device, secret, payload, { nonce })).statusCode).toBe(200);
    const mismatch = await postCallback(
      h, device, secret, callbackPayload({ amountMinor: 999 }),
    );
    expect(mismatch.statusCode).toBe(409);
    const nonceReuse = await postCallback(
      h, device, secret,
      callbackPayload({ eventId: "evt-qr-2", providerTradeId: "trade-qr-2" }),
      { nonce },
    );
    expect(nonceReuse.statusCode).toBe(409);
    expect(accounting(h.fake).outboxPaid).toBe(1);
  });

  it("无效签名/过期时间戳不建事件不消费 nonce，真实回调随后可达", async () => {
    const h = await harness();
    await submitProof(h);
    const { device, secret } = await registerDevice(h);
    const payload = callbackPayload();
    const forged = await postCallback(h, device, secret, payload, { signature: "0".repeat(64) });
    expect(forged.statusCode).toBe(401);
    const expired = await postCallback(h, device, secret, payload, {
      timestamp: String(Math.floor(Date.now() / 1000) - 3600),
    });
    expect(expired.statusCode).toBe(401);
    expect(h.fake.tables.qrCallbackEvent ?? []).toHaveLength(0);
    expect(h.fake.tables.qrCallbackNonce ?? []).toHaveLength(0);
    expect(accounting(h.fake).qrState).toBe("USER_SUBMITTED");
    // 审计留痕且不含签名。
    const audits = (h.fake.tables.auditLog ?? []).filter((row) => row.action === "qr_callback.rejected");
    expect(audits.length).toBe(2);
    expect(JSON.stringify(audits)).not.toContain("0".repeat(64));
    const real = await postCallback(h, device, secret, payload);
    expect(real.json().outcome).toBe("CONFIRMED");
  });

  it("金额/备注不一致转 REVIEW_REQUIRED，管理员确认后入账", async () => {
    const h = await harness();
    await submitProof(h);
    const { device, secret } = await registerDevice(h);
    const mismatch = await postCallback(
      h, device, secret, callbackPayload({ amountMinor: 900 }),
    );
    expect(mismatch.statusCode).toBe(200);
    expect(mismatch.json()).toMatchObject({ outcome: "REVIEW_REQUIRED", reason: "AMOUNT_MISMATCH" });
    expect(accounting(h.fake)).toMatchObject({ orderStatus: "PENDING_PAYMENT", qrState: "REVIEW_REQUIRED", outboxPaid: 0 });
    const approved = await h.app.inject({
      method: "POST",
      url: "/v1/admin/qr-payments/payment-1/review",
      headers: adminHeaders(),
      payload: { action: "APPROVE", note: "已核对到账金额" },
    });
    expect(approved.statusCode).toBe(200);
    expect(accounting(h.fake)).toMatchObject({ orderStatus: "PAID", qrState: "CONFIRMED", outboxPaid: 1 });
  });

  it("渠道流水号被他单占用转复核；已确认单不同流水只记复核事件", async () => {
    const h = await harness();
    await submitProof(h);
    await submitProof(h, "LLX-QR-2", "payment-2", "LLX-QR-2");
    const { device, secret } = await registerDevice(h);
    expect((await postCallback(h, device, secret, callbackPayload())).json().outcome).toBe("CONFIRMED");
    const reuse = await postCallback(
      h, device, secret,
      callbackPayload({
        eventId: "evt-qr-reuse", paymentId: "payment-2", orderNo: "LLX-QR-2",
        amountMinor: 2000, reference: "LLX-QR-2",
      }),
    );
    expect(reuse.json()).toMatchObject({ outcome: "REVIEW_REQUIRED", reason: "TRADE_USED_BY_OTHER_PAYMENT" });
    expect(orderRow(h.fake, "order-2")?.status).toBe("PENDING_PAYMENT");
    const secondTrade = await postCallback(
      h, device, secret,
      callbackPayload({ eventId: "evt-qr-second", providerTradeId: "trade-qr-other" }),
    );
    expect(secondTrade.json()).toMatchObject({ outcome: "REVIEW_REQUIRED", reason: "CONFIRMED_WITH_DIFFERENT_TRADE" });
    expect(accounting(h.fake)).toMatchObject({ qrState: "CONFIRMED", outboxPaid: 1 });
  });

  it("跨租户 paymentId 与不存在同等 404，不泄露不入账", async () => {
    const h = await harness();
    const { device, secret } = await registerDevice(h);
    const res = await postCallback(
      h, device, secret,
      callbackPayload({ paymentId: "payment-of-tenant-2", orderNo: undefined }),
    );
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ outcome: "REJECTED", reason: "PAYMENT_NOT_FOUND" });
    expect(accounting(h.fake).outboxPaid).toBe(0);
  });

  it("拒绝后设备报告到账转 REVIEW_REQUIRED，重开/确认闭环", async () => {
    const h = await harness();
    await submitProof(h);
    const rejected = await h.app.inject({
      method: "POST",
      url: "/v1/admin/qr-payments/payment-1/review",
      headers: adminHeaders(),
      payload: { action: "REJECT", note: "未查到到账" },
    });
    expect(rejected.statusCode).toBe(200);
    expect(paymentRow(h.fake)).toMatchObject({ qrState: "REJECTED", status: "FAILED" });
    const { device, secret } = await registerDevice(h);
    const late = await postCallback(h, device, secret, callbackPayload());
    expect(late.json()).toMatchObject({ outcome: "REVIEW_REQUIRED", reason: "CALLBACK_AFTER_REJECT" });
    expect(paymentRow(h.fake)?.qrState).toBe("REVIEW_REQUIRED");
    const approved = await h.app.inject({
      method: "POST",
      url: "/v1/admin/qr-payments/payment-1/review",
      headers: adminHeaders(),
      payload: { action: "APPROVE" },
    });
    expect(approved.statusCode).toBe(200);
    expect(accounting(h.fake)).toMatchObject({ orderStatus: "PAID", qrState: "CONFIRMED", outboxPaid: 1 });
  });

  it("管理员 MARK_REVIEW/REOPEN 与权限边界", async () => {
    const h = await harness();
    await submitProof(h);
    const forbidden = await h.app.inject({
      method: "POST",
      url: "/v1/admin/qr-payments/payment-1/review",
      headers: adminHeaders(OPERATOR_TOKEN),
      payload: { action: "APPROVE" },
    });
    expect(forbidden.statusCode).toBe(403);
    const marked = await h.app.inject({
      method: "POST",
      url: "/v1/admin/qr-payments/payment-1/review",
      headers: adminHeaders(),
      payload: { action: "MARK_REVIEW", note: "金额存疑" },
    });
    expect(marked.statusCode).toBe(200);
    expect(paymentRow(h.fake)?.qrState).toBe("REVIEW_REQUIRED");
    const rejected = await h.app.inject({
      method: "POST",
      url: "/v1/admin/qr-payments/payment-1/review",
      headers: adminHeaders(),
      payload: { action: "REJECT" },
    });
    expect(rejected.statusCode).toBe(200);
    const reopened = await h.app.inject({
      method: "POST",
      url: "/v1/admin/qr-payments/payment-1/review",
      headers: adminHeaders(),
      payload: { action: "REOPEN" },
    });
    expect(reopened.statusCode).toBe(200);
    expect(paymentRow(h.fake)?.qrState).toBe("REVIEW_REQUIRED");
    // 客户在复核状态可补交凭证回到 USER_SUBMITTED。
    const resubmitted = await submitProof(h, "LLX-QR-1-NEW");
    expect(resubmitted.statusCode).toBe(200);
    expect(paymentRow(h.fake)).toMatchObject({ qrState: "USER_SUBMITTED", status: "PENDING" });
  });

  it("并发同事件回调与并发管理员确认只入账一次", async () => {
    const h = await harness();
    await submitProof(h);
    const { device, secret } = await registerDevice(h);
    const payload = callbackPayload();
    const results = await Promise.all([
      postCallback(h, device, secret, payload),
      postCallback(h, device, secret, payload),
      postCallback(h, device, secret, payload),
      h.app.inject({
        method: "POST",
        url: "/v1/admin/qr-payments/payment-1/review",
        headers: adminHeaders(),
        payload: { action: "APPROVE" },
      }),
    ]);
    const confirmedCount = results.filter(
      (res) => res.statusCode === 200 && (res.json().outcome === "CONFIRMED" || res.json().approved === true),
    ).length;
    expect(confirmedCount).toBeGreaterThanOrEqual(1);
    expect(accounting(h.fake)).toMatchObject({ orderStatus: "PAID", qrState: "CONFIRMED", outboxPaid: 1 });
    expect((h.fake.tables.orderEvent ?? []).filter((row) => row.toStatus === "PAID")).toHaveLength(1);
    expect((h.fake.tables.outboxEvent ?? []).filter((row) => row.dedupeKey === "order-paid:order-1")).toHaveLength(1);
  });

  it("并发不同事件同流水确认只入账一次", async () => {
    const h = await harness();
    await submitProof(h);
    const { device, secret } = await registerDevice(h);
    const results = await Promise.all([
      postCallback(h, device, secret, callbackPayload({ eventId: "evt-a" })),
      postCallback(h, device, secret, callbackPayload({ eventId: "evt-b" })),
      postCallback(h, device, secret, callbackPayload({ eventId: "evt-c" })),
    ]);
    const outcomes = results.map((res) => res.json().outcome).sort();
    expect(outcomes).toEqual(["CONFIRMED", "DUPLICATE", "DUPLICATE"]);
    expect(accounting(h.fake).outboxPaid).toBe(1);
  });

  it("旧共享令牌轮询只读可用且不能确认", async () => {
    const h = await harness();
    const submitted = await submitProof(h);
    expect(submitted.statusCode, submitted.body).toBe(200);
    const poll = await h.app.inject({
      method: "GET",
      url: "/v1/listener/qr-payments",
      headers: { "x-tenant-slug": "shop-a", "x-listener-token": baseConfig.listenerToken! },
    });
    expect(poll.statusCode).toBe(200);
    expect(poll.json().items[0], poll.body).toMatchObject({ paymentId: "payment-1", qrState: "USER_SUBMITTED" });
    const bad = await h.app.inject({
      method: "GET",
      url: "/v1/listener/qr-payments",
      headers: { "x-tenant-slug": "shop-a", "x-listener-token": "wrong-token" },
    });
    expect(bad.statusCode).toBe(401);
  });
});

describe("迁移静态守卫", () => {
  it("新前向迁移包含四层唯一约束、CHECK 与 RLS，历史迁移未改", () => {
    const migration = readFileSync(
      join(process.cwd(), "prisma/migrations/20261226060000_qr_payment_state_machine/migration.sql"),
      "utf8",
    );
    for (const marker of [
      '"QrCallbackEvent_tenantId_deviceId_eventId_key"',
      '"QrCallbackNonce_tenantId_deviceId_nonce_key"',
      '"QrCallbackEvent_confirmed_trade_key"',
      '"OutboxEvent_tenantId_dedupeKey_key"',
      '"Payment_qr_state_status_check"',
      "ENABLE ROW LEVEL SECURITY",
      "FORCE ROW LEVEL SECURITY",
      "'USER_SUBMITTED'",
      "'VERIFYING'",
      "'REVIEW_REQUIRED'",
    ]) {
      expect(migration).toContain(marker);
    }
    const manifest = readFileSync(
      join(process.cwd(), "../../scripts/migration-sha256-manifest.txt"),
      "utf8",
    );
    expect(manifest).toContain("20261226060000_qr_payment_state_machine/migration.sql");
  });
});
