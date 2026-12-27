import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Order, Payment, Prisma, QrPaymentState } from "@prisma/client";
import { AppError, conflict } from "./errors.js";
import { assertOrderTransition, recordOrderEvent } from "./order-service.js";
import { canonicalJson } from "./payment-adapters.js";
import { adjustPoints, pointsForAmount } from "./points-service.js";

type Tx = Prisma.TransactionClient;

/**
 * 扫码支付状态机与监听设备回调协议。
 *
 * 状态机（Payment.qrState，主状态 Payment.status 仍为账务口径）：
 *   AWAITING_SUBMISSION --客户提交凭证--> USER_SUBMITTED
 *   AWAITING_SUBMISSION --设备报告到账--> VERIFYING（客户未交凭证也可核验）
 *   USER_SUBMITTED      --设备认领/回调/管理员核验--> VERIFYING
 *   VERIFYING           --一致--> CONFIRMED（同事务 status=PAID 入账）
 *   VERIFYING           --不一致/过期/重复--> REVIEW_REQUIRED
 *   USER_SUBMITTED      --管理员标记/重复凭证--> REVIEW_REQUIRED
 *   REVIEW_REQUIRED     --设备再核验--> VERIFYING；--管理员确认--> CONFIRMED
 *   REVIEW_REQUIRED     --管理员拒绝--> REJECTED；--客户补交凭证--> USER_SUBMITTED
 *   USER_SUBMITTED/VERIFYING --管理员拒绝--> REJECTED
 *   REJECTED/EXPIRED    --设备报告到账/管理员重开--> REVIEW_REQUIRED
 *   AWAITING/USER_SUBMITTED/VERIFYING/REVIEW_REQUIRED --过期--> EXPIRED
 *   CONFIRMED 为终态：任何回调只能落 DUPLICATE/REVIEW_REQUIRED 事件，
 *   不得改写已确认状态（迁移 CHECK 约束兜底）。
 *
 * 四层幂等见迁移 20261226060000 头注释；本模块负责 L3 的 CAS 条件更新
 * （qrStateVersion）与 L4 的 outbox/积分去重键写入。
 */

export const qrPaymentTransitions: Record<QrPaymentState, QrPaymentState[]> = {
  AWAITING_SUBMISSION: ["USER_SUBMITTED", "VERIFYING", "REVIEW_REQUIRED", "EXPIRED"],
  USER_SUBMITTED: ["VERIFYING", "REVIEW_REQUIRED", "CONFIRMED", "REJECTED", "EXPIRED"],
  VERIFYING: ["USER_SUBMITTED", "REVIEW_REQUIRED", "CONFIRMED", "REJECTED", "EXPIRED"],
  REVIEW_REQUIRED: ["USER_SUBMITTED", "VERIFYING", "CONFIRMED", "REJECTED", "EXPIRED"],
  CONFIRMED: [],
  REJECTED: ["REVIEW_REQUIRED"],
  EXPIRED: ["REVIEW_REQUIRED"],
};

export function canTransitionQrState(from: QrPaymentState, to: QrPaymentState): boolean {
  return from === to || qrPaymentTransitions[from].includes(to);
}

/** 存量行 qrState 为空时按凭证推导（迁移回填前的兼容读法）。 */
export function effectiveQrState(payment: Pick<Payment, "qrState" | "qrReference" | "status">): QrPaymentState {
  if (payment.qrState) return payment.qrState;
  if (payment.status === "PAID" || payment.status === "PARTIALLY_REFUNDED" || payment.status === "REFUNDED") {
    return "CONFIRMED";
  }
  if (payment.status === "FAILED") return "REJECTED";
  return payment.qrReference ? "USER_SUBMITTED" : "AWAITING_SUBMISSION";
}

/**
 * 后台支付管理分类：前七类是支付单子状态，第八类“重复回调”不是
 * 支付单状态，而是存在 outcome=DUPLICATE 回调事件的支付单集合
 * （同一支付单可同时属于其状态类与重复回调类，计数不互斥）。
 */
export const QR_ADMIN_CATEGORIES = [
  "AWAITING_SUBMISSION",
  "USER_SUBMITTED",
  "VERIFYING",
  "REVIEW_REQUIRED",
  "CONFIRMED",
  "REJECTED",
  "EXPIRED",
  "DUPLICATE_CALLBACK",
] as const;
export type QrAdminCategory = (typeof QR_ADMIN_CATEGORIES)[number];

export const QR_ADMIN_CATEGORY_LABELS: Record<QrAdminCategory, string> = {
  AWAITING_SUBMISSION: "待付款",
  USER_SUBMITTED: "已提交",
  VERIFYING: "核验中",
  REVIEW_REQUIRED: "待人工复核",
  CONFIRMED: "已确认",
  REJECTED: "已拒绝",
  EXPIRED: "已过期",
  DUPLICATE_CALLBACK: "重复回调",
};

