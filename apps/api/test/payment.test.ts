import { describe, expect, it } from "vitest";
import { canTransitionOrder } from "../src/order-service.js";
import {
  epayMd5Signature,
  MockPaymentAdapter,
  signWebhookPayload,
  verifyWebhookSignature,
  type PaymentWebhookPayload,
} from "../src/payment-adapters.js";
import { decryptSecret, encryptSecret } from "../src/secret.js";
import { testKeyring } from "./helpers/test-config.js";

const payload: PaymentWebhookPayload = {
  eventId: "evt-1",
  eventType: "payment.succeeded",
  orderNo: "LLX202612240001",
  paymentId: "payment-1",
  providerTradeId: "mock_payment-1",
  amountMinor: 3582,
  currency: "CNY",
  merchantId: "mock-merchant",
  occurredAt: "2026-12-24T13:30:00.000Z",
};

describe("订单与支付基础", () => {
  it("订单状态机只允许合法流转", () => {
    expect(canTransitionOrder("PENDING_PAYMENT", "PAID")).toBe(true);
    expect(canTransitionOrder("PENDING_PAYMENT", "FULFILLED")).toBe(false);
    expect(canTransitionOrder("PAID", "PROCESSING")).toBe(true);
    expect(canTransitionOrder("CANCELLED", "PAID")).toBe(false);
    expect(canTransitionOrder("PARTIALLY_REFUNDED", "REFUNDED")).toBe(true);
  });

  it("支付回调 HMAC 签名可验证且拒绝篡改和过期时间戳", () => {
    const secret = "12345678901234567890123456789012";
    const timestamp = "1766583000";
    const signature = signWebhookPayload(payload, secret, timestamp);
    expect(
      verifyWebhookSignature(payload, secret, signature, timestamp, Number(timestamp) * 1000),
    ).toBe(true);
    expect(
      verifyWebhookSignature(
        { ...payload, amountMinor: 1 },
        secret,
        signature,
        timestamp,
        Number(timestamp) * 1000,
      ),
    ).toBe(false);
    expect(
      verifyWebhookSignature(payload, secret, signature, timestamp, Number(timestamp) * 1000 + 10 * 60 * 1000),
    ).toBe(false);
  });

  it("Mock 适配器要求强密钥并生成支付单", async () => {
    expect(() => new MockPaymentAdapter("short")).toThrow("at least 32");
    const adapter = new MockPaymentAdapter("12345678901234567890123456789012");
    const result = await adapter.createPayment({
      tenantId: "tenant-1",
      orderId: "order-1",
      orderNo: payload.orderNo,
      paymentId: payload.paymentId,
      amountMinor: payload.amountMinor,
      currency: "CNY",
      notifyUrl: "/v1/payments/webhooks/provider-1",
    });
    expect(result.providerTradeId).toBe("mock_payment-1");
    expect(result.checkoutUrl).toContain("/pay/mock");
  });

  it("支付密钥使用 AES-GCM 加密且不保存明文", () => {
    const encrypted = encryptSecret("provider-secret-value", testKeyring(), "payment-provider-secret");
    expect(encrypted).not.toContain("provider-secret-value");
    expect(decryptSecret(encrypted, testKeyring(), "payment-provider-secret")).toBe("provider-secret-value");
  });

  it("易支付 MD5 签名工具排除 sign 字段并按参数排序", () => {
    const signature = epayMd5Signature(
      { pid: "1001", out_trade_no: "ORDER1", money: "10.00", sign: "ignored", sign_type: "MD5" },
      "secret",
    );
    expect(signature).toHaveLength(32);
    expect(signature).toBe(
      epayMd5Signature({ money: "10.00", out_trade_no: "ORDER1", pid: "1001" }, "secret"),
    );
  });
});

import { QrCodePaymentAdapter } from "../src/payment-adapters.js";

describe("码支付", () => {
  it("返回收款码并生成待确认支付单", async () => {
    const adapter = new QrCodePaymentAdapter("https://example.com/qr.png");
    const result = await adapter.createPayment({
      tenantId: "tenant",
      orderId: "order",
      orderNo: "LLX1",
      paymentId: "pay1",
      amountMinor: 1000,
      currency: "CNY",
      notifyUrl: "/notify",
    });
    expect(result.checkoutUrl).toBe("https://example.com/qr.png");
    expect(result.providerTradeId).toBe("qr_pay1");
  });
});

describe("支付回调验签严格格式", () => {
  const secret = "12345678901234567890123456789012";
  const timestamp = "1766583000";
  const now = Number(timestamp) * 1000;
  const signature = signWebhookPayload(payload, secret, timestamp);

  it("拒绝变形签名：尾部附加非法字符、截断、非十六进制", () => {
    expect(verifyWebhookSignature(payload, secret, `${signature}zz`, timestamp, now)).toBe(false);
    expect(verifyWebhookSignature(payload, secret, signature.slice(0, 63), timestamp, now)).toBe(false);
    expect(verifyWebhookSignature(payload, secret, "z".repeat(64), timestamp, now)).toBe(false);
    expect(verifyWebhookSignature(payload, secret, "", timestamp, now)).toBe(false);
  });

  it("拒绝变形时间戳：空串、空格、小数、科学计数法", () => {
    for (const bad of ["", ` ${timestamp} `, `${timestamp}.0`, "1.766583e9", "-1766583000"]) {
      const sig = signWebhookPayload(payload, secret, bad);
      expect(verifyWebhookSignature(payload, secret, sig, bad, now)).toBe(false);
    }
  });
});
