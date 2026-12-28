import { createHash } from "node:crypto";
import type {
  Payment,
  PaymentProviderConfig,
  Prisma,
  PrismaClient,
  Tenant,
} from "@prisma/client";
import type { ApiConfig } from "./config.js";
import { withTenantTransaction } from "./db.js";
import { AppError } from "./errors.js";
import { processPaidOrderFulfillment } from "./fulfillment-service.js";
import { assertOrderTransition, recordOrderEvent } from "./order-service.js";
import {
  adapterForProviderConfig,
  LLX_PAY_PROVIDER_CODE,
  llxPayConfigMissing,
  LlxPayPaymentAdapter,
  parseLlxPayOutTradeNo,
  parseLlxPayProviderConfig,
  type LlxPayMode,
} from "./payment-adapters.js";
import {
  LlxPayApiError,
  provisionLlxPayMerchant,
  verifyLlxPayNotify,
  type LlxPayNotifyPayload,
} from "./payment/llx-pay/client.js";
import { adjustPoints, pointsForAmount } from "./points-service.js";
import { processResellerOrder } from "./reseller-service.js";
import { decryptSecret, encryptSecret } from "./secret.js";

/**
 * LLX Store 对接 LLX Pay（独立支付中心）的业务服务：
 * 支付成功通知入账、查单对账兜底、商户自动开通与状态汇总。
 *
 * 商户映射：总部/分站租户各对应一个 LLX Pay 商户（provider config
 * 按租户，code 固定 llx-pay）；商家不单独建 Pay 商户——商家订单走
 * 所在租户（平台）商户收款，商家归属由订单项快照与现有商家结算
 * 模型处理，避免商家自持支付凭证绕过平台结算与风控。
 *
 * TEST 隔离口径（mode=TEST，测试通道不产生真实资金）：
 * 现有财务统计以订单状态（PAID 起）与成功退款单为口径，支付成功
 * 本身不写 FinanceLedgerEntry（账本由分账/手工记账产生），无法在
 * 不改动全部统计口径的前提下把测试订单排除出正式财务。因此 TEST
 * 通知/对账只置支付单 PAID（method=llx-pay-test 标记），不改订单
 * 状态、不发积分、不写 order.paid outbox、不履约、不入账本；
 * 订单仍可走正式渠道支付。模式按支付单创建时锁定（method 标记），
 * 网关 TEST↔PROD 切换后迟到的通知/对账仍按创建模式处置：测试单
 * 永不因切 PROD 误入账，正式单不因切回 TEST 被吞。TEST 退款成功时退款单照常入账（支付单
 * 维度），后台销售统计排除 method=llx-pay-test 的退款（见
 * analytics 路由）。PROD 模式走与支付宝通知一致的完整入账路径。
 */

export const LLX_PAY_NOTIFY_PATH = "/v1/payments/llx-pay/notify";
/** 对账扫描：PENDING 超过该时长才主动查单（给通知留到达窗口）。 */
export const LLX_PAY_RECONCILE_MIN_AGE_MS = 5 * 60 * 1000;
/** 支付单有效期与下单 expiresAt 一致；超期未付关单并置 FAILED。 */
export const LLX_PAY_PAYMENT_TTL_MS = 30 * 60 * 1000;

/**
 * 支付单创建时锁定的模式：创建时 TEST 单 method=llx-pay-test，
 * PROD 单 method=alipay/wxpay（见支付路由）。通知/对账/后台查单
 * 一律以此为准，不看网关当前 mode——切 PROD 后迟到的测试单通知
 * 不能误入账发货，切回 TEST 后正式单到账也不能被当测试单吞掉。
 */
export function llxPayPaymentMode(payment: { method: string | null }): LlxPayMode {
  return payment.method === "llx-pay-test" ? "TEST" : "PROD";
}

/** 渠道代码与支付单模式是否冲突（TEST 通道只对应测试单）。 */
export function llxPayChannelMismatch(
  mode: LlxPayMode,
  channelCode: string | null | undefined,
): boolean {
  if (!channelCode) return false;
  return mode === "PROD" ? channelCode === "TEST" : channelCode !== "TEST";
}

/** 自有收款码渠道待核验事件（客户已提交凭证，等管理员在 LLX Pay 后台核验）。 */
export const LLX_PAY_PROOF_SUBMITTED_EVENTS = [
  "PAY_PROOF_SUBMITTED",
  "PAYMENT_PROOF_SUBMITTED",
  "PAY_PENDING_REVIEW",
] as const;

type Tx = Prisma.TransactionClient;

export function llxPayExternalRef(tenantId: string): string {
  return `llx-store-tenant:${tenantId}`;
}

export async function loadLlxPayProvider(
  prisma: PrismaClient,
  tenantId: string,
): Promise<PaymentProviderConfig | null> {
  return withTenantTransaction(prisma, tenantId, (tx) =>
    tx.paymentProviderConfig.findUnique({
      where: { tenantId_code: { tenantId, code: LLX_PAY_PROVIDER_CODE } },
    }),
  );
}

function llxPayAdapter(
  provider: PaymentProviderConfig,
  config: ApiConfig,
): LlxPayPaymentAdapter {
  const adapter = adapterForProviderConfig(provider, config);
  if (!(adapter instanceof LlxPayPaymentAdapter)) {
    throw new AppError(501, "LLX_PAY_CONFIG_INCOMPLETE", "LLX Pay 网关配置不可用");
  }
  return adapter;
}

/* ------------------------------------------------------------------ */
/* 支付成功入账（通知 / 对账 / 后台查单共用，幂等）                    */
/* ------------------------------------------------------------------ */

export interface LlxPayPaidOutcome {
  /** 本次是否新入账（false 为重复/已入账幂等确认）。 */
  applied: boolean;
  duplicate: boolean;
  testMode: boolean;
  /** PROD 新入账后需在事务外履约的订单；TEST 恒 null。 */
  fulfillOrderId: string | null;
}

class LlxPayPaidRejection extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * 在租户事务内把 LLX Pay 已支付结果应用到支付单（CAS PENDING→PAID）。
 * 调用方负责验签/查单可信来源与金额、商户核对；本函数再核对支付单
 * 归属与状态。TEST 只置支付单；PROD 同步置订单 PAID、积分、订单
 * 事件与 order.paid outbox（dedupeKey 兜底），履约由调用方事务外走
 * 现有 processPaidOrderFulfillment / processResellerOrder。
 */
