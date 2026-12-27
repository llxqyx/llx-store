import type { Tenant } from "@prisma/client";
import { beforeEach, describe, expect, it } from "vitest";
import type { ApiConfig } from "../src/config.js";
import {
  AlipayPaymentAdapter,
  clearSimulatedPaymentStoreForTests,
  type PaymentWebhookPayload,
} from "../src/payment-adapters.js";
import {
  nextRefundRetryAt,
  processRefundCallback,
  reconcileAllDueRefunds,
  reconcileDueRefunds,
  REFUND_RECONCILE_MAX_ATTEMPTS,
  refundPayment,
  refundRetryDelayMs,
  resolveRefundManually,
} from "../src/refund-service.js";
import { encryptSecret } from "../src/secret.js";
import { createFakePrisma, type FakePrisma } from "./helpers/fake-prisma.js";
import { testKeyring } from "./helpers/test-config.js";

/**
 * 退款 Worker 对账调度（nextRetryAt）与支付/退款状态竞合。
 * 假库逻辑口径：抢占条件更新在假库为同步匹配，真实行锁/CAS
 * 并发证据见 phase3-payment-refund.pg.test.ts（隔离 PostgreSQL）。
 * 模拟网关仅为隔离验证，不代表真实渠道已联调。
 */

const SECRET = "simulated-signing-secret-0123456789abcdef";
const config = {
  nodeEnv: "test",
  dataEncryptionKeyring: testKeyring(),
  mockPaymentSecret: SECRET,
} as unknown as ApiConfig;
const tenant = { id: "tenant-1" } as Tenant;

beforeEach(() => {
  clearSimulatedPaymentStoreForTests();
});

function seedPaidPayment(fake: FakePrisma, scenario?: string) {
  fake.seed("tenant", [
    { id: "tenant-1", slug: "shop-1", name: "甲店", mode: "INDEPENDENT", status: "ACTIVE" },
  ]);
  fake.seed("paymentProviderConfig", [
    {
      id: "provider-1",
      tenantId: "tenant-1",
      code: "alipay-sim",
      name: "支付宝（模拟）",
      type: "ALIPAY",
      enabled: true,
      merchantId: "sim-merchant",
      config: {
        integrationMode: "SIMULATED",
        ...(scenario ? { simulatedScenario: scenario } : {}),
      },
      encryptedSecret: encryptSecret(SECRET, testKeyring(), "payment-provider-secret"),
    },
  ]);
  fake.seed("order", [
    {
      id: "order-1",
      tenantId: "tenant-1",
      orderNo: "LLX-RC-ORDER-1",
      status: "PAID",
      totalMinor: 1000,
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
      amountMinor: 1000,
      refundedMinor: 0,
      currency: "CNY",
      status: "PAID",
      idempotencyKey: "pay-key-1",
    },
  ]);
}

function seedRefund(fake: FakePrisma, overrides: Record<string, unknown> = {}) {
  fake.seed("refund", [
    {
      id: "refund-1",
      tenantId: "tenant-1",
      orderId: "order-1",
      paymentId: "payment-1",
      amountMinor: 1000,
      currency: "CNY",
      status: "UNKNOWN",
      idempotencyKey: "refund-key-seed-1",
      stateVersion: 2,
      attemptCount: 1,
      nextRetryAt: new Date(Date.now() - 60_000),
      updatedAt: new Date(Date.now() - 600_000),
      ...overrides,
    },
  ]);
}

