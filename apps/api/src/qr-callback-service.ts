import type {
  Payment,
  Prisma,
  PrismaClient,
  QrCallbackOutcome,
  QrListenerDevice,
  Tenant,
} from "@prisma/client";
import type { FastifyRequest } from "fastify";
import type { ApiConfig } from "./config.js";
import { withTenantTransaction } from "./db.js";
import { AppError } from "./errors.js";
import {
  confirmQrPaymentInTx,
  effectiveQrState,
  hashQrNonce,
  qrCallbackPayloadHash,
  qrCallbackTimestampExpired,
  QR_CALLBACK_NONCE_RETENTION_MS,
  QR_VERIFY_CLAIM_TTL_MS,
  transitionQrState,
  verifyQrCallbackSignature,
  type QrCallbackPayload,
} from "./qr-payment-service.js";
import { decryptSecret } from "./secret.js";

type Tx = Prisma.TransactionClient;

/**
 * 监听设备鉴权与回调处理。
 *
 * 鉴权顺序：设备存在/keyId 匹配 -> 未撤销 -> 时间戳窗口 -> HMAC 验签。
 * 任一失败只写审计（白名单字段，无签名/密钥/nonce 明文），不建回调事件行、
 * 不消费 nonce：伪造请求不能锁死真实 eventId，也不能烧掉设备 nonce。
 * 验签通过后 nonce 与事件行与业务在同一租户事务内消费/落库：
 * 业务拒绝（REJECTED/REVIEW_REQUIRED）也提交事件行（终态，重放返回同一
 * 结论）；并发冲突（CAS/唯一约束）整体回滚，设备以新 nonce、同 eventId
 * 重试即可得到 DUPLICATE 确认，账务只发生一次。
 */

export interface QrDeviceAuth {
  device: QrListenerDevice;
  nonce: string;
  timestamp: string;
}

const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

function headerValue(req: FastifyRequest, name: string): string {
  const value = req.headers[name];
  return typeof value === "string" ? value.trim() : "";
}

export async function auditQrDeviceRejection(
  prisma: PrismaClient,
  tenantId: string,
  input: {
    deviceId: string | null;
    reason: string;
    eventId?: string;
    detail?: Record<string, unknown>;
  },
): Promise<void> {
  await withTenantTransaction(prisma, tenantId, (tx) =>
    tx.auditLog.create({
      data: {
        tenantId,
        actorType: "QR_LISTENER_DEVICE",
        actorId: input.deviceId,
        action: "qr_callback.rejected",
        targetType: "QrListenerDevice",
        targetId: input.deviceId ?? undefined,
        detail: {
          reason: input.reason,
          eventId: input.eventId ?? null,
          ...(input.detail ?? {}),
        } as never,
      },
    }),
  ).catch(() => undefined);
}

export async function authenticateQrDevice(
  req: FastifyRequest,
  prisma: PrismaClient,
  config: ApiConfig,
  tenant: Tenant,
  signedPayload: unknown,
  eventId?: string,
): Promise<QrDeviceAuth> {
  const deviceId = headerValue(req, "x-llx-device-id");
  const keyId = headerValue(req, "x-llx-key-id");
  const timestamp = headerValue(req, "x-llx-timestamp");
  const nonce = headerValue(req, "x-llx-nonce");
  const signature = headerValue(req, "x-llx-signature");
  const reject = async (reason: string, code: string, message: string, auditDeviceId: string | null) => {
    await auditQrDeviceRejection(prisma, tenant.id, { deviceId: auditDeviceId, reason, eventId });
    throw new AppError(401, code, message);
  };
  if (
    !DEVICE_ID_PATTERN.test(deviceId) ||
    !keyId ||
    keyId.length > 128 ||
    !NONCE_PATTERN.test(nonce) ||
    !signature
  ) {
    return reject("MISSING_OR_MALFORMED_HEADERS", "INVALID_DEVICE_SIGNATURE", "监听设备签名头缺失或格式无效", null);
  }
  const device = await withTenantTransaction(prisma, tenant.id, (tx) =>
    tx.qrListenerDevice.findFirst({ where: { id: deviceId, tenantId: tenant.id } }),
  );
  // 设备不存在、跨租户、keyId 不匹配（轮换后旧密钥）统一处置，不泄露细节。
  if (!device || device.keyId !== keyId) {
    return reject("DEVICE_NOT_FOUND_OR_KEY_MISMATCH", "INVALID_DEVICE_SIGNATURE", "监听设备签名无效", device?.id ?? null);
  }
  if (device.status !== "ACTIVE") {
    return reject("DEVICE_REVOKED", "DEVICE_NOT_ACTIVE", "监听设备已被撤销", device.id);
  }
  if (qrCallbackTimestampExpired(timestamp)) {
    return reject("TIMESTAMP_EXPIRED", "CALLBACK_TIMESTAMP_EXPIRED", "监听设备回调时间戳已过期", device.id);
  }
  const secret = decryptSecret(
    device.encryptedSecret,
    config.dataEncryptionKeyring,
    "qr-listener-device-secret",
  );
  const valid = verifyQrCallbackSignature(
    signedPayload as QrCallbackPayload,
    secret,
    signature,
    timestamp,
    nonce,
  );
  if (!valid) {
    return reject("INVALID_SIGNATURE", "INVALID_DEVICE_SIGNATURE", "监听设备签名无效", device.id);
  }
  return { device, nonce, timestamp };
}

