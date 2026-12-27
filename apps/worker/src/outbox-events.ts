/**
 * Worker 已知的 Outbox 事件类型注册表。
 *
 * API 侧每新增一种 outboxEvent.create 的 eventType，必须同步登记到
 * 这里，否则 Worker 会按「未知事件」抛错、重试满 5 次后进死信
 * （payment.qr_proof_submitted 曾因此整批死信）。
 * 处理本身在 API 侧 /internal/outbox/:id/process：
 * - 订单/支付类事件生成客户邮件与管理员 Telegram 通知；
 * - 其余已登记事件为业务留痕事件，API 侧无通知消费者时按
 *   skipped 完成，不进死信。
 * test.fail 是死信演练事件，故意不登记、由 Worker 直接抛错。
 */
export const KNOWN_OUTBOX_EVENT_TYPES = [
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
  // 客户提交扫码付款凭证：通知客户等待核验、提醒管理员核对到账。
  "payment.qr_proof_submitted",
  "support.ticket_replied",
  "shipment.updated",
  "central.fulfillment_updated",
  "test.ping",
] as const;

export type KnownOutboxEventType = (typeof KNOWN_OUTBOX_EVENT_TYPES)[number];

const known = new Set<string>(KNOWN_OUTBOX_EVENT_TYPES);

export function isKnownOutboxEventType(eventType: string): boolean {
  return known.has(eventType);
}