async function applyLlxPayPaidInTx(
  tx: Tx,
  input: {
    tenant: Tenant;
    provider: PaymentProviderConfig;
    payment: Payment & { order: { id: string; orderNo: string; status: string; userId: string | null; totalMinor: number; expiresAt: Date | null } };
    mode: LlxPayMode;
    llxOrderNo: string | null;
    paidAt: Date;
    source: "notify" | "reconcile" | "admin_query";
    now: Date;
  },
): Promise<LlxPayPaidOutcome> {
  const { tenant, provider, payment, mode } = input;
  const testMode = mode === "TEST";
  if (payment.status === "PAID" || payment.status === "PARTIALLY_REFUNDED" || payment.status === "REFUNDED") {
    return { applied: false, duplicate: true, testMode, fulfillOrderId: null };
  }
  if (payment.status !== "PENDING") {
    throw new LlxPayPaidRejection("PAYMENT_NOT_PENDING");
  }
  if (!testMode && payment.order.status !== "PENDING_PAYMENT") {
    // 订单已被其它渠道支付：本单真实到账需人工核对退款，不重复入账。
    throw new LlxPayPaidRejection("ORDER_NOT_PAYABLE");
  }
  const paymentExpired =
    payment.expiresAt !== null && payment.expiresAt.getTime() < input.now.getTime();
  const orderExpired =
    payment.order.expiresAt !== null && payment.order.expiresAt.getTime() < input.now.getTime();
  if (paymentExpired || orderExpired) {
    // 过期到账只拒绝并审计，不复活已释放库存的订单（与支付宝通知同口径）。
    throw new LlxPayPaidRejection("ORDER_OR_PAYMENT_EXPIRED");
  }

  const claimed = await tx.payment.updateMany({
    where: { id: payment.id, tenantId: tenant.id, status: "PENDING" },
    data: {
      status: "PAID",
      paidAt: input.paidAt,
      llxPayOrderNo: input.llxOrderNo ?? payment.llxPayOrderNo,
      method: testMode ? "llx-pay-test" : payment.method,
    },
  });
  if (claimed.count !== 1) {
    return { applied: false, duplicate: true, testMode, fulfillOrderId: null };
  }

  if (testMode) {
    await tx.paymentLog.create({
      data: {
        tenantId: tenant.id,
        paymentId: payment.id,
        level: "info",
        event: "llx_pay.test_paid",
        message: "LLX Pay 测试通道支付成功（不产生真实资金，订单与账本未改动）",
        detail: {
          mode, source: input.source, llxOrderNo: input.llxOrderNo,
          orderNo: payment.order.orderNo, amountMinor: payment.amountMinor,
        } as never,
      },
    });
    return { applied: true, duplicate: false, testMode, fulfillOrderId: null };
  }

  assertOrderTransition(payment.order.status as never, "PAID");
  const pointsEarned = payment.order.userId ? pointsForAmount(payment.order.totalMinor) : 0;
  await tx.order.update({
    where: { id: payment.order.id },
    data: { status: "PAID", paidAt: input.paidAt, pointsEarned },
  });
  if (payment.order.userId && pointsEarned > 0) {
    await adjustPoints(tx, {
      tenantId: tenant.id,
      userId: payment.order.userId,
      points: pointsEarned,
      type: "ORDER_EARNED",
      orderId: payment.order.id,
      description: `订单 ${payment.order.orderNo} 消费积分`,
      dedupeKey: `order-points-earned:${payment.order.id}`,
    });
  }
  await recordOrderEvent(tx, {
    tenantId: tenant.id,
    orderId: payment.order.id,
    fromStatus: payment.order.status as never,
    toStatus: "PAID",
    actorType: "LLX_PAY_NOTIFY",
    actorId: provider.code,
    reason: "LLX Pay 支付成功确认",
    detail: { paymentId: payment.id, llxOrderNo: input.llxOrderNo, source: input.source },
  });
  await tx.paymentLog.create({
    data: {
      tenantId: tenant.id,
      paymentId: payment.id,
      level: "info",
      event: "llx_pay.paid",
      message: "LLX Pay 支付成功，订单已标记为已支付",
      detail: { mode, source: input.source, llxOrderNo: input.llxOrderNo } as never,
    },
  });
  await tx.outboxEvent.create({
    data: {
      tenantId: tenant.id,
      aggregateType: "ORDER",
      aggregateId: payment.order.id,
      eventType: "order.paid",
      dedupeKey: `order-paid:${payment.order.id}`,
      payload: { orderId: payment.order.id, orderNo: payment.order.orderNo, paymentId: payment.id },
    },
  });
  return { applied: true, duplicate: false, testMode, fulfillOrderId: payment.order.id };
}

async function fulfillLlxPayOrder(
  prisma: PrismaClient,
  config: ApiConfig,
  tenant: Tenant,
  orderId: string,
): Promise<void> {
  await processPaidOrderFulfillment(prisma, config, tenant, orderId);
  await processResellerOrder(prisma, tenant, orderId);
}

/* ------------------------------------------------------------------ */
/* 支付成功通知 POST /v1/payments/llx-pay/notify                       */
/* ------------------------------------------------------------------ */

export interface LlxPayNotifyOutcome {
  ack: boolean;
  httpStatus: number;
  duplicate: boolean;
  fulfillOrderId: string | null;
}

interface NotifyAuditContext {
  tenant: Tenant;
  providerConfigId: string | null;
  paymentId: string | null;
  payload: LlxPayNotifyPayload;
  rawBody: string;
}

function notifyEventFields(context: NotifyAuditContext, signatureValid: boolean) {
  const { payload } = context;
  return {
    tenantId: context.tenant.id,
    providerConfigId: context.providerConfigId,
    paymentId: context.paymentId,
    orderNo: String(payload.order_no).slice(0, 128),
    eventType: String(payload.event).slice(0, 64),
    outTradeNo: payload.out_trade_no ? String(payload.out_trade_no).slice(0, 128) : null,
    llxMerchantId: payload.merchant_id != null ? String(payload.merchant_id).slice(0, 64) : null,
    amountMinor:
      typeof payload.amount_fen === "number" && Number.isInteger(payload.amount_fen) && payload.amount_fen >= 0
        ? payload.amount_fen
        : null,
    signatureValid,
    payloadHash: createHash("sha256").update(context.rawBody).digest("hex"),
  };
}

