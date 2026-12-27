import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth.js";
import type { ApiConfig } from "../src/config.js";
import { createPrismaClient } from "../src/db.js";
import {
  simulatedAdapterFor,
  type PaymentWebhookPayload,
  type SimulatedChannel,
} from "../src/payment-adapters.js";
import { encryptSecret } from "../src/secret.js";
import { testKeyring, testSecretFields } from "./helpers/test-config.js";

/**
 * 第三阶段支付/退款验收（真实 API + 真实 PostgreSQL，隔离环境专用）。
 *
 * 验证假库无法证明的证据：Payment 行锁串行化退款预留、唯一约束防
 * 重复退款、CAS 抢占提交、RLS/租户隔离、回调幂等入账，以及网关
 * 异常（拒绝/超时/未知）时账务隔离。支付宝/微信/易支付均为内部
 * 模拟签名（simulated=true），真实联调 BLOCKED，本测试不构成真实
 * 支付证据。
 *
 * 运行前提（缺一即整组跳过，常规 `npm test` 不受影响）：
 *   PHASE3_OWNER_URL / PHASE3_APP_URL / PHASE3_PLATFORM_URL
 *   （兼容回退 PHASE2_* 同名变量）指向同一隔离库，严禁指向生产。
 * 初始化顺序：scripts/db-init.sql 预建角色 → prisma migrate deploy
 * → 重跑 db-init 收敛权限。种子带随机后缀，可重复运行。
 */

const OWNER_URL = process.env.PHASE3_OWNER_URL ?? process.env.PHASE2_OWNER_URL;
const APP_URL = process.env.PHASE3_APP_URL ?? process.env.PHASE2_APP_URL;
const PLATFORM_URL = process.env.PHASE3_PLATFORM_URL ?? process.env.PHASE2_PLATFORM_URL;
const enabled = Boolean(OWNER_URL && APP_URL && PLATFORM_URL);
const describePg = enabled ? describe : describe.skip;

const RUN = randomBytes(4).toString("hex");
const SLUG_A = `p3a-${RUN}`;
const SLUG_B = `p3b-${RUN}`;
const SIM_SECRET = "phase3-simulated-secret-0123456789abcdef";
const ORDER_ACCESS_TOKEN = `p3-order-access-${RUN}-0123456789`;

const TOKENS = {
  owner: `p3-token-owner-${RUN}-000000000001`,
  ownerB: `p3-token-owner-b-${RUN}-0000000001`,
  readonly: `p3-token-readonly-${RUN}-000000001`,
};

interface HttpResult {
  status: number;
  body: Record<string, unknown> & {
    items?: Array<Record<string, unknown>>;
    error?: { code?: string; message?: string };
  };
}

