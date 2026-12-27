import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type {
  PaymentAdapter,
  PaymentCreateInput,
  PaymentCreateResult,
  PaymentQueryResult,
  PaymentRefundInput,
  PaymentRefundResult,
  PaymentWebhookResult,
} from "@llx/contracts";

const mockWebhookSchema = z.object({
  testSecret: z.string().min(1),
  orderId: z.string().min(1),
  tradeId: z.string().min(1),
  amountMinor: z.number().int().nonnegative(),
  currency: z.string().length(3),
  eventId: z.string().min(1),
  status: z.enum(["PENDING", "PAID", "FAILED"]).default("PAID"),
});

function secretsEqual(actual: string, expected: string): boolean {
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);
  return (
    actualBuffer.length === expectedBuffer.length &&
    timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

/**
 * Development-only adapter. It must never be enabled for real funds.
 */
export class MockPaymentAdapter implements PaymentAdapter {
  readonly code = "mock";

  constructor(private readonly mockSecret: string) {
    if (mockSecret.length < 32) {
      throw new Error("MockPaymentAdapter requires a mock payment secret of at least 32 characters");
    }
  }

  async create(input: PaymentCreateInput): Promise<PaymentCreateResult> {
    const checkoutUrl = new URL(input.returnUrl);
    checkoutUrl.searchParams.set("mock", "1");
    checkoutUrl.searchParams.set("orderId", input.orderId);
    return {
      providerTradeId: `mock_${input.orderId}`,
      checkoutUrl: checkoutUrl.toString(),
    };
  }

  async verifyWebhook(
    _headers: Record<string, string>,
    body: unknown,
  ): Promise<PaymentWebhookResult> {
    const parsed = mockWebhookSchema.parse(body);
    if (!secretsEqual(parsed.testSecret, this.mockSecret)) {
      throw new Error("Invalid mock webhook secret");
    }
    return {
      verified: true,
      orderId: parsed.orderId,
      providerTradeId: parsed.tradeId,
      amountMinor: parsed.amountMinor,
      currency: parsed.currency,
      eventId: parsed.eventId,
      status: parsed.status,
    };
  }

  async query(providerTradeId: string): Promise<PaymentQueryResult> {
    return { providerTradeId, status: "PENDING" };
  }

  async refund(input: PaymentRefundInput): Promise<PaymentRefundResult> {
    return {
      providerRefundId: `mock_refund_${input.idempotencyKey}`,
      status: "PENDING",
    };
  }
}
