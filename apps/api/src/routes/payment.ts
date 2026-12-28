import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  PaymentProviderConfig,
  PrismaClient,
  Tenant,
} from "@prisma/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  ensureTenantCustomer,
  hashToken,
  requireTenantPermission,
  permissionsForTenantRole,
  requireUser,
  writeTenantAudit,
  type AuthContext,
} from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { AppError, badRequest, conflict, notFound } from "../errors.js";
import {
  assertOrderTransition,
  cancelPendingOrder,
  expireOrderIfNeeded,
  recordOrderEvent,
} from "../order-service.js";
import {
  adapterForProviderConfig,
  assertProviderEnableAllowed,
  canonicalJson,
  integrationInfoFor,
  LLX_PAY_PROVIDER_CODE,
  LlxPayPaymentAdapter,
  parseAlipayProviderConfig,
  parseLlxPayProviderConfig,
  providerConfigRecord,
  type MockPaymentAdapter,
  type PaymentWebhookPayload,
} from "../payment-adapters.js";
import {
  ALIPAY_NOTIFY_FAILURE,
  ALIPAY_NOTIFY_SUCCESS,
  checkAlipayNotify,
  parseAlipayNotify,
  type AlipayNotifyParams,
} from "../payment/alipay/notify.js";
import {
  cancelRefund,
  processRefundCallback,
  refundAccountingInTx,
  refundPaymentWithMeta,
  resolveRefundManually,
  syncRefund,
} from "../refund-service.js";
import { decryptSecret, encryptSecret } from "../secret.js";
import {
  LLX_PAY_NOTIFY_PATH,
  llxPayStatus,
  processLlxPayNotify,
  provisionTenantLlxPay,
  queryAndCorrectLlxPayPayment,
} from "../llx-pay-service.js";
import { decodeDeliveryContent, processPaidOrderFulfillment } from "../fulfillment-service.js";
import { processResellerOrder } from "../reseller-service.js";
import { resolveTenant } from "../tenant.js";
import { buildOrderNotification, notificationSendOutcome, sendNotification } from "../notification-service.js";
import { adjustPoints, pointsForAmount } from "../points-service.js";
import {
  confirmQrPaymentInTx,
  effectiveQrState,
  generateQrDeviceKeyId,
  generateQrDeviceSecret,
  hashQrNonce,
  qrCallbackPayloadHash,
  qrCallbackTimestampExpired,
  QR_CALLBACK_NONCE_RETENTION_MS,
  QR_ADMIN_CATEGORIES,
  QR_ADMIN_CATEGORY_LABELS,
  QR_VERIFY_CLAIM_TTL_MS,
  qrAdminAllowedActions,
  transitionQrState,
  verifyQrCallbackSignature,
  type QrCallbackPayload,
} from "../qr-payment-service.js";
import {
  authenticateQrDevice,
  consumeQrNonce,
  isUniqueViolation,
  processQrCallback,
} from "../qr-callback-service.js";
import { finalizeStorageAsset } from "../storage-finalize.js";
import {
  buildObjectKey,
  createDownloadUrl,
  createUploadUrl,
  imageContentTypes,
  normalizeContentType,
  sanitizeFilename,
  useLocalStorage,
  validateUpload,
} from "../storage-service.js";

const createPaymentSchema = z.object({
  providerCode: z.string().trim().min(1).max(80).default("mock"),
  method: z.string().trim().min(1).max(40).optional(),
  returnUrl: z.string().url().max(2000).optional(),
  accessToken: z.string().min(20).max(200).optional(),
});

const webhookSchema = z.object({
  eventId: z.string().min(1).max(160),
  eventType: z.enum([
    "payment.succeeded",
    "payment.failed",
    "refund.succeeded",
    "refund.failed",
    "refund.processing",
  ]),
  orderNo: z.string().min(1).max(80),
  paymentId: z.string().min(1).max(128),
  providerTradeId: z.string().min(1).max(160),
  amountMinor: z.number().int().nonnegative(),
  currency: z.string().trim().toUpperCase().length(3),
  merchantId: z.string().max(160).optional(),
  occurredAt: z.string().datetime(),
  refundId: z.string().min(1).max(128).optional(),
  providerRefundId: z.string().min(1).max(160).optional(),
});

const providerSchema = z.object({
  code: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/),
  name: z.string().trim().min(1).max(120),
  type: z.enum(["MOCK", "EPAY", "QR_CODE", "ALIPAY", "WECHAT_PAY", "LLX_PAY"]),
  enabled: z.boolean().default(false),
  merchantId: z.string().trim().max(160).nullable().optional(),
  secret: z.string().min(1).max(500).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

const refundSchema = z.object({
  amountMinor: z.number().int().positive().optional(),
  reason: z.string().trim().max(500).optional(),
});

async function optionalAuth(req: FastifyRequest, prisma: PrismaClient): Promise<AuthContext | null> {
  try {
    return await requireUser(req, prisma);
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 401) return null;
    throw error;
  }
}

async function assertOrderAccess(
  req: FastifyRequest,
  prisma: PrismaClient,
  tenant: Tenant,
  orderNo: string,
  accessToken?: string,
) {
  const auth = await optionalAuth(req, prisma);
  const order = await withTenantTransaction(prisma, tenant.id, (tx) =>
    tx.order.findFirst({
      where: { tenantId: tenant.id, orderNo },
      include: {
        items: true,
        payments: { orderBy: { createdAt: "desc" } },
        refunds: { orderBy: { createdAt: "desc" } },
        orderEvents: { orderBy: { createdAt: "asc" } },
        deliveries: { orderBy: { createdAt: "asc" } },
        fulfillmentTasks: { orderBy: { createdAt: "asc" } },
        shipments: true,
      },
    }),
  );
  if (!order) throw notFound("订单不存在");

  const token =
    accessToken ??
    (typeof req.headers["x-order-access-token"] === "string"
      ? req.headers["x-order-access-token"]
      : undefined);
  const tokenOk = Boolean(
    token && order.accessTokenHash && hashToken(token) === order.accessTokenHash,
  );

  let customerOk = false;
  if (auth) {
    await ensureTenantCustomer(prisma, tenant, auth.user);
    const customer = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.tenantCustomer.findUnique({
        where: { tenantId_userId: { tenantId: tenant.id, userId: auth.user.id } },
        select: { id: true },
      }),
    );
    customerOk = Boolean(customer && order.tenantCustomerId === customer.id);
  }

  if (!tokenOk && !customerOk) {
    throw new AppError(403, "FORBIDDEN", "没有查看或操作该订单的权限");
  }
  return { auth, order };
}

// 适配器构造统一走 payment-adapters 工厂（支付/退款/回调同一口径）：
// 支付宝官方模式（REAL，配置完整、默认沙箱）与模拟模式并存；
// 微信/易支付真实联调 BLOCKED，非生产模拟模式才可下单/退款。
const adapterForProvider = adapterForProviderConfig;

async function ensureMockProvider(
  prisma: PrismaClient,
  tenant: Tenant,
  config: ApiConfig,
): Promise<PaymentProviderConfig> {
  if (config.nodeEnv === "production") {
    throw badRequest("生产环境不能使用 Mock 支付");
  }
  return withTenantTransaction(prisma, tenant.id, (tx) =>
    tx.paymentProviderConfig.upsert({
      where: { tenantId_code: { tenantId: tenant.id, code: "mock" } },
      update: { enabled: true, type: "MOCK", name: "Mock 模拟支付" },
      create: {
        tenantId: tenant.id,
        code: "mock",
        name: "Mock 模拟支付",
        type: "MOCK",
        enabled: true,
        merchantId: "mock-merchant",
        encryptedSecret: config.mockPaymentSecret ? encryptSecret(config.mockPaymentSecret, config.dataEncryptionKeyring, "payment-provider-secret") : null,
      },
    }),
  );
}

/**
 * 支付回调拒绝审计：
 * - 拒绝原因先以异常形式离开主事务（主事务整体回滚，订单/支付/积分/
 *   outbox 等账务不发生任何变化），随后在独立事务中持久化 WebhookEvent
 *   （REJECTED）+ PaymentLog + AuditLog，因此审计记录不会随主事务回滚丢失；
 * - 审计 detail 只写白名单字段，绝不记录签名、密钥或请求头；
 * - 同一 eventId 重复到达只递增 attempts，不重复建审计行、不重复账务；
 * - 未通过验签的拒绝不锁死 eventId：攻击者伪造的无效签名不能阻止随后
 *   到达的真实回调（验签通过后同一事件可继续处理）；
 * - 已验签的拒绝（金额/商户/过期/跨租户等）为终态，重放返回同一拒绝，
 *   服务商须以新 eventId 重新通知。
 */
class WebhookRejection extends AppError {
  readonly reason: string;
  readonly signatureValid: boolean;
  readonly paymentId?: string;
  readonly detailExtra?: Record<string, unknown>;

  constructor(input: {
    statusCode: number;
    code: string;
    message: string;
    reason: string;
    signatureValid: boolean;
    paymentId?: string;
    detailExtra?: Record<string, unknown>;
  }) {
    super(input.statusCode, input.code, input.message);
    this.reason = input.reason;
    this.signatureValid = input.signatureValid;
    this.paymentId = input.paymentId;
    this.detailExtra = input.detailExtra;
  }
}

interface WebhookAuditContext {
  tenant: Tenant;
  providerCode: string;
  providerConfigId: string | null;
  payload: PaymentWebhookPayload;
}

function webhookAuditDetail(
  payload: PaymentWebhookPayload,
  rejection: {
    reason: string;
    errorCode: string;
    httpStatus: number;
    detailExtra?: Record<string, unknown>;
  },
  attempts: number,
): Record<string, unknown> {
  const nowIso = new Date().toISOString();
  return {
    // 白名单字段：不含签名、密钥、请求头与完整原始报文。
    orderNo: payload.orderNo,
    paymentId: payload.paymentId,
    providerTradeId: payload.providerTradeId,
    amountMinor: payload.amountMinor,
    currency: payload.currency,
    eventType: payload.eventType,
    occurredAt: payload.occurredAt,
    reason: rejection.reason,
    errorCode: rejection.errorCode,
    httpStatus: rejection.httpStatus,
    attempts,
    firstRejectedAt: nowIso,
    lastRejectedAt: nowIso,
    ...(rejection.detailExtra ?? {}),
  };
}