async function persistLlxPayNotifyRejection(
  prisma: PrismaClient,
  context: NotifyAuditContext,
  rejection: { reason: string; httpStatus: number; signatureValid: boolean },
  retried = false,
): Promise<void> {
  const fields = notifyEventFields(context, rejection.signatureValid);
  const detail = { reason: rejection.reason, httpStatus: rejection.httpStatus };
  try {
    await withTenantTransaction(prisma, context.tenant.id, async (tx) => {
      const existing = await tx.llxPayNotifyEvent.findUnique({
        where: { orderNo_eventType: { orderNo: fields.orderNo, eventType: fields.eventType } },
      });
      if (existing) {
        if (existing.tenantId !== context.tenant.id) return;
        await tx.llxPayNotifyEvent.update({
          where: { id: existing.id },
          data: {
            // 已处理/已判重复的事件不因后续伪造重放被降级，只记尝试次数。
            status: existing.status === "RECEIVED" ? "REJECTED" : existing.status,
            signatureValid: existing.signatureValid || rejection.signatureValid,
            payloadHash: rejection.signatureValid ? fields.payloadHash : existing.payloadHash,
            paymentId: existing.paymentId ?? context.paymentId,
            providerConfigId: existing.providerConfigId ?? context.providerConfigId,
            attempts: { increment: 1 },
            detail: detail as never,
          },
        });
        return;
      }
      const event = await tx.llxPayNotifyEvent.create({
        data: { ...fields, status: "REJECTED", detail: detail as never },
      });
      if (context.paymentId) {
        await tx.paymentLog.create({
          data: {
            tenantId: context.tenant.id,
            paymentId: context.paymentId,
            level: "error",
            event: "llx_pay.notify_rejected",
            message: "LLX Pay 支付通知已拒绝",
            detail: { reason: rejection.reason, llxOrderNo: fields.orderNo } as never,
          },
        });
      }
      await tx.auditLog.create({
        data: {
          tenantId: context.tenant.id,
          actorType: "LLX_PAY_NOTIFY",
          actorId: fields.llxMerchantId,
          action: "payment.llx_pay_notify_rejected",
          targetType: "LlxPayNotifyEvent",
          targetId: event.id,
          detail: {
            reason: rejection.reason,
            llxOrderNo: fields.orderNo,
            outTradeNo: fields.outTradeNo,
            signatureValid: rejection.signatureValid,
          } as never,
        },
      });
    });
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { code: unknown }).code)
        : null;
    if (code === "P2002" && !retried) {
      return persistLlxPayNotifyRejection(prisma, context, rejection, true).catch(() => undefined);
    }
    if (code === "P2025") return;
    throw error;
  }
}

/**
 * 处理 LLX Pay 支付成功通知：定位支付单 → 取网关 secret 验签
 * （±300s，nonce=order_no）→ 核对商户/金额/状态 → 事件表幂等 +
 * CAS 入账。重复通知返回 ack=true（200 success）止重试。
 * 退款通知：LLX Pay 当前不发 REFUND_SUCCESS，收到未知事件验签后
 * 记录并 ack（不入账），退款以查退款对账为准。
 */
export async function processLlxPayNotify(
  prisma: PrismaClient,
  config: ApiConfig,
  tenant: Tenant,
  input: { rawBody: string; timestamp?: string; signature?: string; now?: Date },
): Promise<LlxPayNotifyOutcome> {
  const now = input.now ?? new Date();
  let payload: LlxPayNotifyPayload;
  try {
    payload = JSON.parse(input.rawBody) as LlxPayNotifyPayload;
  } catch {
    return { ack: false, httpStatus: 400, duplicate: false, fulfillOrderId: null };
  }
  if (!payload || typeof payload !== "object" || !payload.order_no || !payload.event) {
    return { ack: false, httpStatus: 400, duplicate: false, fulfillOrderId: null };
  }
  const auditContext: NotifyAuditContext = {
    tenant, providerConfigId: null, paymentId: null, payload, rawBody: input.rawBody,
  };
  const reject = async (reason: string, httpStatus: number, signatureValid: boolean) => {
    await persistLlxPayNotifyRejection(prisma, auditContext, { reason, httpStatus, signatureValid })
      .catch(() => undefined);
    return { ack: false, httpStatus, duplicate: false, fulfillOrderId: null };
  };

  const provider = await loadLlxPayProvider(prisma, tenant.id);
  if (!provider || provider.type !== "LLX_PAY") {
    return reject("PROVIDER_NOT_FOUND", 404, false);
  }
  auditContext.providerConfigId = provider.id;
  const parsed = parseLlxPayProviderConfig(provider.config, provider.merchantId, config.llxpApiBaseUrl);
  if (!provider.encryptedSecret || !parsed.credentialId || !parsed.llxMerchantId) {
    return reject("LLX_PAY_CONFIG_NOT_READY", 501, false);
  }
  let secret: string;
  try {
    secret = decryptSecret(provider.encryptedSecret, config.dataEncryptionKeyring, "payment-provider-secret");
  } catch {
    return reject("LLX_PAY_SECRET_UNAVAILABLE", 501, false);
  }

  // 定位支付单：out_trade_no 后缀为支付单 id，前缀须与订单号一致。
  const located = payload.out_trade_no ? parseLlxPayOutTradeNo(String(payload.out_trade_no)) : null;
  const payment = located
    ? await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.payment.findFirst({
          where: { id: located.paymentId, tenantId: tenant.id, providerConfigId: provider.id },
          include: { order: true },
        }),
      )
    : null;
  if (payment) auditContext.paymentId = payment.id;

  const signatureValid = verifyLlxPayNotify({
    secret,
    path: LLX_PAY_NOTIFY_PATH,
    timestamp: input.timestamp,
    signature: input.signature,
    rawBody: input.rawBody,
    orderNo: String(payload.order_no),
    now: now.getTime(),
  });
  if (!signatureValid) {
    return reject("INVALID_SIGNATURE_OR_TIMESTAMP", 401, false);
  }
  const isProofSubmitted = (LLX_PAY_PROOF_SUBMITTED_EVENTS as readonly string[]).includes(
    String(payload.event),
  );
  if (payload.event !== "PAY_SUCCESS" && !isProofSubmitted) {
    // 未知/退款类事件：验签已通过，记录后确认收悉，不入账。
    await persistLlxPayNotifyRejection(prisma, auditContext, {
      reason: `UNSUPPORTED_EVENT:${String(payload.event).slice(0, 40)}`,
      httpStatus: 200,
      signatureValid: true,
    }).catch(() => undefined);
    return { ack: true, httpStatus: 200, duplicate: false, fulfillOrderId: null };
  }
  if (!payment || !located || payment.order.orderNo !== located.orderNo) {
    return reject("PAYMENT_NOT_FOUND_OR_CROSS_TENANT", 404, true);
  }
  if (String(payload.merchant_id) !== parsed.llxMerchantId) {
    return reject("MERCHANT_MISMATCH", 400, true);
  }
  // 模式以支付单创建时锁定为准；渠道代码下发时再交叉核对，
  // PROD 单收到 TEST 通道结果一律拒绝，防测试单冒充正式到账。
  const paymentMode = llxPayPaymentMode(payment);
  if (llxPayChannelMismatch(paymentMode, payload.channel_code)) {
    return reject("CHANNEL_MODE_MISMATCH", 400, true);
  }
  if (isProofSubmitted) {
    if (
      typeof payload.amount_fen === "number" &&
      (payload.amount_fen !== payment.amountMinor || payment.currency !== "CNY")
    ) {
      return reject("AMOUNT_MISMATCH", 400, true);
    }
    return processLlxPayProofSubmitted(prisma, tenant, {
      auditContext,
      payment,
      mode: paymentMode,
      llxOrderNo: String(payload.order_no),
    });
  }
  if (payload.status !== "PAID") {
    return reject("STATUS_NOT_PAID", 400, true);
  }
  if (payload.amount_fen !== payment.amountMinor || payment.currency !== "CNY") {
    return reject("AMOUNT_MISMATCH", 400, true);
  }

  const fields = notifyEventFields(auditContext, true);
  try {
    const outcome = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.llxPayNotifyEvent.findUnique({
        where: { orderNo_eventType: { orderNo: fields.orderNo, eventType: fields.eventType } },
      });
      if (existing && existing.tenantId !== tenant.id) {
        throw new LlxPayPaidRejection("NOTIFY_EVENT_CONFLICT");
      }
      if (existing && (existing.status === "PROCESSED" || existing.status === "DUPLICATE")) {
        await tx.llxPayNotifyEvent.update({
          where: { id: existing.id },
          data: { attempts: { increment: 1 } },
        });
        return { ack: true, httpStatus: 200, duplicate: true, fulfillOrderId: null };
      }
      if (existing?.status === "REJECTED" && existing.signatureValid) {
        await tx.llxPayNotifyEvent.update({
          where: { id: existing.id },
          data: { attempts: { increment: 1 } },
        });
        return { ack: false, httpStatus: 400, duplicate: false, fulfillOrderId: null };
      }
      const event = existing
        ? await tx.llxPayNotifyEvent.update({
            where: { id: existing.id },
            data: {
              ...fields, status: "RECEIVED", attempts: { increment: 1 },
              detail: { outcome: "RECEIVED", mode: paymentMode, gatewayMode: parsed.mode } as never,
            },
          })
        : await tx.llxPayNotifyEvent.create({
            data: { ...fields, status: "RECEIVED", detail: { outcome: "RECEIVED", mode: paymentMode, gatewayMode: parsed.mode } as never },
          });
      const paidAt = payload.paid_at ? new Date(payload.paid_at) : now;
      const applied = await applyLlxPayPaidInTx(tx, {
        tenant,
        provider,
        payment,
        mode: paymentMode,
        llxOrderNo: String(payload.order_no),
        paidAt: Number.isNaN(paidAt.getTime()) ? now : paidAt,
        source: "notify",
        now,
      });
      await tx.llxPayNotifyEvent.update({
        where: { id: event.id },
        data: {
          status: applied.duplicate ? "DUPLICATE" : "PROCESSED",
          processedAt: new Date(),
          detail: {
            outcome: applied.duplicate ? "ALREADY_PAID" : paymentMode === "TEST" ? "TEST_PAID" : "PAID",
            mode: paymentMode,
            orderNo: payment.order.orderNo,
            paymentId: payment.id,
          } as never,
        },
      });
      return {
        ack: true,
        httpStatus: 200,
        duplicate: applied.duplicate,
        fulfillOrderId: applied.fulfillOrderId,
      };
    });
    return outcome;
  } catch (error) {
    if (error instanceof LlxPayPaidRejection) {
      return reject(error.reason, 409, true);
    }
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { code: unknown }).code)
        : null;
    if (code === "P2002") {
      // 并发同事件或 order.paid 去重键冲突：另一请求已入账，按重复确认。
      const existing = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.llxPayNotifyEvent.findUnique({
          where: { orderNo_eventType: { orderNo: fields.orderNo, eventType: fields.eventType } },
        }),
      ).catch(() => null);
      if (
        existing && existing.tenantId === tenant.id &&
        (existing.status === "PROCESSED" || existing.status === "DUPLICATE")
      ) {
        return { ack: true, httpStatus: 200, duplicate: true, fulfillOrderId: null };
      }
    }
    await persistLlxPayNotifyRejection(prisma, auditContext, {
      reason: "PROCESSING_FAILED", httpStatus: 500, signatureValid: true,
    }).catch(() => undefined);
    return { ack: false, httpStatus: 500, duplicate: false, fulfillOrderId: null };
  }
}