describe("退款对账退避与上限", () => {
  it("退避 5/10/20/40 分钟封顶 60 分钟，达上限停自动调度", () => {
    expect(refundRetryDelayMs(1)).toBe(5 * 60_000);
    expect(refundRetryDelayMs(2)).toBe(10 * 60_000);
    expect(refundRetryDelayMs(3)).toBe(20 * 60_000);
    expect(refundRetryDelayMs(4)).toBe(40 * 60_000);
    expect(refundRetryDelayMs(5)).toBe(60 * 60_000);
    expect(refundRetryDelayMs(99)).toBe(60 * 60_000);
    const now = new Date("2026-12-26T00:00:00Z");
    expect(nextRefundRetryAt("UNKNOWN", 1, now)?.getTime()).toBe(now.getTime() + 5 * 60_000);
    expect(nextRefundRetryAt("PROCESSING", 1, now)).not.toBeNull();
    expect(nextRefundRetryAt("PENDING", 1, now)).not.toBeNull();
    expect(nextRefundRetryAt("SUCCEEDED", 1, now)).toBeNull();
    expect(nextRefundRetryAt("CREATED", 0, now)).toBeNull();
    expect(nextRefundRetryAt("UNKNOWN", REFUND_RECONCILE_MAX_ATTEMPTS, now)).toBeNull();
  });

  it("提交后 PROCESSING 即排 nextRetryAt，未到期不查、到期对账收敛成功", async () => {
    const fake = createFakePrisma();
    seedPaidPayment(fake);
    const refund = await refundPayment(fake.prisma, config, tenant, {
      paymentId: "payment-1",
      amountMinor: 1000,
      idempotencyKey: "refund-key-rc-1",
      actorUserId: "admin-1",
    });
    expect(refund.status).toBe("PROCESSING");
    expect(refund.nextRetryAt).not.toBeNull();
    expect(refund.nextRetryAt!.getTime()).toBeGreaterThan(Date.now());

    const early = await reconcileDueRefunds(fake.prisma, config, tenant);
    expect(early).toMatchObject({ scanned: 0, claimed: 0 });
    expect(fake.tables.payment[0].refundedMinor).toBe(0);

    fake.tables.refund[0].nextRetryAt = new Date(Date.now() - 1000);
    const due = await reconcileDueRefunds(fake.prisma, config, tenant);
    expect(due).toMatchObject({ scanned: 1, claimed: 1, succeeded: 1, errors: 0 });
    expect(fake.tables.refund[0]).toMatchObject({ status: "SUCCEEDED", nextRetryAt: null });
    expect(fake.tables.payment[0]).toMatchObject({ refundedMinor: 1000, status: "REFUNDED" });
    expect(fake.tables.outboxEvent).toHaveLength(1);
  });

  it("UNKNOWN 对账仍未知：按退避重排 nextRetryAt 且额度继续占用", async () => {
    const fake = createFakePrisma();
    seedPaidPayment(fake, "query_unknown");
    seedRefund(fake);
    const before = Date.now();
    const result = await reconcileDueRefunds(fake.prisma, config, tenant);
    expect(result).toMatchObject({ scanned: 1, claimed: 1, stillPending: 1 });
    const row = fake.tables.refund[0];
    expect(row.status).toBe("UNKNOWN");
    expect(row.attemptCount).toBe(2);
    // attemptCount=2 -> 10 分钟退避（容忍执行耗时）。
    expect(row.nextRetryAt.getTime()).toBeGreaterThanOrEqual(before + 10 * 60_000 - 5000);
    expect(fake.tables.payment[0]).toMatchObject({ refundedMinor: 0, status: "PAID" });
    await expect(
      refundPayment(fake.prisma, config, tenant, {
        paymentId: "payment-1",
        amountMinor: 1,
        idempotencyKey: "refund-key-rc-blocked",
        actorUserId: "admin-1",
      }),
    ).rejects.toThrowError(/超过可退金额/);
  });

  it("达上限停自动调度并留痕，不查网关、不释放额度", async () => {
    const fake = createFakePrisma();
    seedPaidPayment(fake);
    seedRefund(fake, { attemptCount: REFUND_RECONCILE_MAX_ATTEMPTS });
    const result = await reconcileDueRefunds(fake.prisma, config, tenant);
    expect(result).toMatchObject({ scanned: 1, claimed: 0, exhausted: 1 });
    expect(fake.tables.refund[0]).toMatchObject({ status: "UNKNOWN", nextRetryAt: null });
    expect(
      fake.tables.paymentLog.some((log: any) => log.event === "refund.reconcile_exhausted"),
    ).toBe(true);
    // 再跑一轮：存量空 nextRetryAt 陈旧行仍被扫描但不重复留痕、不查网关。
    const again = await reconcileDueRefunds(fake.prisma, config, tenant);
    expect(again.claimed).toBe(0);
    expect(
      fake.tables.paymentLog.filter((log: any) => log.event === "refund.reconcile_exhausted"),
    ).toHaveLength(1);
    await expect(
      refundPayment(fake.prisma, config, tenant, {
        paymentId: "payment-1",
        amountMinor: 1,
        idempotencyKey: "refund-key-rc-exhausted",
        actorUserId: "admin-1",
      }),
    ).rejects.toThrowError(/超过可退金额/);
  });

  it("存量空 nextRetryAt：陈旧补查、新鲜不查；CREATED/终态不扫描", async () => {
    const fake = createFakePrisma();
    seedPaidPayment(fake, "query_unknown");
    seedRefund(fake, { nextRetryAt: null, updatedAt: new Date() });
    expect((await reconcileDueRefunds(fake.prisma, config, tenant)).scanned).toBe(0);
    fake.tables.refund[0].updatedAt = new Date(Date.now() - 600_000);
    expect((await reconcileDueRefunds(fake.prisma, config, tenant)).scanned).toBe(1);

    const fake2 = createFakePrisma();
    seedPaidPayment(fake2);
    seedRefund(fake2, { status: "CREATED", attemptCount: 0 });
    fake2.seed("refund", [
      {
        id: "refund-done",
        tenantId: "tenant-1",
        orderId: "order-1",
        paymentId: "payment-1",
        amountMinor: 1,
        currency: "CNY",
        status: "SUCCEEDED",
        idempotencyKey: "refund-key-done",
        stateVersion: 3,
        attemptCount: 2,
        nextRetryAt: new Date(Date.now() - 1000),
        updatedAt: new Date(Date.now() - 600_000),
      },
    ]);
    expect((await reconcileDueRefunds(fake2.prisma, config, tenant)).scanned).toBe(0);
  });

  it("全租户调度只跑 ACTIVE 店铺并汇总", async () => {
    const fake = createFakePrisma();
    seedPaidPayment(fake, "query_unknown");
    seedRefund(fake);
    fake.seed("tenant", [
      { id: "tenant-off", slug: "off", name: "停用店", mode: "INDEPENDENT", status: "SUSPENDED" },
    ]);
    const all = await reconcileAllDueRefunds(fake.prisma, config);
    expect(all.tenants).toBe(1);
    expect(all.totals).toMatchObject({ scanned: 1, claimed: 1, stillPending: 1 });
  });
});

