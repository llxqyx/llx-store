import type { PaymentProviderConfig, Prisma, PrismaClient, Refund, RefundStatus, Tenant } from "@prisma/client";
import type { ApiConfig } from "./config.js";
import { withTenantTransaction } from "./db.js";
import { AppError, badRequest, conflict, notFound } from "./errors.js";
import {
  assertOrderTransition,
  canTransitionOrder,
  recordOrderEvent,
  releaseOrderReservation,
} from "./order-service.js";
import {
  adapterForProviderConfig,
  type PaymentAdapter,
  type PaymentWebhookPayload,
  type RefundResult,
} from "./payment-adapters.js";
import { processRefundClawback } from "./refund-clawback-service.js";

/**
 * 退款状态机（8 态）与防重复/防超额退款。
 *
 * 状态语义：
 * - CREATED    已创建并预留可退额度，尚未提交网关（可取消）；
 * - SUBMITTING 已由唯一请求 CAS 抢占提交权，正在调用网关；
 * - PROCESSING 网关已受理，处理中；
 * - PENDING    待回调或人工确认；
 * - UNKNOWN    网关调用超时/异常，结果未知，额度继续占用，须查退款对账；
 * - SUCCEEDED  退款成功（终态，已入账：支付单/订单/回收/Outbox 同事务）；
 * - FAILED     网关明确拒绝或确定性失败（终态，释放预留额度）；
 * - CANCELLED  提交前取消（终态，释放预留额度）。
 *
 * 防超额：创建退款时先对 Payment 行加锁（SELECT ... FOR UPDATE），在同一
 * 事务内按「已成功 + 预留中（CREATED/SUBMITTING/PROCESSING/PENDING/
 * UNKNOWN）」核算剩余额度并落 CREATED 预留单，之后才在事务外调用网关。
 * 并发退款因此串行核算，合计永不超过支付金额；数据库 CHECK
 * （refundedMinor <= amountMinor）为最后一道兜底。
 *
 * 防重复：(tenantId, idempotencyKey) 唯一约束 + 同键同内容回放同一退款单；
 * 提交权由 stateVersion CAS 抢占，只有抢占者调用网关；网关侧以退款幂等键
 * 确定性生成退款号，(tenantId, providerRefundId) 唯一约束兜底；
 * 成功入账由状态 CAS 保证只执行一次，Outbox 带 dedupeKey。
 *
 * 异常隔离：网关调用在数据库事务之外。确定性拒绝（400/409/422/501，
 * 含真实联调 BLOCKED）记 FAILED 并释放额度；超时/未知异常记 UNKNOWN
 * 并继续占用额度，不改动支付单/订单账务，靠查退款（sync）或管理员
 * 人工裁定（resolve）收敛，绝不因异常自动重试提交造成重复退款。
 */

export const REFUND_STATUSES: RefundStatus[] = [
  "CREATED",
  "SUBMITTING",
  "PROCESSING",
  "PENDING",
  "UNKNOWN",
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
];

export const REFUND_TRANSITIONS: Record<RefundStatus, RefundStatus[]> = {
  CREATED: ["SUBMITTING", "CANCELLED", "FAILED"],
  SUBMITTING: ["PROCESSING", "PENDING", "UNKNOWN", "SUCCEEDED", "FAILED"],
  PROCESSING: ["PENDING", "UNKNOWN", "SUCCEEDED", "FAILED"],
  PENDING: ["PROCESSING", "UNKNOWN", "SUCCEEDED", "FAILED"],
  UNKNOWN: ["PROCESSING", "PENDING", "SUCCEEDED", "FAILED"],
  SUCCEEDED: [],
  FAILED: [],
  CANCELLED: [],
};

/** 占用可退额度的状态（已成功单独核算）。 */
export const REFUND_RESERVED_STATUSES: RefundStatus[] = [
  "CREATED",
  "SUBMITTING",
  "PROCESSING",
  "PENDING",
  "UNKNOWN",
];

export const REFUND_TERMINAL_STATUSES: RefundStatus[] = ["SUCCEEDED", "FAILED", "CANCELLED"];

/** Worker 自动查退款对账覆盖的非终态（CREATED 未提交、终态不查）。 */
export const REFUND_RECONCILE_STATUSES: RefundStatus[] = ["PROCESSING", "PENDING", "UNKNOWN"];

/**
 * 自动对账上限：attemptCount 计网关交互次数（提交 1 次 + 每次对账
 * 抢占 1 次）。达上限后停止自动调度（nextRetryAt 置空并留痕告警），
 * 额度继续占用，只能由管理员手动查退款或人工裁定收敛，绝不自动
 * 释放额度或自动重提退款。
 */
export const REFUND_RECONCILE_MAX_ATTEMPTS = 12;

/** 对账抢占租约：抢占者把 nextRetryAt 推到租约后，防多 Worker 重复查。 */
export const REFUND_RECONCILE_LEASE_MS = 3 * 60 * 1000;

/** 存量行 nextRetryAt 为空时，updatedAt 超过该时长视为到期补查。 */
export const REFUND_RECONCILE_STALE_MS = 5 * 60 * 1000;