/**
 * 自有收款码待核验通知：只提醒、不入账。复用既有
 * payment.qr_proof_submitted outbox 事件——管理员已勾选的「扫码付款
 * 凭证待核验」渠道直接覆盖，客户收到等待核验邮件；dedupeKey 按
 * LLX Pay 订单号唯一，重复通知不重复提醒。TEST 单/已支付单不提醒
 * （支付成功另有 order.paid 通知，不重复）。
 */
async function processLlxPayProofSubmitted(
  prisma: PrismaClient,
  tenant: Tenant,
  input: {
    auditContext: NotifyAuditContext;
    payment: Payment & { order: { id: string; orderNo: string; status: string } };
    mode: LlxPayMode;
    llxOrderNo: string;
  },
): Promise<LlxPayNotifyOutcome> {
  const fields = notifyEventFields(input.auditContext, true);
  const shouldNotify = input.mode === "PROD" && input.payment.status === "PENDING";
  try {
    return await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.llxPayNotifyEvent.findUnique({
        where: { orderNo_eventType: { orderNo: fields.orderNo, eventType: fields.eventType } },
      });
      if (existing && existing.tenantId !== tenant.id) {
        return { ack: false, httpStatus: 409, duplicate: false, fulfillOrderId: null };
      }
      if (existing && (existing.status === "PROCESSED" || existing.status === "DUPLICATE")) {
        await tx.llxPayNotifyEvent.update({
          where: { id: existing.id },
          data: { attempts: { increment: 1 } },
        });
        return { ack: true, httpStatus: 200, duplicate: true, fulfillOrderId: null };
      }
      const event = existing
        ? await tx.llxPayNotifyEvent.update({
            where: { id: existing.id },
            data: { ...fields, status: "RECEIVED", attempts: { increment: 1 } },
          })
        : await tx.llxPayNotifyEvent.create({
            data: { ...fields, status: "RECEIVED" },
          });
      if (shouldNotify) {
        await tx.outboxEvent.create({
          data: {
            tenantId: tenant.id,
            aggregateType: "ORDER",
            aggregateId: input.payment.order.id,
            eventType: "payment.qr_proof_submitted",
            dedupeKey: `llx-pay-proof:${input.payment.id}:${input.llxOrderNo}`,
            payload: {
              orderId: input.payment.order.id,
              orderNo: input.payment.order.orderNo,
              paymentId: input.payment.id,
              provider: LLX_PAY_PROVIDER_CODE,
              llxOrderNo: input.llxOrderNo,
            },
          },
        });
        await tx.paymentLog.create({
          data: {
            tenantId: tenant.id,
            paymentId: input.payment.id,
            level: "info",
            event: "llx_pay.proof_submitted",
            message: "LLX Pay 自有收款码凭证已提交，等待管理员在 LLX Pay 后台核验到账",
            detail: { llxOrderNo: input.llxOrderNo, orderNo: input.payment.order.orderNo } as never,
          },
        });
      }
      await tx.llxPayNotifyEvent.update({
        where: { id: event.id },
        data: {
          status: "PROCESSED",
          processedAt: new Date(),
          detail: {
            outcome: shouldNotify ? "PROOF_SUBMITTED_NOTIFIED" : "PROOF_SUBMITTED_IGNORED",
            mode: input.mode,
            paymentStatus: input.payment.status,
          } as never,
        },
      });
      return { ack: true, httpStatus: 200, duplicate: !shouldNotify, fulfillOrderId: null };
    });
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { code: unknown }).code)
        : null;
    // outbox 去重键冲突 = 已提醒过，按重复确认止重试。
    if (code === "P2002") {
      return { ack: true, httpStatus: 200, duplicate: true, fulfillOrderId: null };
    }
    await persistLlxPayNotifyRejection(prisma, input.auditContext, {
      reason: "PROCESSING_FAILED", httpStatus: 500, signatureValid: true,
    }).catch(() => undefined);
    return { ack: false, httpStatus: 500, duplicate: false, fulfillOrderId: null };
  }
}