/** 消费 nonce（须在业务事务内调用）：唯一约束冲突即重放。 */
export async function consumeQrNonce(
  tx: Tx,
  tenantId: string,
  deviceId: string,
  nonce: string,
  now = new Date(),
): Promise<void> {
  await tx.qrCallbackNonce.deleteMany({
    where: { tenantId, expiresAt: { lt: now } },
  });
  await tx.qrCallbackNonce.create({
    data: {
      tenantId,
      deviceId,
      nonce,
      expiresAt: new Date(now.getTime() + QR_CALLBACK_NONCE_RETENTION_MS),
    },
  });
}

export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    String((error as { code: unknown }).code) === "P2002"
  );
}

export interface QrCallbackResult {
  outcome: QrCallbackOutcome;
  duplicate: boolean;
  reason: string | null;
  httpStatus: number;
  paymentId: string | null;
  orderNo: string | null;
  qrState: string | null;
}

function httpStatusForOutcome(outcome: QrCallbackOutcome): number {
  if (outcome === "REJECTED") return 400;
  if (outcome === "RECEIVED") return 409;
  return 200;
}

async function duplicateAck(
  prisma: PrismaClient,
  tenant: Tenant,
  device: QrListenerDevice,
  payload: QrCallbackPayload,
  payloadHash: string,
): Promise<QrCallbackResult | null> {
  const existing = await withTenantTransaction(prisma, tenant.id, (tx) =>
    tx.qrCallbackEvent.findUnique({
      where: {
        tenantId_deviceId_eventId: {
          tenantId: tenant.id,
          deviceId: device.id,
          eventId: payload.eventId,
        },
      },
      include: { payment: { select: { id: true, qrState: true, orderId: true } } },
    }),
  );
  if (!existing) return null;
  if (existing.payloadHash !== payloadHash) {
    await auditQrDeviceRejection(prisma, tenant.id, {
      deviceId: device.id,
      reason: "EVENT_ID_PAYLOAD_MISMATCH",
      eventId: payload.eventId,
    });
    throw new AppError(409, "QR_EVENT_ID_PAYLOAD_MISMATCH", "eventId 已用于不同的回调内容");
  }
  let orderNo: string | null = payload.orderNo ?? null;
  if (!orderNo && existing.payment) {
    const order = await withTenantTransaction(prisma, tenant.id, (tx) =>
      tx.order.findFirst({
        where: { id: existing.payment!.orderId, tenantId: tenant.id },
        select: { orderNo: true },
      }),
    );
    orderNo = order?.orderNo ?? null;
  }
  return {
    outcome: existing.outcome,
    duplicate: true,
    reason: existing.reason,
    httpStatus: httpStatusForOutcome(existing.outcome),
    paymentId: existing.paymentId,
    orderNo,
    qrState: existing.payment?.qrState ?? null,
  };
}