export type QrAdminAction = "APPROVE" | "REJECT" | "MARK_REVIEW" | "REOPEN";

/**
 * 后台可执行动作的服务端权威判定：只读财务（仅 finance.read）恒为
 * 空数组，前端据此隐藏写按钮，后端 review 接口仍独立要求
 * finance.manage 双重拦截。动作与状态的对应关系与 review 路由一致。
 */
export function qrAdminAllowedActions(
  state: QrPaymentState,
  canManageFinance: boolean,
): QrAdminAction[] {
  if (!canManageFinance) return [];
  switch (state) {
    case "USER_SUBMITTED":
    case "VERIFYING":
      return ["APPROVE", "REJECT", "MARK_REVIEW"];
    case "REVIEW_REQUIRED":
      return ["APPROVE", "REJECT"];
    case "REJECTED":
    case "EXPIRED":
      return ["REOPEN"];
    default:
      return [];
  }
}

export interface QrTransitionInput {
  tenantId: string;
  payment: Payment;
  to: QrPaymentState;
  actorType: string;
  actorId?: string;
  reason?: string;
  /** 与状态流转同事务写入的附加列（如 status/paidAt/qrReference）。 */
  data?: Omit<
    Prisma.PaymentUncheckedUpdateManyInput,
    "id" | "tenantId" | "orderId" | "providerConfigId"
  >;
  detail?: Record<string, unknown>;
}

/**
 * CAS 状态流转：条件更新 (id, tenantId, qrState, qrStateVersion)，
 * 并发下只有一方成功，另一方得到 409 QR_STATE_CONFLICT 后应重读处置，
 * 绝不盲目重试入账。每次流转写 PaymentLog(qr.state_changed) 审计。
 */
export async function transitionQrState(tx: Tx, input: QrTransitionInput): Promise<Payment> {
  const from = effectiveQrState(input.payment);
  if (!canTransitionQrState(from, input.to)) {
    throw new AppError(
      409,
      "QR_STATE_TRANSITION_INVALID",
      `扫码支付状态不能从 ${from} 变更为 ${input.to}`,
    );
  }
  const updated = await tx.payment.updateMany({
    where: {
      id: input.payment.id,
      tenantId: input.tenantId,
      qrState: input.payment.qrState,
      qrStateVersion: input.payment.qrStateVersion,
    },
    data: {
      ...input.data,
      qrState: input.to,
      qrStateVersion: { increment: 1 },
    },
  });
  if (updated.count !== 1) {
    throw new AppError(409, "QR_STATE_CONFLICT", "扫码支付状态已被并发修改，请刷新后重试");
  }
  await tx.paymentLog.create({
    data: {
      tenantId: input.tenantId,
      paymentId: input.payment.id,
      level: "info",
      event: "qr.state_changed",
      message: `扫码支付状态 ${from} -> ${input.to}`,
      detail: {
        from,
        to: input.to,
        version: input.payment.qrStateVersion + 1,
        actorType: input.actorType,
        actorId: input.actorId ?? null,
        reason: input.reason ?? null,
        ...(input.detail ?? {}),
      } as never,
    },
  });
  const refreshed = await tx.payment.findFirst({
    where: { id: input.payment.id, tenantId: input.tenantId },
  });
  if (!refreshed) throw conflict("支付单不存在");
  return refreshed;
}

/**
 * 确认到账入账（管理员确认与设备回调共用，调用方须已在同一租户事务内
 * 完成金额/备注/过期等一致性校验）：
 * CAS 流转 CONFIRMED + status=PAID、订单 PENDING_PAYMENT->PAID 条件更新、
 * 积分（dedupeKey）、订单事件、outbox（dedupeKey=order-paid:{orderId}）
 * 全部同事务；任一唯一约束冲突整体回滚，不产生半笔账务。
 */
