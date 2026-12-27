import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken, permissionsForTenantRole } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import { QR_ADMIN_CATEGORIES, qrAdminAllowedActions } from "../src/qr-payment-service.js";
import { createFakePrisma, type FakePrisma } from "./helpers/fake-prisma.js";
import { testSecretFields } from "./helpers/test-config.js";

/**
 * 支付后台管理列表测试：八个分类、授权查看截图/流水/回调、
 * 确认/拒绝/人工复核/重新开放、只读财务不能写。
 * 内存假 Prisma 并发为串行化近似；真实 PostgreSQL 锁/唯一约束/
 * CAS 并发证据见 docs/支付后台管理报告.md 的隔离 PG 演练。
 */

const OWNER_TOKEN = "owner-admin-token-0123456789abcdef";
const FINANCE_TOKEN = "finance-admin-token-0123456789abc";
const READONLY_TOKEN = "readonly-admin-token-0123456789ab";
const OPERATOR_TOKEN = "operator-admin-token-0123456789ab";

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
};

const openApps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  while (openApps.length) await openApps.pop()?.close();
});

const STATES = [
  "AWAITING_SUBMISSION",
  "USER_SUBMITTED",
  "VERIFYING",
  "REVIEW_REQUIRED",
  "CONFIRMED",
  "REJECTED",
  "EXPIRED",
] as const;