async function persistWebhookRejection(
  prisma: PrismaClient,
  context: WebhookAuditContext,
  rejection: WebhookRejection,
  retried = false,
): Promise<void> {
  const { tenant, providerCode, providerConfigId, payload } = context;
  const payloadHash = createHash("sha256").update(canonicalJson(payload)).digest("hex");
  try {
    await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.webhookEvent.findUnique({
        where: {
          tenantId_provider_eventId: {
            tenantId: tenant.id,
            provider: providerCode,
            eventId: payload.eventId,
          },
        },
      });
      if (existing) {
        const previous = (
          existing.detail && typeof existing.detail === "object" && !Array.isArray(existing.detail)
            ? existing.detail
            : {}
        ) as Record<string, unknown>;
        const attempts = (typeof previous.attempts === "number" ? previous.attempts : 0) + 1;
        const detail = {
          ...webhookAuditDetail(
            payload,
            {
              reason: rejection.reason,
              errorCode: rejection.code,
              httpStatus: rejection.statusCode,
              detailExtra: rejection.detailExtra,
            },
            attempts,
          ),
          firstRejectedAt:
            typeof previous.firstRejectedAt === "string"
              ? previous.firstRejectedAt
              : new Date().toISOString(),
        };
        await tx.webhookEvent.update({
          where: { id: existing.id },
          data: {
            // 已处理/已判重复的事件不因后续伪造重放被降级，只记录尝试次数。
            status: existing.status === "RECEIVED" ? "REJECTED" : existing.status,
            signatureValid: existing.signatureValid || rejection.signatureValid,
            payloadHash: rejection.signatureValid ? payloadHash : existing.payloadHash,
            detail: detail as never,
          },
        });
        return;
      }
      const event = await tx.webhookEvent.create({
        data: {
          tenantId: tenant.id,
          providerConfigId,
          provider: providerCode,
          eventId: payload.eventId,
          eventType: payload.eventType,
          signatureValid: rejection.signatureValid,
          status: "REJECTED",
          payloadHash,
          detail: webhookAuditDetail(
            payload,
            {
              reason: rejection.reason,
              errorCode: rejection.code,
              httpStatus: rejection.statusCode,
              detailExtra: rejection.detailExtra,
            },
            1,
          ) as never,
        },
      });
      if (rejection.paymentId) {
        const payment = await tx.payment.findFirst({
          where: { id: rejection.paymentId, tenantId: tenant.id },
          select: { id: true },
        });
        if (payment) {
          await tx.paymentLog.create({
            data: {
              tenantId: tenant.id,
              paymentId: payment.id,
              level: "error",
              event: "webhook.rejected",
              message: rejection.message,
              detail: {
                reason: rejection.reason,
                eventId: payload.eventId,
                ...(rejection.detailExtra ?? {}),
              } as never,
            },
          });
        }
      }
      await tx.auditLog.create({
        data: {
          tenantId: tenant.id,
          actorType: "PAYMENT_WEBHOOK",
          actorId: providerCode,
          action: "payment.webhook_rejected",
          targetType: "WebhookEvent",
          targetId: event.id,
          detail: {
            reason: rejection.reason,
            eventId: payload.eventId,
            orderNo: payload.orderNo,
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
    // 并发同 eventId 抢建审计行：唯一约束冲突后重试一次走更新分支。
    if (code === "P2002" && !retried) {
      return persistWebhookRejection(prisma, context, rejection, true);
    }
    throw new AppError(500, "WEBHOOK_AUDIT_PERSIST_FAILED", "支付回调审计记录保存失败");
  }
}

function replayRejection(existing: {
  signatureValid: boolean;
  detail: unknown;
}): WebhookRejection {
  const detail = (
    existing.detail && typeof existing.detail === "object" && !Array.isArray(existing.detail)
      ? existing.detail
      : {}
  ) as Record<string, unknown>;
  const {
    orderNo: _orderNo, paymentId: _paymentId, providerTradeId: _tradeId,
    amountMinor: _amount, currency: _currency, eventType: _eventType,
    occurredAt: _occurredAt, reason: _reason, errorCode: _errorCode,
    httpStatus: _httpStatus, attempts: _attempts,
    firstRejectedAt: _first, lastRejectedAt: _last, ...detailExtra
  } = detail;
  return new WebhookRejection({
    statusCode: typeof detail.httpStatus === "number" ? detail.httpStatus : 400,
    code: typeof detail.errorCode === "string" ? detail.errorCode : "WEBHOOK_REJECTED",
    message: "支付回调已被拒绝（重复通知）",
    reason: typeof detail.reason === "string" ? detail.reason : "REJECTED_REPLAY",
    signatureValid: existing.signatureValid,
    detailExtra,
  });
}

async function processWebhook(
  prisma: PrismaClient,
  config: ApiConfig,
  tenant: Tenant,
  provider: PaymentProviderConfig,
  payload: PaymentWebhookPayload,
  signature: string,
  timestamp: string,
  now: Date = new Date(),
) {
  const adapter = adapterForProvider(provider, config);
  // parseCallback 验签并（模拟渠道）同步网关侧状态，使查单与回调一致；
  // 本地金额/商户等一致性校验仍在下方事务内独立执行。
  const signatureValid = adapter.parseCallback(payload, signature, timestamp) !== null;
  const timestampMs = Number(timestamp) * 1000;
  const timestampExpired =
    !Number.isFinite(timestampMs) || Math.abs(now.getTime() - timestampMs) > 5 * 60 * 1000;
  const payloadHash = createHash("sha256").update(canonicalJson(payload)).digest("hex");
  const auditContext: WebhookAuditContext = {
    tenant,
    providerCode: provider.code,
    providerConfigId: provider.id,
    payload,
  };

  try {
    return await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existingEvent = await tx.webhookEvent.findUnique({
        where: {
          tenantId_provider_eventId: {
            tenantId: tenant.id,
            provider: provider.code,
            eventId: payload.eventId,
          },
        },
      });
      if (
        timestampExpired &&
        existingEvent &&
        (existingEvent.status === "PROCESSED" || existingEvent.status === "DUPLICATE")
      ) {
        // 服务商以原时间戳重试已处理事件：幂等确认，避免无限重试。
        return { ok: true, duplicate: true, status: existingEvent.status };
      }
      if (timestampExpired) {
        throw new WebhookRejection({
          statusCode: 401,
          code: "CALLBACK_TIMESTAMP_EXPIRED",
          message: "支付回调时间戳已过期",
          reason: "TIMESTAMP_EXPIRED",
          signatureValid: false,
        });
      }
      if (!signatureValid) {
        // 先验签再判重复：伪造重放已处理事件也拒绝并记录尝试，
        // 但不降级事件状态、不产生账务。
        throw new WebhookRejection({
          statusCode: 401,
          code: "INVALID_SIGNATURE",
          message: "支付回调签名无效",
          reason: "INVALID_SIGNATURE",
          signatureValid: false,
        });
      }
      if (existingEvent && (existingEvent.status === "PROCESSED" || existingEvent.status === "DUPLICATE")) {
        return { ok: true, duplicate: true, status: existingEvent.status };
      }
      if (existingEvent?.status === "REJECTED" && existingEvent.signatureValid) {
        throw replayRejection(existingEvent);
      }
      if (provider.merchantId && payload.merchantId !== provider.merchantId) {
        throw new WebhookRejection({
          statusCode: 400,
          code: "MERCHANT_MISMATCH",
          message: "支付回调商户号不匹配",
          reason: "MERCHANT_MISMATCH",
          signatureValid: true,
          detailExtra: { merchantMismatch: true },
        });
      }

      const payment = await tx.payment.findFirst({
        where: { id: payload.paymentId, tenantId: tenant.id },
        include: { order: true },
      });
      if (!payment || payment.order.orderNo !== payload.orderNo) {
        // 跨租户 paymentId 在本租户查不到，与不存在同等处置且不泄露对方信息。
        throw new WebhookRejection({
          statusCode: 404,
          code: "PAYMENT_NOT_FOUND",
          message: "支付记录或订单不存在",
          reason: "PAYMENT_NOT_FOUND_OR_CROSS_TENANT",
          signatureValid: true,
        });
      }
      if (
        (payment.providerConfigId && payment.providerConfigId !== provider.id) ||
        payment.provider !== provider.code
      ) {
        throw new WebhookRejection({
          statusCode: 400,
          code: "PROVIDER_MISMATCH",
          message: "支付回调网关与支付单不一致",
          reason: "PROVIDER_MISMATCH",
          signatureValid: true,
          paymentId: payment.id,
        });
      }
      if (payment.amountMinor !== payload.amountMinor || payment.currency !== payload.currency) {
        throw new WebhookRejection({
          statusCode: 400,
          code: "AMOUNT_MISMATCH",
          message: "支付回调金额或币种与订单不一致",
          reason: "AMOUNT_MISMATCH",
          signatureValid: true,
          paymentId: payment.id,
          detailExtra: {
            expectedAmountMinor: payment.amountMinor,
            actualAmountMinor: payload.amountMinor,
            expectedCurrency: payment.currency,
            actualCurrency: payload.currency,
          },
        });
      }

      // 验签与一致性校验全部通过后才在主事务内建/更新事件行，
      // 与账务同事务提交；此前未验签的拒绝行在此被真实回调接管。
      const event = existingEvent
        ? await tx.webhookEvent.update({
            where: { id: existingEvent.id },
            data: {
              status: "RECEIVED",
              signatureValid: true,
              payloadHash,
              detail: { orderNo: payload.orderNo, paymentId: payload.paymentId } as never,
            },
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
              payloadHash,
              detail: { orderNo: payload.orderNo, paymentId: payload.paymentId },
            },
          });

      if (payload.eventType === "payment.failed") {
        if (payment.status !== "PENDING") {
          await tx.webhookEvent.update({
            where: { id: event.id },
            data: { status: "DUPLICATE", processedAt: new Date() },
          });
          return { ok: true, duplicate: true, status: "DUPLICATE" };
        }
        await tx.payment.update({
          where: { id: payment.id },
          data: { status: "FAILED", providerTradeId: payload.providerTradeId },
        });
        await tx.webhookEvent.update({
          where: { id: event.id },
          data: { status: "PROCESSED", processedAt: new Date() },
        });
        return { ok: true, duplicate: false, status: "PROCESSED", orderId: payment.order.id };
      }

      if (payment.status === "PAID" && payment.order.status !== "PENDING_PAYMENT") {
        await tx.webhookEvent.update({
          where: { id: event.id },
          data: { status: "DUPLICATE", processedAt: new Date() },
        });
        return { ok: true, duplicate: true, status: "DUPLICATE" };
      }
      if (payment.status !== "PENDING") {
        throw new WebhookRejection({
          statusCode: 409,
          code: "PAYMENT_NOT_PENDING",
          message: "支付单当前状态不能确认支付",
          reason: "PAYMENT_NOT_PENDING",
          signatureValid: true,
          paymentId: payment.id,
          detailExtra: { paymentStatus: payment.status },
        });
      }
      if (payment.order.status !== "PENDING_PAYMENT") {
        throw new WebhookRejection({
          statusCode: 409,
          code: "ORDER_NOT_PAYABLE",
          message: "订单当前状态不能确认支付",
          reason: "ORDER_NOT_PAYABLE",
          signatureValid: true,
          paymentId: payment.id,
          detailExtra: { orderStatus: payment.order.status },
        });
      }
      const paymentExpired = payment.expiresAt !== null && payment.expiresAt.getTime() < now.getTime();
      const orderExpired =
        payment.order.expiresAt !== null && payment.order.expiresAt.getTime() < now.getTime();
      if (paymentExpired || orderExpired) {
        // 过期回调只拒绝并审计，不在此改动订单状态（过期清理由维护任务负责），
        // 避免已释放库存的订单被迟到回调复活；已实际扣款的需人工核对退款。
        throw new WebhookRejection({
          statusCode: 409,
          code: "ORDER_EXPIRED",
          message: "订单或支付单已过期，支付回调已拒绝",
          reason: "ORDER_OR_PAYMENT_EXPIRED",
          signatureValid: true,
          paymentId: payment.id,
          detailExtra: { paymentExpired, orderExpired },
        });
      }

      assertOrderTransition(payment.order.status, "PAID");
      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: "PAID",
          providerTradeId: payload.providerTradeId,
          paidAt: new Date(payload.occurredAt),
        },
      });
      const pointsEarned = payment.order.userId ? pointsForAmount(payment.order.totalMinor) : 0;
      await tx.order.update({
        where: { id: payment.order.id },
        data: { status: "PAID", paidAt: new Date(payload.occurredAt), pointsEarned },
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
        fromStatus: payment.order.status,
        toStatus: "PAID",
        actorType: "PAYMENT_WEBHOOK",
        actorId: provider.code,
        reason: "支付回调确认成功",
        detail: { paymentId: payment.id, providerTradeId: payload.providerTradeId },
      });
      await tx.paymentLog.create({
        data: {
          tenantId: tenant.id,
          paymentId: payment.id,
          level: "info",
          event: "webhook.payment_succeeded",
          message: "支付回调验签成功，订单已标记为已支付",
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
      await tx.webhookEvent.update({
        where: { id: event.id },
        data: { status: "PROCESSED", processedAt: new Date() },
      });
      return { ok: true, duplicate: false, status: "PROCESSED", orderId: payment.order.id };
    });
  } catch (error) {
    if (error instanceof WebhookRejection) {
      // 主事务已回滚；审计在独立事务中落库后再把拒绝返回给服务商。
      await persistWebhookRejection(prisma, auditContext, error);
      throw error;
    }
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { code: unknown }).code)
        : null;
    if (code === "P2002") {
      // 并发同 eventId：另一请求已建事件行，按其终态处置，不重复账务。
      const existing = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.webhookEvent.findUnique({
          where: {
            tenantId_provider_eventId: {
              tenantId: tenant.id,
              provider: provider.code,
              eventId: payload.eventId,
            },
          },
        }),
      );
      if (existing && (existing.status === "PROCESSED" || existing.status === "DUPLICATE")) {
        return { ok: true, duplicate: true, status: existing.status };
      }
      throw conflict("支付回调事件已存在");
    }
    // 其他处理失败同样留审计（只记错误码，不记可能含敏感信息的消息全文）。
    await persistWebhookRejection(
      prisma,
      auditContext,
      new WebhookRejection({
        statusCode: 500,
        code: "WEBHOOK_PROCESSING_FAILED",
        message: "支付回调处理失败",
        reason: "PROCESSING_FAILED",
        signatureValid,
        detailExtra: { errorCode: code ?? "UNKNOWN" },
      }),
    ).catch(() => undefined);
    throw error;
  }
}

/**
 * 支付宝官方异步通知（POST /v1/payments/alipay/notify）。
 *
 * 网关配置约定（PaymentProviderConfig type=ALIPAY）：
 * - config.appId：开放平台应用 app_id；
 * - config.sellerId 或 merchantId：收款方 seller_id（2088 开头 PID）；
 * - config.alipayPublicKey：支付宝公钥（PEM 或无头尾 Base64），验签用；
 * - encryptedSecret：应用私钥密文（下单/退款签名用，通知路径不解密）。
 * out_trade_no 约定为商城 Payment.id（全局唯一、便于定位支付单），
 * 兼容按订单 orderNo 定位该订单最新一笔本网关支付单。
 *
 * 入账口径与 processWebhook 一致：验签与 app_id/seller_id/金额/
 * 币种/状态核对全部通过后，在同一租户事务内建 AlipayNotifyEvent
 * （notify_id 全局唯一幂等）、支付单与订单置 PAID、积分、订单事件、
 * PaymentLog 与 order.paid outbox（dedupeKey 兜底）；事务提交后
 * 走现有履约 processPaidOrderFulfillment / processResellerOrder。
 * 拒绝审计在独立事务落库（主事务回滚不丢审计），detail 只写白名单
 * 字段；未验签拒绝不锁死 notify_id，已验签拒绝为终态。
 * 应答恒为纯文本 success / fail（支付宝以此决定是否重试）。
 */
interface AlipayProviderSettings {
  appId: string | null;
  sellerId: string | null;
  alipayPublicKey: string | null;
}

function alipayProviderSettings(provider: PaymentProviderConfig): AlipayProviderSettings {
  const parsed = parseAlipayProviderConfig(provider.config, provider.merchantId);
  return {
    appId: parsed.appId,
    sellerId: parsed.sellerId,
    alipayPublicKey: parsed.alipayPublicKey,
  };
}

/** config JSON 会在后台回显，应用私钥绝不能写进 config，只能走密钥字段。 */
function assertNoPrivateKeyInConfig(type: string, config: unknown): void {
  const cfg = providerConfigRecord(config);
  if (type === "ALIPAY") {
    for (const key of ["privateKey", "appPrivateKey", "private_key", "app_private_key"]) {
      if (typeof cfg[key] === "string" && cfg[key].trim()) {
        throw badRequest("支付宝应用私钥不能写入 config，请填入密钥字段（加密存储、不回显）");
      }
    }
  }
  if (type === "LLX_PAY") {
    for (const key of ["secret", "apiSecret", "api_secret", "provisionToken"]) {
      if (typeof cfg[key] === "string" && cfg[key].trim()) {
        throw badRequest("LLX Pay API secret 不能写入 config，请填入密钥字段（加密存储、不回显）");
      }
    }
  }
}

/** LLX Pay 网关 code 固定 llx-pay（每租户一个商户映射），防多网关口径漂移。 */
function assertLlxPayProviderCode(type: string, code: string): void {
  if (type === "LLX_PAY" && code !== LLX_PAY_PROVIDER_CODE) {
    throw badRequest(`LLX Pay 网关 code 固定为 ${LLX_PAY_PROVIDER_CODE}`);
  }
  if (type !== "LLX_PAY" && code === LLX_PAY_PROVIDER_CODE) {
    throw badRequest(`code ${LLX_PAY_PROVIDER_CODE} 保留给 LLX Pay 网关`);
  }
}

/** 启用校验用密钥明文：优先本次提交，其次已保存密文解密（仅校验格式）。 */
function providerSecretForValidation(
  config: ApiConfig,
  submitted: string | undefined,
  encryptedSecret: string | null | undefined,
): string | null {
  if (submitted) return submitted;
  if (!encryptedSecret) return null;
  try {
    return decryptSecret(encryptedSecret, config.dataEncryptionKeyring, "payment-provider-secret");
  } catch {
    return null;
  }
}

class AlipayNotifyRejection extends Error {
  readonly reason: string;
  readonly httpStatus: number;
  readonly signatureValid: boolean;
  readonly paymentId?: string;
  readonly detailExtra?: Record<string, unknown>;

  constructor(input: {
    reason: string;
    httpStatus: number;
    signatureValid: boolean;
    paymentId?: string;
    detailExtra?: Record<string, unknown>;
  }) {
    super(`支付宝异步通知已拒绝：${input.reason}`);
    this.reason = input.reason;
    this.httpStatus = input.httpStatus;
    this.signatureValid = input.signatureValid;
    this.paymentId = input.paymentId;
    this.detailExtra = input.detailExtra;
  }
}

interface AlipayNotifyAuditContext {
  tenant: Tenant;
  providerConfigId: string | null;
  paymentId: string | null;
  params: AlipayNotifyParams;
  totalAmountMinor: number | null;
}

/** 通知时间（yyyy-MM-dd HH:mm:ss，Asia/Shanghai）转 Date；不合法返回 null。 */
function parseAlipayDateTime(value: string | undefined): Date | null {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const date = new Date(
    Date.UTC(
      Number(year), Number(month) - 1, Number(day),
      Number(hour) - 8, Number(minute), Number(second),
    ),
  );
  return Number.isNaN(date.getTime()) ? null : date;
}

function alipayNotifyPayloadHash(params: AlipayNotifyParams): string {
  const { sign: _sign, ...rest } = params;
  return createHash("sha256").update(canonicalJson(rest)).digest("hex");
}

function alipayNotifyEventFields(
  context: AlipayNotifyAuditContext,
  signatureValid: boolean,
) {
  const { params } = context;
  return {
    tenantId: context.tenant.id,
    providerConfigId: context.providerConfigId,
    paymentId: context.paymentId,
    notifyId: params.notify_id,
    notifyType: params.notify_type?.slice(0, 80) ?? null,
    notifyTime: parseAlipayDateTime(params.notify_time),
    tradeStatus: params.trade_status?.slice(0, 40) ?? null,
    outTradeNo: params.out_trade_no?.slice(0, 128) ?? null,
    tradeNo: params.trade_no?.slice(0, 128) ?? null,
    appId: params.app_id?.slice(0, 80) ?? null,
    sellerId: params.seller_id?.slice(0, 80) ?? null,
    buyerId: params.buyer_id?.slice(0, 80) ?? null,
    totalAmountMinor: context.totalAmountMinor,
    signatureValid,
    payloadHash: alipayNotifyPayloadHash(params),
  };
}