/* ------------------------------------------------------------------ */
/* 查单对账兜底（Worker 定时 + 后台查单修正共用）                      */
/* ------------------------------------------------------------------ */

export interface LlxPayReconcileResult {
  tenantId: string;
  scanned: number;
  paid: number;
  closed: number;
  stillPending: number;
  errors: number;
}

async function reconcileOnePayment(
  prisma: PrismaClient,
  config: ApiConfig,
  tenant: Tenant,
  provider: PaymentProviderConfig,
  payment: Payment & { order: { id: string; orderNo: string; status: string; userId: string | null; totalMinor: number; expiresAt: Date | null } },
  now: Date,
): Promise<"paid" | "closed" | "pending" | "error"> {
  const adapter = llxPayAdapter(provider, config);
  const outTradeNo = payment.providerTradeId;
  if (!outTradeNo) return "pending";
  const queried = await adapter.queryPayment(outTradeNo);
  const log = async (event: string, message: string, detail: Record<string, unknown>) => {
    await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.paymentLog.create({
        data: {
          tenantId: tenant.id, paymentId: payment.id,
          level: event.includes("failed") ? "error" : "info",
          event, message, detail: detail as never,
        },
      }),
    ).catch(() => undefined);
  };

  const paymentMode = llxPayPaymentMode(payment);
  if (queried.status === "PAID" && llxPayChannelMismatch(paymentMode, queried.channelCode)) {
    await log("llx_pay.reconcile_failed", "LLX Pay 对账渠道与支付单模式不一致，未入账", {
      mode: paymentMode, channelCode: queried.channelCode ?? null,
    });
    return "error";
  }
  if (queried.status === "PAID") {
    if (queried.amountMinor !== undefined && queried.amountMinor !== payment.amountMinor) {
      await log("llx_pay.reconcile_failed", "LLX Pay 对账金额与支付单不一致，未入账", {
        expectedAmountMinor: payment.amountMinor, actualAmountMinor: queried.amountMinor,
      });
      return "error";
    }
    try {
      const outcome = await withTenantTransaction(prisma, tenant.id, (tx) =>
        applyLlxPayPaidInTx(tx, {
          tenant, provider, payment, mode: paymentMode,
          llxOrderNo: queried.providerOrderNo ?? payment.llxPayOrderNo,
          paidAt: now, source: "reconcile", now,
        }),
      );
      if (outcome.fulfillOrderId) {
        await fulfillLlxPayOrder(prisma, config, tenant, outcome.fulfillOrderId);
      }
      await log("llx_pay.reconcile_paid", "LLX Pay 对账确认支付成功", {
        mode: paymentMode, duplicate: outcome.duplicate,
      });
      return "paid";
    } catch (error) {
      await log("llx_pay.reconcile_failed", "LLX Pay 对账入账被拒绝", {
        reason: error instanceof LlxPayPaidRejection ? error.reason : "PROCESSING_FAILED",
      });
      return "error";
    }
  }

  const expired =
    (payment.expiresAt !== null && payment.expiresAt.getTime() < now.getTime()) ||
    now.getTime() - payment.createdAt.getTime() > LLX_PAY_PAYMENT_TTL_MS;
  if (queried.status === "CLOSED" || (expired && queried.status === "PENDING") || (expired && queried.notFound)) {
    if (queried.status === "PENDING") {
      // 超时关单：先关支付中心订单再置本地 FAILED，防关单后又付款。
      const closeResult = await adapter.closePayment(outTradeNo).catch(() => ({ closed: false }));
      if (!closeResult.closed) {
        // 关单冲突可能意味着刚支付成功，下一轮对账/通知收敛。
        return "pending";
      }
    }
    const updated = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const claimed = await tx.payment.updateMany({
        where: { id: payment.id, tenantId: tenant.id, status: "PENDING" },
        data: {
          status: "FAILED",
          failureCode: queried.notFound ? "LLX_PAY_ORDER_NOT_FOUND" : "LLX_PAY_CLOSED_OR_EXPIRED",
          failureMessage: queried.notFound
            ? "LLX Pay 查无此单且已超期，支付单关闭"
            : "LLX Pay 订单已关闭或超时，支付单关闭",
        },
      });
      if (claimed.count === 1) {
        await tx.paymentLog.create({
          data: {
            tenantId: tenant.id, paymentId: payment.id, level: "info",
            event: "llx_pay.reconcile_closed",
            message: "LLX Pay 对账关闭超时/已关闭支付单",
            detail: { providerStatus: queried.status, notFound: Boolean(queried.notFound) } as never,
          },
        });
      }
      return claimed.count;
    });
    return updated === 1 ? "closed" : "pending";
  }
  return "pending";
}

export async function reconcileLlxPayPayments(
  prisma: PrismaClient,
  config: ApiConfig,
  tenant: Tenant,
  options: { now?: Date; limit?: number; minAgeMs?: number } = {},
): Promise<LlxPayReconcileResult> {
  const now = options.now ?? new Date();
  const result: LlxPayReconcileResult = {
    tenantId: tenant.id, scanned: 0, paid: 0, closed: 0, stillPending: 0, errors: 0,
  };
  const provider = await loadLlxPayProvider(prisma, tenant.id);
  if (!provider || provider.type !== "LLX_PAY") return result;
  const { complete } = llxPayConfigMissing({
    config: provider.config, merchantId: provider.merchantId,
    hasSecret: Boolean(provider.encryptedSecret), defaultBaseUrl: config.llxpApiBaseUrl,
  });
  if (!complete) return result;
  const payments = await withTenantTransaction(prisma, tenant.id, (tx) =>
    tx.payment.findMany({
      where: {
        tenantId: tenant.id,
        provider: LLX_PAY_PROVIDER_CODE,
        status: "PENDING",
        createdAt: { lt: new Date(now.getTime() - (options.minAgeMs ?? LLX_PAY_RECONCILE_MIN_AGE_MS)) },
      },
      orderBy: { createdAt: "asc" },
      take: options.limit ?? 50,
      include: { order: true },
    }),
  );
  for (const payment of payments) {
    result.scanned += 1;
    try {
      const outcome = await reconcileOnePayment(prisma, config, tenant, provider, payment, now);
      if (outcome === "paid") result.paid += 1;
      else if (outcome === "closed") result.closed += 1;
      else if (outcome === "error") result.errors += 1;
      else result.stillPending += 1;
    } catch {
      result.errors += 1;
    }
  }
  return result;
}