describe("支付退款状态竞合", () => {
  it("多 Worker 并发对账同一退款：只抢占一次、只入账一次", async () => {
    const fake = createFakePrisma();
    seedPaidPayment(fake);
    const refund = await refundPayment(fake.prisma, config, tenant, {
      paymentId: "payment-1",
      amountMinor: 1000,
      idempotencyKey: "refund-key-race-1",
      actorUserId: "admin-1",
    });
    fake.tables.refund[0].nextRetryAt = new Date(Date.now() - 1000);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => reconcileDueRefunds(fake.prisma, config, tenant)),
    );
    expect(results.reduce((sum, item) => sum + item.claimed, 0)).toBe(1);
    expect(results.reduce((sum, item) => sum + item.succeeded, 0)).toBe(1);
    expect(fake.tables.refund[0].status).toBe("SUCCEEDED");
    expect(fake.tables.payment[0].refundedMinor).toBe(1000);
    expect(fake.tables.outboxEvent).toHaveLength(1);
    expect(refund.id).toBe(fake.tables.refund[0].id);
  });

  it("退款回调与 Worker 对账竞合：终态只入账一次", async () => {
    const fake = createFakePrisma();
    seedPaidPayment(fake);
    const refund = await refundPayment(fake.prisma, config, tenant, {
      paymentId: "payment-1",
      amountMinor: 1000,
      idempotencyKey: "refund-key-race-2",
      actorUserId: "admin-1",
    });
    fake.tables.refund[0].nextRetryAt = new Date(Date.now() - 1000);
    const provider = fake.tables.paymentProviderConfig[0] as never;
    const adapter = new AlipayPaymentAdapter({ simulated: true, secret: SECRET });
    const payload: PaymentWebhookPayload = {
      eventId: "refund-race-evt-1",
      eventType: "refund.succeeded",
      orderNo: "LLX-RC-ORDER-1",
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
    await Promise.all([
      reconcileDueRefunds(fake.prisma, config, tenant),
      processRefundCallback(fake.prisma, config, tenant, provider, payload, signature, timestamp),
      processRefundCallback(fake.prisma, config, tenant, provider, payload, signature, timestamp),
    ]);
    expect(fake.tables.refund[0].status).toBe("SUCCEEDED");
    expect(fake.tables.payment[0]).toMatchObject({ refundedMinor: 1000, status: "REFUNDED" });
    expect(fake.tables.order[0].status).toBe("REFUNDED");
    expect(fake.tables.outboxEvent).toHaveLength(1);
  });

  it("人工裁定与成功回调竞合：先到终态为准，不双重入账", async () => {
    const fake = createFakePrisma();
    seedPaidPayment(fake, "refund_timeout_unknown");
    const refund = await refundPayment(fake.prisma, config, tenant, {
      paymentId: "payment-1",
      amountMinor: 1000,
      idempotencyKey: "refund-key-race-3",
      actorUserId: "admin-1",
    });
    expect(refund.status).toBe("UNKNOWN");
    const provider = fake.tables.paymentProviderConfig[0] as never;
    const adapter = new AlipayPaymentAdapter({ simulated: true, secret: SECRET });
    const payload: PaymentWebhookPayload = {
      eventId: "refund-race-evt-2",
      eventType: "refund.succeeded",
      orderNo: "LLX-RC-ORDER-1",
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
    const settled = await Promise.allSettled([
      resolveRefundManually(fake.prisma, tenant, refund.id, {
        outcome: "FAILED",
        note: "线下核实未退",
        actorUserId: "admin-1",
      }),
      processRefundCallback(fake.prisma, config, tenant, provider, payload, signature, timestamp),
    ]);
    const finalStatus = fake.tables.refund[0].status;
    expect(["SUCCEEDED", "FAILED"]).toContain(finalStatus);
    if (finalStatus === "SUCCEEDED") {
      expect(fake.tables.payment[0].refundedMinor).toBe(1000);
      expect(fake.tables.outboxEvent).toHaveLength(1);
    } else {
      expect(fake.tables.payment[0].refundedMinor).toBe(0);
      expect(fake.tables.outboxEvent).toHaveLength(0);
    }
    // 至少一方成功收敛；另一方或幂等返回或冲突拒绝，不得双双改账。
    expect(settled.some((item) => item.status === "fulfilled")).toBe(true);
    expect(fake.tables.refund[0].nextRetryAt).toBeNull();
  });
});