async function persistAlipayNotifyRejection(
  prisma: PrismaClient,
  context: AlipayNotifyAuditContext,
  rejection: AlipayNotifyRejection,
  retried = false,
): Promise<void> {
  const fields = alipayNotifyEventFields(context, rejection.signatureValid);
  const detail = {
    reason: rejection.reason,
    httpStatus: rejection.httpStatus,
    ...(rejection.detailExtra ?? {}),
  };
  try {
    await withTenantTransaction(prisma, context.tenant.id, async (tx) => {
      const existing = await tx.alipayNotifyEvent.findUnique({
        where: { notifyId: context.params.notify_id },
      });
      if (existing) {
        if (existing.tenantId !== context.tenant.id) return;
        await tx.alipayNotifyEvent.update({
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
      const event = await tx.alipayNotifyEvent.create({
        data: { ...fields, status: "REJECTED", detail: detail as never },
      });
      if (context.paymentId) {
        await tx.paymentLog.create({
          data: {
            tenantId: context.tenant.id,
            paymentId: context.paymentId,
            level: "error",
            event: "alipay.notify_rejected",
            message: "支付宝异步通知已拒绝",
            detail: { reason: rejection.reason, notifyId: context.params.notify_id } as never,
          },
        });
      }
      await tx.auditLog.create({
        data: {
          tenantId: context.tenant.id,
          actorType: "ALIPAY_NOTIFY",
          actorId: context.params.app_id?.slice(0, 80) ?? null,
          action: "payment.alipay_notify_rejected",
          targetType: "AlipayNotifyEvent",
          targetId: event.id,
          detail: {
            reason: rejection.reason,
            notifyId: context.params.notify_id,
            outTradeNo: context.params.out_trade_no ?? null,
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
    // 并发同 notify_id 抢建审计行：唯一约束冲突后重试一次走更新分支；
    // 跨租户同 notify_id 在 RLS 下不可见、更新不到行时静默放弃审计，
    // 应答仍为 fail，不泄露对方租户信息。
    if (code === "P2002" && !retried) {
      return persistAlipayNotifyRejection(prisma, context, rejection, true).catch(
        () => undefined,
      );
    }
    if (code === "P2025") return;
    throw error;
  }
}

interface AlipayNotifyOutcome {
  /** 是否回 success（false 回 fail，支付宝将重试）。 */
  ack: boolean;
  httpStatus: number;
  /** 需在事务外走履约的订单（新入账或重复通知补履约）。 */
  fulfillOrderId: string | null;
}

async function processAlipayNotify(
  prisma: PrismaClient,
  tenant: Tenant,
  params: AlipayNotifyParams,
  now: Date = new Date(),
): Promise<AlipayNotifyOutcome> {
  const providers = await withTenantTransaction(prisma, tenant.id, (tx) =>
    tx.paymentProviderConfig.findMany({
      where: { tenantId: tenant.id, type: "ALIPAY" },
      orderBy: [{ enabled: "desc" }, { createdAt: "asc" }],
    }),
  );
  const provider =
    providers.find((item) => alipayProviderSettings(item).appId === params.app_id) ??
    (providers.length === 1 ? providers[0] : null);
  const auditContext: AlipayNotifyAuditContext = {
    tenant,
    providerConfigId: provider?.id ?? null,
    paymentId: null,
    params,
    totalAmountMinor: null,
  };
  const reject = async (rejection: AlipayNotifyRejection): Promise<AlipayNotifyOutcome> => {
    await persistAlipayNotifyRejection(prisma, auditContext, rejection).catch(
      () => undefined,
    );
    return { ack: false, httpStatus: rejection.httpStatus, fulfillOrderId: null };
  };

  if (!provider) {
    return reject(new AlipayNotifyRejection({
      reason: "PROVIDER_NOT_FOUND_OR_APP_MISMATCH",
      httpStatus: 404,
      signatureValid: false,
    }));
  }
  const settings = alipayProviderSettings(provider);
  if (!settings.appId || !settings.alipayPublicKey) {
    return reject(new AlipayNotifyRejection({
      reason: "ALIPAY_CONFIG_NOT_READY",
      httpStatus: 501,
      signatureValid: false,
    }));
  }

  // 定位支付单：out_trade_no 优先按 Payment.id，其次按订单号取
  // 本网关最新一笔（待支付优先由状态排序兜底，见下方状态核对）。
  const located = await withTenantTransaction(prisma, tenant.id, async (tx) => {
    const byPaymentId = await tx.payment.findFirst({
      where: {
        id: params.out_trade_no,
        tenantId: tenant.id,
        providerConfigId: provider.id,
      },
      include: { order: true },
    });
    if (byPaymentId) return { payment: byPaymentId, expectedOutTradeNo: byPaymentId.id };
    const order = await tx.order.findFirst({
      where: { tenantId: tenant.id, orderNo: params.out_trade_no },
    });
    if (!order) return null;
    const payments = await tx.payment.findMany({
      where: { tenantId: tenant.id, orderId: order.id, providerConfigId: provider.id },
      orderBy: { createdAt: "desc" },
      include: { order: true },
    });
    // 待支付优先（新通知入账目标），其次已支付（重复通知幂等确认），
    // 其余状态最后（走状态核对拒绝并审计）。
    const payment =
      payments.find((item) => item.status === "PENDING") ??
      payments.find((item) => item.status === "PAID") ??
      payments[0];
    return payment ? { payment, expectedOutTradeNo: order.orderNo } : null;
  });
  if (!located) {
    // 支付单不存在也先验签再审计：签名有效记终态拒绝，无效不锁死。
    const check = checkAlipayNotify(
      params,
      {
        appId: settings.appId,
        sellerId: settings.sellerId ?? undefined,
        outTradeNo: params.out_trade_no,
        totalAmountMinor: 0,
        acceptedTradeStatuses: ["TRADE_SUCCESS", "TRADE_FINISHED", "WAIT_BUYER_PAY", "TRADE_CLOSED"],
      },
      settings.alipayPublicKey,
    );
    auditContext.totalAmountMinor = check.totalAmountMinor;
    const signatureValid = !check.errors.some(
      (code) => code === "INVALID_SIGNATURE" || code === "INVALID_SIGN_TYPE",
    );
    return reject(new AlipayNotifyRejection({
      reason: "PAYMENT_NOT_FOUND_OR_CROSS_TENANT",
      httpStatus: 404,
      signatureValid,
      detailExtra: { checkErrors: check.errors },
    }));
  }

  const { payment, expectedOutTradeNo } = located;
  auditContext.paymentId = payment.id;
  const check = checkAlipayNotify(
    params,
    {
      appId: settings.appId,
      sellerId: settings.sellerId ?? undefined,
      outTradeNo: expectedOutTradeNo,
      totalAmountMinor: payment.amountMinor,
      acceptedTradeStatuses: ["TRADE_SUCCESS", "TRADE_FINISHED", "WAIT_BUYER_PAY", "TRADE_CLOSED"],
    },
    settings.alipayPublicKey,
  );
  auditContext.totalAmountMinor = check.totalAmountMinor;
  const signatureValid = !check.errors.some(
    (code) => code === "INVALID_SIGNATURE" || code === "INVALID_SIGN_TYPE",
  );
  if (!check.ok) {
    return reject(new AlipayNotifyRejection({
      reason: check.errors.join(","),
      httpStatus: signatureValid ? 400 : 401,
      signatureValid,
      paymentId: payment.id,
      detailExtra: {
        checkErrors: check.errors,
        expectedAmountMinor: payment.amountMinor,
        actualAmountMinor: check.totalAmountMinor,
      },
    }));
  }
  if (payment.currency !== "CNY") {
    return reject(new AlipayNotifyRejection({
      reason: "CURRENCY_NOT_SUPPORTED",
      httpStatus: 400,
      signatureValid: true,
      paymentId: payment.id,
      detailExtra: { currency: payment.currency },
    }));
  }
  if (
    payment.providerTradeId &&
    payment.providerTradeId !== payment.id &&
    params.trade_no &&
    payment.providerTradeId !== params.trade_no
  ) {
    return reject(new AlipayNotifyRejection({
      reason: "TRADE_NO_MISMATCH",
      httpStatus: 409,
      signatureValid: true,
      paymentId: payment.id,
    }));
  }

  const fields = alipayNotifyEventFields(auditContext, true);
  try {
    return await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.alipayNotifyEvent.findUnique({
        where: { notifyId: params.notify_id },
      });
      if (existing && existing.tenantId !== tenant.id) {
        throw new AlipayNotifyRejection({
          reason: "NOTIFY_ID_CONFLICT",
          httpStatus: 409,
          signatureValid: true,
          paymentId: payment.id,
        });
      }
      if (existing && (existing.status === "PROCESSED" || existing.status === "DUPLICATE")) {
        await tx.alipayNotifyEvent.update({
          where: { id: existing.id },
          data: { attempts: { increment: 1 } },
        });
        // 重复通知仍回 success 止重试；订单已支付时顺带补履约，
        // 覆盖首次履约失败后靠支付宝重试恢复的路径（履约可重入）。
        const paid = payment.status === "PAID" || payment.order.status !== "PENDING_PAYMENT";
        return {
          ack: true,
          httpStatus: 200,
          fulfillOrderId: paid ? payment.order.id : null,
        };
      }
      if (existing?.status === "REJECTED" && existing.signatureValid) {
        await tx.alipayNotifyEvent.update({
          where: { id: existing.id },
          data: { attempts: { increment: 1 } },
        });
        return { ack: false, httpStatus: 400, fulfillOrderId: null };
      }

      // 验签与核对全部通过后才在主事务内建/更新事件行，与账务同事务提交；
      // 此前未验签的拒绝行在此被真实通知接管。
      const event = existing
        ? await tx.alipayNotifyEvent.update({
            where: { id: existing.id },
            data: {
              ...fields,
              status: "RECEIVED",
              attempts: { increment: 1 },
              detail: { outcome: "RECEIVED" } as never,
            },
          })
        : await tx.alipayNotifyEvent.create({
            data: { ...fields, status: "RECEIVED", detail: { outcome: "RECEIVED" } as never },
          });
      const markEvent = async (status: "PROCESSED" | "DUPLICATE", outcome: string) => {
        await tx.alipayNotifyEvent.update({
          where: { id: event.id },
          data: {
            status,
            processedAt: new Date(),
            detail: { outcome, orderNo: payment.order.orderNo, paymentId: payment.id } as never,
          },
        });
      };

      if (check.tradeStatus === "WAIT_BUYER_PAY") {
        // 尚未付款：确认收悉止重试，后续支付成功以新 notify_id 通知入账。
        await markEvent("PROCESSED", "WAIT_BUYER_PAY");
        return { ack: true, httpStatus: 200, fulfillOrderId: null };
      }
      if (check.tradeStatus === "TRADE_CLOSED") {
        if (payment.status === "PENDING") {
          await tx.payment.updateMany({
            where: { id: payment.id, tenantId: tenant.id, status: "PENDING" },
            data: {
              status: "FAILED",
              providerTradeId: params.trade_no || payment.providerTradeId,
              failureCode: "ALIPAY_TRADE_CLOSED",
              failureMessage: "支付宝交易已关闭",
              alipayAppId: params.app_id,
              alipaySellerId: params.seller_id ?? null,
              alipayBuyerId: params.buyer_id ?? null,
            },
          });
        }
        await markEvent("PROCESSED", "TRADE_CLOSED");
        return { ack: true, httpStatus: 200, fulfillOrderId: null };
      }

      // TRADE_SUCCESS / TRADE_FINISHED：入账。
      if (payment.status === "PAID" && payment.order.status !== "PENDING_PAYMENT") {
        await markEvent("DUPLICATE", "ALREADY_PAID");
        return { ack: true, httpStatus: 200, fulfillOrderId: payment.order.id };
      }
      if (payment.status !== "PENDING") {
        throw new AlipayNotifyRejection({
          reason: "PAYMENT_NOT_PENDING",
          httpStatus: 409,
          signatureValid: true,
          paymentId: payment.id,
          detailExtra: { paymentStatus: payment.status },
        });
      }
      if (payment.order.status !== "PENDING_PAYMENT") {
        throw new AlipayNotifyRejection({
          reason: "ORDER_NOT_PAYABLE",
          httpStatus: 409,
          signatureValid: true,
          paymentId: payment.id,
          detailExtra: { orderStatus: payment.order.status },
        });
      }
      const paymentExpired =
        payment.expiresAt !== null && payment.expiresAt.getTime() < now.getTime();
      const orderExpired =
        payment.order.expiresAt !== null && payment.order.expiresAt.getTime() < now.getTime();
      if (paymentExpired || orderExpired) {
        // 过期通知只拒绝并审计，不复活已释放库存的订单；
        // 已实际扣款的需人工核对退款（与 processWebhook 同口径）。
        throw new AlipayNotifyRejection({
          reason: "ORDER_OR_PAYMENT_EXPIRED",
          httpStatus: 409,
          signatureValid: true,
          paymentId: payment.id,
          detailExtra: { paymentExpired, orderExpired },
        });
      }

      const paidAt = parseAlipayDateTime(params.gmt_payment) ?? now;
      assertOrderTransition(payment.order.status, "PAID");
      // CAS 置 PAID：并发不同 notify_id 只允许一笔入账，其余按重复处置。
      const claimed = await tx.payment.updateMany({
        where: { id: payment.id, tenantId: tenant.id, status: "PENDING" },
        data: {
          status: "PAID",
          providerTradeId: params.trade_no || payment.providerTradeId,
          paidAt,
          alipayAppId: params.app_id,
          alipaySellerId: params.seller_id ?? null,
          alipayBuyerId: params.buyer_id ?? null,
        },
      });
      if (claimed.count !== 1) {
        await markEvent("DUPLICATE", "ALREADY_PAID");
        return { ack: true, httpStatus: 200, fulfillOrderId: payment.order.id };
      }
      const pointsEarned = payment.order.userId
        ? pointsForAmount(payment.order.totalMinor)
        : 0;
      await tx.order.update({
        where: { id: payment.order.id },
        data: { status: "PAID", paidAt, pointsEarned },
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
        fromStatus: payment.order.status,
        toStatus: "PAID",
        actorType: "ALIPAY_NOTIFY",
        actorId: provider.code,
        reason: "支付宝异步通知确认支付成功",
        detail: {
          paymentId: payment.id,
          tradeNo: params.trade_no ?? null,
          notifyId: params.notify_id,
        },
      });
      await tx.paymentLog.create({
        data: {
          tenantId: tenant.id,
          paymentId: payment.id,
          level: "info",
          event: "alipay.notify_succeeded",
          message: "支付宝异步通知验签成功，订单已标记为已支付",
          detail: { tradeNo: params.trade_no ?? null, notifyId: params.notify_id } as never,
        },
      });
      await tx.outboxEvent.create({
        data: {
          tenantId: tenant.id,
          aggregateType: "ORDER",
          aggregateId: payment.order.id,
          eventType: "order.paid",
          dedupeKey: `order-paid:${payment.order.id}`,
          payload: {
            orderId: payment.order.id,
            orderNo: payment.order.orderNo,
            paymentId: payment.id,
          },
        },
      });
      await markEvent("PROCESSED", "PAID");
      return { ack: true, httpStatus: 200, fulfillOrderId: payment.order.id };
    });
  } catch (error) {
    if (error instanceof AlipayNotifyRejection) {
      // 主事务已回滚；审计在独立事务落库后再回 fail。
      return reject(error);
    }
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { code: unknown }).code)
        : null;
    if (code === "P2002") {
      // 并发同 notify_id 或 order.paid 去重键冲突：另一请求已入账，
      // 按重复通知回 success 并补履约，不重复账务。
      const existing = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.alipayNotifyEvent.findUnique({ where: { notifyId: params.notify_id } }),
      ).catch(() => null);
      if (
        existing &&
        existing.tenantId === tenant.id &&
        (existing.status === "PROCESSED" || existing.status === "DUPLICATE")
      ) {
        return { ack: true, httpStatus: 200, fulfillOrderId: payment.order.id };
      }
      return reject(new AlipayNotifyRejection({
        reason: "NOTIFY_CONFLICT",
        httpStatus: 409,
        signatureValid: true,
        paymentId: payment.id,
      }));
    }
    await persistAlipayNotifyRejection(
      prisma,
      auditContext,
      new AlipayNotifyRejection({
        reason: "PROCESSING_FAILED",
        httpStatus: 500,
        signatureValid: true,
        paymentId: payment.id,
        detailExtra: { errorCode: code ?? "UNKNOWN" },
      }),
    ).catch(() => undefined);
    return { ack: false, httpStatus: 500, fulfillOrderId: null };
  }
}

export function registerPaymentRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  app.get("/v1/payment-methods", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const providers = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.paymentProviderConfig.findMany({
        where: { tenantId: tenant.id, enabled: true },
        orderBy: { createdAt: "asc" },
        select: { code: true, name: true, type: true, config: true, merchantId: true, encryptedSecret: true },
      }),
    );
    const items = providers
      .map((provider) => {
        const cfg = provider.config && typeof provider.config === "object" && !Array.isArray(provider.config)
          ? provider.config as Record<string, unknown>
          : {};
        const integration = integrationInfoFor(provider.type, provider.config, config.nodeEnv, {
          merchantId: provider.merchantId,
          hasSecret: Boolean(provider.encryptedSecret),
          llxpApiBaseUrl: config.llxpApiBaseUrl,
        });
        return {
          code: provider.code,
          name: provider.name,
          type: provider.type,
          qrCodeUrl: typeof cfg.qrCodeUrl === "string" ? cfg.qrCodeUrl : null,
          qrInstructions: typeof cfg.qrInstructions === "string" ? cfg.qrInstructions : null,
          accountName: typeof cfg.accountName === "string" ? cfg.accountName : null,
          // 集成状态随支付方式下发：模拟渠道明确标注，支付宝官方模式
          // 下发产品与环境（沙箱明确标注），配置与密钥永不下发。
          integrationMode: integration.mode,
          simulated: integration.simulated,
          realIntegration: integration.realIntegration,
          alipayProduct: integration.mode === "REAL" ? integration.product ?? null : null,
          alipayEnvironment: integration.mode === "REAL" ? integration.environment ?? null : null,
          // LLX Pay 模式随支付方式下发：TEST 时 simulated=true，
          // 结算页据此标注测试通道；配置不完整为 BLOCKED 已被过滤。
          llxPayMode: provider.type === "LLX_PAY" ? integration.llxPayMode ?? null : null,
        };
      })
      // BLOCKED 网关（真实联调未完成）与生产环境的测试支付不对客户展示。
      .filter((item) => item.integrationMode !== "BLOCKED")
      .filter((item) => !(config.nodeEnv === "production" && item.type === "MOCK"));
    if (config.nodeEnv !== "production" && !items.some((item) => item.code === "mock")) {
      items.unshift({
        code: "mock", name: "Mock 模拟支付", type: "MOCK" as const,
        qrCodeUrl: null, qrInstructions: null, accountName: null,
        integrationMode: "SIMULATED" as const, simulated: true,
        realIntegration: "NOT_APPLICABLE" as const,
        alipayProduct: null, alipayEnvironment: null, llxPayMode: null,
      });
    }
    return { items };
  });

  app.get("/v1/orders/:orderNo", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const params = z.object({ orderNo: z.string().min(1).max(80) }).parse(req.params);
    const query = z.object({ accessToken: z.string().optional() }).parse(req.query);
    const { order } = await assertOrderAccess(req, prisma, tenant, params.orderNo, query.accessToken);
    await withTenantTransaction(prisma, tenant.id, (tx) =>
      expireOrderIfNeeded(tx, tenant.id, order.id),
    );
    const refreshed = await assertOrderAccess(req, prisma, tenant, params.orderNo, query.accessToken);
    const { accessTokenHash: _ignored, orderEvents, deliveries, ...safeOrder } = refreshed.order;
    return {
      ...safeOrder,
      events: orderEvents,
      deliveries: deliveries.map(({ encryptedContent, downloadTokenHash: _tokenHash, ...delivery }) => ({
        ...delivery,
        content: decodeDeliveryContent(encryptedContent, config),
      })),
    };
  });

  app.post("/v1/orders/:orderNo/cancel", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const params = z.object({ orderNo: z.string().min(1).max(80) }).parse(req.params);
    const body = z.object({ accessToken: z.string().optional(), reason: z.string().max(300).optional() }).parse(req.body ?? {});
    const { auth, order } = await assertOrderAccess(req, prisma, tenant, params.orderNo, body.accessToken);
    if (auth) assertCsrf(req, auth);
    const updated = await withTenantTransaction(prisma, tenant.id, (tx) =>
      cancelPendingOrder(tx, {
        tenantId: tenant.id,
        orderId: order.id,
        actorType: auth ? "USER" : "GUEST",
        actorId: auth?.user.id,
        reason: body.reason ?? "客户取消订单",
      }),
    );
    return { orderNo: updated.orderNo, status: updated.status };
  });

  app.post("/v1/orders/:orderNo/payments", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const params = z.object({ orderNo: z.string().min(1).max(80) }).parse(req.params);
    const body = createPaymentSchema.parse(req.body ?? {});
    const idempotencyKey = req.headers["idempotency-key"];
    if (typeof idempotencyKey !== "string" || idempotencyKey.length < 8 || idempotencyKey.length > 128) {
      throw badRequest("创建支付必须提供 8 到 128 个字符的 Idempotency-Key");
    }
    const { auth, order } = await assertOrderAccess(req, prisma, tenant, params.orderNo, body.accessToken);
    if (auth) assertCsrf(req, auth);

    await withTenantTransaction(prisma, tenant.id, (tx) =>
      expireOrderIfNeeded(tx, tenant.id, order.id),
    );
    const refreshed = await assertOrderAccess(req, prisma, tenant, params.orderNo, body.accessToken);
    if (refreshed.order.status !== "PENDING_PAYMENT") {
      throw conflict("订单当前状态不能创建支付");
    }

    let provider: PaymentProviderConfig | null = null;
    if (body.providerCode === "mock") {
      provider = await ensureMockProvider(prisma, tenant, config);
    } else {
      provider = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.paymentProviderConfig.findUnique({
          where: { tenantId_code: { tenantId: tenant.id, code: body.providerCode } },
        }),
      );
    }
    if (!provider || !provider.enabled) throw badRequest("支付方式不存在或已停用");
    // 先构造适配器做 BLOCKED/配置校验，避免为不可用网关落失败支付单。
    const adapter = adapterForProvider(provider, config);
    if (adapter.integration.mode === "BLOCKED") {
      throw new AppError(
        501,
        "REAL_INTEGRATION_BLOCKED",
        adapter.integration.blockedReason ?? "该支付渠道真实联调未完成（BLOCKED）",
      );
    }

    const existing = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.payment.findUnique({
        where: { tenantId_idempotencyKey: { tenantId: tenant.id, idempotencyKey } },
      }),
    );
    if (existing) {
      if (existing.orderId !== refreshed.order.id || existing.provider !== provider.code) {
        throw conflict("Idempotency-Key 已用于不同的支付请求");
      }
      return reply.code(200).send({
        ...existing,
        simulated: adapter.integration.simulated,
        integrationMode: adapter.integration.mode,
        product: adapter.integration.product ?? null,
        environment: adapter.integration.environment ?? null,
        llxPayMode: adapter.integration.llxPayMode ?? null,
        qrCode:
          adapter.integration.mode === "REAL" && adapter.integration.product === "precreate"
            ? existing.checkoutUrl
            : null,
      });
    }

    // 支付宝官方模式：异步通知必须落在店铺域名下才能解析租户，
    // 未在网关配置 notifyUrl 时按当前请求域名派生；同步返回默认
    // 回订单页，外部 returnUrl 只允许店铺域名或前台域名，防开放重定向。
    let notifyUrl = `/v1/payments/webhooks/${provider.id}`;
    let returnUrl = body.returnUrl;
    if (provider.type === "LLX_PAY") {
      // LLX Pay 通知必须落在店铺域名下才能解析租户；同步返回默认
      // 回订单页，外部 returnUrl 只允许店铺域名或前台域名。
      const origin = `${req.protocol}://${req.hostname}`;
      notifyUrl = `${origin}${LLX_PAY_NOTIFY_PATH}`;
      if (returnUrl) {
        const returnHost = new URL(returnUrl).hostname;
        const storefrontHost = (() => {
          try { return new URL(config.publicStorefrontUrl).hostname; } catch { return null; }
        })();
        if (![req.hostname, storefrontHost].includes(returnHost)) {
          throw badRequest("LLX Pay 同步返回地址域名不属于本店铺");
        }
      } else {
        returnUrl = `${origin}/orders/${encodeURIComponent(refreshed.order.orderNo)}`;
      }
    }
    if (provider.type === "ALIPAY" && adapter.integration.mode === "REAL") {
      const alipayConfig = parseAlipayProviderConfig(provider.config, provider.merchantId);
      const origin = `${req.protocol}://${req.hostname}`;
      notifyUrl = alipayConfig.notifyUrl ?? `${origin}/v1/payments/alipay/notify`;
      if (returnUrl) {
        const returnHost = new URL(returnUrl).hostname;
        const storefrontHost = (() => {
          try { return new URL(config.publicStorefrontUrl).hostname; } catch { return null; }
        })();
        const configuredHost = alipayConfig.returnUrl
          ? new URL(alipayConfig.returnUrl).hostname
          : null;
        if (![req.hostname, storefrontHost, configuredHost].includes(returnHost)) {
          throw badRequest("支付宝同步返回地址域名不属于本店铺");
        }
      } else {
        returnUrl = alipayConfig.returnUrl ?? `${origin}/orders/${encodeURIComponent(refreshed.order.orderNo)}`;
      }
    }

    const payment = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.payment.create({
        data: {
          tenantId: tenant.id,
          orderId: refreshed.order.id,
          providerConfigId: provider!.id,
          provider: provider!.code,
          // LLX Pay TEST 支付单以 method=llx-pay-test 隔离标记；
          // PROD 记录支付方式（alipay/wxpay）。
          method:
            provider!.type === "LLX_PAY"
              ? adapter.integration.llxPayMode === "TEST"
                ? "llx-pay-test"
                : (body.method ?? "alipay")
              : body.method,
          amountMinor: refreshed.order.totalMinor,
          currency: refreshed.order.currency,
          status: "PENDING",
          qrState: provider!.type === "QR_CODE" ? "AWAITING_SUBMISSION" : null,
          idempotencyKey,
        },
      }),
    );

    try {
      const result = await adapter.createPayment({
        tenantId: tenant.id,
        orderId: refreshed.order.id,
        orderNo: refreshed.order.orderNo,
        paymentId: payment.id,
        amountMinor: payment.amountMinor,
        currency: payment.currency,
        method: body.method,
        notifyUrl,
        returnUrl,
      });
      const updated = await withTenantTransaction(prisma, tenant.id, async (tx) => {
        const value = await tx.payment.update({
          where: { id: payment.id },
          data: {
            providerTradeId: result.providerTradeId,
            checkoutUrl: result.checkoutUrl,
            expiresAt: result.expiresAt,
            llxPayOrderNo: result.providerOrderNo ?? undefined,
          },
        });
        await tx.paymentLog.create({
          data: {
            tenantId: tenant.id,
            paymentId: payment.id,
            level: "info",
            event: "payment.created",
            message: "支付单已创建",
            detail: { provider: provider!.code, method: body.method },
          },
        });
        return value;
      });
      return reply.code(201).send({
        ...updated,
        simulated: result.simulated,
        integrationMode: result.integrationMode,
        qrCode: result.qrCode ?? null,
        product: result.product ?? null,
        environment: result.environment ?? null,
        llxPayMode: result.llxPayMode ?? null,
      });
    } catch (error) {
      // 下单超时/结果未知：支付单保持 PENDING 待查单对账，不误标失败；
      // 确定性拒绝才标 FAILED。两种情况都不改动订单状态。
      const unknownOutcome =
        error instanceof AppError &&
        (error.statusCode === 504 || error.code.includes("TIMEOUT") || error.code.includes("UNKNOWN"));
      await withTenantTransaction(prisma, tenant.id, async (tx) => {
        const errorDetails =
          error instanceof AppError && error.details && typeof error.details === "object"
            ? (error.details as Record<string, unknown>)
            : {};
        await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: unknownOutcome ? "PENDING" : "FAILED",
            // 超时已受理时网关交易号随异常回传并落库，供查单对账定位。
            providerTradeId:
              typeof errorDetails.providerTradeId === "string"
                ? errorDetails.providerTradeId
                : undefined,
            failureCode: error instanceof AppError ? error.code : "PROVIDER_ERROR",
            failureMessage: error instanceof Error ? error.message : "支付创建失败",
          },
        });
        await tx.paymentLog.create({
          data: {
            tenantId: tenant.id,
            paymentId: payment.id,
            level: "error",
            event: unknownOutcome ? "payment.create_unknown" : "payment.create_failed",
            message: unknownOutcome ? "支付下单结果未知，待查单对账" : "支付下单被网关拒绝",
            detail: { provider: provider!.code, failureCode: error instanceof AppError ? error.code : "PROVIDER_ERROR" },
          },
        });
      });
      throw error;
    }
  });

  app.post("/v1/payments/mock/complete", async (req) => {
    if (config.nodeEnv === "production") {
      throw new AppError(404, "NOT_FOUND", "Mock 支付在生产环境不可用");
    }
    const tenant = await resolveTenant(req, prisma, config);
    const body = z
      .object({
        paymentId: z.string().min(1).max(128),
        outcome: z.enum(["succeeded", "failed"]).default("succeeded"),
        accessToken: z.string().optional(),
      })
      .parse(req.body);
    const payment = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.payment.findFirst({
        where: { id: body.paymentId, tenantId: tenant.id, provider: "mock" },
        include: { order: true, providerConfig: true },
      }),
    );
    if (!payment?.providerConfig) throw notFound("Mock 支付单不存在");
    await assertOrderAccess(req, prisma, tenant, payment.order.orderNo, body.accessToken);

    const payload: PaymentWebhookPayload = {
      eventId: `mock_evt_${randomUUID()}`,
      eventType: body.outcome === "succeeded" ? "payment.succeeded" : "payment.failed",
      orderNo: payment.order.orderNo,
      paymentId: payment.id,
      providerTradeId: payment.providerTradeId ?? `mock_${payment.id}`,
      amountMinor: payment.amountMinor,
      currency: payment.currency,
      merchantId: payment.providerConfig.merchantId ?? undefined,
      occurredAt: new Date().toISOString(),
    };
    const timestamp = String(Math.floor(Date.now() / 1000));
    const adapter = adapterForProvider(payment.providerConfig, config) as MockPaymentAdapter;
    const signature = adapter.sign(payload, timestamp);
    const result = await processWebhook(
      prisma,
      config,
      tenant,
      payment.providerConfig,
      payload,
      signature,
      timestamp,
    );
    if (result.status === "PROCESSED" && body.outcome === "succeeded") {
      await processPaidOrderFulfillment(prisma, config, tenant, payment.order.id);
      await processResellerOrder(prisma, tenant, payment.order.id);
    }
    return { ...result, orderNo: payment.order.orderNo, paymentId: payment.id };
  });

  // 模拟渠道完成支付（仅非生产）：以模拟签名走与真实回调相同的
  // processWebhook 入账路径，不产生真实资金；生产环境恒 404。
  app.post("/v1/payments/simulated/complete", async (req) => {
    if (config.nodeEnv === "production") {
      throw new AppError(404, "NOT_FOUND", "模拟支付在生产环境不可用");
    }
    const tenant = await resolveTenant(req, prisma, config);
    const body = z
      .object({
        paymentId: z.string().min(1).max(128),
        outcome: z.enum(["succeeded", "failed"]).default("succeeded"),
        accessToken: z.string().optional(),
      })
      .parse(req.body);
    const payment = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.payment.findFirst({
        where: { id: body.paymentId, tenantId: tenant.id },
        include: { order: true, providerConfig: true },
      }),
    );
    if (!payment?.providerConfig) throw notFound("模拟支付单不存在");
    const adapter = adapterForProvider(payment.providerConfig, config);
    if (!adapter.integration.simulated || adapter.type === "MOCK" || !adapter.signCallback) {
      throw badRequest("该支付单不是模拟渠道支付单");
    }
    await assertOrderAccess(req, prisma, tenant, payment.order.orderNo, body.accessToken);
    const payload: PaymentWebhookPayload = {
      eventId: `sim_evt_${randomUUID()}`,
      eventType: body.outcome === "succeeded" ? "payment.succeeded" : "payment.failed",
      orderNo: payment.order.orderNo,
      paymentId: payment.id,
      providerTradeId: payment.providerTradeId ?? `sim_${payment.id}`,
      amountMinor: payment.amountMinor,
      currency: payment.currency,
      merchantId: payment.providerConfig.merchantId ?? undefined,
      occurredAt: new Date().toISOString(),
    };
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = adapter.signCallback(payload, timestamp);
    const result = await processWebhook(
      prisma, config, tenant, payment.providerConfig, payload, signature, timestamp,
    );
    if (result.status === "PROCESSED" && body.outcome === "succeeded") {
      await processPaidOrderFulfillment(prisma, config, tenant, payment.order.id);
      await processResellerOrder(prisma, tenant, payment.order.id);
    }
    return { ...result, orderNo: payment.order.orderNo, paymentId: payment.id, simulated: true };
  });

  app.post("/v1/payments/webhooks/:providerConfigId", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const params = z.object({ providerConfigId: z.string().min(1).max(128) }).parse(req.params);
    const payload = webhookSchema.parse(req.body);
    const signature = req.headers["x-llx-signature"];
    const timestamp = req.headers["x-llx-timestamp"];
    const provider = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.paymentProviderConfig.findFirst({
        where: { id: params.providerConfigId, tenantId: tenant.id },
      }),
    );
    if (!provider) {
      // 网关不存在或属于其他租户：同样独立审计（provider 用 unknown 命名空间，
      // 不污染真实网关的 eventId 空间），且不泄露对方租户信息。
      const rejection = new WebhookRejection({
        statusCode: 404,
        code: "PROVIDER_NOT_FOUND",
        message: "支付网关不存在",
        reason: "PROVIDER_NOT_FOUND_OR_CROSS_TENANT",
        signatureValid: false,
        detailExtra: { providerConfigId: params.providerConfigId },
      });
      await persistWebhookRejection(
        prisma,
        { tenant, providerCode: `unknown:${params.providerConfigId}`.slice(0, 80), providerConfigId: null, payload },
        rejection,
      );
      throw rejection;
    }
    if (typeof signature !== "string" || typeof timestamp !== "string") {
      const rejection = new WebhookRejection({
        statusCode: 401,
        code: "INVALID_SIGNATURE",
        message: "支付回调缺少签名或时间戳",
        reason: "MISSING_SIGNATURE",
        signatureValid: false,
      });
      await persistWebhookRejection(
        prisma,
        { tenant, providerCode: provider.code, providerConfigId: provider.id, payload },
        rejection,
      );
      throw rejection;
    }
    if (payload.eventType.startsWith("refund.")) {
      try {
        return await processRefundCallback(prisma, config, tenant, provider, payload, signature, timestamp);
      } catch (error) {
        if (error instanceof AppError) {
          const rejection = new WebhookRejection({
            statusCode: error.statusCode,
            code: error.code,
            message: error.message,
            reason: error.code,
            signatureValid: error.code !== "INVALID_SIGNATURE",
            paymentId: payload.paymentId,
          });
          await persistWebhookRejection(
            prisma,
            { tenant, providerCode: provider.code, providerConfigId: provider.id, payload },
            rejection,
          ).catch(() => undefined);
        }
        throw error;
      }
    }
    const result = await processWebhook(prisma, config, tenant, provider, payload, signature, timestamp);
    if (result.status === "PROCESSED" && payload.eventType === "payment.succeeded" && "orderId" in result && result.orderId) {
      await processPaidOrderFulfillment(prisma, config, tenant, result.orderId);
      await processResellerOrder(prisma, tenant, result.orderId);
    }
    return result;
  });

  // 支付宝官方异步通知：form 表单接收，验签核对后幂等置 PAID 并走
  // 现有履约；应答纯文本 success / fail。租户由通知域名解析，
  // notify_url 须配置为店铺域名下的本路径。
  app.post(
    "/v1/payments/alipay/notify",
    { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const text = (body: string, status = 200) =>
        reply.code(status).type("text/plain; charset=utf-8").send(body);
      let tenant: Tenant;
      try {
        tenant = await resolveTenant(req, prisma, config);
      } catch {
        return text(ALIPAY_NOTIFY_FAILURE, 404);
      }
      let params: AlipayNotifyParams;
      try {
        params = parseAlipayNotify(
          (req.body ?? {}) as Record<string, unknown>,
        );
      } catch {
        return text(ALIPAY_NOTIFY_FAILURE, 400);
      }
      if (!params.notify_id || !params.out_trade_no || !params.sign) {
        return text(ALIPAY_NOTIFY_FAILURE, 400);
      }
      const outcome = await processAlipayNotify(prisma, tenant, params);
      if (!outcome.ack) return text(ALIPAY_NOTIFY_FAILURE, outcome.httpStatus);
      if (outcome.fulfillOrderId) {
        try {
          await processPaidOrderFulfillment(prisma, config, tenant, outcome.fulfillOrderId);
          await processResellerOrder(prisma, tenant, outcome.fulfillOrderId);
        } catch (error) {
          // 入账已提交、履约失败：回 fail 让支付宝重试，重复通知
          // 分支会补履约；不回滚已确认的支付入账。
          req.log.error({ err: error }, "alipay notify fulfillment failed");
          return text(ALIPAY_NOTIFY_FAILURE, 500);
        }
      }
      return text(ALIPAY_NOTIFY_SUCCESS);
    },
  );

  // LLX Pay 支付成功通知：JSON 接收，原始报文验签（nonce=order_no），
  // 幂等入账后回纯文本 success；租户由通知域名解析，notify_url 为
  // 店铺域名下本路径。TEST 模式只置支付单 PAID（隔离口径见
  // llx-pay-service），不履约；PROD 入账后走现有履约。
  app.post(
    LLX_PAY_NOTIFY_PATH,
    { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const text = (body: string, status = 200) =>
        reply.code(status).type("text/plain; charset=utf-8").send(body);
      let tenant: Tenant;
      try {
        tenant = await resolveTenant(req, prisma, config);
      } catch {
        return text("fail", 404);
      }
      const rawBodyValue = (req as unknown as { rawBody?: unknown }).rawBody;
      const rawBody =
        typeof rawBodyValue === "string" ? rawBodyValue : JSON.stringify(req.body ?? {});
      const timestamp = req.headers["x-llxp-timestamp"];
      const signature = req.headers["x-llxp-sign"];
      const outcome = await processLlxPayNotify(prisma, config, tenant, {
        rawBody,
        timestamp: typeof timestamp === "string" ? timestamp : undefined,
        signature: typeof signature === "string" ? signature : undefined,
      });
      if (!outcome.ack) return text("fail", outcome.httpStatus);
      if (outcome.fulfillOrderId) {
        try {
          await processPaidOrderFulfillment(prisma, config, tenant, outcome.fulfillOrderId);
          await processResellerOrder(prisma, tenant, outcome.fulfillOrderId);
        } catch (error) {
          // 入账已提交、履约失败：回 fail 让 LLX Pay 重试；重复通知
          // 不重复入账，履约靠对账/后台补跑（履约可重入）。
          req.log.error({ err: error }, "llx pay notify fulfillment failed");
          return text("fail", 500);
        }
      }
      return text("success");
    },
  );

  app.get("/v1/admin/orders", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "orders.read");
    const query = z
      .object({
        status: z.enum(["PENDING_PAYMENT", "PAID", "PROCESSING", "FULFILLED", "CANCELLED", "EXPIRED", "REFUNDED", "PARTIALLY_REFUNDED"]).optional(),
        q: z.string().trim().max(100).optional(),
      })
      .parse(req.query);
    const orders = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.order.findMany({
        where: {
          tenantId: tenant.id,
          ...(query.status ? { status: query.status } : {}),
          ...(query.q
            ? {
                OR: [
                  { orderNo: { contains: query.q, mode: "insensitive" } },
                  { email: { contains: query.q, mode: "insensitive" } },
                ],
              }
            : {}),
        },
        orderBy: { createdAt: "desc" },
        take: 100,
        select: {
          id: true,
          orderNo: true,
          email: true,
          status: true,
          subtotalMinor: true,
          discountMinor: true,
          shippingMinor: true,
          taxMinor: true,
          totalMinor: true,
          currency: true,
          couponCode: true,
          createdAt: true,
          expiresAt: true,
          paidAt: true,
          items: {
            select: {
              productName: true, variantName: true, quantity: true,
              unitPriceMinor: true, lineTotalMinor: true, merchantId: true,
              merchant: { select: { name: true, commissionRateBps: true } },
            },
          },
          payments: {
            select: {
              id: true, provider: true, status: true, amountMinor: true, refundedMinor: true,
              method: true, qrState: true, qrSubmittedAt: true, expiresAt: true,
              providerConfig: { select: { code: true, type: true } },
            },
          },
        },
      }),
    );
    // 订单管理页据此显示「已提交凭证待核验」与确认到账入口：码支付
    // 已提交/核验中/待人工复核且订单待支付时 canReviewQr=true，确认
    // 仍走 POST /v1/admin/qr-payments/:paymentId/review（finance.manage
    // 后端强制），列表本身只读不放宽权限。
    return {
      items: orders.map((order: any) => ({
        ...order,
        payments: order.payments.map((payment: any) => {
          const { providerConfig, ...rest } = payment;
          const qrState = providerConfig?.type === "QR_CODE" ? effectiveQrState(payment) : null;
          return {
            ...rest,
            providerCode: providerConfig?.code ?? payment.provider,
            providerType: providerConfig?.type ?? null,
            qrState,
            canReviewQr: Boolean(
              qrState
              && ["USER_SUBMITTED", "VERIFYING", "REVIEW_REQUIRED"].includes(qrState)
              && order.status === "PENDING_PAYMENT",
            ),
          };
        }),
      })),
    };
  });

  app.patch("/v1/admin/orders/:orderId/status", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "orders.manage");
    const params = z.object({ orderId: z.string().min(1).max(128) }).parse(req.params);
    const body = z
      .object({
        status: z.enum(["PROCESSING", "FULFILLED", "CANCELLED", "EXPIRED"]),
        reason: z.string().trim().max(300).optional(),
      })
      .parse(req.body);

    const updated = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      if (body.status === "CANCELLED" || body.status === "EXPIRED") {
        return cancelPendingOrder(tx, {
          tenantId: tenant.id,
          orderId: params.orderId,
          actorType: "USER",
          actorId: auth.user.id,
          reason: body.reason,
          expired: body.status === "EXPIRED",
        });
      }
      const order = await tx.order.findFirst({ where: { id: params.orderId, tenantId: tenant.id } });
      if (!order) throw notFound("订单不存在");
      assertOrderTransition(order.status, body.status);
      const value = await tx.order.update({ where: { id: order.id }, data: { status: body.status } });
      await recordOrderEvent(tx, {
        tenantId: tenant.id,
        orderId: order.id,
        fromStatus: order.status,
        toStatus: body.status,
        actorType: "USER",
        actorId: auth.user.id,
        reason: body.reason,
      });
      return value;
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "order.status_updated", "Order", updated.id, {
      status: updated.status,
    });
    return { id: updated.id, orderNo: updated.orderNo, status: updated.status };
  });

  app.post("/v1/admin/orders/expire-pending", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "orders.manage");
    const expired = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const orders = await tx.order.findMany({
        where: {
          tenantId: tenant.id,
          status: "PENDING_PAYMENT",
          expiresAt: { lte: new Date() },
        },
        select: { id: true },
        take: 100,
      });
      for (const order of orders) {
        await expireOrderIfNeeded(tx, tenant.id, order.id);
      }
      return orders.length;
    });
    return { ok: true, expired };
  });

  app.get("/v1/admin/payment-providers", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.read");
    const providers = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.paymentProviderConfig.findMany({
        where: { tenantId: tenant.id },
        orderBy: { createdAt: "asc" },
      }),
    );
    return {
      items: providers.map(({ encryptedSecret, ...provider }) => ({
        ...provider,
        hasSecret: Boolean(encryptedSecret),
        // 后台明确展示集成状态：支付宝官方模式（默认沙箱、配置完整
        // 才可用）/模拟模式/微信易支付 BLOCKED，与适配器行为同口径。
        integration: integrationInfoFor(provider.type, provider.config, config.nodeEnv, {
          merchantId: provider.merchantId,
          hasSecret: Boolean(encryptedSecret),
          llxpApiBaseUrl: config.llxpApiBaseUrl,
        }),
      })),
    };
  });

  app.post("/v1/admin/payment-providers", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const body = providerSchema.parse(req.body);
    const existingProvider = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.paymentProviderConfig.findUnique({
        where: { tenantId_code: { tenantId: tenant.id, code: body.code } },
        select: { encryptedSecret: true },
      }),
    );
    assertNoPrivateKeyInConfig(body.type, body.config);
    assertLlxPayProviderCode(body.type, body.code);
    // LLX Pay merchantId 列与 config.llxMerchantId 同步（任一填写即可）。
    const merchantId =
      body.merchantId ??
      (body.type === "LLX_PAY"
        ? parseLlxPayProviderConfig(body.config, null, config.llxpApiBaseUrl).llxMerchantId
        : null);
    assertProviderEnableAllowed({
      type: body.type,
      enabled: body.enabled,
      config: body.config,
      nodeEnv: config.nodeEnv,
      hasSecret: Boolean(body.secret || existingProvider?.encryptedSecret),
      merchantId,
      secret: providerSecretForValidation(config, body.secret, existingProvider?.encryptedSecret),
    });
    const provider = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.paymentProviderConfig.upsert({
        where: { tenantId_code: { tenantId: tenant.id, code: body.code } },
        update: { name: body.name, type: body.type, enabled: body.enabled, merchantId, config: body.config as never, encryptedSecret: body.secret ? encryptSecret(body.secret, config.dataEncryptionKeyring, "payment-provider-secret") : undefined },
        create: {
          tenantId: tenant.id,
          code: body.code,
          name: body.name,
          type: body.type,
          enabled: body.enabled,
          merchantId,
          config: body.config as never,
          encryptedSecret: body.secret ? encryptSecret(body.secret, config.dataEncryptionKeyring, "payment-provider-secret") : null,
        },
      }),
    );
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "payment_provider.created", "PaymentProviderConfig", provider.id, {
      code: provider.code,
      type: provider.type,
      enabled: provider.enabled,
    });
    const { encryptedSecret, ...safeProvider } = provider;
    return reply.code(201).send({
      ...safeProvider,
      hasSecret: Boolean(encryptedSecret),
      integration: integrationInfoFor(provider.type, provider.config, config.nodeEnv, {
        merchantId: provider.merchantId,
        hasSecret: Boolean(encryptedSecret),
        llxpApiBaseUrl: config.llxpApiBaseUrl,
      }),
    });
  });

  app.patch("/v1/admin/payment-providers/:providerId", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ providerId: z.string().min(1).max(128) }).parse(req.params);
    const body = providerSchema.partial().parse(req.body);
    const provider = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.paymentProviderConfig.findFirst({
        where: { id: params.providerId, tenantId: tenant.id },
      });
      if (!existing) throw notFound("支付网关不存在");
      const type = body.type ?? existing.type;
      const enabled = body.enabled ?? existing.enabled;
      assertNoPrivateKeyInConfig(type, body.config ?? existing.config);
      assertLlxPayProviderCode(type, body.code ?? existing.code);
      // LLX Pay merchantId 列与 config.llxMerchantId 同步（改 config 时回填列）。
      const merchantId = body.merchantId
        ?? (type === "LLX_PAY" && body.config
          ? parseLlxPayProviderConfig(body.config, existing.merchantId, config.llxpApiBaseUrl).llxMerchantId
          : existing.merchantId);
      assertProviderEnableAllowed({
        type,
        enabled,
        config: body.config ?? existing.config,
        nodeEnv: config.nodeEnv,
        hasSecret: Boolean(body.secret || existing.encryptedSecret),
        merchantId,
        secret: providerSecretForValidation(config, body.secret, existing.encryptedSecret),
      });
      return tx.paymentProviderConfig.update({
        where: { id: existing.id },
        data: {
          code: body.code,
          name: body.name,
          type: body.type,
          enabled: body.enabled,
          merchantId: body.merchantId ?? (type === "LLX_PAY" && body.config ? merchantId : undefined),
          config: body.config as never,
          encryptedSecret: body.secret ? encryptSecret(body.secret, config.dataEncryptionKeyring, "payment-provider-secret") : undefined,
        },
      });
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "payment_provider.updated", "PaymentProviderConfig", provider.id, {
      code: provider.code,
      enabled: provider.enabled,
    });
    const { encryptedSecret, ...safeProvider } = provider;
    return {
      ...safeProvider,
      hasSecret: Boolean(encryptedSecret),
      integration: integrationInfoFor(provider.type, provider.config, config.nodeEnv, {
        merchantId: provider.merchantId,
        hasSecret: Boolean(encryptedSecret),
        llxpApiBaseUrl: config.llxpApiBaseUrl,
      }),
    };
  });


  // LLX Pay 连接测试：真实调支付中心 /health + 签名查不存在订单
  // 验证凭证；只回 {ok,latencyMs,message}，不回显任何密钥。
  app.post("/v1/admin/payment-providers/:providerId/test-connection", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const params = z.object({ providerId: z.string().min(1).max(128) }).parse(req.params);
    const provider = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.paymentProviderConfig.findFirst({
        where: { id: params.providerId, tenantId: tenant.id },
      }),
    );
    if (!provider) throw notFound("支付网关不存在");
    if (provider.type !== "LLX_PAY") {
      throw badRequest("连接测试仅支持 LLX Pay 网关");
    }
    let adapter: LlxPayPaymentAdapter;
    try {
      adapter = adapterForProvider(provider, config) as LlxPayPaymentAdapter;
    } catch (error) {
      return {
        ok: false,
        latencyMs: 0,
        message: error instanceof Error ? error.message : "LLX Pay 配置不完整",
      };
    }
    const result = await adapter.testConnection();
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "payment_provider.connection_tested", "PaymentProviderConfig", provider.id, {
      code: provider.code,
      ok: result.ok,
      latencyMs: result.latencyMs,
    });
    return result;
  });

  // LLX Pay 状态：当前租户商户映射、最近通知/对账/开通结果。
  app.get("/v1/admin/llx-pay/status", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.read");
    return llxPayStatus(prisma, config, tenant);
  });

  // LLX Pay 商户开通：为当前租户在支付中心建商户并回填配置（幂等，
  // 默认 TEST 模式、未启用）；失败退避记录见 status.provision。
  app.post("/v1/admin/llx-pay/provision", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    const outcome = await provisionTenantLlxPay(prisma, config, tenant, {
      actorUserId: auth.user.id,
    });
    return outcome;
  });

  /* ---------------------------------------------------------------- */
  /* 扫码支付：私有截图凭证、状态机、监听设备与 HMAC 回调              */
  /* ---------------------------------------------------------------- */

  const qrProofParams = z.object({
    orderNo: z.string().min(1).max(80),
    paymentId: z.string().min(1).max(128),
  });

  async function loadQrPaymentForOrder(tenantId: string, orderId: string, paymentId: string) {
    const payment = await withTenantTransaction(prisma, tenantId, (tx) =>
      tx.payment.findFirst({
        where: { id: paymentId, tenantId, orderId },
        include: { providerConfig: true },
      }),
    );
    if (!payment || payment.providerConfig?.type !== "QR_CODE") {
      throw notFound("码支付记录不存在");
    }
    return payment;
  }

  function assertQrProofSubmittable(payment: { qrState: unknown; qrReference: string | null; status: never }) {
    const state = effectiveQrState(payment as never);
    if (state === "VERIFYING") {
      throw conflict("付款凭证正在核验中，请稍后再试");
    }
    if (!["AWAITING_SUBMISSION", "USER_SUBMITTED", "REVIEW_REQUIRED"].includes(state)) {
      throw conflict("该支付单当前不能提交凭证");
    }
    return state;
  }

  // 截图私有上传第一步：创建私有资产并换取短时上传地址。
  // 截图含付款信息，visibility 恒为 PRIVATE，绝不生成公开链接。
  app.post("/v1/orders/:orderNo/payments/:paymentId/qr-proof/asset", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const params = qrProofParams.parse(req.params);
    const body = z.object({
      accessToken: z.string().optional(),
      filename: z.string().trim().min(1).max(255),
      contentType: z.string().trim().min(1).max(120),
      sizeBytes: z.number().int().positive(),
    }).parse(req.body);
    const { auth, order } = await assertOrderAccess(req, prisma, tenant, params.orderNo, body.accessToken);
    if (auth) assertCsrf(req, auth);
    const payment = await loadQrPaymentForOrder(tenant.id, order.id, params.paymentId);
    assertQrProofSubmittable(payment as never);
    const contentType = normalizeContentType(body.contentType);
    if (!imageContentTypes.has(contentType)) {
      throw badRequest("付款截图仅支持 JPEG、PNG、WebP、GIF 或 AVIF 图片");
    }
    validateUpload({ kind: "IMAGE", contentType, sizeBytes: body.sizeBytes, filename: body.filename, visibility: "PRIVATE" });
    const filename = sanitizeFilename(body.filename);
    const asset = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.storageAsset.create({
        data: {
          tenantId: tenant.id,
          kind: "QR_PROOF",
          visibility: "PRIVATE",
          status: "PENDING",
          bucket: useLocalStorage(config) ? "local-storage" : config.s3Bucket,
          objectKey: buildObjectKey({ tenantId: tenant.id, kind: "qr-proof", filename }),
          originalName: filename,
          contentType,
          sizeBytes: body.sizeBytes,
          createdById: auth?.user.id ?? null,
          orderId: order.id,
        },
      }),
    );
    const uploadUrl = await createUploadUrl(config, asset);
    return reply.code(201).send({
      assetId: asset.id,
      uploadUrl,
      method: "PUT",
      expiresInSeconds: 900,
      visibility: "PRIVATE",
    });
  });

  // 截图上传完成：魔数/结构校验 + 病毒扫描（必需时 fail-closed）+
  // 解码重编码剥离 EXIF，全部通过才 READY；与管理员存储资产同一流程。
  app.post("/v1/orders/:orderNo/payments/:paymentId/qr-proof/complete", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const params = qrProofParams.parse(req.params);
    const body = z.object({
      accessToken: z.string().optional(),
      assetId: z.string().min(1).max(128),
    }).parse(req.body);
    const { auth, order } = await assertOrderAccess(req, prisma, tenant, params.orderNo, body.accessToken);
    if (auth) assertCsrf(req, auth);
    await loadQrPaymentForOrder(tenant.id, order.id, params.paymentId);
    const asset = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.storageAsset.findFirst({
        where: {
          id: body.assetId,
          tenantId: tenant.id,
          kind: "QR_PROOF",
          visibility: "PRIVATE",
          orderId: order.id,
        },
      }),
    );
    if (!asset) throw notFound("付款截图不存在");
    const finalized = await finalizeStorageAsset(prisma, config, asset);
    return {
      asset: {
        id: finalized.id,
        status: finalized.status,
        contentType: finalized.contentType,
        sizeBytes: finalized.sizeBytes,
        sha256: finalized.sha256,
        visibility: finalized.visibility,
      },
    };
  });

  // 提交付款凭证：状态机 AWAITING/USER_SUBMITTED/REVIEW_REQUIRED ->
  // USER_SUBMITTED；付款流水号/备注选填——只传截图、或截图与备注
  // 都没有也可提交待核验（备注为空 qrReference=null 可辨识，监听
  // 匹配以订单号为备注兜底）；流水号或截图哈希与他单重复时转
  // REVIEW_REQUIRED，不直接拒绝客户提交，但绝不自动确认，
  // 管理员仍须核对真实到账。外部截图链接不再接受。
  app.post("/v1/orders/:orderNo/payments/:paymentId/qr-proof", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const params = qrProofParams.parse(req.params);
    const body = z.object({
      accessToken: z.string().optional(),
      qrReference: z
        .string()
        .trim()
        .max(160)
        .optional()
        .transform((value) => (value ? value : undefined)),
      qrProofAssetId: z.string().min(1).max(128).optional(),
      qrProofUrl: z.string().max(2000).optional(),
    }).parse(req.body);
    if (body.qrProofUrl) {
      throw badRequest("付款截图请通过私有上传提交，不再接受外部截图链接");
    }
    const { auth, order } = await assertOrderAccess(req, prisma, tenant, params.orderNo, body.accessToken);
    if (auth) assertCsrf(req, auth);
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const payment = await tx.payment.findFirst({
        where: { id: params.paymentId, tenantId: tenant.id, orderId: order.id },
        include: { providerConfig: true },
      });
      if (!payment || payment.providerConfig?.type !== "QR_CODE") throw notFound("码支付记录不存在");
      assertQrProofSubmittable(payment as never);
      let proofAsset = null;
      if (body.qrProofAssetId) {
        proofAsset = await tx.storageAsset.findFirst({
          where: {
            id: body.qrProofAssetId,
            tenantId: tenant.id,
            kind: "QR_PROOF",
            visibility: "PRIVATE",
            status: "READY",
            orderId: order.id,
          },
        });
        if (!proofAsset) throw badRequest("付款截图尚未上传完成或校验未通过");
      }
      const effectiveReference = body.qrReference ?? payment.qrReference ?? null;
      const duplicateReference = effectiveReference ? await tx.payment.findFirst({
        where: {
          tenantId: tenant.id,
          qrReference: effectiveReference,
          id: { not: payment.id },
          qrState: { in: ["USER_SUBMITTED", "VERIFYING", "REVIEW_REQUIRED", "CONFIRMED"] },
        },
        select: { id: true },
      }) : null;
      let duplicateProof = false;
      if (proofAsset?.sha256) {
        const sameAssets = await tx.storageAsset.findMany({
          where: { tenantId: tenant.id, kind: "QR_PROOF", sha256: proofAsset.sha256 },
          select: { id: true },
        });
        const sameProof = await tx.payment.findFirst({
          where: {
            tenantId: tenant.id,
            id: { not: payment.id },
            qrProofAssetId: { in: sameAssets.map((asset) => asset.id) },
            qrState: { in: ["USER_SUBMITTED", "VERIFYING", "REVIEW_REQUIRED", "CONFIRMED"] },
          },
          select: { id: true },
        });
        duplicateProof = Boolean(sameProof);
      }
      const reviewReason = duplicateReference
        ? "DUPLICATE_REFERENCE"
        : duplicateProof
          ? "DUPLICATE_PROOF_IMAGE"
          : null;
      const updated = await transitionQrState(tx, {
        tenantId: tenant.id,
        payment,
        to: reviewReason ? "REVIEW_REQUIRED" : "USER_SUBMITTED",
        actorType: auth ? "USER" : "GUEST",
        actorId: auth?.user.id,
        reason: reviewReason ? `客户提交凭证与他单重复，转人工复核：${reviewReason}` : "客户提交扫码付款凭证",
        data: {
          status: "PENDING",
          qrReference: effectiveReference,
          qrProofAssetId: body.qrProofAssetId ?? payment.qrProofAssetId,
          qrSubmittedAt: new Date(),
          qrReviewNote: null,
          qrReviewedAt: null,
          qrVerifyClaimedAt: null,
          qrVerifyClaimedByDeviceId: null,
          failureCode: null,
          failureMessage: null,
        },
        detail: {
          hasProofAsset: Boolean(body.qrProofAssetId ?? payment.qrProofAssetId),
          hasReference: Boolean(effectiveReference),
        },
      });
      await tx.outboxEvent.create({
        data: {
          tenantId: tenant.id,
          aggregateType: "ORDER",
          aggregateId: order.id,
          eventType: "payment.qr_proof_submitted",
          dedupeKey: `qr-proof:${payment.id}:${updated.qrStateVersion}`,
          payload: { orderId: order.id, orderNo: order.orderNo, paymentId: payment.id, qrState: updated.qrState },
        },
      });
      return { payment: updated, reviewReason };
    });
    const { qrProofUrl: _legacyProofUrl, ...safePayment } = result.payment;
    return {
      payment: safePayment,
      qrState: result.payment.qrState,
      hasQrProofAsset: Boolean(result.payment.qrProofAssetId),
      hasQrReference: Boolean(result.payment.qrReference),
      message: result.reviewReason
        ? "付款凭证已提交，因与已有记录重复将由管理员人工核对。"
        : "付款凭证已提交，等待核验到账。",
    };
  });

  // 旧版共享令牌只读轮询（兼容已部署 Windows 监听程序）：只能看待核验
  // 列表，不能认领、不能确认；新设备应注册独立密钥走下方签名接口。
  app.get("/v1/listener/qr-payments", async (req) => {
    const supplied = String(req.headers["x-listener-token"] || "");
    const expected = config.listenerToken || "";
    const suppliedHash = createHash("sha256").update(supplied).digest();
    const expectedHash = createHash("sha256").update(expected).digest();
    if (!expected || !timingSafeEqual(suppliedHash, expectedHash)) {
      throw new AppError(401, "INVALID_LISTENER_TOKEN", "监听令牌无效");
    }
    const tenant = await resolveTenant(req, prisma, config);
    const items = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.payment.findMany({
        where: {
          tenantId: tenant.id,
          status: "PENDING",
          OR: [
            { qrState: { in: ["USER_SUBMITTED", "REVIEW_REQUIRED", "VERIFYING"] } },
            { qrState: null },
          ],
        },
        include: { order: { select: { orderNo: true, email: true, totalMinor: true, currency: true } } },
        orderBy: { updatedAt: "desc" },
        take: 50,
      }),
    );
    return {
      pendingCount: items.length,
      items: items.map((item) => ({
        paymentId: item.id,
        orderNo: item.order.orderNo,
        email: item.order.email,
        amountMinor: item.amountMinor,
        currency: item.currency,
        // 备注选填：未填时以订单号为匹配备注兜底，hasQrReference 标识客户是否自报。
        qrReference: item.qrReference ?? item.order.orderNo,
        hasQrReference: Boolean(item.qrReference),
        hasQrProofAsset: Boolean(item.qrProofAssetId),
        qrState: effectiveQrState(item),
        qrSubmittedAt: item.qrSubmittedAt,
        updatedAt: item.updatedAt,
      })),
      checkedAt: new Date().toISOString(),
    };
  });

  // 设备签名轮询：HMAC + 时间戳 + nonce（消费防重放），仅本设备绑定
  // 网关的待核验支付单，不返回客户邮箱等无关隐私。
  app.get("/v1/listener/device/qr-payments", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await authenticateQrDevice(req, prisma, config, tenant, { action: "poll" });
    const items = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      await consumeQrNonce(tx, tenant.id, auth.device.id, auth.nonce);
      await tx.qrListenerDevice.update({
        where: { id: auth.device.id },
        data: { lastSeenAt: new Date() },
      });
      return tx.payment.findMany({
        where: {
          tenantId: tenant.id,
          providerConfigId: auth.device.providerConfigId,
          qrState: { in: ["USER_SUBMITTED", "REVIEW_REQUIRED", "VERIFYING"] },
        },
        include: { order: { select: { orderNo: true, totalMinor: true, currency: true } } },
        orderBy: { qrSubmittedAt: "asc" },
        take: 50,
      });
    }).catch((error) => {
      if (isUniqueViolation(error)) {
        throw new AppError(409, "QR_NONCE_REPLAY", "nonce 已被使用，疑似重放请求");
      }
      throw error;
    });
    return {
      pendingCount: items.length,
      items: items.map((item) => ({
        paymentId: item.id,
        orderNo: item.order.orderNo,
        amountMinor: item.amountMinor,
        currency: item.currency,
        qrReference: item.qrReference ?? item.order.orderNo,
        hasQrReference: Boolean(item.qrReference),
        hasQrProofAsset: Boolean(item.qrProofAssetId),
        qrState: effectiveQrState(item),
        qrStateVersion: item.qrStateVersion,
        qrSubmittedAt: item.qrSubmittedAt,
        claimedByDeviceId: item.qrVerifyClaimedByDeviceId,
        updatedAt: item.updatedAt,
      })),
      checkedAt: new Date().toISOString(),
    };
  });

  // 设备认领核验：USER_SUBMITTED/REVIEW_REQUIRED/AWAITING -> VERIFYING，
  // 认领有效期 10 分钟，超时可被其他设备重新认领；CAS 防并发双认领。
  app.post("/v1/listener/device/qr-payments/:paymentId/claim", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const params = z.object({ paymentId: z.string().min(1).max(128) }).parse(req.params);
    const auth = await authenticateQrDevice(req, prisma, config, tenant, {
      action: "claim",
      paymentId: params.paymentId,
    });
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      await consumeQrNonce(tx, tenant.id, auth.device.id, auth.nonce);
      const payment = await tx.payment.findFirst({
        where: { id: params.paymentId, tenantId: tenant.id },
        include: { order: { select: { orderNo: true } } },
      });
      if (!payment || payment.providerConfigId !== auth.device.providerConfigId) {
        throw notFound("码支付记录不存在");
      }
      const state = effectiveQrState(payment);
      const now = new Date();
      if (state === "VERIFYING" && payment.qrVerifyClaimedByDeviceId === auth.device.id) {
        return { payment, orderNo: payment.order.orderNo, alreadyClaimed: true };
      }
      if (
        state === "VERIFYING" &&
        payment.qrVerifyClaimedAt &&
        now.getTime() - payment.qrVerifyClaimedAt.getTime() < QR_VERIFY_CLAIM_TTL_MS
      ) {
        throw conflict("该支付单正被其他设备核验");
      }
      if (!["AWAITING_SUBMISSION", "USER_SUBMITTED", "REVIEW_REQUIRED", "VERIFYING"].includes(state)) {
        throw conflict("该支付单当前不能认领核验");
      }
      const updated = await transitionQrState(tx, {
        tenantId: tenant.id,
        payment,
        to: "VERIFYING",
        actorType: "QR_LISTENER_DEVICE",
        actorId: auth.device.id,
        reason: "监听设备认领核验",
        data: { qrVerifyClaimedAt: now, qrVerifyClaimedByDeviceId: auth.device.id },
      });
      await tx.qrListenerDevice.update({
        where: { id: auth.device.id },
        data: { lastSeenAt: now },
      });
      return { payment: updated, orderNo: payment.order.orderNo, alreadyClaimed: false };
    }).catch((error) => {
      if (isUniqueViolation(error)) {
        throw new AppError(409, "QR_NONCE_REPLAY", "nonce 已被使用，疑似重放请求");
      }
      throw error;
    });
    return {
      paymentId: result.payment.id,
      orderNo: result.orderNo,
      qrState: result.payment.qrState,
      qrStateVersion: result.payment.qrStateVersion,
      alreadyClaimed: result.alreadyClaimed,
      claimExpiresAt: new Date(Date.now() + QR_VERIFY_CLAIM_TTL_MS).toISOString(),
    };
  });

  // 设备到账回调：HMAC 时间戳+nonce 签名，见 qr-callback-service。
  // 重试约定：同 eventId、换新 nonce/时间戳重新签名；精确重放返回
  // 同一结论的 DUPLICATE 确认，账务只发生一次。
  const qrCallbackSchema = z.object({
    eventId: z.string().min(1).max(160),
    eventType: z.literal("qr_payment.received"),
    paymentId: z.string().min(1).max(128).optional(),
    orderNo: z.string().min(1).max(80).optional(),
    providerTradeId: z.string().min(1).max(160),
    amountMinor: z.number().int().nonnegative(),
    currency: z.string().trim().toUpperCase().length(3),
    reference: z.string().trim().min(1).max(160),
    occurredAt: z.string().datetime(),
  }).refine((value) => Boolean(value.paymentId || value.orderNo), {
    message: "paymentId 与 orderNo 至少提供一个",
  });

  app.post("/v1/listener/device/qr-callbacks", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const payload = qrCallbackSchema.parse(req.body) as QrCallbackPayload;
    const auth = await authenticateQrDevice(req, prisma, config, tenant, payload, payload.eventId);
    const result = await processQrCallback(prisma, tenant, auth, payload);
    if (result.outcome === "CONFIRMED" && !result.duplicate && result.paymentId) {
      const payment = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.payment.findFirst({
          where: { id: result.paymentId!, tenantId: tenant.id },
          select: { orderId: true },
        }),
      );
      if (payment) {
        await processPaidOrderFulfillment(prisma, config, tenant, payment.orderId);
        await processResellerOrder(prisma, tenant, payment.orderId);
      }
    }
    return reply.code(result.httpStatus).send({
      ok: result.httpStatus < 300,
      outcome: result.outcome,
      duplicate: result.duplicate,
      reason: result.reason,
      paymentId: result.paymentId,
      orderNo: result.orderNo,
      qrState: result.qrState,
    });
  });

  /* ---------------------------------------------------------------- */
  /* 管理端：码支付列表、截图查看、监听设备管理、回调事件              */
  /* ---------------------------------------------------------------- */

  // 支付后台管理列表：八个分类（待付款/已提交/核验中/待人工复核/
  // 已确认/已拒绝/已过期/重复回调）+ 计数 + 搜索 + 分页。
  // “重复回调”指存在 outcome=DUPLICATE 回调事件的支付单，与状态类
  // 不互斥。只读财务（finance.read）可查看，allowedActions 恒为空；
  // 写操作仍由 review 接口独立要求 finance.manage。
  app.get("/v1/admin/qr-payments", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    const member = await requireTenantPermission(prisma, tenant, auth, "finance.read");
    const canManageFinance = permissionsForTenantRole(member.role).includes("finance.manage");
    const query = z.object({
      category: z.enum(QR_ADMIN_CATEGORIES).optional(),
      // 兼容旧参数 state（仅七个状态类）。
      state: z.enum(["AWAITING_SUBMISSION", "USER_SUBMITTED", "VERIFYING", "REVIEW_REQUIRED", "CONFIRMED", "REJECTED", "EXPIRED"]).optional(),
      q: z.string().trim().min(1).max(160).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
      offset: z.coerce.number().int().min(0).max(100_000).default(0),
    }).parse(req.query);
    const category = query.category ?? query.state;
    const baseWhere = {
      tenantId: tenant.id,
      providerConfig: { type: "QR_CODE" as const },
    };
    const searchWhere = query.q
      ? {
          OR: [
            { qrReference: { contains: query.q, mode: "insensitive" as const } },
            { providerTradeId: { contains: query.q, mode: "insensitive" as const } },
            { order: { orderNo: { contains: query.q, mode: "insensitive" as const } } },
            { order: { email: { contains: query.q, mode: "insensitive" as const } } },
          ],
        }
      : {};
    const categoryWhere =
      category === "DUPLICATE_CALLBACK"
        ? { qrCallbackEvents: { some: { tenantId: tenant.id, outcome: "DUPLICATE" as const } } }
        : category
          ? { qrState: category }
          : {};
    const where = { ...baseWhere, ...searchWhere, ...categoryWhere };
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [items, total, stateGroups, duplicatePayments] = await Promise.all([
        tx.payment.findMany({
          where,
          include: {
            order: { select: { orderNo: true, email: true, status: true, totalMinor: true, currency: true } },
            qrProofAsset: { select: { id: true, status: true, contentType: true, sizeBytes: true, sha256: true, visibility: true } },
            qrCallbackEvents: {
              where: { tenantId: tenant.id },
              orderBy: { receivedAt: "desc" },
              take: 5,
              select: { id: true, eventId: true, providerTradeId: true, amountMinor: true, currency: true, outcome: true, reason: true, receivedAt: true },
            },
          },
          orderBy: { createdAt: "desc" },
          take: query.limit,
          skip: query.offset,
        }),
        tx.payment.count({ where }),
        tx.payment.groupBy({
          by: ["qrState"],
          where: { ...baseWhere, ...searchWhere },
          _count: { _all: true },
        }),
        tx.qrCallbackEvent.groupBy({
          by: ["paymentId"],
          where: { tenantId: tenant.id, outcome: "DUPLICATE", paymentId: { not: null } },
          _count: { _all: true },
        }),
      ]);
      // 重复回调计数须与搜索口径一致：有搜索词时按命中支付单过滤。
      let duplicateCount = duplicatePayments.length;
      if (query.q && duplicatePayments.length) {
        duplicateCount = await tx.payment.count({
          where: {
            ...baseWhere,
            ...searchWhere,
            id: { in: duplicatePayments.map((row) => row.paymentId as string) },
          },
        });
      }
      const duplicateByPayment = new Map(
        duplicatePayments.map((row) => [row.paymentId as string, row._count._all]),
      );
      const counts = Object.fromEntries(
        QR_ADMIN_CATEGORIES.map((key) => [key, 0]),
      ) as Record<(typeof QR_ADMIN_CATEGORIES)[number], number>;
      for (const group of stateGroups) {
        if (group.qrState && group.qrState in counts) {
          counts[group.qrState as keyof typeof counts] = group._count._all;
        }
      }
      counts.DUPLICATE_CALLBACK = duplicateCount;
      return { items, total, counts, duplicateByPayment };
    });
    return {
      items: result.items.map(({ qrProofUrl, qrCallbackEvents, ...item }) => {
        const state = effectiveQrState(item);
        return {
          ...item,
          qrState: state,
          category: state,
          categoryLabel: QR_ADMIN_CATEGORY_LABELS[state],
          hasLegacyProofUrl: Boolean(qrProofUrl),
          hasProof: Boolean(item.qrProofAssetId || qrProofUrl),
          // 备注选填后为空状态可辨识：qrReference=null 且 hasReference=false。
          hasReference: Boolean(item.qrReference),
          duplicateCallbackCount: result.duplicateByPayment.get(item.id) ?? 0,
          latestCallback: [...qrCallbackEvents].sort((a, b) => +new Date(b.receivedAt) - +new Date(a.receivedAt))[0] ?? null,
          recentCallbacks: [...qrCallbackEvents].sort((a, b) => +new Date(b.receivedAt) - +new Date(a.receivedAt)),
          allowedActions: qrAdminAllowedActions(state, canManageFinance),
        };
      }),
      total: result.total,
      limit: query.limit,
      offset: query.offset,
      category: category ?? null,
      counts: result.counts,
      categories: QR_ADMIN_CATEGORIES.map((key) => ({
        key,
        label: QR_ADMIN_CATEGORY_LABELS[key],
        count: result.counts[key],
      })),
      canManageFinance,
    };
  });

  // 支付单详情：截图元数据 + 客户自报流水/渠道流水 + 全部回调事件 +
  // 状态流转日志，一次授权查看（finance.read，只读财务可看不可写）。
  // 截图本体仍走 proof 接口换短时签名地址，详情不返回任何图片地址。
  app.get("/v1/admin/qr-payments/:paymentId", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    const member = await requireTenantPermission(prisma, tenant, auth, "finance.read");
    const canManageFinance = permissionsForTenantRole(member.role).includes("finance.manage");
    const params = z.object({ paymentId: z.string().min(1).max(128) }).parse(req.params);
    const detail = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const payment = await tx.payment.findFirst({
        where: { id: params.paymentId, tenantId: tenant.id },
        include: {
          order: { select: { orderNo: true, email: true, status: true, totalMinor: true, currency: true, expiresAt: true, paidAt: true } },
          providerConfig: { select: { id: true, code: true, name: true, type: true } },
          qrProofAsset: { select: { id: true, status: true, contentType: true, sizeBytes: true, sha256: true, visibility: true } },
        },
      });
      if (!payment || payment.providerConfig?.type !== "QR_CODE") return null;
      const [callbacks, logs] = await Promise.all([
        tx.qrCallbackEvent.findMany({
          where: { tenantId: tenant.id, paymentId: payment.id },
          orderBy: { receivedAt: "desc" },
          take: 100,
          select: {
            id: true, deviceId: true, eventId: true, providerTradeId: true,
            amountMinor: true, currency: true, outcome: true, reason: true,
            receivedAt: true, processedAt: true,
          },
        }),
        tx.paymentLog.findMany({
          where: { tenantId: tenant.id, paymentId: payment.id },
          orderBy: { createdAt: "desc" },
          take: 100,
          select: { id: true, level: true, event: true, message: true, detail: true, createdAt: true },
        }),
      ]);
      return { payment, callbacks, logs };
    });
    if (!detail) throw notFound("码支付记录不存在");
    const { qrProofUrl, ...safePayment } = detail.payment;
    const state = effectiveQrState(detail.payment);
    return {
      payment: {
        ...safePayment,
        qrState: state,
        category: state,
        categoryLabel: QR_ADMIN_CATEGORY_LABELS[state],
        hasLegacyProofUrl: Boolean(qrProofUrl),
        hasProof: Boolean(detail.payment.qrProofAssetId || qrProofUrl),
        hasReference: Boolean(detail.payment.qrReference),
        duplicateCallbackCount: detail.callbacks.filter((event) => event.outcome === "DUPLICATE").length,
        allowedActions: qrAdminAllowedActions(state, canManageFinance),
      },
      callbacks: detail.callbacks,
      logs: detail.logs,
      canManageFinance,
    };
  });

  // 管理员查看付款截图：私有资产换取 15 分钟签名下载地址；
  // 存量外部链接单独标记 legacy，不与私有资产混同。
  app.get("/v1/admin/qr-payments/:paymentId/proof", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.read");
    const params = z.object({ paymentId: z.string().min(1).max(128) }).parse(req.params);
    const payment = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.payment.findFirst({
        where: { id: params.paymentId, tenantId: tenant.id },
        include: { providerConfig: true, qrProofAsset: true },
      }),
    );
    if (!payment || payment.providerConfig?.type !== "QR_CODE") throw notFound("码支付记录不存在");
    // 截图查看留痕：只记支付单与资产类型，不记签名地址/外部链接。
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "qr_payment.proof_viewed", "Payment", payment.id, {
      kind: payment.qrProofAsset ? "PRIVATE_ASSET" : payment.qrProofUrl ? "LEGACY_EXTERNAL_URL" : "NONE",
    });
    if (payment.qrProofAsset) {
      const asset = payment.qrProofAsset;
      if (asset.visibility !== "PRIVATE" || asset.status !== "READY") {
        throw conflict("付款截图尚未校验完成");
      }
      return {
        kind: "PRIVATE_ASSET",
        downloadUrl: await createDownloadUrl(config, asset),
        expiresInSeconds: 900,
        contentType: asset.contentType,
        sizeBytes: asset.sizeBytes,
        sha256: asset.sha256,
      };
    }
    if (payment.qrProofUrl) {
      // 历史外部链接可能是客户误填的任意网页（如下载页），直接打开会
      // 跳到无关外站。只放行图片文件链接，其余明确报错、不跳转。
      let legacy: URL | null = null;
      try { legacy = new URL(payment.qrProofUrl); } catch { legacy = null; }
      const isImage = legacy !== null
        && (legacy.protocol === "https:" || legacy.protocol === "http:")
        && /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(legacy.pathname);
      if (!isImage) {
        throw conflict("历史外部截图链接不是图片文件，无法预览，已阻止跳转到外部网站；请让客户重新上传付款截图");
      }
      return { kind: "LEGACY_EXTERNAL_URL", legacyProofUrl: payment.qrProofUrl };
    }
    throw notFound("该支付单没有付款截图");
  });

  function safeQrDevice(device: {
    id: string; tenantId: string; providerConfigId: string; name: string;
    status: string; keyId: string; secretVersion: number;
    lastSeenAt: Date | null; lastCallbackAt: Date | null;
    rotatedAt: Date | null; revokedAt: Date | null;
    createdAt: Date; updatedAt: Date;
  }) {
    return {
      id: device.id,
      providerConfigId: device.providerConfigId,
      name: device.name,
      status: device.status,
      keyId: device.keyId,
      secretVersion: device.secretVersion,
      lastSeenAt: device.lastSeenAt,
      lastCallbackAt: device.lastCallbackAt,
      rotatedAt: device.rotatedAt,
      revokedAt: device.revokedAt,
      createdAt: device.createdAt,
      updatedAt: device.updatedAt,
    };
  }

  app.get("/v1/admin/qr-listener-devices", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.read");
    const items = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.qrListenerDevice.findMany({
        where: { tenantId: tenant.id },
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
    );
    return { items: items.map(safeQrDevice) };
  });

  // 注册设备：密钥明文仅在本次响应返回一次，服务端加密存储不回显。
  app.post("/v1/admin/qr-listener-devices", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.manage");
    const body = z.object({
      name: z.string().trim().min(1).max(120),
      providerConfigId: z.string().min(1).max(128),
    }).parse(req.body);
    const provider = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.paymentProviderConfig.findFirst({
        where: { id: body.providerConfigId, tenantId: tenant.id, type: "QR_CODE" },
      }),
    );
    if (!provider) throw badRequest("监听设备只能绑定本店的码支付网关");
    const secret = generateQrDeviceSecret();
    const device = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.qrListenerDevice.create({
        data: {
          tenantId: tenant.id,
          providerConfigId: provider.id,
          name: body.name,
          status: "ACTIVE",
          keyId: generateQrDeviceKeyId(1),
          encryptedSecret: encryptSecret(secret, config.dataEncryptionKeyring, "qr-listener-device-secret"),
          secretVersion: 1,
          createdById: auth.user.id,
        },
      }),
    );
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "qr_listener_device.registered", "QrListenerDevice", device.id, {
      name: device.name,
      providerConfigId: provider.id,
      keyId: device.keyId,
    });
    return reply.code(201).send({
      device: safeQrDevice(device),
      secret,
      secretNotice: "设备密钥仅显示一次，请立即保存到监听程序配置中",
    });
  });

  // 轮换密钥：旧 keyId/密钥立即失效；CAS 防并发双轮换返回两把密钥。
  app.post("/v1/admin/qr-listener-devices/:deviceId/rotate", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.manage");
    const params = z.object({ deviceId: z.string().min(1).max(128) }).parse(req.params);
    const secret = generateQrDeviceSecret();
    const device = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.qrListenerDevice.findFirst({
        where: { id: params.deviceId, tenantId: tenant.id },
      });
      if (!existing) throw notFound("监听设备不存在");
      if (existing.status !== "ACTIVE") throw conflict("已撤销的设备不能轮换密钥，请重新注册");
      const nextVersion = existing.secretVersion + 1;
      const updated = await tx.qrListenerDevice.updateMany({
        where: {
          id: existing.id,
          tenantId: tenant.id,
          status: "ACTIVE",
          secretVersion: existing.secretVersion,
        },
        data: {
          keyId: generateQrDeviceKeyId(nextVersion),
          encryptedSecret: encryptSecret(secret, config.dataEncryptionKeyring, "qr-listener-device-secret"),
          secretVersion: nextVersion,
          rotatedAt: new Date(),
        },
      });
      if (updated.count !== 1) throw conflict("设备密钥已被并发轮换，请刷新后重试");
      return tx.qrListenerDevice.findFirst({
        where: { id: existing.id, tenantId: tenant.id },
      });
    });
    if (!device) throw notFound("监听设备不存在");
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "qr_listener_device.rotated", "QrListenerDevice", device.id, {
      keyId: device.keyId,
      secretVersion: device.secretVersion,
    });
    return {
      device: safeQrDevice(device),
      secret,
      secretNotice: "新设备密钥仅显示一次，旧密钥已立即失效",
    };
  });

  // 撤销设备：撤销后轮询/认领/回调一律拒绝；重复撤销幂等返回。
  app.post("/v1/admin/qr-listener-devices/:deviceId/revoke", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.manage");
    const params = z.object({ deviceId: z.string().min(1).max(128) }).parse(req.params);
    const device = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.qrListenerDevice.findFirst({
        where: { id: params.deviceId, tenantId: tenant.id },
      });
      if (!existing) throw notFound("监听设备不存在");
      if (existing.status === "REVOKED") return existing;
      await tx.qrListenerDevice.updateMany({
        where: { id: existing.id, tenantId: tenant.id, status: "ACTIVE" },
        data: { status: "REVOKED", revokedAt: new Date(), revokedById: auth.user.id },
      });
      // 释放该设备认领中的核验，避免支付单被已撤销设备长期占用：
      // 有凭证回 USER_SUBMITTED，无凭证回 AWAITING_SUBMISSION。
      const claimed = await tx.payment.findMany({
        where: {
          tenantId: tenant.id,
          qrState: "VERIFYING",
          qrVerifyClaimedByDeviceId: existing.id,
        },
      });
      for (const claimedPayment of claimed) {
        await transitionQrState(tx, {
          tenantId: tenant.id,
          payment: claimedPayment,
          to: claimedPayment.qrReference ? "USER_SUBMITTED" : "AWAITING_SUBMISSION",
          actorType: "USER",
          actorId: auth.user.id,
          reason: "认领设备已被撤销，释放核验认领",
          data: {
            status: "PENDING",
            qrVerifyClaimedAt: null,
            qrVerifyClaimedByDeviceId: null,
          },
        });
      }
      return tx.qrListenerDevice.findFirst({
        where: { id: existing.id, tenantId: tenant.id },
      });
    });
    if (!device) throw notFound("监听设备不存在");
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "qr_listener_device.revoked", "QrListenerDevice", device.id, {
      keyId: device.keyId,
    });
    return { device: safeQrDevice(device) };
  });

  // 回调事件审计列表：可按结果（含 DUPLICATE 重复回调）与支付单过滤。
  app.get("/v1/admin/qr-callback-events", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.read");
    const query = z.object({
      outcome: z.enum(["RECEIVED", "CONFIRMED", "REVIEW_REQUIRED", "REJECTED", "DUPLICATE"]).optional(),
      paymentId: z.string().min(1).max(128).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
      offset: z.coerce.number().int().min(0).max(100_000).default(0),
    }).parse(req.query);
    const where = {
      tenantId: tenant.id,
      ...(query.outcome ? { outcome: query.outcome } : {}),
      ...(query.paymentId ? { paymentId: query.paymentId } : {}),
    };
    const [items, total] = await withTenantTransaction(prisma, tenant.id, (tx) =>
      Promise.all([
        tx.qrCallbackEvent.findMany({
          where,
          orderBy: { receivedAt: "desc" },
          take: query.limit,
          skip: query.offset,
          select: {
            id: true, deviceId: true, paymentId: true, eventId: true,
            providerTradeId: true, amountMinor: true, currency: true,
            outcome: true, reason: true, receivedAt: true, processedAt: true,
          },
        }),
        tx.qrCallbackEvent.count({ where }),
      ]),
    );
    return { items, total, limit: query.limit, offset: query.offset };
  });


  app.post("/v1/admin/orders/:orderId/send-success-email", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "orders.manage");
    const params = z.object({ orderId: z.string().min(1).max(128) }).parse(req.params);
    const data = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const order = await tx.order.findFirst({ where: { id: params.orderId, tenantId: tenant.id } });
      if (!order) throw notFound("订单不存在");
      if (!["PAID", "PROCESSING", "FULFILLED"].includes(order.status)) throw badRequest("只有支付成功的订单可以发送成功通知");
      const [brand, items, deliveries] = await Promise.all([
        tx.tenantBrand.findUnique({ where: { tenantId: tenant.id } }),
        tx.orderItem.findMany({ where: { tenantId: tenant.id, orderId: order.id } }),
        tx.delivery.findMany({ where: { tenantId: tenant.id, orderId: order.id } }),
      ]);
      return { order, brand, items, deliveries };
    });
    const message = buildOrderNotification({
      brandName: data.brand?.brandName ?? tenant.name,
      eventType: "order.paid",
      orderNo: data.order.orderNo,
      totalMinor: data.order.totalMinor,
      currency: data.order.currency,
      status: data.order.status,
      storefrontUrl: config.publicStorefrontUrl,
    });
    const deliveryLines = data.deliveries.flatMap((delivery) => {
      const content = decodeDeliveryContent(delivery.encryptedContent, config) as Record<string, unknown> | null;
      const lines: string[] = [];
      if (Array.isArray(content?.cardKeys)) lines.push(...content.cardKeys.map((key) => `口令/卡密：${String(key)}`));
      if (typeof content?.content === "string") lines.push(`交付内容：${content.content}`);
      return lines;
    });
    if (data.items.length) message.body += `\n\n商品：${data.items.map((item) => `${item.productName} × ${item.quantity}`).join("、")}`;
    if (deliveryLines.length) message.body += `\n\n${deliveryLines.join("\n")}`;
    const notification = await withTenantTransaction(prisma, tenant.id, (tx) => tx.notification.create({
      data: {
        tenantId: tenant.id,
        tenantCustomerId: data.order.tenantCustomerId,
        userId: data.order.userId,
        orderId: data.order.id,
        channel: "EMAIL",
        category: "ORDER",
        recipient: data.order.email,
        subject: message.subject,
        body: message.body,
        dedupeKey: `manual-success-email:${data.order.id}:${randomUUID()}`,
      },
    }));
    let sendResult;
    try {
      sendResult = await sendNotification(prisma, config, notification);
    } catch (error) {
      await withTenantTransaction(prisma, tenant.id, (tx) => tx.notification.update({
        where: { id: notification.id },
        data: { status: "FAILED", attempts: 1, error: error instanceof Error ? error.message.slice(0, 2000) : "发送失败", nextAttemptAt: new Date(Date.now() + 5 * 60 * 1000) },
      }));
      throw error;
    }
    // 手动补发同样受收件人个人偏好约束：被过滤时标记 SKIPPED 并
    // 如实返回 suppressed，绝不把未发送的邮件标成 SENT。
    const outcome = notificationSendOutcome(sendResult);
    await withTenantTransaction(prisma, tenant.id, (tx) => tx.notification.update({
      where: { id: notification.id },
      data: {
        status: outcome.status,
        attempts: 1,
        sentAt: outcome.status === "SENT" ? new Date() : null,
        error: outcome.error,
        nextAttemptAt: outcome.status === "FAILED" ? new Date(Date.now() + 5 * 60 * 1000) : null,
      },
    }));
    return {
      ok: true,
      email: data.order.email,
      status: outcome.status,
      suppressed: outcome.suppressed,
      ...(sendResult.reason ? { reason: sendResult.reason } : {}),
    };
  });

  // 管理员处理码支付：确认到账 / 拒绝 / 转人工复核 / 重开复核，
  // 全部经状态机 CAS 流转；确认入账与设备回调共用同一入账函数。
  app.post("/v1/admin/qr-payments/:paymentId/review", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.manage");
    const params = z.object({ paymentId: z.string().min(1).max(128) }).parse(req.params);
    const body = z.object({
      action: z.enum(["APPROVE", "REJECT", "MARK_REVIEW", "REOPEN"]),
      note: z.string().trim().max(500).optional(),
    }).parse(req.body);
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const payment = await tx.payment.findFirst({
        where: { id: params.paymentId, tenantId: tenant.id },
        include: { order: true, providerConfig: true },
      });
      if (!payment || payment.providerConfig?.type !== "QR_CODE") throw notFound("码支付记录不存在");
      const state = effectiveQrState(payment);
      const actor = { actorType: "USER", actorId: auth.user.id };
      if (body.action === "APPROVE") {
        if (!["USER_SUBMITTED", "VERIFYING", "REVIEW_REQUIRED"].includes(state)) {
          throw conflict("该支付单当前状态不能确认到账");
        }
        if (payment.order.status !== "PENDING_PAYMENT") {
          throw conflict("订单当前状态不能确认到账，请先核对订单与到账情况");
        }
        const confirmed = await confirmQrPaymentInTx(tx, {
          tenantId: tenant.id,
          payment,
          order: payment.order,
          ...actor,
          reason: "管理员确认扫码付款到账",
          reviewNote: body.note,
        });
        return { payment: confirmed, orderId: payment.orderId, approved: true };
      }
      if (body.action === "REJECT") {
        if (!["USER_SUBMITTED", "VERIFYING", "REVIEW_REQUIRED"].includes(state)) {
          throw conflict("该支付单当前状态不能拒绝");
        }
        const updated = await transitionQrState(tx, {
          tenantId: tenant.id,
          payment,
          to: "REJECTED",
          ...actor,
          reason: body.note ?? "管理员未确认到账",
          data: {
            status: "FAILED",
            failureCode: "QR_REJECTED",
            failureMessage: body.note ?? "管理员未确认到账",
            qrReviewNote: body.note ?? null,
            qrReviewedAt: new Date(),
            qrVerifyClaimedAt: null,
            qrVerifyClaimedByDeviceId: null,
          },
        });
        return { payment: updated, orderId: payment.orderId, approved: false };
      }
      if (body.action === "MARK_REVIEW") {
        if (!["USER_SUBMITTED", "VERIFYING"].includes(state)) {
          throw conflict("该支付单当前状态不能转人工复核");
        }
        const updated = await transitionQrState(tx, {
          tenantId: tenant.id,
          payment,
          to: "REVIEW_REQUIRED",
          ...actor,
          reason: body.note ?? "管理员转人工复核",
          data: {
            qrReviewNote: body.note ?? null,
            qrVerifyClaimedAt: null,
            qrVerifyClaimedByDeviceId: null,
          },
        });
        return { payment: updated, orderId: payment.orderId, approved: false };
      }
      // REOPEN：拒绝/过期后发现可能已到账，重开人工复核（不直接入账）。
      if (!["REJECTED", "EXPIRED"].includes(state)) {
        throw conflict("只有已拒绝或已过期的支付单可以重开复核");
      }
      const updated = await transitionQrState(tx, {
        tenantId: tenant.id,
        payment,
        to: "REVIEW_REQUIRED",
        ...actor,
        reason: body.note ?? "管理员重开人工复核",
        data: {
          qrReviewNote: body.note ?? null,
          qrReviewedAt: null,
          failureCode: null,
          failureMessage: null,
        },
      });
      return { payment: updated, orderId: payment.orderId, approved: false };
    });
    if (result.approved) {
      await processPaidOrderFulfillment(prisma, config, tenant, result.orderId);
      await processResellerOrder(prisma, tenant, result.orderId);
    }
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "qr_payment.reviewed", "Payment", result.payment.id, {
      action: body.action,
      qrState: result.payment.qrState,
    });
    const { qrProofUrl: _legacyProofUrl, ...safePayment } = result.payment;
    return { payment: safePayment, orderId: result.orderId, approved: result.approved };
  });

  app.post("/v1/admin/payments/:paymentId/refund", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.manage");
    const params = z.object({ paymentId: z.string().min(1).max(128) }).parse(req.params);
    const body = refundSchema.parse(req.body ?? {});
    const idempotencyKey = req.headers["idempotency-key"];
    if (typeof idempotencyKey !== "string" || idempotencyKey.length < 8 || idempotencyKey.length > 128) {
      throw badRequest("退款必须提供 8 到 128 个字符的 Idempotency-Key");
    }
    // 统一走退款服务：预留额度 → CAS 抢占提交 → 网关调用（事务外）→
    // 状态机收敛。网关拒绝/超时不再抛错丢单，而是落 FAILED/UNKNOWN
    // 退款单供查退款对账或人工裁定；同幂等键回放同一退款单。
    const result = await refundPaymentWithMeta(prisma, config, tenant, {
      paymentId: params.paymentId,
      amountMinor: body.amountMinor,
      reason: body.reason,
      idempotencyKey,
      actorUserId: auth.user.id,
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "payment.refunded", "Refund", result.refund.id, {
      paymentId: params.paymentId,
      amountMinor: result.refund.amountMinor,
      status: result.refund.status,
      replayed: result.replayed,
      submitted: result.submitted,
    });
    return reply.code(result.replayed && !result.submitted ? 200 : 201).send(result.refund);
  });

  // 退款单管理：列表/详情（财务只读可看）、查退款对账、提交前取消、
  // 人工裁定（写操作均需 finance.manage，只读财务 403）。
  app.get("/v1/admin/refunds", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.read");
    const query = z
      .object({
        status: z
          .enum(["CREATED", "SUBMITTING", "PROCESSING", "PENDING", "UNKNOWN", "SUCCEEDED", "FAILED", "CANCELLED"])
          .optional(),
        paymentId: z.string().min(1).max(128).optional(),
      })
      .parse(req.query);
    const items = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.refund.findMany({
        where: { tenantId: tenant.id, status: query.status, paymentId: query.paymentId },
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
    );
    return { items };
  });

  app.get("/v1/admin/refunds/:refundId", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.read");
    const params = z.object({ refundId: z.string().min(1).max(128) }).parse(req.params);
    const detail = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const refund = await tx.refund.findFirst({
        where: { id: params.refundId, tenantId: tenant.id },
      });
      if (!refund) return null;
      const payment = await tx.payment.findFirst({
        where: { id: refund.paymentId, tenantId: tenant.id },
      });
      const accounting = payment ? await refundAccountingInTx(tx, tenant.id, payment) : null;
      return { refund, accounting };
    });
    if (!detail) throw notFound("退款记录不存在");
    return detail;
  });

  app.post("/v1/admin/refunds/:refundId/sync", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.manage");
    const params = z.object({ refundId: z.string().min(1).max(128) }).parse(req.params);
    const refund = await syncRefund(prisma, config, tenant, params.refundId, auth.user.id);
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "refund.synced", "Refund", refund.id, {
      status: refund.status,
    });
    return { refund };
  });

  app.post("/v1/admin/refunds/:refundId/cancel", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.manage");
    const params = z.object({ refundId: z.string().min(1).max(128) }).parse(req.params);
    const refund = await cancelRefund(prisma, tenant, params.refundId, auth.user.id);
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "refund.cancelled", "Refund", refund.id, {
      status: refund.status,
    });
    return { refund };
  });

  app.post("/v1/admin/refunds/:refundId/resolve", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.manage");
    const params = z.object({ refundId: z.string().min(1).max(128) }).parse(req.params);
    const body = z
      .object({
        outcome: z.enum(["SUCCEEDED", "FAILED"]),
        note: z.string().trim().min(1).max(500),
      })
      .parse(req.body ?? {});
    const refund = await resolveRefundManually(prisma, tenant, params.refundId, {
      outcome: body.outcome,
      note: body.note,
      actorUserId: auth.user.id,
    });
    await writeTenantAudit(prisma, tenant.id, auth.user.id, "refund.manually_resolved", "Refund", refund.id, {
      status: refund.status,
      outcome: body.outcome,
    });
    return { refund };
  });

  // 查单对账（只读）：返回本地状态与网关状态对照，不改动账务；
  // 网关异常隔离为 UNKNOWN 结果，不抛错影响后台可用性。
  app.post("/v1/admin/payments/:paymentId/query", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.read");
    const params = z.object({ paymentId: z.string().min(1).max(128) }).parse(req.params);
    const payment = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.payment.findFirst({
        where: { id: params.paymentId, tenantId: tenant.id },
        include: { providerConfig: true },
      }),
    );
    if (!payment?.providerConfig) throw notFound("支付记录不存在");
    const adapter = adapterForProvider(payment.providerConfig, config);
    const accounting = await withTenantTransaction(prisma, tenant.id, (tx) =>
      refundAccountingInTx(tx, tenant.id, payment),
    );
    let providerStatus: string = "UNKNOWN";
    let providerErrorCode: string | undefined;
    let localStatus: string = payment.status;
    let corrected = false;
    try {
      if (payment.providerConfig.type === "LLX_PAY") {
        // LLX Pay 查单修正：网关已支付而本地待支付时幂等入账
        // （TEST 只置支付单）；修正属写操作，需 finance.manage，
        // 只读财务仅看对照结果不触发修正。
        let canCorrect = false;
        try {
          await requireTenantPermission(prisma, tenant, auth, "finance.manage");
          canCorrect = true;
        } catch {
          canCorrect = false;
        }
        if (canCorrect && payment.status === "PENDING") {
          const outcome = await queryAndCorrectLlxPayPayment(prisma, config, tenant, payment.id);
          providerStatus = outcome.providerStatus;
          localStatus = outcome.localStatus;
          corrected = outcome.corrected;
        } else {
          const queried = await adapter.queryPayment(payment.providerTradeId ?? payment.id, { outTradeNo: payment.id });
          providerStatus = queried.status;
        }
      } else {
        const queried = await adapter.queryPayment(payment.providerTradeId ?? payment.id, { outTradeNo: payment.id });
        providerStatus = queried.status;
      }
    } catch (error) {
      providerErrorCode = error instanceof AppError ? error.code : "PROVIDER_QUERY_ERROR";
    }
    return {
      paymentId: payment.id,
      localStatus,
      providerStatus,
      providerErrorCode,
      providerTradeId: payment.providerTradeId,
      corrected,
      integration: adapter.integration,
      accounting,
    };
  });

  app.get("/v1/admin/payment-logs", async (req) => {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "finance.read");
    const logs = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.paymentLog.findMany({
        where: { tenantId: tenant.id },
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
    );
    return { items: logs };
  });
}