export async function reconcileAllLlxPayPayments(
  prisma: PrismaClient,
  config: ApiConfig,
  options: { now?: Date; limitPerTenant?: number } = {},
): Promise<{ tenants: number; totals: Omit<LlxPayReconcileResult, "tenantId">; perTenant: LlxPayReconcileResult[] }> {
  const tenants = await prisma.tenant.findMany({ where: { status: "ACTIVE" } });
  const perTenant: LlxPayReconcileResult[] = [];
  for (const tenant of tenants) {
    perTenant.push(await reconcileLlxPayPayments(prisma, config, tenant, {
      now: options.now, limit: options.limitPerTenant,
    }));
  }
  const totals = { scanned: 0, paid: 0, closed: 0, stillPending: 0, errors: 0 };
  for (const item of perTenant) {
    totals.scanned += item.scanned;
    totals.paid += item.paid;
    totals.closed += item.closed;
    totals.stillPending += item.stillPending;
    totals.errors += item.errors;
  }
  return { tenants: tenants.length, totals, perTenant };
}

/** 后台查单修正：主动查 LLX Pay 并把已支付结果应用到本地（幂等）。 */
export async function queryAndCorrectLlxPayPayment(
  prisma: PrismaClient,
  config: ApiConfig,
  tenant: Tenant,
  paymentId: string,
): Promise<{ providerStatus: string; localStatus: string; corrected: boolean }> {
  const provider = await loadLlxPayProvider(prisma, tenant.id);
  const payment = await withTenantTransaction(prisma, tenant.id, (tx) =>
    tx.payment.findFirst({
      where: { id: paymentId, tenantId: tenant.id },
      include: { order: true },
    }),
  );
  if (!provider || !payment) {
    throw new AppError(404, "NOT_FOUND", "LLX Pay 支付记录不存在");
  }
  const adapter = llxPayAdapter(provider, config);
  const queried = await adapter.queryPayment(payment.providerTradeId ?? payment.id);
  let corrected = false;
  if (queried.status === "PAID" && payment.status === "PENDING") {
    if (llxPayChannelMismatch(llxPayPaymentMode(payment), queried.channelCode)) {
      throw new AppError(409, "LLX_PAY_CHANNEL_MISMATCH", "LLX Pay 查单渠道与支付单模式不一致，未修正");
    }
    if (queried.amountMinor !== undefined && queried.amountMinor !== payment.amountMinor) {
      throw new AppError(409, "AMOUNT_MISMATCH", "LLX Pay 查单金额与支付单不一致，未修正");
    }
    const outcome = await withTenantTransaction(prisma, tenant.id, (tx) =>
      applyLlxPayPaidInTx(tx, {
        tenant, provider, payment, mode: llxPayPaymentMode(payment),
        llxOrderNo: queried.providerOrderNo ?? payment.llxPayOrderNo,
        paidAt: new Date(), source: "admin_query", now: new Date(),
      }),
    );
    corrected = outcome.applied;
    if (outcome.fulfillOrderId) {
      await fulfillLlxPayOrder(prisma, config, tenant, outcome.fulfillOrderId);
    }
  }
  const refreshed = await withTenantTransaction(prisma, tenant.id, (tx) =>
    tx.payment.findFirst({ where: { id: paymentId, tenantId: tenant.id }, select: { status: true } }),
  );
  return {
    providerStatus: queried.status,
    localStatus: refreshed?.status ?? payment.status,
    corrected,
  };
}

/* ------------------------------------------------------------------ */
/* 商户自动开通与状态                                                  */
/* ------------------------------------------------------------------ */

export interface LlxPayProvisionOutcome {
  ok: boolean;
  configured: boolean;
  created: boolean;
  llxMerchantId: string | null;
  credentialId: string | null;
  mode: LlxPayMode;
  enabled: boolean;
  reason?: string;
  message: string;
}

/**
 * 商家独立店铺子租户判定：商家域名解析回所在平台租户下单收款
 * （tenant.ts resolveHostShopContext），订单/支付/结算都在平台租户，
 * 商家子租户本身不承接订单，绝不能单独开通 LLX Pay 商户——否则
 * 商家会绕过平台结算与风控直接收款。分站租户同为子租户但无对应
 * Merchant 记录，正常开通自己的 Pay 商户。
 */
export async function isMerchantShopTenant(
  prisma: PrismaClient,
  tenant: Tenant,
): Promise<boolean> {
  if (!tenant.parentTenantId) return false;
  const merchant = await withTenantTransaction(prisma, tenant.parentTenantId, (tx) =>
    tx.merchant.findFirst({
      where: { tenantId: tenant.parentTenantId!, shopTenantId: tenant.id },
      select: { id: true },
    }),
  ).catch(() => null);
  return Boolean(merchant);
}

function provisionBackoffMs(attempts: number): number {
  // 5/10/20/40 分钟封顶 6 小时：开通失败退避重试，不刷支付中心。
  return Math.min(5 * 2 ** Math.max(0, Math.min(attempts - 1, 6)), 360) * 60 * 1000;
}

async function lastProvisionLog(prisma: PrismaClient, tenantId: string) {
  return withTenantTransaction(prisma, tenantId, (tx) =>
    tx.paymentLog.findFirst({
      where: {
        tenantId,
        event: { in: ["llx_pay.provision_succeeded", "llx_pay.provision_failed"] },
      },
      orderBy: { createdAt: "desc" },
    }),
  );
}

/**
 * 为租户在 LLX Pay 开通商户并回填网关配置（幂等）：
 * 已配置完整直接返回；新建商户 secret 加密存 encryptedSecret，
 * config.mode 默认 TEST、enabled 默认 false（自有收款码未启用不对客户
 * 收款，总部后台手动启用）。Pay 侧已有商户但本地无 secret 时
 * 无法找回密钥（只在新建时返回一次），明确报错需后台轮换后手工填入。
 */
