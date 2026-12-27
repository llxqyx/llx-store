import type { Tenant } from "@prisma/client";
import { beforeEach, describe, expect, it } from "vitest";
import type { ApiConfig } from "../src/config.js";
import {
  AlipayPaymentAdapter,
  assertProviderEnableAllowed,
  clearSimulatedPaymentStoreForTests,
  EpayPaymentAdapter,
  integrationInfoFor,
  simulatedAdapterFor,
  WechatPayPaymentAdapter,
  type PaymentWebhookPayload,
  type SimulatedChannel,
} from "../src/payment-adapters.js";
import {
  cancelRefund,
  canTransitionRefund,
  processRefundCallback,
  REFUND_RESERVED_STATUSES,
  REFUND_STATUSES,
  REFUND_TERMINAL_STATUSES,
  refundPayment,
  refundPaymentWithMeta,
  resolveRefundManually,
  syncRefund,
} from "../src/refund-service.js";
import { encryptSecret } from "../src/secret.js";
import { createFakePrisma, type FakePrisma } from "./helpers/fake-prisma.js";
import { testKeyring } from "./helpers/test-config.js";

/**
 * 第三阶段：支付适配器统一接口（支付宝/微信/易支付模拟）+ 退款 8 态。
 * 本文件为单元/假库服务测试；真实行锁与并发证据见
 * phase3-payment-refund.pg.test.ts（隔离 PostgreSQL + 真实 HTTP）。
 */

const SECRET = "simulated-signing-secret-0123456789abcdef";
const CHANNELS: SimulatedChannel[] = ["ALIPAY", "WECHAT_PAY", "EPAY"];

beforeEach(() => {
  clearSimulatedPaymentStoreForTests();
});