export async function processQrCallback(
  prisma: PrismaClient,
  tenant: Tenant,
  auth: QrDeviceAuth,
  payload: QrCallbackPayload,
  now = new Date(),
): Promise<QrCallbackResult> {
  const { device, nonce } = auth;
  const payloadHash = qrCallbackPayloadHash(payload);
  try {
    return await withTenantTransaction(prisma, tenant.id, async (tx) => {
      // L1：nonce 与事件行先落库，唯一约束串行化并发同事件/重放。
      await consumeQrNonce(tx, tenant.id, device.id, nonce, now);
      const event = await tx.qrCallbackEvent.create({
        data: {
          tenantId: tenant.id,
          deviceId: device.id,
          providerConfigId: device.providerConfigId,
          eventId: payload.eventId,
          nonceHash: hashQrNonce(nonce),
          providerTradeId: payload.providerTradeId,
          amountMinor: payload.amountMinor,
          currency: payload.currency,
          outcome: "RECEIVED",
          payloadHash,
          signatureValid: true,
        },
      });

      const finish = async (
        outcome: QrCallbackOutcome,
        reason: string | null,
        payment: Payment | null,
        orderNo: string | null,
        httpStatus = httpStatusForOutcome(outcome),
      ): Promise<QrCallbackResult> => {
        await tx.qrCallbackEvent.update({
          where: { id: event.id },
          data: {
            outcome,
            reason,
            paymentId: payment?.id ?? null,
            processedAt: now,
          },
        });
        await tx.qrListenerDevice.update({
          where: { id: device.id },
          data: { lastSeenAt: now, lastCallbackAt: now },
        });
        if (payment) {
          await tx.payment.updateMany({
            where: { id: payment.id, tenantId: tenant.id },
            data: { qrLastCallbackAt: now },
          });
        }
        await tx.auditLog.create({
          data: {
            tenantId: tenant.id,
            actorType: "QR_LISTENER_DEVICE",
            actorId: device.id,
            action: "qr_callback.processed",
            targetType: "QrCallbackEvent",
            targetId: event.id,
            detail: {
              eventId: payload.eventId,
              outcome,
              reason,
              paymentId: payment?.id ?? null,
              orderNo,
            } as never,
          },
        });
        return {
          outcome,
          duplicate: outcome === "DUPLICATE",
          reason,
          httpStatus,
          paymentId: payment?.id ?? null,
          orderNo,
          qrState: payment ? effectiveQrState(payment) : null,
        };
      };

      // 定位支付单：paymentId 优先；仅 orderNo 时在该网关支付单中匹配，
      // 多个活跃候选无法唯一确定则转人工，绝不猜测入账。
      let payment: Payment | null = null;
      let orderNo: string | null = payload.orderNo ?? null;
      let ambiguous = false;
      if (payload.paymentId) {
        payment = await tx.payment.findFirst({
          where: { id: payload.paymentId, tenantId: tenant.id },
        });
      } else if (payload.orderNo) {
        const order = await tx.order.findFirst({
          where: { tenantId: tenant.id, orderNo: payload.orderNo },
          select: { id: true, orderNo: true },
        });
        if (order) {
          const candidates = await tx.payment.findMany({
            where: {
              tenantId: tenant.id,
              orderId: order.id,
              providerConfigId: device.providerConfigId,
            },
            orderBy: { createdAt: "desc" },
          });
          const active = candidates.filter((candidate) =>
            ["AWAITING_SUBMISSION", "USER_SUBMITTED", "VERIFYING", "REVIEW_REQUIRED"].includes(
              effectiveQrState(candidate),
            ),
          );
          if (active.length === 1) payment = active[0];
          else if (active.length > 1) {
            payment = active[0];
            ambiguous = true;
          } else payment = candidates[0] ?? null;
        }
      }
      if (!payment || payment.providerConfigId !== device.providerConfigId) {
        // 跨租户/跨网关 paymentId 与不存在同等处置，不泄露对方信息。
        return finish("REJECTED", "PAYMENT_NOT_FOUND", null, orderNo, 404);
      }
      const order = await tx.order.findFirst({
        where: { id: payment.orderId, tenantId: tenant.id },
      });
      if (!order) return finish("REJECTED", "PAYMENT_NOT_FOUND", null, orderNo, 404);
      orderNo = order.orderNo;
      if (payload.orderNo && payload.orderNo !== order.orderNo) {
        return finish("REJECTED", "PAYMENT_ORDER_MISMATCH", payment, orderNo, 400);
      }

      const state = effectiveQrState(payment);
      const occurredAt = new Date(payload.occurredAt);
      if (occurredAt.getTime() > now.getTime() + 5 * 60 * 1000) {
        return finish("REJECTED", "OCCURRED_AT_IN_FUTURE", payment, orderNo, 400);
      }
      if (state === "CONFIRMED") {
        if (payment.providerTradeId === payload.providerTradeId) {
          return finish("DUPLICATE", "ALREADY_CONFIRMED", payment, orderNo, 200);
        }
        await tx.paymentLog.create({
          data: {
            tenantId: tenant.id,
            paymentId: payment.id,
            level: "warn",
            event: "qr.callback_review_required",
            message: "已确认支付单收到不同渠道流水号的到账报告，需人工核对是否重复付款",
            detail: { reason: "CONFIRMED_WITH_DIFFERENT_TRADE", eventId: payload.eventId } as never,
          },
        });
        return finish("REVIEW_REQUIRED", "CONFIRMED_WITH_DIFFERENT_TRADE", payment, orderNo, 200);
      }

      const review = async (reason: string): Promise<QrCallbackResult> => {
        const updated = await transitionQrState(tx, {
          tenantId: tenant.id,
          payment: payment!,
          to: "REVIEW_REQUIRED",
          actorType: "QR_LISTENER_DEVICE",
          actorId: device.id,
          reason,
          data: {
            qrVerifyClaimedAt: null,
            qrVerifyClaimedByDeviceId: null,
            qrLastCallbackAt: now,
          },
          detail: { eventId: payload.eventId },
        });
        await tx.paymentLog.create({
          data: {
            tenantId: tenant.id,
            paymentId: payment!.id,
            level: "warn",
            event: "qr.callback_review_required",
            message: `设备回调不一致，转人工复核：${reason}`,
            detail: { reason, eventId: payload.eventId } as never,
          },
        });
        return finish("REVIEW_REQUIRED", reason, updated, orderNo, 200);
      };

      if (ambiguous) return review("AMBIGUOUS_PAYMENT");
      // L2：渠道流水号已被其他支付单占用。
      const tradeOwner = await tx.payment.findFirst({
        where: {
          tenantId: tenant.id,
          providerTradeId: payload.providerTradeId,
          id: { not: payment.id },
        },
        select: { id: true },
      });
      if (tradeOwner) return review("TRADE_USED_BY_OTHER_PAYMENT");
      if (payment.providerTradeId && payment.providerTradeId !== payload.providerTradeId) {
        return review("TRADE_MISMATCH");
      }
      if (payment.amountMinor !== payload.amountMinor || payment.currency !== payload.currency) {
        return review("AMOUNT_MISMATCH");
      }
      if (payload.reference !== order.orderNo && payload.reference !== payment.qrReference) {
        return review("REFERENCE_MISMATCH");
      }
      if (occurredAt.getTime() < payment.createdAt.getTime() - 10 * 60 * 1000) {
        return review("OCCURRED_BEFORE_PAYMENT");
      }
      if (order.status !== "PENDING_PAYMENT") {
        return review("ORDER_NOT_PAYABLE");
      }
      const paymentExpired = payment.expiresAt !== null && payment.expiresAt.getTime() < now.getTime();
      const orderExpired = order.expiresAt !== null && order.expiresAt.getTime() < now.getTime();
      if (paymentExpired || orderExpired) {
        return review("ORDER_OR_PAYMENT_EXPIRED");
      }
      if (state === "REJECTED" || state === "EXPIRED") {
        return review(state === "REJECTED" ? "CALLBACK_AFTER_REJECT" : "CALLBACK_AFTER_EXPIRE");
      }
      if (
        state === "VERIFYING" &&
        payment.qrVerifyClaimedByDeviceId &&
        payment.qrVerifyClaimedByDeviceId !== device.id &&
        payment.qrVerifyClaimedAt &&
        now.getTime() - payment.qrVerifyClaimedAt.getTime() < QR_VERIFY_CLAIM_TTL_MS
      ) {
        return finish("REJECTED", "CLAIMED_BY_OTHER_DEVICE", payment, orderNo, 409);
      }

      // 一致：先进入 VERIFYING（留痕核验过程），再同事务确认入账。
      let verifying = payment;
      if (state !== "VERIFYING") {
        verifying = await transitionQrState(tx, {
          tenantId: tenant.id,
          payment,
          to: "VERIFYING",
          actorType: "QR_LISTENER_DEVICE",
          actorId: device.id,
          reason: "设备报告到账，开始核验",
          data: {
            qrVerifyClaimedAt: now,
            qrVerifyClaimedByDeviceId: device.id,
            qrLastCallbackAt: now,
          },
          detail: { eventId: payload.eventId },
        });
      }
      const confirmed = await confirmQrPaymentInTx(tx, {
        tenantId: tenant.id,
        payment: verifying,
        order,
        actorType: "QR_LISTENER_DEVICE",
        actorId: device.id,
        reason: "监听设备回调确认扫码付款到账",
        providerTradeId: payload.providerTradeId,
        paidAt: occurredAt,
      });
      return finish("CONFIRMED", null, confirmed, orderNo, 200);
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      // 并发同 eventId / 精确重放：按已落库事件返回同一结论，不重复账务。
      const ack = await duplicateAck(prisma, tenant, device, payload, payloadHash);
      if (ack) return ack;
      // 同渠道流水已被其他事件确认（L2 部分唯一索引）：重复到账确认。
      const confirmedTrade = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.qrCallbackEvent.findFirst({
          where: {
            tenantId: tenant.id,
            providerConfigId: device.providerConfigId,
            providerTradeId: payload.providerTradeId,
            outcome: "CONFIRMED",
          },
          select: { paymentId: true },
        }),
      );
      if (confirmedTrade) {
        return {
          outcome: "DUPLICATE",
          duplicate: true,
          reason: "TRADE_ALREADY_CONFIRMED",
          httpStatus: 200,
          paymentId: confirmedTrade.paymentId,
          orderNo: payload.orderNo ?? null,
          qrState: "CONFIRMED",
        };
      }
      await auditQrDeviceRejection(prisma, tenant.id, {
        deviceId: device.id,
        reason: "NONCE_REPLAY",
        eventId: payload.eventId,
      });
      throw new AppError(409, "QR_NONCE_REPLAY", "nonce 已被使用，疑似重放请求");
    }
    if (
      error instanceof AppError &&
      (error.code === "QR_STATE_CONFLICT" || error.code === "QR_ORDER_STATE_CONFLICT")
    ) {
      // 多设备同渠道流水并发确认：败者在 CAS 处冲突回滚。若胜者已以
      // 同一渠道流水确认入账，直接回 DUPLICATE 应答（幂等确认），
      // 不必让设备靠重试才知道已入账；流水不同（可能重复付款）仍
      // 抛 409，设备重试后走已确认不同流水的人工复核事件，不吞信号。
      const confirmedTrade = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.qrCallbackEvent.findFirst({
          where: {
            tenantId: tenant.id,
            providerConfigId: device.providerConfigId,
            providerTradeId: payload.providerTradeId,
            outcome: "CONFIRMED",
          },
          select: { paymentId: true },
        }),
      ).catch(() => null);
      if (confirmedTrade) {
        return {
          outcome: "DUPLICATE",
          duplicate: true,
          reason: "TRADE_ALREADY_CONFIRMED",
          httpStatus: 200,
          paymentId: confirmedTrade.paymentId,
          orderNo: payload.orderNo ?? null,
          qrState: "CONFIRMED",
        };
      }
      await auditQrDeviceRejection(prisma, tenant.id, {
        deviceId: device.id,
        reason: error.code,
        eventId: payload.eventId,
      });
    }
    throw error;
  }
}