export async function provisionTenantLlxPay(
  prisma: PrismaClient,
  config: ApiConfig,
  tenant: Tenant,
  options: { actorUserId?: string } = {},
): Promise<LlxPayProvisionOutcome> {
  const existing = await loadLlxPayProvider(prisma, tenant.id);
  if (existing && existing.type === "LLX_PAY") {
    const { parsed, complete } = llxPayConfigMissing({
      config: existing.config, merchantId: existing.merchantId,
      hasSecret: Boolean(existing.encryptedSecret), defaultBaseUrl: config.llxpApiBaseUrl,
    });
    if (complete) {
      return {
        ok: true, configured: true, created: false,
        llxMerchantId: parsed.llxMerchantId, credentialId: parsed.credentialId,
        mode: parsed.mode, enabled: existing.enabled,
        message: "LLX Pay 商户已开通且配置完整",
      };
    }
  }
  if (await isMerchantShopTenant(prisma, tenant)) {
    return {
      ok: false, configured: false, created: false,
      llxMerchantId: null, credentialId: null, mode: "TEST", enabled: false,
      reason: "MERCHANT_SHOP_USES_PLATFORM",
      message: "商家店铺订单走所在平台商户收款并按商家归属结算，不单独开通 LLX Pay 商户",
    };
  }
  const fail = async (reason: string, message: string): Promise<LlxPayProvisionOutcome> => {
    const previous = await lastProvisionLog(prisma, tenant.id).catch(() => null);
    const previousDetail = (
      previous?.detail && typeof previous.detail === "object" && !Array.isArray(previous.detail)
        ? previous.detail : {}
    ) as Record<string, unknown>;
    const attempts =
      previous?.event === "llx_pay.provision_failed" && typeof previousDetail.attempts === "number"
        ? previousDetail.attempts + 1
        : 1;
    await withTenantTransaction(prisma, tenant.id, async (tx) => {
      await tx.paymentLog.create({
        data: {
          tenantId: tenant.id, paymentId: null, level: "error",
          event: "llx_pay.provision_failed",
          message: `LLX Pay 商户自动开通失败：${message}`,
          detail: {
            reason, attempts,
            nextRetryAt: new Date(Date.now() + provisionBackoffMs(attempts)).toISOString(),
          } as never,
        },
      });
      await tx.auditLog.create({
        data: {
          tenantId: tenant.id,
          actorType: options.actorUserId ? "USER" : "SYSTEM",
          actorId: options.actorUserId ?? null,
          action: "payment.llx_pay_provision_failed",
          targetType: "Tenant", targetId: tenant.id,
          detail: { reason, attempts } as never,
        },
      });
    }).catch(() => undefined);
    const parsed = existing
      ? parseLlxPayProviderConfig(existing.config, existing.merchantId, config.llxpApiBaseUrl)
      : null;
    return {
      ok: false, configured: false, created: false,
      llxMerchantId: parsed?.llxMerchantId ?? null,
      credentialId: parsed?.credentialId ?? null,
      mode: parsed?.mode ?? "TEST", enabled: existing?.enabled ?? false,
      reason, message,
    };
  };

  if (!config.llxpProvisionToken) {
    return fail("PROVISION_TOKEN_NOT_CONFIGURED", "未配置 LLXP_PROVISION_TOKEN，自动开通未启用");
  }
  const baseUrl = (config.llxpApiBaseUrl ?? "https://pay.llxqy.me").replace(/\/$/, "");
  let provisioned;
  try {
    provisioned = await provisionLlxPayMerchant({
      baseUrl,
      provisionToken: config.llxpProvisionToken,
      externalRef: llxPayExternalRef(tenant.id),
      name: tenant.name,
      parentExternalRef: tenant.parentTenantId ? llxPayExternalRef(tenant.parentTenantId) : null,
      merchantType: tenant.parentTenantId ? "BRANCH" : "HEADQUARTERS",
      fetch: config.llxPayFetch,
    });
  } catch (error) {
    const reason =
      error instanceof LlxPayApiError ? `LLX_PAY_HTTP_${error.status}` : "LLX_PAY_UNREACHABLE";
    return fail(reason, error instanceof Error ? error.message : "LLX Pay 不可达");
  }
  if (!provisioned.api_secret && !existing?.encryptedSecret) {
    return fail(
      "SECRET_UNAVAILABLE_NEEDS_ROTATION",
      "LLX Pay 侧商户已存在但本地无 API secret（密钥只在新建时返回一次），请在 LLX Pay 后台轮换凭证后手工填入网关配置",
    );
  }
  const existingConfig = (
    existing?.config && typeof existing.config === "object" && !Array.isArray(existing.config)
      ? existing.config : {}
  ) as Record<string, unknown>;
  const mode: LlxPayMode = existingConfig.mode === "PROD" ? "PROD" : "TEST";
  const providerConfig = {
    ...existingConfig,
    apiBaseUrl: typeof existingConfig.apiBaseUrl === "string" ? existingConfig.apiBaseUrl : baseUrl,
    credentialId: provisioned.credential_id,
    llxMerchantId: provisioned.merchant_id,
    mode,
  };
  const provider = await withTenantTransaction(prisma, tenant.id, async (tx) => {
    const saved = await tx.paymentProviderConfig.upsert({
      where: { tenantId_code: { tenantId: tenant.id, code: LLX_PAY_PROVIDER_CODE } },
      update: {
        name: "LLX Pay", type: "LLX_PAY",
        merchantId: provisioned.merchant_id,
        config: providerConfig as never,
        encryptedSecret: provisioned.api_secret
          ? encryptSecret(provisioned.api_secret, config.dataEncryptionKeyring, "payment-provider-secret")
          : undefined,
      },
      create: {
        tenantId: tenant.id, code: LLX_PAY_PROVIDER_CODE, name: "LLX Pay",
        type: "LLX_PAY", enabled: false,
        merchantId: provisioned.merchant_id,
        config: providerConfig as never,
        encryptedSecret: provisioned.api_secret
          ? encryptSecret(provisioned.api_secret, config.dataEncryptionKeyring, "payment-provider-secret")
          : null,
      },
    });
    await tx.paymentLog.create({
      data: {
        tenantId: tenant.id, paymentId: null, level: "info",
        event: "llx_pay.provision_succeeded",
        message: provisioned.created ? "LLX Pay 商户已开通并回填配置（默认 TEST、未启用）" : "LLX Pay 商户配置已回填",
        detail: {
          llxMerchantId: provisioned.merchant_id,
          credentialId: provisioned.credential_id,
          created: provisioned.created, mode,
        } as never,
      },
    });
    await tx.auditLog.create({
      data: {
        tenantId: tenant.id,
        actorType: options.actorUserId ? "USER" : "SYSTEM",
        actorId: options.actorUserId ?? null,
        action: "payment.llx_pay_provisioned",
        targetType: "PaymentProviderConfig", targetId: saved.id,
        detail: { llxMerchantId: provisioned.merchant_id, created: provisioned.created, mode } as never,
      },
    });
    return saved;
  });
  return {
    ok: true, configured: true, created: provisioned.created,
    llxMerchantId: provisioned.merchant_id, credentialId: provisioned.credential_id,
    mode, enabled: provider.enabled,
    message: provisioned.created
      ? "LLX Pay 商户已开通（默认 TEST 模式、未启用，请在后台确认后启用）"
      : "LLX Pay 商户配置已回填",
  };
}