describe("统一适配器：支付宝/微信支付/易支付模拟下单、查询、回调、退款", () => {
  it.each(CHANNELS)("%s 模拟闭环：下单→签名回调→查单→退款→查退款", async (channel) => {
    const adapter = simulatedAdapterFor(channel, {
      simulated: true,
      secret: SECRET,
      merchantId: "sim-merchant",
    });
    expect(adapter.integration).toMatchObject({
      mode: "SIMULATED",
      realIntegration: "BLOCKED",
      simulated: true,
    });
    expect(adapter.integration.requiredForRealIntegration.length).toBeGreaterThan(0);

    const created = await adapter.createPayment({
      tenantId: "tenant-1",
      orderId: "order-1",
      orderNo: "LLX-P3-1",
      paymentId: `pay-${channel}`,
      amountMinor: 1000,
      currency: "CNY",
      notifyUrl: "/v1/payments/webhooks/provider-1",
    });
    expect(created.simulated).toBe(true);
    expect(created.providerTradeId).toContain("sim_");
    // 同支付单重复下单幂等，金额不一致拒绝。
    const again = await adapter.createPayment({
      tenantId: "tenant-1",
      orderId: "order-1",
      orderNo: "LLX-P3-1",
      paymentId: `pay-${channel}`,
      amountMinor: 1000,
      currency: "CNY",
      notifyUrl: "/v1/payments/webhooks/provider-1",
    });
    expect(again.providerTradeId).toBe(created.providerTradeId);
    await expect(
      adapter.createPayment({
        tenantId: "tenant-1",
        orderId: "order-1",
        orderNo: "LLX-P3-1",
        paymentId: `pay-${channel}`,
        amountMinor: 999,
        currency: "CNY",
        notifyUrl: "/v1/payments/webhooks/provider-1",
      }),
    ).rejects.toMatchObject({ code: "SIMULATED_TRADE_CONFLICT" });

    expect((await adapter.queryPayment(created.providerTradeId)).status).toBe("PENDING");

    const payload: PaymentWebhookPayload = {
      eventId: `evt-${channel}-1`,
      eventType: "payment.succeeded",
      orderNo: "LLX-P3-1",
      paymentId: `pay-${channel}`,
      providerTradeId: created.providerTradeId,
      amountMinor: 1000,
      currency: "CNY",
      merchantId: "sim-merchant",
      occurredAt: new Date().toISOString(),
    };
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = adapter.signCallback(payload, timestamp);
    expect(adapter.verifyWebhook(payload, signature, timestamp)).toBe(true);
    // 篡改金额、过期时间戳、跨渠道冒充一律拒绝。
    expect(adapter.verifyWebhook({ ...payload, amountMinor: 1 }, signature, timestamp)).toBe(false);
    expect(
      adapter.verifyWebhook(payload, signature, String(Number(timestamp) - 3600)),
    ).toBe(false);
    const otherChannel = CHANNELS.find((item) => item !== channel)!;
    const other = simulatedAdapterFor(otherChannel, { simulated: true, secret: SECRET });
    expect(other.verifyWebhook(payload, signature, timestamp)).toBe(false);

    expect(adapter.parseCallback(payload, signature, timestamp)).toEqual(payload);
    expect((await adapter.queryPayment(created.providerTradeId)).status).toBe("PAID");

    const refund = await adapter.refund({
      providerTradeId: created.providerTradeId,
      amountMinor: 400,
      currency: "CNY",
      refundId: "refund-1",
      idempotencyKey: `refund-key-${channel}-1`,
    });
    expect(refund.status).toBe("PROCESSING");
    expect(refund.simulated).toBe(true);
    // 同幂等键重复退款返回同一网关退款号，不重复受理。
    const refundAgain = await adapter.refund({
      providerTradeId: created.providerTradeId,
      amountMinor: 400,
      currency: "CNY",
      refundId: "refund-1",
      idempotencyKey: `refund-key-${channel}-1`,
    });
    expect(refundAgain.providerRefundId).toBe(refund.providerRefundId);
    await expect(
      adapter.refund({
        providerTradeId: created.providerTradeId,
        amountMinor: 401,
        currency: "CNY",
        idempotencyKey: `refund-key-${channel}-1`,
      }),
    ).rejects.toMatchObject({ code: "SIMULATED_REFUND_CONFLICT" });

    const queried = await adapter.queryRefund({
      providerTradeId: created.providerTradeId,
      providerRefundId: refund.providerRefundId,
      idempotencyKey: `refund-key-${channel}-1`,
    });
    expect(queried.status).toBe("SUCCEEDED");
  });

  it("真实模式一律 BLOCKED：下单/查询/退款抛 501，验签恒假", async () => {
    for (const adapter of [
      new AlipayPaymentAdapter(),
      new WechatPayPaymentAdapter(),
      new EpayPaymentAdapter(),
    ]) {
      expect(adapter.integration).toMatchObject({ mode: "BLOCKED", realIntegration: "BLOCKED" });
      await expect(
        adapter.createPayment({
          tenantId: "t",
          orderId: "o",
          orderNo: "N1",
          paymentId: "p1",
          amountMinor: 100,
          currency: "CNY",
          notifyUrl: "/notify",
        }),
      ).rejects.toMatchObject({ statusCode: 501, code: "REAL_INTEGRATION_BLOCKED" });
      await expect(adapter.queryPayment("trade-1")).rejects.toMatchObject({
        code: "REAL_INTEGRATION_BLOCKED",
      });
      await expect(
        adapter.refund({ providerTradeId: "trade-1", amountMinor: 100, currency: "CNY" }),
      ).rejects.toMatchObject({ code: "REAL_INTEGRATION_BLOCKED" });
      expect(
        adapter.verifyWebhook(
          {
            eventId: "e1",
            eventType: "payment.succeeded",
            orderNo: "N1",
            paymentId: "p1",
            providerTradeId: "trade-1",
            amountMinor: 100,
            currency: "CNY",
            occurredAt: new Date().toISOString(),
          },
          "00",
          String(Math.floor(Date.now() / 1000)),
        ),
      ).toBe(false);
    }
  });

  it("启用校验：生产禁止、非生产须显式模拟模式并配密钥", () => {
    for (const type of CHANNELS) {
      expect(() =>
        assertProviderEnableAllowed({
          type,
          enabled: true,
          config: { integrationMode: "SIMULATED" },
          nodeEnv: "production",
          hasSecret: true,
        }),
      ).toThrowError(expect.objectContaining({ code: "REAL_INTEGRATION_BLOCKED" }));
      expect(() =>
        assertProviderEnableAllowed({
          type,
          enabled: true,
          config: {},
          nodeEnv: "test",
          hasSecret: true,
        }),
      ).toThrowError(expect.objectContaining({ code: "REAL_INTEGRATION_BLOCKED" }));
      expect(() =>
        assertProviderEnableAllowed({
          type,
          enabled: true,
          config: { integrationMode: "SIMULATED" },
          nodeEnv: "test",
          hasSecret: false,
        }),
      ).toThrowError(/模拟签名密钥/);
      expect(() =>
        assertProviderEnableAllowed({
          type,
          enabled: true,
          config: { integrationMode: "SIMULATED" },
          nodeEnv: "test",
          hasSecret: true,
        }),
      ).not.toThrow();
      // 停用状态保存配置入口不受限制（供填写资料、等待联调）。
      expect(() =>
        assertProviderEnableAllowed({
          type,
          enabled: false,
          config: {},
          nodeEnv: "production",
          hasSecret: false,
        }),
      ).not.toThrow();
      expect(integrationInfoFor(type, { integrationMode: "SIMULATED" }, "production").mode).toBe(
        "BLOCKED",
      );
    }
  });

  it("异常注入场景：下单失败/超时、退款失败/超时/待确认、查询未知", async () => {
    const base = { simulated: true, secret: SECRET };
    const createFailed = new AlipayPaymentAdapter({ ...base, scenario: "create_failed" });
    await expect(
      createFailed.createPayment({
        tenantId: "t", orderId: "o", orderNo: "N", paymentId: "p-fail",
        amountMinor: 100, currency: "CNY", notifyUrl: "/n",
      }),
    ).rejects.toMatchObject({ code: "SIMULATED_CREATE_FAILED" });

    const createTimeout = new WechatPayPaymentAdapter({ ...base, scenario: "create_timeout_unknown" });
    await expect(
      createTimeout.createPayment({
        tenantId: "t", orderId: "o", orderNo: "N", paymentId: "p-timeout",
        amountMinor: 100, currency: "CNY", notifyUrl: "/n",
      }),
    ).rejects.toMatchObject({ statusCode: 504, code: "SIMULATED_CREATE_TIMEOUT" });
    // 超时后查单可对账到网关已受理的待付交易。
    const normalWechat = new WechatPayPaymentAdapter(base);
    expect((await normalWechat.queryPayment("sim_wechat_pay_p-timeout")).status).toBe("PENDING");

    const refundFailed = new EpayPaymentAdapter({ ...base, scenario: "refund_failed" });
    expect(
      (await refundFailed.refund({
        providerTradeId: "trade-x", amountMinor: 100, currency: "CNY", idempotencyKey: "rk-fail",
      })).status,
    ).toBe("FAILED");

    const refundTimeout = new AlipayPaymentAdapter({ ...base, scenario: "refund_timeout_unknown" });
    await expect(
      refundTimeout.refund({
        providerTradeId: "trade-y", amountMinor: 100, currency: "CNY", idempotencyKey: "rk-timeout",
      }),
    ).rejects.toMatchObject({ statusCode: 504, code: "SIMULATED_REFUND_TIMEOUT" });
    // 网关已受理：查退款可收敛为成功。
    expect(
      (await new AlipayPaymentAdapter(base).queryRefund({
        providerTradeId: "trade-y", idempotencyKey: "rk-timeout",
      })).status,
    ).toBe("SUCCEEDED");

    const refundPending = new WechatPayPaymentAdapter({ ...base, scenario: "refund_pending" });
    expect(
      (await refundPending.refund({
        providerTradeId: "trade-z", amountMinor: 100, currency: "CNY", idempotencyKey: "rk-pending",
      })).status,
    ).toBe("PENDING");

    const queryUnknown = new EpayPaymentAdapter({ ...base, scenario: "query_unknown" });
    expect((await queryUnknown.queryPayment("trade-x")).status).toBe("UNKNOWN");
    expect(
      (await queryUnknown.queryRefund({ providerTradeId: "trade-x", idempotencyKey: "rk-fail" })).status,
    ).toBe("UNKNOWN");
  });
});