/**
 * 对账退避：5/10/20/40 分钟后封顶 60 分钟。attemptCount 为已发生
 * 的网关交互次数；12 次上限下自动对账总窗口约 8 小时。
 */
export function refundRetryDelayMs(attemptCount: number): number {
  const step = Math.max(1, Math.min(attemptCount, 5));
  return Math.min(5 * 2 ** (step - 1), 60) * 60 * 1000;
}

/** 非终态结果的下一次自动对账时刻；达上限返回 null（停自动调度）。 */
export function nextRefundRetryAt(
  status: RefundStatus,
  attemptCount: number,
  now: Date = new Date(),
): Date | null {
  if (!REFUND_RECONCILE_STATUSES.includes(status)) return null;
  if (attemptCount >= REFUND_RECONCILE_MAX_ATTEMPTS) return null;
  return new Date(now.getTime() + refundRetryDelayMs(attemptCount));
}

export function canTransitionRefund(from: RefundStatus, to: RefundStatus): boolean {
  return from === to || REFUND_TRANSITIONS[from].includes(to);
}

export function assertRefundTransition(from: RefundStatus, to: RefundStatus): void {
  if (!canTransitionRefund(from, to)) {
    throw conflict(`退款状态不能从 ${from} 变更为 ${to}`);
  }
}

type Tx = Prisma.TransactionClient;

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    String((error as { code: unknown }).code) === "P2002"
  );
}