async function harness() {
  const fake: FakePrisma = createFakePrisma();
  const future = new Date(Date.now() + 30 * 60 * 1000);
  const users = [
    ["user-owner", OWNER_TOKEN, "OWNER"],
    ["user-finance", FINANCE_TOKEN, "FINANCE"],
    ["user-readonly", READONLY_TOKEN, "FINANCE_READONLY"],
    ["user-operator", OPERATOR_TOKEN, "OPERATOR"],
  ] as const;
  fake.seed("user", users.map(([id]) => ({
    id, email: `${id}@example.com`, passwordHash: null, displayName: id,
    status: "ACTIVE", emailVerifiedAt: new Date(), mfaEnabled: false, lastLoginAt: null,
  })));
  fake.seed("session", users.map(([id, token]) => ({
    id: `session-${id}`, userId: id, tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 86_400_000), revokedAt: null,
    lastSeenAt: new Date(), ipHash: null, userAgent: "vitest",
  })));
  fake.seed("tenant", [
    { id: "tenant-1", slug: "shop-a", name: "店铺A", mode: "INDEPENDENT", status: "ACTIVE", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-1/", depth: 0 },
    { id: "tenant-2", slug: "shop-b", name: "店铺B", mode: "INDEPENDENT", status: "ACTIVE", defaultCurrency: "CNY", timezone: "Asia/Shanghai", parentTenantId: null, hierarchyPath: "/tenant-2/", depth: 0 },
  ]);
  fake.seed("tenantMember", users.map(([id, , role]) => ({
    id: `member-${id}`, tenantId: "tenant-1", userId: id,
    email: `${id}@example.com`, role, status: "ACTIVE", acceptedAt: new Date(),
  })));
  fake.seed("paymentProviderConfig", [
    { id: "provider-qr-1", tenantId: "tenant-1", code: "qr-alipay", name: "支付宝扫码", type: "QR_CODE", enabled: true, merchantId: null, encryptedSecret: null, config: {} },
    { id: "provider-qr-2", tenantId: "tenant-2", code: "qr-alipay", name: "乙店扫码", type: "QR_CODE", enabled: true, merchantId: null, encryptedSecret: null, config: {} },
  ]);
  fake.seed("storageAsset", [{
    id: "asset-proof-1", tenantId: "tenant-1", kind: "QR_PROOF", visibility: "PRIVATE",
    status: "READY", bucket: null, objectKey: "qr-proof/asset-proof-1.png",
    originalName: "proof.png", contentType: "image/png", sizeBytes: 123,
    sha256: "a".repeat(64), publicUrl: null, createdById: null, orderId: "order-USER_SUBMITTED",
  }]);
  fake.seed("order", STATES.map((state) => ({
    id: `order-${state}`, tenantId: "tenant-1", orderNo: `LLX-${state}`,
    email: "buyer@example.com",
    status: state === "CONFIRMED" ? "PAID" : "PENDING_PAYMENT",
    totalMinor: 1000, currency: "CNY", userId: null, tenantCustomerId: null,
    accessTokenHash: hashToken("order-access-token-0123456789"),
    idempotencyKey: `order-key-${state}`, requestHash: `hash-${state}`,
    expiresAt: future, pointsEarned: 0,
  })));
  fake.seed("payment", STATES.map((state) => ({
    id: `payment-${state}`, tenantId: "tenant-1", orderId: `order-${state}`,
    providerConfigId: "provider-qr-1", provider: "qr-alipay",
    amountMinor: 1000, refundedMinor: 0, currency: "CNY",
    status: state === "CONFIRMED" ? "PAID" : state === "REJECTED" || state === "EXPIRED" ? "FAILED" : "PENDING",
    qrState: state, qrStateVersion: 1,
    qrReference: state === "AWAITING_SUBMISSION" ? null : `ref-${state}`,
    providerTradeId: state === "CONFIRMED" ? "trade-confirmed-1" : null,
    qrProofAssetId: state === "USER_SUBMITTED" ? "asset-proof-1" : null,
    idempotencyKey: `pay-key-${state}`, expiresAt: future,
  })));
  // 乙店支付单：跨租户不可见。
  fake.seed("order", [{
    id: "order-other", tenantId: "tenant-2", orderNo: "LLX-OTHER", email: "other@example.com",
    status: "PENDING_PAYMENT", totalMinor: 500, currency: "CNY", userId: null,
    tenantCustomerId: null, accessTokenHash: hashToken("order-access-token-0123456789"),
    idempotencyKey: "order-key-other", requestHash: "hash-other", expiresAt: future, pointsEarned: 0,
  }]);
  fake.seed("payment", [{
    id: "payment-other", tenantId: "tenant-2", orderId: "order-other",
    providerConfigId: "provider-qr-2", provider: "qr-alipay", amountMinor: 500,
    refundedMinor: 0, currency: "CNY", status: "PENDING",
    qrState: "USER_SUBMITTED", qrStateVersion: 1, qrReference: "ref-other",
    idempotencyKey: "pay-key-other", expiresAt: future,
  }]);
  fake.seed("qrListenerDevice", [{
    id: "device-1", tenantId: "tenant-1", providerConfigId: "provider-qr-1",
    name: "监听电脑", status: "ACTIVE", keyId: "qrk_v1_test",
    encryptedSecret: "encrypted", secretVersion: 1,
  }]);
  fake.seed("qrCallbackEvent", [
    {
      id: "cb-confirmed", tenantId: "tenant-1", deviceId: "device-1",
      providerConfigId: "provider-qr-1", paymentId: "payment-CONFIRMED",
      eventId: "evt-confirmed", nonceHash: "n1", providerTradeId: "trade-confirmed-1",
      amountMinor: 1000, currency: "CNY", outcome: "CONFIRMED", reason: null,
      payloadHash: "p1", receivedAt: new Date(), processedAt: new Date(),
    },
    {
      id: "cb-duplicate", tenantId: "tenant-1", deviceId: "device-1",
      providerConfigId: "provider-qr-1", paymentId: "payment-CONFIRMED",
      eventId: "evt-duplicate", nonceHash: "n2", providerTradeId: "trade-confirmed-1",
      amountMinor: 1000, currency: "CNY", outcome: "DUPLICATE", reason: "同一渠道流水已确认",
      payloadHash: "p2", receivedAt: new Date(Date.now() + 60_000), processedAt: new Date(),
    },
  ]);
  fake.seed("paymentLog", [{
    id: "log-1", tenantId: "tenant-1", paymentId: "payment-CONFIRMED",
    level: "info", event: "qr.state_changed", message: "扫码支付状态 VERIFYING -> CONFIRMED",
    detail: { from: "VERIFYING", to: "CONFIRMED" },
  }]);
  const app = await buildApp({
    config: baseConfig,
    prisma: fake.prisma,
    checkDatabase: async () => undefined,
    checkRedisConnection: async () => undefined,
  });
  openApps.push(app);
  return { app, fake };
}