describe("退款 8 态状态机", () => {
  it("状态集合、预留集合与终态集合完整且互斥口径一致", () => {
    expect(REFUND_STATUSES).toHaveLength(8);
    expect(REFUND_RESERVED_STATUSES).toEqual([
      "CREATED",
      "SUBMITTING",
      "PROCESSING",
      "PENDING",
      "UNKNOWN",
    ]);
    expect(REFUND_TERMINAL_STATUSES).toEqual(["SUCCEEDED", "FAILED", "CANCELLED"]);
  });

  it("合法流转与非法流转（终态不可改写、不可跳过提交）", () => {
    expect(canTransitionRefund("CREATED", "SUBMITTING")).toBe(true);
    expect(canTransitionRefund("CREATED", "CANCELLED")).toBe(true);
    expect(canTransitionRefund("CREATED", "SUCCEEDED")).toBe(false);
    expect(canTransitionRefund("SUBMITTING", "PROCESSING")).toBe(true);
    expect(canTransitionRefund("SUBMITTING", "UNKNOWN")).toBe(true);
    expect(canTransitionRefund("PROCESSING", "SUCCEEDED")).toBe(true);
    expect(canTransitionRefund("PENDING", "FAILED")).toBe(true);
    expect(canTransitionRefund("UNKNOWN", "SUCCEEDED")).toBe(true);
    expect(canTransitionRefund("UNKNOWN", "FAILED")).toBe(true);
    for (const terminal of REFUND_TERMINAL_STATUSES) {
      for (const to of REFUND_STATUSES) {
        if (to !== terminal) expect(canTransitionRefund(terminal, to)).toBe(false);
      }
    }
  });
});