export async function confirmQrPaymentInTx(
  tx: Tx,
  input: {
    tenantId: string;
    payment: Payment;
    order: Order;
    actorType: string;
    actorId?: string;
    reason: string;
    providerTradeId?: string;
    paidAt?: Date;
    reviewNote?: string;
  },
): Promise<Payment> {
  assertOrderTransition(input.order.status, "PAID");
  const paidAt = input.paidAt ?? new Date();
  const confirmed = await transitionQrState(tx, {
    tenantId: input.tenantId,
    payment: input.payment,
    to: "CONFIRMED",
    actorType: input.actorType,
    actorId: input.actorId,
    reason: input.reason,
    data: {
      status: "PAID",
      paidAt,
      providerTradeId: input.providerTradeId ?? input.payment.providerTradeId,
      qrReviewNote: input.reviewNote ?? input.payment.qrReviewNote,
      qrReviewedAt: paidAt,
      qrVerifyClaimedAt: null,
      qrVerifyClaimedByDeviceId: null,
      failureCode: null,
      failureMessage: null,
    },
    detail: { providerTradeId: input.providerTradeId ?? null },
  });
  const pointsEarned = input.order.userId ? pointsForAmount(input.order.totalMinor) : 0;
  const orderUpdated = await tx.order.updateMany({
    where: { id: input.order.id, tenantId: input.tenantId, status: "PENDING_PAYMENT" },
    data: { status: "PAID", paidAt, pointsEarned },
  });
  if (orderUpdated.count !== 1) {
    throw new AppError(409, "QR_ORDER_STATE_CONFLICT", "订单状态已被并发修改，确认到账已回滚");
  }
  if (input.order.userId && pointsEarned > 0) {
    await adjustPoints(tx, {
      tenantId: input.tenantId,
      userId: input.order.userId,
      points: pointsEarned,
      type: "ORDER_EARNED",
      orderId: input.order.id,
      description: `订单 ${input.order.orderNo} 消费积分`,
      dedupeKey: `order-points-earned:${input.order.id}`,
    });
  }
  await recordOrderEvent(tx, {
    tenantId: input.tenantId,
    orderId: input.order.id,
    fromStatus: input.order.status,
    toStatus: "PAID",
    actorType: input.actorType,
    actorId: input.actorId,
    reason: input.reason,
    detail: {
      paymentId: input.payment.id,
      qrReference: input.payment.qrReference,
      providerTradeId: input.providerTradeId ?? null,
    },
  });
  await tx.paymentLog.create({
    data: {
      tenantId: input.tenantId,
      paymentId: input.payment.id,
      level: "info",
      event: "qr.confirmed",
      message: input.reason,
      detail: { providerTradeId: input.providerTradeId ?? null } as never,
    },
  });
  await tx.outboxEvent.create({
    data: {
      tenantId: input.tenantId,
      aggregateType: "ORDER",
      aggregateId: input.order.id,
      eventType: "order.paid",
      dedupeKey: `order-paid:${input.order.id}`,
      payload: {
        orderId: input.order.id,
        orderNo: input.order.orderNo,
        paymentId: input.payment.id,
      },
    },
  });
  return confirmed;
}

/* ------------------------------------------------------------------ */
/* 监听设备 HMAC 回调协议                                              */
/* ------------------------------------------------------------------ */

/** 回调时间戳窗口（秒）：超出即拒绝，防捕获重放的时效边界。 */
export const QR_CALLBACK_TIMESTAMP_WINDOW_SECONDS = 300;
/** nonce 保留期（毫秒）：须大于时间戳窗口，过期后机会性清理。 */
export const QR_CALLBACK_NONCE_RETENTION_MS = 15 * 60 * 1000;
/** 设备核验认领有效期：超时未回调可被其他设备重新认领。 */
export const QR_VERIFY_CLAIM_TTL_MS = 10 * 60 * 1000;

export interface QrCallbackPayload {
  eventId: string;
  eventType: "qr_payment.received";
  paymentId?: string;
  orderNo?: string;
  providerTradeId: string;
  amountMinor: number;
  currency: string;
  /** 付款备注/客户自报流水号：须等于订单号或客户提交的 qrReference。 */
  reference: string;
  occurredAt: string;
}

/**
 * 签名串：`{timestamp}.{nonce}.{canonicalJson(payload)}`，HMAC-SHA256 hex。
 * 设备密钥为注册/轮换时一次性返回的随机串，服务端加密存储；
 * 签名、密钥与完整请求头绝不写入审计。
 */
export function signQrCallback(
  payload: QrCallbackPayload,
  secret: string,
  timestamp: string,
  nonce: string,
): string {
  return createHmac("sha256", secret)
    .update(`${timestamp}.${nonce}.${canonicalJson(payload)}`)
    .digest("hex");
}

export function verifyQrCallbackSignature(
  payload: QrCallbackPayload,
  secret: string,
  signature: string,
  timestamp: string,
  nonce: string,
): boolean {
  if (!/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = Buffer.from(signQrCallback(payload, secret, timestamp, nonce), "hex");
  const actual = Buffer.from(signature, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function qrCallbackTimestampExpired(timestamp: string, now = new Date()): boolean {
  if (!/^\d{1,12}$/.test(timestamp)) return true;
  const timestampMs = Number(timestamp) * 1000;
  return Math.abs(now.getTime() - timestampMs) > QR_CALLBACK_TIMESTAMP_WINDOW_SECONDS * 1000;
}

export function qrCallbackPayloadHash(payload: QrCallbackPayload): string {
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

export function hashQrNonce(nonce: string): string {
  return createHash("sha256").update(nonce).digest("hex");
}

/** 设备密钥：32 字节随机 base64url，仅注册/轮换响应中出现一次。 */
export function generateQrDeviceSecret(): string {
  return randomBytes(32).toString("base64url");
}

export function generateQrDeviceKeyId(secretVersion: number): string {
  return `qrk_v${secretVersion}_${randomBytes(9).toString("base64url")}`;
}
