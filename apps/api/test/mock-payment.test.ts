import { describe, expect, it } from "vitest";
import { MockPaymentAdapter } from "../src/payment/mock.js";

const secret = "12345678901234567890123456789012";

describe("MockPaymentAdapter", () => {
  it("缺少 testSecret 时拒绝回调", async () => {
    const adapter = new MockPaymentAdapter(secret);
    await expect(
      adapter.verifyWebhook(
        {},
        {
          orderId: "order-1",
          tradeId: "trade-1",
          amountMinor: 100,
          currency: "CNY",
          eventId: "event-1",
        },
      ),
    ).rejects.toThrow();
  });

  it("错误密钥时拒绝回调", async () => {
    const adapter = new MockPaymentAdapter(secret);
    await expect(
      adapter.verifyWebhook(
        {},
        {
          testSecret: "wrong-secret-wrong-secret-wrong",
          orderId: "order-1",
          tradeId: "trade-1",
          amountMinor: 100,
          currency: "CNY",
          eventId: "event-1",
        },
      ),
    ).rejects.toThrow("Invalid mock webhook secret");
  });

  it("正确密钥时返回结构化回调结果", async () => {
    const adapter = new MockPaymentAdapter(secret);
    await expect(
      adapter.verifyWebhook(
        {},
        {
          testSecret: secret,
          orderId: "order-1",
          tradeId: "trade-1",
          amountMinor: 100,
          currency: "CNY",
          eventId: "event-1",
          status: "PAID",
        },
      ),
    ).resolves.toMatchObject({ verified: true, status: "PAID", amountMinor: 100 });
  });
});