const config = {
  nodeEnv: "test",
  dataEncryptionKeyring: testKeyring(),
  mockPaymentSecret: SECRET,
} as unknown as ApiConfig;
const tenant = { id: "tenant-1" } as Tenant;

function seedPaidPayment(
  fake: FakePrisma,
  options: { scenario?: string; amountMinor?: number; providerType?: string } = {},
) {
  const amountMinor = options.amountMinor ?? 1000;
  fake.seed("paymentProviderConfig", [
    {
      id: "provider-1",
      tenantId: "tenant-1",
      code: "alipay-sim",
      name: "支付宝（模拟）",
      type: options.providerType ?? "ALIPAY",
      enabled: true,
      merchantId: "sim-merchant",
      config: {
        integrationMode: "SIMULATED",
        ...(options.scenario ? { simulatedScenario: options.scenario } : {}),
      },
      encryptedSecret: encryptSecret(SECRET, testKeyring(), "payment-provider-secret"),
    },
  ]);
  fake.seed("order", [
    {
      id: "order-1",
      tenantId: "tenant-1",
      orderNo: "LLX-P3-ORDER-1",
      status: "PAID",
      totalMinor: amountMinor,
      currency: "CNY",
      userId: null,
    },
  ]);
  fake.seed("payment", [
    {
      id: "payment-1",
      tenantId: "tenant-1",
      orderId: "order-1",
      providerConfigId: "provider-1",
      provider: "alipay-sim",
      providerTradeId: "sim_alipay_payment-1",
      amountMinor,
      refundedMinor: 0,
      currency: "CNY",
      status: "PAID",
      idempotencyKey: "pay-key-1",
    },
  ]);
}

