import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  KNOWN_OUTBOX_EVENT_TYPES,
  isKnownOutboxEventType,
} from "../src/outbox-events.js";

// 回归：payment.qr_proof_submitted 未登记时 Worker 抛「未知 Outbox
// 事件类型」，重试 5 次后整批进死信。API 侧实际产生的事件类型
// 必须全部已登记；未知类型与死信演练事件仍应被拒绝。
describe("Outbox 事件注册表", () => {
  it("扫码付款凭证事件已登记，不再进死信", () => {
    assert.equal(isKnownOutboxEventType("payment.qr_proof_submitted"), true);
  });

  it("API 侧产生的全部事件类型均已登记", () => {
    for (const eventType of [
      "order.created",
      "order.paid",
      "order.processing",
      "order.fulfilled",
      "order.cancelled",
      "order.refunded",
      "order.partially_refunded",
      "order.expired",
      "order.exchange_created",
      "payment.succeeded",
      "payment.qr_proof_submitted",
      "support.ticket_replied",
      "shipment.updated",
      "central.fulfillment_updated",
    ]) {
      assert.equal(isKnownOutboxEventType(eventType), true, eventType);
    }
  });

  it("未知类型与 test.fail 不登记，注册表无重复", () => {
    assert.equal(isKnownOutboxEventType("payment.unknown"), false);
    assert.equal(isKnownOutboxEventType("test.fail"), false);
    assert.equal(isKnownOutboxEventType(""), false);
    assert.equal(
      new Set(KNOWN_OUTBOX_EVENT_TYPES).size,
      KNOWN_OUTBOX_EVENT_TYPES.length,
    );
  });
});