function headers(token = OWNER_TOKEN) {
  return { authorization: `Bearer ${token}`, "x-tenant-slug": "shop-a" };
}

describe("支付后台管理分类与动作判定", () => {
  it("八个分类齐全，只读财务动作恒为空", () => {
    expect(QR_ADMIN_CATEGORIES).toEqual([
      "AWAITING_SUBMISSION", "USER_SUBMITTED", "VERIFYING", "REVIEW_REQUIRED",
      "CONFIRMED", "REJECTED", "EXPIRED", "DUPLICATE_CALLBACK",
    ]);
    for (const state of STATES) {
      expect(qrAdminAllowedActions(state, false)).toEqual([]);
    }
    expect(qrAdminAllowedActions("USER_SUBMITTED", true)).toEqual(["APPROVE", "REJECT", "MARK_REVIEW"]);
    expect(qrAdminAllowedActions("REVIEW_REQUIRED", true)).toEqual(["APPROVE", "REJECT"]);
    expect(qrAdminAllowedActions("REJECTED", true)).toEqual(["REOPEN"]);
    expect(qrAdminAllowedActions("EXPIRED", true)).toEqual(["REOPEN"]);
    expect(qrAdminAllowedActions("CONFIRMED", true)).toEqual([]);
    expect(qrAdminAllowedActions("AWAITING_SUBMISSION", true)).toEqual([]);
  });

  it("FINANCE_READONLY 只有 finance.read，没有 finance.manage", () => {
    expect(permissionsForTenantRole("FINANCE_READONLY")).toContain("finance.read");
    expect(permissionsForTenantRole("FINANCE_READONLY")).not.toContain("finance.manage");
    expect(permissionsForTenantRole("FINANCE")).toContain("finance.manage");
  });

  it("前向迁移只新增只读财务枚举值", () => {
    const sql = readFileSync(
      new URL("../prisma/migrations/20261226070000_finance_readonly_role/migration.sql", import.meta.url),
      "utf8",
    );
    expect(sql).toContain("ADD VALUE IF NOT EXISTS 'FINANCE_READONLY'");
    expect(sql).not.toMatch(/DROP|DELETE|UPDATE\s+"/i);
  });
});

describe("支付后台管理列表", () => {
  it("八分类计数、逐类过滤、重复回调与搜索/分页", async () => {
    const h = await harness();
    const all = await h.app.inject({ method: "GET", url: "/v1/admin/qr-payments", headers: headers() });
    expect(all.statusCode).toBe(200);
    const body = all.json();
    expect(body.total).toBe(7);
    expect(body.categories.map((c: { label: string }) => c.label)).toEqual([
      "待付款", "已提交", "核验中", "待人工复核", "已确认", "已拒绝", "已过期", "重复回调",
    ]);
    for (const state of STATES) expect(body.counts[state]).toBe(1);
    expect(body.counts.DUPLICATE_CALLBACK).toBe(1);
    // 跨租户支付单不出现。
    expect(body.items.map((i: { id: string }) => i.id)).not.toContain("payment-other");

    for (const state of STATES) {
      const res = await h.app.inject({
        method: "GET", url: `/v1/admin/qr-payments?category=${state}`, headers: headers(),
      });
      expect(res.json().items.map((i: { id: string }) => i.id)).toEqual([`payment-${state}`]);
    }
    const duplicate = await h.app.inject({
      method: "GET", url: "/v1/admin/qr-payments?category=DUPLICATE_CALLBACK", headers: headers(),
    });
    expect(duplicate.json().items).toHaveLength(1);
    expect(duplicate.json().items[0]).toMatchObject({
      id: "payment-CONFIRMED", duplicateCallbackCount: 1, providerTradeId: "trade-confirmed-1",
    });
    expect(duplicate.json().items[0].latestCallback.outcome).toBe("DUPLICATE");

    const search = await h.app.inject({
      method: "GET", url: "/v1/admin/qr-payments?q=trade-confirmed", headers: headers(),
    });
    expect(search.json().items.map((i: { id: string }) => i.id)).toEqual(["payment-CONFIRMED"]);
    const page = await h.app.inject({
      method: "GET", url: "/v1/admin/qr-payments?limit=2&offset=2", headers: headers(),
    });
    expect(page.json()).toMatchObject({ total: 7, limit: 2, offset: 2 });
    expect(page.json().items).toHaveLength(2);
    // 旧 state 参数兼容。
    const legacy = await h.app.inject({
      method: "GET", url: "/v1/admin/qr-payments?state=VERIFYING", headers: headers(),
    });
    expect(legacy.json().items.map((i: { id: string }) => i.id)).toEqual(["payment-VERIFYING"]);
  });

  it("只读财务可看列表/详情/截图/回调，allowedActions 为空；运营无权查看", async () => {
    const h = await harness();
    const list = await h.app.inject({ method: "GET", url: "/v1/admin/qr-payments", headers: headers(READONLY_TOKEN) });
    expect(list.statusCode).toBe(200);
    expect(list.json().canManageFinance).toBe(false);
    for (const item of list.json().items) expect(item.allowedActions).toEqual([]);

    const detail = await h.app.inject({
      method: "GET", url: "/v1/admin/qr-payments/payment-CONFIRMED", headers: headers(READONLY_TOKEN),
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().payment).toMatchObject({
      providerTradeId: "trade-confirmed-1", duplicateCallbackCount: 1, allowedActions: [],
    });
    expect(detail.json().callbacks.map((c: { outcome: string }) => c.outcome).sort())
      .toEqual(["CONFIRMED", "DUPLICATE"]);
    expect(detail.json().logs).toHaveLength(1);
    expect(JSON.stringify(detail.json())).not.toContain("qrProofUrl");

    const proof = await h.app.inject({
      method: "GET", url: "/v1/admin/qr-payments/payment-USER_SUBMITTED/proof",
      headers: headers(READONLY_TOKEN),
    });
    expect(proof.statusCode).toBe(200);
    expect(proof.json()).toMatchObject({ kind: "PRIVATE_ASSET", expiresInSeconds: 900 });
    // 截图查看留痕且不记录签名地址。
    const audits = (h.fake.tables.auditLog ?? []).filter((row) => row.action === "qr_payment.proof_viewed");
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits[0])).not.toContain("token=");

    const callbacks = await h.app.inject({
      method: "GET", url: "/v1/admin/qr-callback-events?outcome=DUPLICATE",
      headers: headers(READONLY_TOKEN),
    });
    expect(callbacks.json()).toMatchObject({ total: 1 });
    expect(callbacks.json().items[0].eventId).toBe("evt-duplicate");

    for (const url of [
      "/v1/admin/qr-payments",
      "/v1/admin/qr-payments/payment-CONFIRMED",
      "/v1/admin/qr-payments/payment-USER_SUBMITTED/proof",
      "/v1/admin/qr-callback-events",
    ]) {
      const forbidden = await h.app.inject({ method: "GET", url, headers: headers(OPERATOR_TOKEN) });
      expect(forbidden.statusCode, url).toBe(403);
    }
    // 跨租户详情 404，不泄露存在性。
    const cross = await h.app.inject({
      method: "GET", url: "/v1/admin/qr-payments/payment-other", headers: headers(),
    });
    expect(cross.statusCode).toBe(404);
  });

  it("历史外部截图链接非图片时拒绝返回，避免后台跳到无关外站", async () => {
    const h = await harness();
    const row = h.fake.tables.payment?.find((item) => item.id === "payment-VERIFYING");
    if (!row) throw new Error("missing payment fixture");
    row.qrProofUrl = "https://tailscale.com/download/windows";
    const blocked = await h.app.inject({
      method: "GET", url: "/v1/admin/qr-payments/payment-VERIFYING/proof", headers: headers(),
    });
    expect(blocked.statusCode).toBe(409);
    expect(JSON.stringify(blocked.json())).not.toContain("tailscale.com");
    row.qrProofUrl = "https://example.com/proofs/pay-1.jpg";
    const allowed = await h.app.inject({
      method: "GET", url: "/v1/admin/qr-payments/payment-VERIFYING/proof", headers: headers(),
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({
      kind: "LEGACY_EXTERNAL_URL",
      legacyProofUrl: "https://example.com/proofs/pay-1.jpg",
    });
  });

  it("只读财务全部写操作 403 且状态不变", async () => {
    const h = await harness();
    for (const [paymentId, action] of [
      ["payment-USER_SUBMITTED", "APPROVE"],
      ["payment-USER_SUBMITTED", "REJECT"],
      ["payment-VERIFYING", "MARK_REVIEW"],
      ["payment-REJECTED", "REOPEN"],
      ["payment-EXPIRED", "REOPEN"],
    ] as const) {
      const res = await h.app.inject({
        method: "POST", url: `/v1/admin/qr-payments/${paymentId}/review`,
        headers: headers(READONLY_TOKEN), payload: { action },
      });
      expect(res.statusCode, `${paymentId} ${action}`).toBe(403);
    }
    const refund = await h.app.inject({
      method: "POST", url: "/v1/admin/payments/payment-CONFIRMED/refund",
      headers: { ...headers(READONLY_TOKEN), "idempotency-key": "readonly-refund-1" },
      payload: { reason: "只读财务不应能退款" },
    });
    expect(refund.statusCode).toBe(403);
    const device = await h.app.inject({
      method: "POST", url: "/v1/admin/qr-listener-devices",
      headers: headers(READONLY_TOKEN),
      payload: { name: "只读设备", providerConfigId: "provider-qr-1" },
    });
    expect(device.statusCode).toBe(403);
    const submitted = h.fake.tables.payment?.find((row) => row.id === "payment-USER_SUBMITTED");
    expect(submitted?.qrState).toBe("USER_SUBMITTED");
    expect(h.fake.tables.outboxEvent ?? []).toHaveLength(0);
  });

  it("财务可确认/拒绝/转人工复核/重新开放，终态不可改写", async () => {
    const h = await harness();
    const review = (paymentId: string, action: string) => h.app.inject({
      method: "POST", url: `/v1/admin/qr-payments/${paymentId}/review`,
      headers: headers(FINANCE_TOKEN), payload: { action },
    });
    expect((await review("payment-VERIFYING", "MARK_REVIEW")).statusCode).toBe(200);
    expect((await review("payment-VERIFYING", "APPROVE")).statusCode).toBe(200);
    expect(h.fake.tables.order?.find((row) => row.id === "order-VERIFYING")?.status).toBe("PAID");
    expect((await review("payment-USER_SUBMITTED", "REJECT")).statusCode).toBe(200);
    expect((await review("payment-USER_SUBMITTED", "REOPEN")).statusCode).toBe(200);
    expect(
      h.fake.tables.payment?.find((row) => row.id === "payment-USER_SUBMITTED")?.qrState,
    ).toBe("REVIEW_REQUIRED");
    expect((await review("payment-EXPIRED", "REOPEN")).statusCode).toBe(200);
    // 已确认终态：任何动作冲突，不改写。
    for (const action of ["APPROVE", "REJECT", "MARK_REVIEW", "REOPEN"]) {
      expect((await review("payment-CONFIRMED", action)).statusCode).toBe(409);
    }
    // 待付款不能直接确认（无凭证）。
    expect((await review("payment-AWAITING_SUBMISSION", "APPROVE")).statusCode).toBe(409);
  });

  it("并发重复确认只入账一次（假库串行化近似，真库见隔离 PG 演练）", async () => {
    const h = await harness();
    const approve = () => h.app.inject({
      method: "POST", url: "/v1/admin/qr-payments/payment-REVIEW_REQUIRED/review",
      headers: headers(FINANCE_TOKEN), payload: { action: "APPROVE" },
    });
    const results = await Promise.all([approve(), approve(), approve(), approve(), approve()]);
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(results.filter((r) => r.statusCode === 409)).toHaveLength(4);
    const paidOutbox = (h.fake.tables.outboxEvent ?? []).filter(
      (row) => row.dedupeKey === "order-paid:order-REVIEW_REQUIRED",
    );
    expect(paidOutbox).toHaveLength(1);
    expect(h.fake.tables.order?.find((row) => row.id === "order-REVIEW_REQUIRED")?.status).toBe("PAID");
  });
});