describePg("第三阶段支付退款（真实 API + 隔离 PostgreSQL）", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let baseUrl = "";
  let owner: PrismaClient;
  let storageDir = "";
  const ids: Record<string, string> = {};
  const providerIds: Record<string, string> = {};
  let productId = "";
  let orderSeq = 0;

  async function req(
    method: string,
    path: string,
    options: {
      token?: string;
      slug?: string;
      body?: unknown;
      headers?: Record<string, string>;
    } = {},
  ): Promise<HttpResult> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options.slug ? { "x-tenant-slug": options.slug } : {}),
        ...options.headers,
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const text = await res.text();
    let body: HttpResult["body"] = {};
    try {
      body = JSON.parse(text) as HttpResult["body"];
    } catch {
      body = { raw: text } as HttpResult["body"];
    }
    return { status: res.status, body };
  }

  function expectStatus(res: HttpResult, status: number, label: string) {
    expect(res.status, `${label} -> ${res.status} ${JSON.stringify(res.body).slice(0, 400)}`).toBe(status);
  }

  async function seedOrder(amountMinor: number, status: "PENDING_PAYMENT" | "PAID") {
    const label = `${++orderSeq}`;
    const orderNo = `P3-${RUN}-${label}`.toUpperCase();
    const order = await owner.order.create({
      data: {
        tenantId: ids.tenantA,
        orderNo,
        email: `buyer-${RUN}-${label}@example.com`,
        status,
        subtotalMinor: amountMinor,
        totalMinor: amountMinor,
        currency: "CNY",
        accessTokenHash: hashToken(ORDER_ACCESS_TOKEN),
        idempotencyKey: `p3-order-${RUN}-${label}`,
        requestHash: `p3-hash-${RUN}-${label}`,
        expiresAt: new Date(Date.now() + 30 * 60_000),
        paidAt: status === "PAID" ? new Date() : null,
      },
    });
    await owner.orderItem.create({
      data: {
        tenantId: ids.tenantA,
        orderId: order.id,
        productId,
        productSku: `P3-SKU-${RUN}`,
        productName: "验收商品",
        productKind: "PHYSICAL",
        fulfillmentMode: "MANUAL",
        quantity: 1,
        unitPriceMinor: amountMinor,
        lineTotalMinor: amountMinor,
      },
    });
    return { order, orderNo };
  }

  /** 种子一笔已支付支付单（退款并发/异常隔离夹具）。 */
  async function seedPaidPayment(providerCode: string, amountMinor = 1000) {
    const { order, orderNo } = await seedOrder(amountMinor, "PAID");
    const payment = await owner.payment.create({
      data: {
        tenantId: ids.tenantA,
        orderId: order.id,
        providerConfigId: providerIds[providerCode],
        provider: providerCode,
        amountMinor,
        currency: "CNY",
        status: "PAID",
        providerTradeId: `sim_seed_${RUN}_${orderSeq}`,
        paidAt: new Date(),
        idempotencyKey: `p3-pay-${RUN}-${orderSeq}`,
      },
    });
    return { order, orderNo, payment };
  }

  function refundRequest(paymentId: string, amountMinor: number, key: string, token = TOKENS.owner, slug = SLUG_A) {
    return req("POST", `/v1/admin/payments/${paymentId}/refund`, {
      token,
      slug,
      body: { amountMinor, reason: "第三阶段验收退款" },
      headers: { "idempotency-key": key },
    });
  }

  async function syncRefund(refundId: string, token = TOKENS.owner, slug = SLUG_A) {
    return req("POST", `/v1/admin/refunds/${refundId}/sync`, { token, slug, body: {} });
  }

  beforeAll(async () => {
    owner = new PrismaClient({ datasources: { db: { url: OWNER_URL } } });
    storageDir = mkdtempSync(join(tmpdir(), "llx-p3-storage-"));

    for (const [key, email] of [
      ["owner", `owner-${RUN}@example.com`],
      ["ownerB", `owner-b-${RUN}@example.com`],
      ["readonly", `readonly-${RUN}@example.com`],
    ] as const) {
      const user = await owner.user.create({
        data: { email, displayName: key, status: "ACTIVE", emailVerifiedAt: new Date() },
      });
      ids[`user_${key}`] = user.id;
      await owner.session.create({
        data: {
          userId: user.id,
          tokenHash: hashToken(TOKENS[key]),
          expiresAt: new Date(Date.now() + 86_400_000),
          userAgent: "phase3-acceptance",
        },
      });
    }
    const tenantA = await owner.tenant.create({
      data: { slug: SLUG_A, name: "验收总店", mode: "INDEPENDENT", status: "ACTIVE", hierarchyPath: "/", depth: 0 },
    });
    await owner.tenant.update({ where: { id: tenantA.id }, data: { hierarchyPath: `/${tenantA.id}/` } });
    const tenantB = await owner.tenant.create({
      data: { slug: SLUG_B, name: "验收他店", mode: "INDEPENDENT", status: "ACTIVE", hierarchyPath: "/", depth: 0 },
    });
    await owner.tenant.update({ where: { id: tenantB.id }, data: { hierarchyPath: `/${tenantB.id}/` } });
    ids.tenantA = tenantA.id;
    ids.tenantB = tenantB.id;
    await owner.tenantMember.createMany({
      data: [
        { tenantId: tenantA.id, userId: ids.user_owner, email: `owner-${RUN}@example.com`, role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
        { tenantId: tenantA.id, userId: ids.user_readonly, email: `readonly-${RUN}@example.com`, role: "FINANCE_READONLY", status: "ACTIVE", acceptedAt: new Date() },
        { tenantId: tenantB.id, userId: ids.user_ownerB, email: `owner-b-${RUN}@example.com`, role: "OWNER", status: "ACTIVE", acceptedAt: new Date() },
      ],
    });
    const product = await owner.product.create({
      data: {
        tenantId: tenantA.id, sku: `P3-SKU-${RUN}`, slug: `p3-product-${RUN}`, name: "验收商品",
        kind: "PHYSICAL", fulfillmentMode: "MANUAL", status: "ACTIVE", priceMinor: 1000, stock: 1000,
      },
    });
    productId = product.id;

    const encryptedSecret = encryptSecret(SIM_SECRET, testKeyring(), "payment-provider-secret");
    const providerDefs: Array<[string, string, Record<string, unknown>]> = [
      ["alipay-sim", "ALIPAY", { integrationMode: "SIMULATED" }],
      ["wechat-sim", "WECHAT_PAY", { integrationMode: "SIMULATED" }],
      ["epay-sim", "EPAY", { integrationMode: "SIMULATED" }],
      ["alipay-timeout", "ALIPAY", { integrationMode: "SIMULATED", simulatedScenario: "refund_timeout_unknown" }],
      ["epay-failed", "EPAY", { integrationMode: "SIMULATED", simulatedScenario: "refund_failed" }],
      ["wechat-create-failed", "WECHAT_PAY", { integrationMode: "SIMULATED", simulatedScenario: "create_failed" }],
      ["wechat-create-timeout", "WECHAT_PAY", { integrationMode: "SIMULATED", simulatedScenario: "create_timeout_unknown" }],
      // 直接种子绕过后台校验的 BLOCKED 网关：验证运行时仍拒绝且不对客户展示。
      ["alipay-blocked", "ALIPAY", {}],
    ];
    for (const [code, type, config] of providerDefs) {
      const provider = await owner.paymentProviderConfig.create({
        data: {
          tenantId: tenantA.id, code, name: `${code}（模拟）`, type: type as never,
          enabled: true, merchantId: "sim-merchant", config: config as never, encryptedSecret,
        },
      });
      providerIds[code] = provider.id;
    }

    const config: ApiConfig = {
      nodeEnv: "test",
      host: "127.0.0.1",
      port: 0,
      databaseUrl: APP_URL!,
      platformDatabaseUrl: PLATFORM_URL,
      ...testSecretFields(),
      mockPaymentSecret: SIM_SECRET,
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
      localStorageDir: storageDir,
      publicApiUrl: "http://127.0.0.1:4000",
      domainSystemSuffix: "example.com",
      listenerToken: `p3-listener-${RUN}-0123456789abcdef`,
    };
    app = await buildApp({
      config,
      prisma: createPrismaClient(APP_URL!),
      platformPrisma: createPrismaClient(PLATFORM_URL!),
      checkDatabase: async () => undefined,
      checkRedisConnection: async () => undefined,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("API 未监听成功");
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await owner?.$disconnect();
    if (storageDir) rmSync(storageDir, { recursive: true, force: true });
  });

  it("三渠道模拟下单→签名回调→查单，重复/篡改回调隔离", async () => {
    const channels: Array<[string, SimulatedChannel]> = [
      ["alipay-sim", "ALIPAY"],
      ["wechat-sim", "WECHAT_PAY"],
      ["epay-sim", "EPAY"],
    ];
    for (const [code, channel] of channels) {
      const { order, orderNo } = await seedOrder(1000, "PENDING_PAYMENT");
      const created = await req("POST", `/v1/orders/${orderNo}/payments`, {
        slug: SLUG_A,
        body: { providerCode: code, accessToken: ORDER_ACCESS_TOKEN },
        headers: { "idempotency-key": `p3-create-${RUN}-${code}` },
      });
      expectStatus(created, 201, `${code} 模拟下单`);
      expect(created.body.simulated).toBe(true);
      expect(created.body.integrationMode).toBe("SIMULATED");
      expect(String(created.body.checkoutUrl)).toContain("/pay/simulated/");
      const paymentId = created.body.id as string;
      const providerTradeId = created.body.providerTradeId as string;

      const adapter = simulatedAdapterFor(channel, { simulated: true, secret: SIM_SECRET });
      const payload: PaymentWebhookPayload = {
        eventId: `p3-evt-${RUN}-${code}`,
        eventType: "payment.succeeded",
        orderNo,
        paymentId,
        providerTradeId,
        amountMinor: 1000,
        currency: "CNY",
        merchantId: "sim-merchant",
        occurredAt: new Date().toISOString(),
      };
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = adapter.signCallback(payload, timestamp);
      const webhook = (sig: string, body: PaymentWebhookPayload = payload) =>
        req("POST", `/v1/payments/webhooks/${providerIds[code]}`, {
          slug: SLUG_A,
          body,
          headers: { "x-llx-signature": sig, "x-llx-timestamp": timestamp },
        });

      // 篡改签名先行：401 且不改账，随后真实回调仍可处理。
      expectStatus(await webhook("00".repeat(32)), 401, `${code} 篡改签名`);
      expect((await owner.payment.findUniqueOrThrow({ where: { id: paymentId } })).status).toBe("PENDING");

      const first = await webhook(signature);
      expectStatus(first, 200, `${code} 回调`);
      expect(first.body).toMatchObject({ duplicate: false, status: "PROCESSED" });
      const replay = await webhook(signature);
      expectStatus(replay, 200, `${code} 重复回调`);
      expect(replay.body.duplicate).toBe(true);

      const payment = await owner.payment.findUniqueOrThrow({ where: { id: paymentId } });
      expect(payment.status).toBe("PAID");
      const orderRow = await owner.order.findUniqueOrThrow({ where: { id: order.id } });
      expect(["PAID", "PROCESSING"]).toContain(orderRow.status);
      expect(
        await owner.outboxEvent.count({ where: { tenantId: ids.tenantA, dedupeKey: `order-paid:${order.id}` } }),
      ).toBe(1);

      const queried = await req("POST", `/v1/admin/payments/${paymentId}/query`, {
        token: TOKENS.owner, slug: SLUG_A, body: {},
      });
      expectStatus(queried, 200, `${code} 查单`);
      expect(queried.body).toMatchObject({ localStatus: "PAID", providerStatus: "PAID" });
      expect((queried.body.integration as { realIntegration: string }).realIntegration).toBe("BLOCKED");
    }
  }, 60_000);

  it("BLOCKED 标记：客户不展示、运行时拒绝、后台启用校验", async () => {
    const methods = await req("GET", "/v1/payment-methods", { slug: SLUG_A });
    expectStatus(methods, 200, "支付方式列表");
    const codes = (methods.body.items ?? []).map((item) => item.code);
    expect(codes).toContain("alipay-sim");
    expect(codes).not.toContain("alipay-blocked");
    const alipay = (methods.body.items ?? []).find((item) => item.code === "alipay-sim");
    expect(alipay).toMatchObject({ simulated: true, integrationMode: "SIMULATED", realIntegration: "BLOCKED" });

    const { orderNo } = await seedOrder(1000, "PENDING_PAYMENT");
    const blocked = await req("POST", `/v1/orders/${orderNo}/payments`, {
      slug: SLUG_A,
      body: { providerCode: "alipay-blocked", accessToken: ORDER_ACCESS_TOKEN },
      headers: { "idempotency-key": `p3-blocked-${RUN}` },
    });
    expectStatus(blocked, 501, "BLOCKED 网关下单");
    expect(blocked.body.error?.code).toBe("REAL_INTEGRATION_BLOCKED");
    expect(
      await owner.payment.count({ where: { tenantId: ids.tenantA, provider: "alipay-blocked" } }),
    ).toBe(0);

    // 后台启用校验：未选模拟模式 / 无密钥均拒绝，配齐后可建且标注模拟。
    const noMode = await req("POST", "/v1/admin/payment-providers", {
      token: TOKENS.owner, slug: SLUG_A,
      body: { code: `wx-${RUN}`, name: "微信支付", type: "WECHAT_PAY", enabled: true, secret: SIM_SECRET },
    });
    expectStatus(noMode, 400, "未选模拟模式启用");
    expect(noMode.body.error?.code).toBe("REAL_INTEGRATION_BLOCKED");
    const noSecret = await req("POST", "/v1/admin/payment-providers", {
      token: TOKENS.owner, slug: SLUG_A,
      body: {
        code: `wx-${RUN}`, name: "微信支付（模拟）", type: "WECHAT_PAY", enabled: true,
        config: { integrationMode: "SIMULATED" },
      },
    });
    expectStatus(noSecret, 400, "模拟模式无密钥启用");
    const ok = await req("POST", "/v1/admin/payment-providers", {
      token: TOKENS.owner, slug: SLUG_A,
      body: {
        code: `wx-${RUN}`, name: "微信支付（模拟）", type: "WECHAT_PAY", enabled: true,
        merchantId: "sim-merchant", config: { integrationMode: "SIMULATED" }, secret: SIM_SECRET,
      },
    });
    expectStatus(ok, 201, "模拟网关创建");
    expect((ok.body.integration as { mode: string }).mode).toBe("SIMULATED");
    expect(JSON.stringify(ok.body)).not.toContain(SIM_SECRET);

    const list = await req("GET", "/v1/admin/payment-providers", { token: TOKENS.readonly, slug: SLUG_A });
    expectStatus(list, 200, "只读财务看网关列表");
    const blockedItem = (list.body.items ?? []).find((item) => item.code === "alipay-blocked");
    expect((blockedItem?.integration as { mode: string }).mode).toBe("BLOCKED");
  }, 60_000);

  it("退款并发防超额与防重复：行锁预留 + 同键回放 + 同步入账", async () => {
    const { order, payment } = await seedPaidPayment("alipay-sim", 1000);

    // 10 路并发各退 600（不同幂等键）：恰一笔预留成功，其余超额拒绝。
    const attempts = await Promise.all(
      Array.from({ length: 10 }, (_, i) => refundRequest(payment.id, 600, `p3-conc-${RUN}-${i}`)),
    );
    const winners = attempts.filter((res) => res.status === 201);
    const losers = attempts.filter((res) => res.status === 400);
    expect(winners, JSON.stringify(attempts.map((r) => r.status))).toHaveLength(1);
    expect(losers).toHaveLength(9);
    expect(winners[0].body.status).toBe("PROCESSING");
    expect(await owner.refund.count({ where: { tenantId: ids.tenantA, paymentId: payment.id } })).toBe(1);

    const firstRefundId = winners[0].body.id as string;
    const synced = await syncRefund(firstRefundId);
    expectStatus(synced, 200, "查退款同步");
    expect((synced.body.refund as { status: string }).status).toBe("SUCCEEDED");
    expect(await owner.payment.findUniqueOrThrow({ where: { id: payment.id } })).toMatchObject({
      refundedMinor: 600, status: "PARTIALLY_REFUNDED",
    });

    // 8 路同幂等键并发退剩余 400：同一退款单，只提交网关一次。
    const replays = await Promise.all(
      Array.from({ length: 8 }, () => refundRequest(payment.id, 400, `p3-dup-${RUN}`)),
    );
    for (const res of replays) expect([200, 201]).toContain(res.status);
    expect(new Set(replays.map((res) => res.body.id)).size).toBe(1);
    const secondRefundId = replays[0].body.id as string;
    const secondRow = await owner.refund.findUniqueOrThrow({ where: { id: secondRefundId } });
    expect(secondRow.attemptCount).toBe(1);
    expect(await owner.refund.count({ where: { tenantId: ids.tenantA, paymentId: payment.id } })).toBe(2);

    // 并发同步同一退款：只入账一次。
    const syncs = await Promise.all(Array.from({ length: 6 }, () => syncRefund(secondRefundId)));
    for (const res of syncs) expectStatus(res, 200, "并发同步退款");
    expect(await owner.payment.findUniqueOrThrow({ where: { id: payment.id } })).toMatchObject({
      refundedMinor: 1000, status: "REFUNDED",
    });
    expect((await owner.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("REFUNDED");
    expect(
      await owner.outboxEvent.count({
        where: { tenantId: ids.tenantA, dedupeKey: { in: [`refund-succeeded:${firstRefundId}`, `refund-succeeded:${secondRefundId}`] } },
      }),
    ).toBe(2);

    // 全额退款后任何新退款拒绝。
    const extra = await refundRequest(payment.id, 1, `p3-extra-${RUN}`);
    expect([400, 409]).toContain(extra.status);
  }, 60_000);

  it("异常隔离：退款超时 UNKNOWN 占额度、拒绝 FAILED 释放、下单异常不改订单", async () => {
    // 退款超时：UNKNOWN，账务不变，额度占用，查退款收敛。
    const timeoutSeed = await seedPaidPayment("alipay-timeout", 1000);
    const unknown = await refundRequest(timeoutSeed.payment.id, 1000, `p3-timeout-${RUN}`);
    expectStatus(unknown, 201, "超时退款落单");
    expect(unknown.body.status).toBe("UNKNOWN");
    expect(unknown.body.failureCode).toBe("SIMULATED_REFUND_TIMEOUT");
    expect(await owner.payment.findUniqueOrThrow({ where: { id: timeoutSeed.payment.id } })).toMatchObject({
      refundedMinor: 0, status: "PAID",
    });
    expect((await owner.order.findUniqueOrThrow({ where: { id: timeoutSeed.order.id } })).status).toBe("PAID");
    expectStatus(await refundRequest(timeoutSeed.payment.id, 1, `p3-timeout-extra-${RUN}`), 400, "UNKNOWN 占额度");
    const resolved = await syncRefund(unknown.body.id as string);
    expect((resolved.body.refund as { status: string }).status).toBe("SUCCEEDED");
    expect(await owner.payment.findUniqueOrThrow({ where: { id: timeoutSeed.payment.id } })).toMatchObject({
      refundedMinor: 1000, status: "REFUNDED",
    });

    // 网关明确拒绝：FAILED 释放额度；后台改回正常场景后新键可退。
    const failedSeed = await seedPaidPayment("epay-failed", 1000);
    const failed = await refundRequest(failedSeed.payment.id, 1000, `p3-failed-${RUN}`);
    expectStatus(failed, 201, "拒绝退款落单");
    expect(failed.body.status).toBe("FAILED");
    const patch = await req("PATCH", `/v1/admin/payment-providers/${providerIds["epay-failed"]}`, {
      token: TOKENS.owner, slug: SLUG_A,
      body: { config: { integrationMode: "SIMULATED" } },
    });
    expectStatus(patch, 200, "后台调整模拟场景");
    const retried = await refundRequest(failedSeed.payment.id, 1000, `p3-failed-retry-${RUN}`);
    expectStatus(retried, 201, "FAILED 释放后重试");
    expect(retried.body.status).toBe("PROCESSING");

    // 下单被拒：支付单 FAILED，订单仍待付，可换网关继续支付。
    const createFailedOrder = await seedOrder(1000, "PENDING_PAYMENT");
    const createFailed = await req("POST", `/v1/orders/${createFailedOrder.orderNo}/payments`, {
      slug: SLUG_A,
      body: { providerCode: "wechat-create-failed", accessToken: ORDER_ACCESS_TOKEN },
      headers: { "idempotency-key": `p3-create-failed-${RUN}` },
    });
    expectStatus(createFailed, 502, "模拟下单被拒");
    expect(
      (await owner.order.findUniqueOrThrow({ where: { id: createFailedOrder.order.id } })).status,
    ).toBe("PENDING_PAYMENT");
    const failedPayments = await owner.payment.findMany({
      where: { tenantId: ids.tenantA, orderId: createFailedOrder.order.id },
    });
    expect(failedPayments).toHaveLength(1);
    expect(failedPayments[0].status).toBe("FAILED");

    // 下单超时：支付单保持 PENDING 待查单，订单不变，查单可见网关待付。
    const createTimeoutOrder = await seedOrder(1000, "PENDING_PAYMENT");
    const createTimeout = await req("POST", `/v1/orders/${createTimeoutOrder.orderNo}/payments`, {
      slug: SLUG_A,
      body: { providerCode: "wechat-create-timeout", accessToken: ORDER_ACCESS_TOKEN },
      headers: { "idempotency-key": `p3-create-timeout-${RUN}` },
    });
    expectStatus(createTimeout, 504, "模拟下单超时");
    const pendingPayments = await owner.payment.findMany({
      where: { tenantId: ids.tenantA, orderId: createTimeoutOrder.order.id },
    });
    expect(pendingPayments).toHaveLength(1);
    expect(pendingPayments[0].status).toBe("PENDING");
    expect(pendingPayments[0].failureCode).toBe("SIMULATED_CREATE_TIMEOUT");
    // 超时异常携带的网关交易号已落库，查单可直接对账定位。
    expect(pendingPayments[0].providerTradeId).toBe(`sim_wechat_pay_${pendingPayments[0].id}`);
    const queried = await req("POST", `/v1/admin/payments/${pendingPayments[0].id}/query`, {
      token: TOKENS.owner, slug: SLUG_A, body: {},
    });
    expectStatus(queried, 200, "超时支付查单");
    expect(queried.body).toMatchObject({ localStatus: "PENDING", providerStatus: "PENDING" });
  }, 60_000);

  it("退款回调、取消、人工裁定与租户/只读财务隔离", async () => {
    const seed = await seedPaidPayment("alipay-sim", 1000);
    const refund = await refundRequest(seed.payment.id, 1000, `p3-callback-${RUN}`);
    expectStatus(refund, 201, "退款提交");
    expect(refund.body.status).toBe("PROCESSING");
    const refundId = refund.body.id as string;

    const adapter = simulatedAdapterFor("ALIPAY", { simulated: true, secret: SIM_SECRET });
    const payload: PaymentWebhookPayload = {
      eventId: `p3-refund-evt-${RUN}`,
      eventType: "refund.succeeded",
      orderNo: seed.orderNo,
      paymentId: seed.payment.id,
      providerTradeId: seed.payment.providerTradeId!,
      amountMinor: 1000,
      currency: "CNY",
      merchantId: "sim-merchant",
      occurredAt: new Date().toISOString(),
      refundId,
      providerRefundId: refund.body.providerRefundId as string,
    };
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = adapter.signCallback(payload, timestamp);
    const callback = (sig: string, slug = SLUG_A) =>
      req("POST", `/v1/payments/webhooks/${providerIds["alipay-sim"]}`, {
        slug, body: payload,
        headers: { "x-llx-signature": sig, "x-llx-timestamp": timestamp },
      });
    expectStatus(await callback("00".repeat(32)), 401, "退款回调篡改签名");
    expect((await owner.refund.findUniqueOrThrow({ where: { id: refundId } })).status).toBe("PROCESSING");
    const first = await callback(signature);
    expectStatus(first, 200, "退款回调");
    expect(first.body).toMatchObject({ duplicate: false, status: "PROCESSED", refundId });
    const replay = await callback(signature);
    expect(replay.body.duplicate).toBe(true);
    expect(await owner.payment.findUniqueOrThrow({ where: { id: seed.payment.id } })).toMatchObject({
      refundedMinor: 1000, status: "REFUNDED",
    });
    expect(
      await owner.outboxEvent.count({ where: { tenantId: ids.tenantA, dedupeKey: `refund-succeeded:${refundId}` } }),
    ).toBe(1);
    // 跨租户回调：他店上下文查不到网关，拒绝且不泄露。
    expectStatus(await callback(signature, SLUG_B), 404, "跨租户退款回调");

    // 跨租户管理隔离：他店店主看/同步/退款本店记录一律 404。
    expectStatus(
      await req("GET", `/v1/admin/refunds/${refundId}`, { token: TOKENS.ownerB, slug: SLUG_B }),
      404, "跨租户退款详情",
    );
    expectStatus(await syncRefund(refundId, TOKENS.ownerB, SLUG_B), 404, "跨租户同步退款");
    expectStatus(
      await refundRequest(seed.payment.id, 1, `p3-cross-${RUN}`, TOKENS.ownerB, SLUG_B),
      404, "跨租户发起退款",
    );

    // 只读财务：可看退款列表/详情，写操作一律 403 且状态不变。
    expectStatus(await req("GET", "/v1/admin/refunds", { token: TOKENS.readonly, slug: SLUG_A }), 200, "只读退款列表");
    const detail = await req("GET", `/v1/admin/refunds/${refundId}`, { token: TOKENS.readonly, slug: SLUG_A });
    expectStatus(detail, 200, "只读退款详情");
    expect((detail.body.accounting as { remainingMinor: number }).remainingMinor).toBe(0);
    expectStatus(await syncRefund(refundId, TOKENS.readonly), 403, "只读同步退款");
    expectStatus(
      await req("POST", `/v1/admin/refunds/${refundId}/cancel`, { token: TOKENS.readonly, slug: SLUG_A, body: {} }),
      403, "只读取消退款",
    );
    expectStatus(
      await req("POST", `/v1/admin/refunds/${refundId}/resolve`, {
        token: TOKENS.readonly, slug: SLUG_A, body: { outcome: "FAILED", note: "只读不应裁定" },
      }),
      403, "只读人工裁定",
    );
    expectStatus(
      await refundRequest(seed.payment.id, 1, `p3-readonly-${RUN}`, TOKENS.readonly),
      403, "只读发起退款",
    );

    // 取消 CREATED 释放预留；人工裁定 UNKNOWN 后可重新退款。
    const cancelSeed = await seedPaidPayment("alipay-sim", 1000);
    const createdRefund = await owner.refund.create({
      data: {
        tenantId: ids.tenantA, orderId: cancelSeed.order.id, paymentId: cancelSeed.payment.id,
        amountMinor: 1000, currency: "CNY", status: "CREATED",
        idempotencyKey: `p3-created-${RUN}`,
      },
    });
    expectStatus(await refundRequest(cancelSeed.payment.id, 1, `p3-created-extra-${RUN}`), 400, "CREATED 预留占额度");
    const cancelled = await req("POST", `/v1/admin/refunds/${createdRefund.id}/cancel`, {
      token: TOKENS.owner, slug: SLUG_A, body: {},
    });
    expectStatus(cancelled, 200, "取消 CREATED 退款");
    expect((cancelled.body.refund as { status: string }).status).toBe("CANCELLED");
    const afterCancel = await refundRequest(cancelSeed.payment.id, 1000, `p3-after-cancel-${RUN}`);
    expectStatus(afterCancel, 201, "取消释放后退款");
    expect(afterCancel.body.status).toBe("PROCESSING");
    // PROCESSING 不能取消。
    expectStatus(
      await req("POST", `/v1/admin/refunds/${afterCancel.body.id}/cancel`, {
        token: TOKENS.owner, slug: SLUG_A, body: {},
      }),
      409, "取消 PROCESSING 退款",
    );

    const manualSeed = await seedPaidPayment("alipay-timeout", 1000);
    const unknown = await refundRequest(manualSeed.payment.id, 1000, `p3-manual-${RUN}`);
    expect(unknown.body.status).toBe("UNKNOWN");
    const resolved = await req("POST", `/v1/admin/refunds/${unknown.body.id}/resolve`, {
      token: TOKENS.owner, slug: SLUG_A,
      body: { outcome: "FAILED", note: "线下核实网关未受理" },
    });
    expectStatus(resolved, 200, "人工裁定 UNKNOWN");
    expect((resolved.body.refund as { status: string }).status).toBe("FAILED");
    // 裁定失败释放额度后可重新退款（换正常网关支付单口径：同支付单重试仍走超时场景，
    // 因此断言新退款单可创建并进入 UNKNOWN，而非被额度拒绝）。
    const reRefund = await refundRequest(manualSeed.payment.id, 1000, `p3-manual-retry-${RUN}`);
    expectStatus(reRefund, 201, "裁定释放后重新退款");
    expect(reRefund.body.status).toBe("UNKNOWN");
  }, 60_000);
});