/**
 * Worker 定时扫描：为无完整 llx-pay 配置的活跃租户自动开通。
 * 新建分站由本扫描自动覆盖；商家不单独建 Pay 商户（见文件头说明）。
 * 失败按 PaymentLog 记录的 nextRetryAt 退避，状态在后台 status 可见。
 * 父租户先于子租户（depth 升序），保证 parent_external_ref 可解析。
 */
export async function provisionScanLlxPay(
  prisma: PrismaClient,
  config: ApiConfig,
  options: { now?: Date; limit?: number } = {},
): Promise<{ scanned: number; provisioned: number; skippedBackoff: number; skippedMerchantShop: number; failed: number }> {
  const now = options.now ?? new Date();
  const result = { scanned: 0, provisioned: 0, skippedBackoff: 0, skippedMerchantShop: 0, failed: 0 };
  if (!config.llxpProvisionToken) return result;
  const tenants = await prisma.tenant.findMany({
    where: { status: "ACTIVE" },
    orderBy: [{ depth: "asc" }, { createdAt: "asc" }],
    take: options.limit ?? 100,
  });
  for (const tenant of tenants) {
    const provider = await loadLlxPayProvider(prisma, tenant.id);
    if (provider && provider.type === "LLX_PAY") {
      const { complete } = llxPayConfigMissing({
        config: provider.config, merchantId: provider.merchantId,
        hasSecret: Boolean(provider.encryptedSecret), defaultBaseUrl: config.llxpApiBaseUrl,
      });
      if (complete) continue;
    }
    if (await isMerchantShopTenant(prisma, tenant)) {
      result.skippedMerchantShop += 1;
      continue;
    }
    result.scanned += 1;
    const last = await lastProvisionLog(prisma, tenant.id).catch(() => null);
    if (last?.event === "llx_pay.provision_failed") {
      const detail = (
        last.detail && typeof last.detail === "object" && !Array.isArray(last.detail)
          ? last.detail : {}
      ) as Record<string, unknown>;
      const nextRetryAt = typeof detail.nextRetryAt === "string" ? new Date(detail.nextRetryAt) : null;
      if (nextRetryAt && nextRetryAt.getTime() > now.getTime()) {
        result.skippedBackoff += 1;
        continue;
      }
    }
    const outcome = await provisionTenantLlxPay(prisma, config, tenant);
    if (outcome.ok) result.provisioned += 1;
    else result.failed += 1;
  }
  return result;
}

function maskCredentialId(credentialId: string | null): string | null {
  if (!credentialId) return null;
  if (credentialId.length <= 8) return `${credentialId.slice(0, 2)}****`;
  return `${credentialId.slice(0, 6)}****${credentialId.slice(-2)}`;
}

export async function llxPayStatus(prisma: PrismaClient, config: ApiConfig, tenant: Tenant) {
  const provider = await loadLlxPayProvider(prisma, tenant.id);
  const parsed = provider
    ? parseLlxPayProviderConfig(provider.config, provider.merchantId, config.llxpApiBaseUrl)
    : null;
  const { complete } = provider
    ? llxPayConfigMissing({
        config: provider.config, merchantId: provider.merchantId,
        hasSecret: Boolean(provider.encryptedSecret), defaultBaseUrl: config.llxpApiBaseUrl,
      })
    : { complete: false };
  const data = await withTenantTransaction(prisma, tenant.id, async (tx) => {
    const [lastNotify, pendingReconcileCount, lastReconcile, lastProvision] = await Promise.all([
      tx.llxPayNotifyEvent.findFirst({
        where: { tenantId: tenant.id },
        orderBy: { receivedAt: "desc" },
      }),
      tx.payment.count({
        where: { tenantId: tenant.id, provider: LLX_PAY_PROVIDER_CODE, status: "PENDING" },
      }),
      tx.paymentLog.findFirst({
        where: {
          tenantId: tenant.id,
          event: { in: ["llx_pay.reconcile_paid", "llx_pay.reconcile_closed", "llx_pay.reconcile_failed"] },
        },
        orderBy: { createdAt: "desc" },
      }),
      tx.paymentLog.findFirst({
        where: {
          tenantId: tenant.id,
          event: { in: ["llx_pay.provision_succeeded", "llx_pay.provision_failed"] },
        },
        orderBy: { createdAt: "desc" },
      }),
    ]);
    return { lastNotify, pendingReconcileCount, lastReconcile, lastProvision };
  });
  const provisionDetail = (
    data.lastProvision?.detail && typeof data.lastProvision.detail === "object" &&
    !Array.isArray(data.lastProvision.detail)
      ? data.lastProvision.detail : {}
  ) as Record<string, unknown>;
  const merchantShop = await isMerchantShopTenant(prisma, tenant);
  return {
    merchantShop,
    configured: complete,
    enabled: provider?.enabled ?? false,
    mode: parsed?.mode ?? null,
    llxMerchantId: parsed?.llxMerchantId ?? null,
    credentialIdMasked: maskCredentialId(parsed?.credentialId ?? null),
    apiBaseUrl: parsed?.apiBaseUrl ?? (config.llxpApiBaseUrl ?? "https://pay.llxqy.me"),
    provisionTokenConfigured: Boolean(config.llxpProvisionToken),
    lastNotifyAt: data.lastNotify?.receivedAt ?? null,
    lastNotifyResult: data.lastNotify
      ? { status: data.lastNotify.status, eventType: data.lastNotify.eventType, signatureValid: data.lastNotify.signatureValid }
      : null,
    pendingReconcileCount: data.pendingReconcileCount,
    lastReconcileAt: data.lastReconcile?.createdAt ?? null,
    lastReconcileResult: data.lastReconcile
      ? { event: data.lastReconcile.event, message: data.lastReconcile.message }
      : null,
    provision: {
      eligible: !merchantShop,
      ...(merchantShop
        ? { skippedReason: "MERCHANT_SHOP_USES_PLATFORM", skippedMessage: "商家店铺订单走所在平台商户收款，不单独开通" }
        : {}),
      lastAttemptAt: data.lastProvision?.createdAt ?? null,
      lastResult: data.lastProvision
        ? data.lastProvision.event === "llx_pay.provision_succeeded" ? "SUCCEEDED" : "FAILED"
        : null,
      lastMessage: data.lastProvision?.message ?? null,
      nextRetryAt: typeof provisionDetail.nextRetryAt === "string" ? provisionDetail.nextRetryAt : null,
    },
  };
}