describe("退款服务（假库逻辑口径，真实锁见 PG 测试）", () => {
  it("部分退款预留防超额：PROCESSING 占用额度，同步成功后入账", async () => {
    const fake = createFakePrisma();
    seedPaidPayment(fake);
    const first = await refundPayment(fake.prisma, config, tenant, {
      paymentId: "payment-1",
      amountMinor: 400,
      idempotencyKey: "refund-key-0001",
      actorUserId: "admin-1",
    });
    expect(first.status).toBe("PROCESSING");
    // 已预留 400，再退 700 超过可退 600，拒绝且不落单。
    await expect(
      refundPayment(fake.prisma, config, tenant, {
        paymentId: "payment-1",
        amountMinor: 700,
        idempotencyKey: "refund-key-0002",
        actorUserId: "admin-1",
      }),
    ).rejects.toThrowError(/超过可退金额/);
    expect(fake.tables.refund).toHaveLength(1);

    const second = await refundPayment(fake.prisma, config, tenant, {
      paymentId: "payment-1",
      amountMinor: 600,
      idempotencyKey: "refund-key-0003",
      actorUserId: "admin-1",
    });
    expect(second.status).toBe("PROCESSING");
    // 额度已全额预留，任何新退款都被拒绝。
    await expect(
      refundPayment(fake.prisma, config, tenant, {
        paymentId: "payment-1",
        amountMinor: 1,
        idempotencyKey: "refund-key-0004",
        actorUserId: "admin-1",
      }),
    ).rejects.toThrowError(/超过可退金额/);

    const syncedFirst = await syncRefund(fake.prisma, config, tenant, first.id, "admin-1");
    expect(syncedFirst.status).toBe("SUCCEEDED");
    expect(fake.tables.payment[0]).toMatchObject({ refundedMinor: 400, status: "PARTIALLY_REFUNDED" });
    expect(fake.tables.order[0].status).toBe("PARTIALLY_REFUNDED");
    // 重复同步终态幂等，不重复入账。
    const syncedAgain = await syncRefund(fake.prisma, config, tenant, first.id, "admin-1");
    expect(syncedAgain.status).toBe("SUCCEEDED");
    expect(fake.tables.payment[0].refundedMinor).toBe(400);
    expect(fake.tables.outboxEvent).toHaveLength(1);

    const syncedSecond = await syncRefund(fake.prisma, config, tenant, second.id, "admin-1");
    expect(syncedSecond.status).toBe("SUCCEEDED");
    expect(fake.tables.payment[0]).toMatchObject({ refundedMinor: 1000, status: "REFUNDED" });
    expect(fake.tables.order[0].status).toBe("REFUNDED");
  });

  it("同幂等键并发回放同一退款单，只提交网关一次", async () => {
    const fake = createFakePrisma();
    seedPaidPayment(fake);
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        refundPaymentWithMeta(fake.prisma, config, tenant, {
          paymentId: "payment-1",
          amountMinor: 500,
          idempotencyKey: "refund-key-dup-1",
          actorUserId: "admin-1",
        }),
      ),
    );
    expect(new Set(results.map((item) => item.refund.id)).size).toBe(1);
    expect(results.filter((item) => item.submitted)).toHaveLength(1);
    expect(fake.tables.refund).toHaveLength(1);
    expect(fake.tables.refund[0].attemptCount).toBe(1);
    // 同键不同金额冲突，不静默回放。
    await expect(
      refundPayment(fake.prisma, config, tenant, {
        paymentId: "payment-1",
        amountMinor: 501,
        idempotencyKey: "refund-key-dup-1",
        actorUserId: "admin-1",
      }),
    ).rejects.toThrowError(/不同的退款请求/);
  });

  it("网关超时记 UNKNOWN 并占用额度，查退款收敛成功；账务此前不变", async () => {
    const fake = createFakePrisma();
    seedPaidPayment(fake, { scenario: "refund_timeout_unknown" });
    const refund = await refundPayment(fake.prisma, config, tenant, {
      paymentId: "payment-1",
      amountMinor: 1000,
      idempotencyKey: "refund-key-timeout",
      actorUserId: "admin-1",
    });
    expect(refund.status).toBe("UNKNOWN");
    expect(refund.failureCode).toBe("SIMULATED_REFUND_TIMEOUT");
    expect(fake.tables.payment[0]).toMatchObject({ refundedMinor: 0, status: "PAID" });
    expect(fake.tables.order[0].status).toBe("PAID");
    // UNKNOWN 占用全额额度，防重复退款。
    await expect(
      refundPayment(fake.prisma, config, tenant, {
        paymentId: "payment-1",
        amountMinor: 1,
        idempotencyKey: "refund-key-after-unknown",
        actorUserId: "admin-1",
      }),
    ).rejects.toThrowError(/超过可退金额/);
    const synced = await syncRefund(fake.prisma, config, tenant, refund.id, "admin-1");
    expect(synced.status).toBe("SUCCEEDED");
    expect(fake.tables.payment[0]).toMatchObject({ refundedMinor: 1000, status: "REFUNDED" });
  });

  it("网关明确拒绝记 FAILED 并释放额度，可用新幂等键重试", async () => {
    const fake = createFakePrisma();
    seedPaidPayment(fake, { scenario: "refund_failed" });
    const failed = await refundPayment(fake.prisma, config, tenant, {
      paymentId: "payment-1",
      amountMinor: 1000,
      idempotencyKey: "refund-key-failed",
      actorUserId: "admin-1",
    });
    expect(failed.status).toBe("FAILED");
    expect(fake.tables.payment[0]).toMatchObject({ refundedMinor: 0, status: "PAID" });
    // 切换为正常场景后新键可退全额（额度已释放）。
    fake.tables.paymentProviderConfig[0].config = { integrationMode: "SIMULATED" };
    const retried = await refundPayment(fake.prisma, config, tenant, {
      paymentId: "payment-1",
      amountMinor: 1000,
      idempotencyKey: "refund-key-retry",
      actorUserId: "admin-1",
    });
    expect(retried.status).toBe("PROCESSING");
  });

  it("真实联调 BLOCKED 的退款记 FAILED 并释放额度，不误占", async () => {
    const fake = createFakePrisma();
    seedPaidPayment(fake);
    fake.tables.paymentProviderConfig[0].config = {};
    const refund = await refundPayment(fake.prisma, config, tenant, {
      paymentId: "payment-1",
      amountMinor: 1000,
      idempotencyKey: "refund-key-blocked",
      actorUserId: "admin-1",
    });
    expect(refund.status).toBe("FAILED");
    expect(refund.failureCode).toBe("REAL_INTEGRATION_BLOCKED");
  });

  it("取消仅限 CREATED；人工裁定收敛 UNKNOWN 且终态不可改判", async () => {
    const fake = createFakePrisma();
    seedPaidPayment(fake, { scenario: "refund_timeout_unknown" });
    fake.seed("refund", [
      {
        id: "refund-created",
        tenantId: "tenant-1",
        orderId: "order-1",
        paymentId: "payment-1",
        amountMinor: 100,
        currency: "CNY",
        status: "CREATED",
        idempotencyKey: "refund-key-created",
        stateVersion: 0,
        attemptCount: 0,
      },
    ]);
    const cancelled = await cancelRefund(fake.prisma, tenant, "refund-created", "admin-1");
    expect(cancelled.status).toBe("CANCELLED");
    expect((await cancelRefund(fake.prisma, tenant, "refund-created", "admin-1")).status).toBe(
      "CANCELLED",
    );

    const unknown = await refundPayment(fake.prisma, config, tenant, {
      paymentId: "payment-1",
      amountMinor: 900,
      idempotencyKey: "refund-key-manual",
      actorUserId: "admin-1",
    });
    expect(unknown.status).toBe("UNKNOWN");
    await expect(cancelRefund(fake.prisma, tenant, unknown.id, "admin-1")).rejects.toThrowError(
      /不能取消/,
    );
    const resolved = await resolveRefundManually(fake.prisma, tenant, unknown.id, {
      outcome: "FAILED",
      note: "线下核实网关未受理",
      actorUserId: "admin-1",
    });
    expect(resolved.status).toBe("FAILED");
    await expect(
      resolveRefundManually(fake.prisma, tenant, unknown.id, {
        outcome: "SUCCEEDED",
        note: "改判",
        actorUserId: "admin-1",
      }),
    ).rejects.toThrowError(/不能人工改判/);
  });

  it("退款回调验签、幂等与金额一致性", async () => {
    const fake = createFakePrisma();
    seedPaidPayment(fake);
    const refund = await refundPayment(fake.prisma, config, tenant, {
      paymentId: "payment-1",
      amountMinor: 1000,
      idempotencyKey: "refund-key-callback",
      actorUserId: "admin-1",
    });
    expect(refund.status).toBe("PROCESSING");
    const provider = fake.tables.paymentProviderConfig[0] as never;
    const adapter = new AlipayPaymentAdapter({ simulated: true, secret: SECRET });
    const payload: PaymentWebhookPayload = {
      eventId: "refund-evt-1",
      eventType: "refund.succeeded",
      orderNo: "LLX-P3-ORDER-1",
      paymentId: "payment-1",
      providerTradeId: "sim_alipay_payment-1",
      amountMinor: 1000,
      currency: "CNY",
      merchantId: "sim-merchant",
      occurredAt: new Date().toISOString(),
      refundId: refund.id,
      providerRefundId: refund.providerRefundId ?? undefined,
    };
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = adapter.signCallback(payload, timestamp);
    await expect(
      processRefundCallback(fake.prisma, config, tenant, provider, payload, "00".repeat(32), timestamp),
    ).rejects.toMatchObject({ code: "INVALID_SIGNATURE" });
    const first = await processRefundCallback(
      fake.prisma, config, tenant, provider, payload, signature, timestamp,
    );
    expect(first).toMatchObject({ duplicate: false, status: "PROCESSED", refundId: refund.id });
    expect(fake.tables.refund[0].status).toBe("SUCCEEDED");
    expect(fake.tables.payment[0]).toMatchObject({ refundedMinor: 1000, status: "REFUNDED" });
    const replay = await processRefundCallback(
      fake.prisma, config, tenant, provider, payload, signature, timestamp,
    );
    expect(replay.duplicate).toBe(true);
    expect(fake.tables.outboxEvent).toHaveLength(1);
    // 金额不一致的回调拒绝且不改账。
    const badPayload = { ...payload, eventId: "refund-evt-2", amountMinor: 1 };
    const badSignature = adapter.signCallback(badPayload, timestamp);
    await expect(
      processRefundCallback(fake.prisma, config, tenant, provider, badPayload, badSignature, timestamp),
    ).rejects.toMatchObject({ code: "REFUND_CALLBACK_MISMATCH" });
  });
});