/** 锁定支付单行，串行化同一支付单的退款预留核算（真实 PostgreSQL 行锁）。 */
async function lockPaymentRow(tx: Tx, tenantId: string, paymentId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${paymentId} AND "tenantId" = ${tenantId} FOR UPDATE`;
}

export interface RefundAccounting {
  amountMinor: number;
  refundedMinor: number;
  succeededMinor: number;
  reservedMinor: number;
  remainingMinor: number;
}

/**
 * 退款核算口径：已退取 max(支付单 refundedMinor, 成功退款单合计)，
 * 存量漂移时取较大者保守核算，宁可少退不可超退。
 */
export async function refundAccountingInTx(
  tx: Tx,
  tenantId: string,
  payment: { id: string; amountMinor: number; refundedMinor: number },
): Promise<RefundAccounting> {
  const [succeeded, reserved] = await Promise.all([
    tx.refund.aggregate({
      where: { tenantId, paymentId: payment.id, status: "SUCCEEDED" },
      _sum: { amountMinor: true },
    }),
    tx.refund.aggregate({
      where: { tenantId, paymentId: payment.id, status: { in: REFUND_RESERVED_STATUSES } },
      _sum: { amountMinor: true },
    }),
  ]);
  const succeededMinor = succeeded._sum.amountMinor ?? 0;
  const reservedMinor = reserved._sum.amountMinor ?? 0;
  const refundedMinor = Math.max(payment.refundedMinor, succeededMinor);
  return {
    amountMinor: payment.amountMinor,
    refundedMinor,
    succeededMinor,
    reservedMinor,
    remainingMinor: payment.amountMinor - refundedMinor - reservedMinor,
  };
}

interface ReserveResult {
  refund: Refund;
  replayed: boolean;
  providerConfig: PaymentProviderConfig;
  providerTradeId: string;
  currency: string;
}

async function reserveRefund(
  prisma: PrismaClient,
  tenant: Tenant,
  input: {
    paymentId: string;
    amountMinor?: number;
    reason?: string;
    idempotencyKey: string;
    actorUserId: string;
  },
): Promise<ReserveResult> {
  try {
    return await withTenantTransaction(prisma, tenant.id, async (tx) => {
      await lockPaymentRow(tx, tenant.id, input.paymentId);
      const existing = await tx.refund.findUnique({
        where: { tenantId_idempotencyKey: { tenantId: tenant.id, idempotencyKey: input.idempotencyKey } },
      });
      const payment = await tx.payment.findFirst({
        where: { id: input.paymentId, tenantId: tenant.id },
        include: { providerConfig: true },
      });
      if (existing) {
        if (
          existing.paymentId !== input.paymentId ||
          (input.amountMinor !== undefined && existing.amountMinor !== input.amountMinor)
        ) {
          throw conflict("Idempotency-Key 已用于不同的退款请求");
        }
        if (!payment?.providerConfig) throw notFound("支付记录不存在");
        return {
          refund: existing,
          replayed: true,
          providerConfig: payment.providerConfig,
          providerTradeId: payment.providerTradeId ?? payment.id,
          currency: payment.currency,
        };
      }
      if (!payment?.providerConfig) throw notFound("支付记录不存在");
      if (payment.status !== "PAID" && payment.status !== "PARTIALLY_REFUNDED") {
        throw conflict("只有已支付或部分退款的支付单可以退款");
      }
      const accounting = await refundAccountingInTx(tx, tenant.id, payment);
      const amountMinor = input.amountMinor ?? accounting.remainingMinor;
      if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
        throw badRequest("退款金额必须为正整数（分）");
      }
      if (amountMinor > accounting.remainingMinor) {
        throw badRequest(
          `退款金额超过可退金额（可退 ${Math.max(accounting.remainingMinor, 0)} 分，含处理中预留 ${accounting.reservedMinor} 分）`,
        );
      }
      const created = await tx.refund.create({
        data: {
          tenantId: tenant.id,
          orderId: payment.orderId,
          paymentId: payment.id,
          amountMinor,
          currency: payment.currency,
          reason: input.reason,
          status: "CREATED",
          idempotencyKey: input.idempotencyKey,
        },
      });
      await tx.paymentLog.create({
        data: {
          tenantId: tenant.id,
          paymentId: payment.id,
          level: "info",
          event: "refund.created",
          message: "退款单已创建并预留可退额度",
          detail: { refundId: created.id, amountMinor, status: created.status },
        },
      });
      return {
        refund: created,
        replayed: false,
        providerConfig: payment.providerConfig,
        providerTradeId: payment.providerTradeId ?? payment.id,
        currency: payment.currency,
      };
    });
  } catch (error) {
    // 同幂等键并发打到不同支付单：唯一约束兜底后按回放/冲突处置。
    if (!isUniqueViolation(error)) throw error;
    const existing = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.refund.findUnique({
        where: { tenantId_idempotencyKey: { tenantId: tenant.id, idempotencyKey: input.idempotencyKey } },
      }),
    );
    if (!existing) throw error;
    if (
      existing.paymentId !== input.paymentId ||
      (input.amountMinor !== undefined && existing.amountMinor !== input.amountMinor)
    ) {
      throw conflict("Idempotency-Key 已用于不同的退款请求");
    }
    const payment = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.payment.findFirst({
        where: { id: input.paymentId, tenantId: tenant.id },
        include: { providerConfig: true },
      }),
    );
    if (!payment?.providerConfig) throw notFound("支付记录不存在");
    return {
      refund: existing,
      replayed: true,
      providerConfig: payment.providerConfig,
      providerTradeId: payment.providerTradeId ?? payment.id,
      currency: payment.currency,
    };
  }
}

/** CAS 状态流转：只有状态与版本都匹配的请求能推进，返回是否抢占成功。 */
async function casRefundStatus(
  tx: Tx,
  refund: Refund,
  to: RefundStatus,
  data: Prisma.RefundUpdateManyMutationInput = {},
): Promise<boolean> {
  assertRefundTransition(refund.status, to);
  const updated = await tx.refund.updateMany({
    where: { id: refund.id, tenantId: refund.tenantId, status: refund.status, stateVersion: refund.stateVersion },
    data: { ...data, status: to, stateVersion: { increment: 1 } },
  });
  return updated.count === 1;
}

interface OutcomeInput {
  status: RefundStatus;
  providerRefundId?: string | null;
  failureCode?: string | null;
  failureMessage?: string | null;
  actorUserId?: string;
  source: string;
  /** 渠道说明（如自有收款码退款待人工登记），落支付日志。 */
  notice?: string;
  manualPending?: boolean;
}

/**
 * 在事务内应用网关/回调/人工裁定结果。终态不可改写：重复应用同一
 * 终态直接返回既有退款单（幂等），冲突终态以先到者为准并记录日志。
 * 成功入账（支付单、订单、权益回收、Outbox、日志）与状态流转同事务，
 * CAS 保证并发下只入账一次。
 */
export async function applyRefundOutcomeInTx(
  tx: Tx,
  tenantId: string,
  refundId: string,
  outcome: OutcomeInput,
): Promise<Refund> {
  const initial = await tx.refund.findFirst({ where: { id: refundId, tenantId } });
  if (!initial) throw notFound("退款记录不存在");
  await lockPaymentRow(tx, tenantId, initial.paymentId);
  const refund = await tx.refund.findFirst({ where: { id: refundId, tenantId } });
  if (!refund) throw notFound("退款记录不存在");
  const payment = await tx.payment.findFirst({
    where: { id: refund.paymentId, tenantId },
    include: { order: true },
  });
  if (!payment) throw notFound("支付记录不存在");

  if (REFUND_TERMINAL_STATUSES.includes(refund.status)) {
    if (refund.status !== outcome.status) {
      await tx.paymentLog.create({
        data: {
          tenantId,
          paymentId: payment.id,
          level: "error",
          event: "refund.outcome_conflict",
          message: `退款已终态 ${refund.status}，忽略冲突结果 ${outcome.status}`,
          detail: { refundId: refund.id, source: outcome.source },
        },
      });
    }
    return refund;
  }
  if (refund.status === outcome.status && outcome.status !== "SUCCEEDED") {
    // 同状态重复通知（PROCESSING 回调重放、UNKNOWN 对账仍未知）：
    // 补网关退款号/失败信息，并按退避重排 nextRetryAt——否则
    // UNKNOWN→UNKNOWN 永远停在旧到期时刻被 Worker 每周期重复查，
    // 或存量空 nextRetryAt 永不被调度。达上限置空停自动调度。
    const nextRetryAt = nextRefundRetryAt(outcome.status, refund.attemptCount);
    const exhausted =
      REFUND_RECONCILE_STATUSES.includes(outcome.status) &&
      refund.attemptCount >= REFUND_RECONCILE_MAX_ATTEMPTS;
    const updated = await tx.refund.update({
      where: { id: refund.id },
      data: {
        providerRefundId: outcome.providerRefundId ?? refund.providerRefundId ?? undefined,
        failureCode: outcome.failureCode ?? refund.failureCode,
        failureMessage: outcome.failureMessage ?? refund.failureMessage,
        nextRetryAt,
      },
    });
    if (exhausted && refund.nextRetryAt !== null) {
      await tx.paymentLog.create({
        data: {
          tenantId,
          paymentId: payment.id,
          level: "error",
          event: "refund.reconcile_exhausted",
          message: `退款自动对账已达 ${REFUND_RECONCILE_MAX_ATTEMPTS} 次上限并停止调度，额度继续占用，请管理员手动查退款或人工裁定`,
          detail: { refundId: refund.id, status: outcome.status, attemptCount: refund.attemptCount },
        },
      });
    }
    return updated;
  }

  const terminal = REFUND_TERMINAL_STATUSES.includes(outcome.status);
  const claimed = await casRefundStatus(tx, refund, outcome.status, {
    providerRefundId: outcome.providerRefundId ?? refund.providerRefundId ?? undefined,
    failureCode: outcome.failureCode ?? null,
    failureMessage: outcome.failureMessage ?? null,
    completedAt: terminal ? new Date() : null,
    // PROCESSING/PENDING/UNKNOWN 一律排自动对账（退避/上限见
    // nextRefundRetryAt）；终态与 CREATED 不排。
    nextRetryAt: nextRefundRetryAt(outcome.status, refund.attemptCount),
  });
  if (!claimed) {
    // 并发请求已推进状态：返回最新状态，不重复入账。
    const current = await tx.refund.findFirst({ where: { id: refundId, tenantId } });
    if (!current) throw notFound("退款记录不存在");
    return current;
  }
  const updated = await tx.refund.findFirstOrThrow({ where: { id: refund.id, tenantId } });

  if (outcome.status !== "SUCCEEDED") {
    await tx.paymentLog.create({
      data: {
        tenantId,
        paymentId: payment.id,
        level: outcome.status === "FAILED" || outcome.status === "UNKNOWN" ? "error" : "info",
        event: `refund.${outcome.status.toLowerCase()}`,
        message:
          outcome.status === "FAILED"
            ? "退款被网关拒绝或确定性失败，预留额度已释放"
            : outcome.status === "UNKNOWN"
              ? "退款结果未知，额度继续占用，等待查退款对账"
              : outcome.manualPending
                ? (outcome.notice ?? "退款待人工登记，登记成功后自动同步状态")
                : "退款状态已更新",
        detail: {
          refundId: refund.id,
          amountMinor: refund.amountMinor,
          status: outcome.status,
          source: outcome.source,
          failureCode: outcome.failureCode ?? undefined,
          notice: outcome.notice ?? undefined,
          manualPending: outcome.manualPending ?? undefined,
        },
      },
    });
    return updated;
  }

  // 成功入账：核算口径与预留一致，refundedMinor 只增不减且不超支付金额。
  const accounting = await refundAccountingInTx(tx, tenantId, payment);
  const refundedMinor = Math.min(
    payment.amountMinor,
    Math.max(payment.refundedMinor + refund.amountMinor, accounting.succeededMinor),
  );
  const fullyRefunded = refundedMinor >= payment.amountMinor;
  await tx.payment.update({
    where: { id: payment.id },
    data: {
      refundedMinor,
      status: fullyRefunded ? "REFUNDED" : "PARTIALLY_REFUNDED",
    },
  });
  const toStatus = fullyRefunded ? "REFUNDED" : "PARTIALLY_REFUNDED";
  if (canTransitionOrder(payment.order.status, toStatus)) {
    assertOrderTransition(payment.order.status, toStatus);
    await tx.order.update({ where: { id: payment.orderId }, data: { status: toStatus } });
    await recordOrderEvent(tx, {
      tenantId,
      orderId: payment.orderId,
      fromStatus: payment.order.status,
      toStatus,
      actorType: outcome.actorUserId ? "USER" : "PAYMENT_GATEWAY",
      actorId: outcome.actorUserId,
      reason: refund.reason ?? "退款成功",
      detail: { refundId: refund.id, amountMinor: refund.amountMinor, source: outcome.source },
    });
    if (fullyRefunded && payment.order.status !== "FULFILLED") {
      await releaseOrderReservation(tx, tenantId, payment.orderId, "ORDER_REFUNDED_RELEASE");
    }
  } else {
    // 订单状态异常（如已取消但支付单已付）不阻断退款入账：
    // 资金账务优先，订单状态保持原样并留痕待人工核对。
    await tx.paymentLog.create({
      data: {
        tenantId,
        paymentId: payment.id,
        level: "error",
        event: "refund.order_status_conflict",
        message: `订单状态 ${payment.order.status} 不能流转到 ${toStatus}，退款已入账，订单状态未改动`,
        detail: { refundId: refund.id, orderId: payment.orderId, orderStatus: payment.order.status },
      },
    });
  }
  await processRefundClawback(tx, {
    tenantId,
    orderId: payment.orderId,
    refundId: refund.id,
    refundAmountMinor: refund.amountMinor,
    refundedMinorAfter: refundedMinor,
    paymentAmountMinor: payment.amountMinor,
  });
  await tx.outboxEvent.create({
    data: {
      tenantId,
      aggregateType: "ORDER",
      aggregateId: payment.orderId,
      eventType: fullyRefunded ? "order.refunded" : "order.partially_refunded",
      dedupeKey: `refund-succeeded:${refund.id}`,
      payload: { orderId: payment.orderId, refundId: refund.id, amountMinor: refund.amountMinor },
    },
  });
  await tx.paymentLog.create({
    data: {
      tenantId,
      paymentId: payment.id,
      level: "info",
      event: "refund.succeeded",
      message: "退款成功并已入账",
      detail: { refundId: refund.id, amountMinor: refund.amountMinor, source: outcome.source },
    },
  });
  return updated;
}

async function applyOutcome(
  prisma: PrismaClient,
  tenantId: string,
  refundId: string,
  outcome: OutcomeInput,
): Promise<Refund> {
  return withTenantTransaction(prisma, tenantId, (tx) =>
    applyRefundOutcomeInTx(tx, tenantId, refundId, outcome),
  );
}

/** 确定性失败（网关明确未受理）与未知结果（可能已受理）的分界。 */
function classifyGatewayError(error: unknown): {
  status: "FAILED" | "UNKNOWN";
  code: string;
  message: string;
  providerRefundId?: string;
} {
  if (error instanceof AppError) {
    const definitive = [400, 409, 422, 501].includes(error.statusCode);
    const details =
      error.details && typeof error.details === "object"
        ? (error.details as Record<string, unknown>)
        : {};
    return {
      status: definitive ? "FAILED" : "UNKNOWN",
      code: error.code,
      message: error.message,
      providerRefundId:
        typeof details.providerRefundId === "string" ? details.providerRefundId : undefined,
    };
  }
  return {
    status: "UNKNOWN",
    code: "REFUND_GATEWAY_ERROR",
    message: error instanceof Error ? error.message : "支付网关退款调用异常，结果未知",
  };
}

export interface RefundPaymentResult {
  refund: Refund;
  replayed: boolean;
  /** 本请求是否抢占到提交权并实际调用了网关。 */
  submitted: boolean;
}

export async function refundPaymentWithMeta(
  prisma: PrismaClient,
  config: ApiConfig,
  tenant: Tenant,
  input: {
    paymentId: string;
    amountMinor?: number;
    reason?: string;
    idempotencyKey: string;
    actorUserId: string;
  },
): Promise<RefundPaymentResult> {
  const reserved = await reserveRefund(prisma, tenant, input);
  const { refund } = reserved;
  if (refund.status !== "CREATED") {
    // 回放：处理中/终态直接返回既有退款单，不重复调用网关。
    return { refund, replayed: reserved.replayed, submitted: false };
  }
  // 抢占提交权（新建或崩溃恢复的回放都走这里，CAS 保证只有一个提交者）。
  const claimed = await withTenantTransaction(prisma, tenant.id, async (tx) => {
    const current = await tx.refund.findFirst({ where: { id: refund.id, tenantId: tenant.id } });
    if (!current || current.status !== "CREATED") return null;
    const ok = await casRefundStatus(tx, current, "SUBMITTING", {
      attemptCount: { increment: 1 },
      submittedAt: new Date(),
      // 网关退款请求号（支付宝 out_request_no）提交前落库并恒定：
      // 同一退款单重试/查退款以此定位，防生成多个请求号重复退款。
      providerRequestNo: current.providerRequestNo ?? current.id,
    });
    return ok ? tx.refund.findFirst({ where: { id: refund.id, tenantId: tenant.id } }) : null;
  });
  if (!claimed) {
    const current = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.refund.findFirstOrThrow({ where: { id: refund.id, tenantId: tenant.id } }),
    );
    return { refund: current, replayed: true, submitted: false };
  }

  const adapter: PaymentAdapter = adapterForProviderConfig(reserved.providerConfig, config);
  let result: RefundResult;
  try {
    result = await adapter.refund({
      providerTradeId: reserved.providerTradeId,
      amountMinor: claimed.amountMinor,
      currency: reserved.currency,
      reason: input.reason ?? claimed.reason ?? undefined,
      refundId: claimed.id,
      idempotencyKey: claimed.idempotencyKey,
      outTradeNo: claimed.paymentId,
    });
  } catch (error) {
    const classified = classifyGatewayError(error);
    const updated = await applyOutcome(prisma, tenant.id, claimed.id, {
      status: classified.status,
      providerRefundId: classified.providerRefundId,
      failureCode: classified.code,
      failureMessage: classified.message,
      actorUserId: input.actorUserId,
      source: "gateway_submit_error",
    });
    return { refund: updated, replayed: reserved.replayed, submitted: true };
  }
  const updated = await applyOutcome(prisma, tenant.id, claimed.id, {
    status: result.status,
    providerRefundId: result.providerRefundId,
    failureCode: result.failureCode ?? null,
    failureMessage: result.failureMessage ?? null,
    notice: result.notice,
    manualPending: result.manualPending,
    actorUserId: input.actorUserId,
    source: "gateway_submit",
  });
  return { refund: updated, replayed: reserved.replayed, submitted: true };
}

export async function refundPayment(
  prisma: PrismaClient,
  config: ApiConfig,
  tenant: Tenant,
  input: {
    paymentId: string;
    amountMinor?: number;
    reason?: string;
    idempotencyKey: string;
    actorUserId: string;
  },
): Promise<Refund> {
  return (await refundPaymentWithMeta(prisma, config, tenant, input)).refund;
}

async function loadRefundContext(
  prisma: PrismaClient,
  tenant: Tenant,
  refundId: string,
): Promise<{ refund: Refund; providerConfig: PaymentProviderConfig; providerTradeId: string }> {
  const refund = await withTenantTransaction(prisma, tenant.id, (tx) =>
    tx.refund.findFirst({ where: { id: refundId, tenantId: tenant.id } }),
  );
  if (!refund) throw notFound("退款记录不存在");
  const payment = await withTenantTransaction(prisma, tenant.id, (tx) =>
    tx.payment.findFirst({
      where: { id: refund.paymentId, tenantId: tenant.id },
      include: { providerConfig: true },
    }),
  );
  if (!payment?.providerConfig) throw notFound("支付记录不存在");
  return {
    refund,
    providerConfig: payment.providerConfig,
    providerTradeId: payment.providerTradeId ?? payment.id,
  };
}

/**
 * 查退款对账：向网关查询并收敛状态。网关异常只把状态推进到 UNKNOWN
 * 并返回退款单，不抛错、不释放额度、不重复提交。
 */
export async function syncRefund(
  prisma: PrismaClient,
  config: ApiConfig,
  tenant: Tenant,
  refundId: string,
  actorUserId?: string,
): Promise<Refund> {
  const context = await loadRefundContext(prisma, tenant, refundId);
  const { refund } = context;
  if (REFUND_TERMINAL_STATUSES.includes(refund.status)) return refund;
  if (refund.status === "CREATED") {
    throw conflict("退款尚未提交网关，不能查退款；请先提交或取消该退款单");
  }
  const adapter = adapterForProviderConfig(context.providerConfig, config);
  let result: RefundResult;
  try {
    result = await adapter.queryRefund({
      providerTradeId: context.providerTradeId,
      providerRefundId: refund.providerRefundId,
      refundId: refund.id,
      idempotencyKey: refund.idempotencyKey,
      outTradeNo: refund.paymentId,
    });
  } catch (error) {
    const classified = classifyGatewayError(error);
    return applyOutcome(prisma, tenant.id, refund.id, {
      status: "UNKNOWN",
      failureCode: classified.code,
      failureMessage: classified.message,
      actorUserId,
      source: "gateway_query_error",
    });
  }
  return applyOutcome(prisma, tenant.id, refund.id, {
    status: result.status,
    providerRefundId: result.providerRefundId,
    failureCode: result.failureCode ?? null,
    failureMessage: result.failureMessage ?? null,
    notice: result.notice,
    manualPending: result.manualPending,
    actorUserId,
    source: "gateway_query",
  });
}

export interface RefundReconcileResult {
  tenantId: string;
  scanned: number;
  claimed: number;
  skippedConcurrent: number;
  exhausted: number;
  succeeded: number;
  failed: number;
  stillPending: number;
  errors: number;
}

/**
 * Worker 退款对账调度（单租户一轮）：扫描 nextRetryAt 到期的
 * PROCESSING/PENDING/UNKNOWN（存量空值按 updatedAt 陈旧补查），
 * 逐单以 (status, stateVersion, nextRetryAt) 条件更新抢占租约并
 * 计一次 attemptCount，只有抢占者向网关查退款；并发 Worker/手动
 * 同步/回调竞合时输家跳过，入账仍由状态 CAS 保证只执行一次。
 * 单单异常不中断整轮；达上限的单停自动调度并留痕，不释放额度。
 */
export async function reconcileDueRefunds(
  prisma: PrismaClient,
  config: ApiConfig,
  tenant: Tenant,
  options: { now?: Date; limit?: number } = {},
): Promise<RefundReconcileResult> {
  const now = options.now ?? new Date();
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const result: RefundReconcileResult = {
    tenantId: tenant.id,
    scanned: 0,
    claimed: 0,
    skippedConcurrent: 0,
    exhausted: 0,
    succeeded: 0,
    failed: 0,
    stillPending: 0,
    errors: 0,
  };
  const due = await withTenantTransaction(prisma, tenant.id, (tx) =>
    tx.refund.findMany({
      where: {
        tenantId: tenant.id,
        status: { in: REFUND_RECONCILE_STATUSES },
        OR: [
          { nextRetryAt: { not: null, lte: now } },
          {
            nextRetryAt: null,
            updatedAt: { lte: new Date(now.getTime() - REFUND_RECONCILE_STALE_MS) },
          },
        ],
      },
      orderBy: [{ nextRetryAt: "asc" }, { updatedAt: "asc" }],
      take: limit,
    }),
  );
  result.scanned = due.length;
  for (const candidate of due) {
    try {
      if (candidate.attemptCount >= REFUND_RECONCILE_MAX_ATTEMPTS) {
        // 存量达上限行：清空调度并留痕一次（nextRetryAt 已空则不重复记）。
        const cleared = await withTenantTransaction(prisma, tenant.id, async (tx) => {
          const updated = await tx.refund.updateMany({
            where: {
              id: candidate.id,
              tenantId: tenant.id,
              status: candidate.status,
              stateVersion: candidate.stateVersion,
            },
            data: { nextRetryAt: null },
          });
          if (updated.count === 1 && candidate.nextRetryAt !== null) {
            await tx.paymentLog.create({
              data: {
                tenantId: tenant.id,
                paymentId: candidate.paymentId,
                level: "error",
                event: "refund.reconcile_exhausted",
                message: `退款自动对账已达 ${REFUND_RECONCILE_MAX_ATTEMPTS} 次上限并停止调度，额度继续占用，请管理员手动查退款或人工裁定`,
                detail: { refundId: candidate.id, status: candidate.status, attemptCount: candidate.attemptCount },
              },
            });
          }
          return updated.count;
        });
        if (cleared === 1) result.exhausted += 1;
        else result.skippedConcurrent += 1;
        continue;
      }
      const claimed = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.refund.updateMany({
          where: {
            id: candidate.id,
            tenantId: tenant.id,
            status: candidate.status,
            stateVersion: candidate.stateVersion,
            nextRetryAt: candidate.nextRetryAt,
          },
          data: {
            nextRetryAt: new Date(now.getTime() + REFUND_RECONCILE_LEASE_MS),
            attemptCount: { increment: 1 },
          },
        }),
      );
      if (claimed.count !== 1) {
        result.skippedConcurrent += 1;
        continue;
      }
      result.claimed += 1;
      const synced = await syncRefund(prisma, config, tenant, candidate.id);
      if (synced.status === "SUCCEEDED") result.succeeded += 1;
      else if (synced.status === "FAILED" || synced.status === "CANCELLED") result.failed += 1;
      else result.stillPending += 1;
    } catch {
      // 单单失败（如支付配置被删）不中断整轮；租约到期后下轮再试，
      // attemptCount 已计入，达上限自动停止并留痕。
      result.errors += 1;
    }
  }
  return result;
}

/** 全租户一轮对账（内部接口/Worker 调用）：仅 ACTIVE 店铺。 */
export async function reconcileAllDueRefunds(
  prisma: PrismaClient,
  config: ApiConfig,
  options: { now?: Date; limitPerTenant?: number } = {},
): Promise<{ tenants: number; totals: Omit<RefundReconcileResult, "tenantId">; perTenant: RefundReconcileResult[] }> {
  const tenants = await prisma.tenant.findMany({ where: { status: "ACTIVE" } });
  const perTenant: RefundReconcileResult[] = [];
  for (const tenant of tenants) {
    perTenant.push(
      await reconcileDueRefunds(prisma, config, tenant, {
        now: options.now,
        limit: options.limitPerTenant,
      }),
    );
  }
  const totals = {
    scanned: 0, claimed: 0, skippedConcurrent: 0, exhausted: 0,
    succeeded: 0, failed: 0, stillPending: 0, errors: 0,
  };
  for (const item of perTenant) {
    totals.scanned += item.scanned;
    totals.claimed += item.claimed;
    totals.skippedConcurrent += item.skippedConcurrent;
    totals.exhausted += item.exhausted;
    totals.succeeded += item.succeeded;
    totals.failed += item.failed;
    totals.stillPending += item.stillPending;
    totals.errors += item.errors;
  }
  return { tenants: tenants.length, totals, perTenant };
}

/** 提交前取消：仅 CREATED 可取消，释放预留额度；其余状态冲突。 */
export async function cancelRefund(
  prisma: PrismaClient,
  tenant: Tenant,
  refundId: string,
  actorUserId?: string,
): Promise<Refund> {
  const refund = await withTenantTransaction(prisma, tenant.id, (tx) =>
    tx.refund.findFirst({ where: { id: refundId, tenantId: tenant.id } }),
  );
  if (!refund) throw notFound("退款记录不存在");
  if (refund.status === "CANCELLED") return refund;
  if (refund.status !== "CREATED") {
    throw conflict(`退款状态 ${refund.status} 不能取消；处理中退款请查退款对账或人工裁定`);
  }
  return applyOutcome(prisma, tenant.id, refundId, {
    status: "CANCELLED",
    actorUserId,
    source: "admin_cancel",
  });
}

/**
 * 管理员人工裁定：网关长期 UNKNOWN/处理中且已线下核实到账或未退时，
 * 由有财务权限的管理员裁定成功/失败。裁定走同一入账事务并留痕，
 * 不绕过状态机与额度核算。
 */
export async function resolveRefundManually(
  prisma: PrismaClient,
  tenant: Tenant,
  refundId: string,
  input: { outcome: "SUCCEEDED" | "FAILED"; note: string; actorUserId: string },
): Promise<Refund> {
  const refund = await withTenantTransaction(prisma, tenant.id, (tx) =>
    tx.refund.findFirst({ where: { id: refundId, tenantId: tenant.id } }),
  );
  if (!refund) throw notFound("退款记录不存在");
  if (REFUND_TERMINAL_STATUSES.includes(refund.status)) {
    if (refund.status === input.outcome) return refund;
    throw conflict(`退款已终态 ${refund.status}，不能人工改判`);
  }
  if (refund.status === "CREATED") {
    throw conflict("退款尚未提交网关，请取消或先提交，不能人工裁定");
  }
  return applyOutcome(prisma, tenant.id, refundId, {
    status: input.outcome,
    failureCode: input.outcome === "FAILED" ? "MANUAL_RESOLVED_FAILED" : null,
    failureMessage: input.note,
    actorUserId: input.actorUserId,
    source: "admin_manual_resolve",
  });
}

/**
 * 退款回调处理（模拟渠道/未来真实渠道共用）：验签、商户/金额/币种/
 * 支付单一致性校验、WebhookEvent 幂等与退款状态推进同事务。
 * 验签失败抛 401，由路由层在独立事务写拒绝审计。
 */
export async function processRefundCallback(
  prisma: PrismaClient,
  config: ApiConfig,
  tenant: Tenant,
  provider: PaymentProviderConfig,
  payload: PaymentWebhookPayload,
  signature: string,
  timestamp: string,
): Promise<{ ok: true; duplicate: boolean; status: string; refundId: string }> {
  const adapter = adapterForProviderConfig(provider, config);
  const parsed = adapter.parseCallback(payload, signature, timestamp);
  if (!parsed) {
    throw new AppError(401, "INVALID_SIGNATURE", "退款回调签名无效或时间戳过期");
  }
  if (provider.merchantId && payload.merchantId !== provider.merchantId) {
    throw new AppError(400, "MERCHANT_MISMATCH", "退款回调商户号不匹配");
  }
  const outcomeStatus: RefundStatus =
    payload.eventType === "refund.succeeded"
      ? "SUCCEEDED"
      : payload.eventType === "refund.failed"
        ? "FAILED"
        : "PROCESSING";
  try {
    return await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existingEvent = await tx.webhookEvent.findUnique({
        where: {
          tenantId_provider_eventId: { tenantId: tenant.id, provider: provider.code, eventId: payload.eventId },
        },
      });
      const refund = await tx.refund.findFirst({
        where: {
          tenantId: tenant.id,
          ...(payload.refundId
            ? { id: payload.refundId }
            : { providerRefundId: payload.providerRefundId ?? "" }),
        },
        include: { payment: { include: { order: true } } },
      });
      if (!refund) throw notFound("退款记录不存在");
      if (
        refund.paymentId !== payload.paymentId ||
        refund.payment.order.orderNo !== payload.orderNo ||
        refund.amountMinor !== payload.amountMinor ||
        refund.currency !== payload.currency ||
        refund.payment.provider !== provider.code
      ) {
        throw new AppError(400, "REFUND_CALLBACK_MISMATCH", "退款回调金额、币种或支付单与退款单不一致");
      }
      if (existingEvent && (existingEvent.status === "PROCESSED" || existingEvent.status === "DUPLICATE")) {
        return { ok: true as const, duplicate: true, status: existingEvent.status, refundId: refund.id };
      }
      const event = existingEvent
        ? await tx.webhookEvent.update({
            where: { id: existingEvent.id },
            data: { status: "RECEIVED", signatureValid: true },
          })
        : await tx.webhookEvent.create({
            data: {
              tenantId: tenant.id,
              providerConfigId: provider.id,
              provider: provider.code,
              eventId: payload.eventId,
              eventType: payload.eventType,
              signatureValid: true,
              status: "RECEIVED",
              payloadHash: `refund:${refund.id}:${payload.eventId}`,
              detail: { refundId: refund.id, paymentId: payload.paymentId },
            },
          });
      const before = refund.status;
      const updated = await applyRefundOutcomeInTx(tx, tenant.id, refund.id, {
        status: outcomeStatus,
        providerRefundId: payload.providerRefundId ?? refund.providerRefundId,
        source: "gateway_callback",
      });
      const duplicate = before === updated.status && REFUND_TERMINAL_STATUSES.includes(before);
      await tx.webhookEvent.update({
        where: { id: event.id },
        data: { status: duplicate ? "DUPLICATE" : "PROCESSED", processedAt: new Date() },
      });
      return {
        ok: true as const,
        duplicate,
        status: duplicate ? "DUPLICATE" : "PROCESSED",
        refundId: refund.id,
      };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      // 并发同 eventId：另一请求已处理，按重复回调确认，不重复入账。
      const refund = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.refund.findFirst({
          where: {
            tenantId: tenant.id,
            ...(payload.refundId
              ? { id: payload.refundId }
              : { providerRefundId: payload.providerRefundId ?? "" }),
          },
          select: { id: true },
        }),
      );
      return { ok: true, duplicate: true, status: "DUPLICATE", refundId: refund?.id ?? payload.refundId ?? "" };
    }
    throw error;
  }
}
