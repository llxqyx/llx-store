import type { OrderStatus, Prisma } from "@prisma/client";
import { badRequest, conflict } from "./errors.js";
import { adjustPoints } from "./points-service.js";
import { releaseCardKeysForOrder } from "./card-key-service.js";

export const orderTransitions: Record<OrderStatus, OrderStatus[]> = {
  PENDING_PAYMENT: ["PAID", "CANCELLED", "EXPIRED"],
  PAID: ["PROCESSING", "FULFILLED", "REFUNDED", "PARTIALLY_REFUNDED"],
  PROCESSING: ["FULFILLED", "REFUNDED", "PARTIALLY_REFUNDED"],
  FULFILLED: ["REFUNDED", "PARTIALLY_REFUNDED"],
  CANCELLED: [],
  EXPIRED: [],
  REFUNDED: [],
  PARTIALLY_REFUNDED: ["REFUNDED"],
};

export function canTransitionOrder(from: OrderStatus, to: OrderStatus): boolean {
  return from === to || orderTransitions[from].includes(to);
}

export function assertOrderTransition(from: OrderStatus, to: OrderStatus): void {
  if (!canTransitionOrder(from, to)) {
    throw conflict(`订单状态不能从 ${from} 变更为 ${to}`);
  }
}

type Tx = Prisma.TransactionClient;

export async function recordOrderEvent(
  tx: Tx,
  input: {
    tenantId: string;
    orderId: string;
    fromStatus?: OrderStatus | null;
    toStatus: OrderStatus;
    actorType: string;
    actorId?: string;
    reason?: string;
    detail?: Record<string, unknown>;
  },
): Promise<void> {
  await tx.orderEvent.create({
    data: {
      tenantId: input.tenantId,
      orderId: input.orderId,
      fromStatus: input.fromStatus,
      toStatus: input.toStatus,
      actorType: input.actorType,
      actorId: input.actorId,
      reason: input.reason,
      detail: input.detail as never,
    },
  });
}

export async function releaseOrderReservation(
  tx: Tx,
  tenantId: string,
  orderId: string,
  reason: string,
): Promise<void> {
  const order = await tx.order.findFirst({
    where: { id: orderId, tenantId },
    include: { items: true },
  });
  if (!order) return;

  // 取消/超时：锁定卡密释放回可用库存（已发出的不动）。
  await releaseCardKeysForOrder(tx, tenantId, order.id);

  for (const item of order.items) {
    if (item.productKind === "SERVICE" || item.productKind === "MEMBERSHIP") continue;
    if (item.variantId) {
      await tx.$executeRaw`
        UPDATE "ProductVariant"
        SET "reservedStock" = GREATEST("reservedStock" - ${item.quantity}, 0), "updatedAt" = NOW()
        WHERE "tenantId" = ${tenantId} AND "id" = ${item.variantId}
      `;
    } else {
      await tx.$executeRaw`
        UPDATE "Product"
        SET "reservedStock" = GREATEST("reservedStock" - ${item.quantity}, 0), "updatedAt" = NOW()
        WHERE "tenantId" = ${tenantId} AND "id" = ${item.productId}
      `;
    }
    await tx.inventoryLedger.create({
      data: {
        tenantId,
        productId: item.productId,
        variantId: item.variantId,
        deltaReserved: -item.quantity,
        reason,
        referenceType: "ORDER",
        referenceId: order.id,
      },
    });
  }

  if (order.campaignId && order.campaignQuantity > 0) {
    await tx.$executeRaw`
      UPDATE "MarketingCampaign"
      SET "soldCount" = GREATEST("soldCount" - ${order.campaignQuantity}, 0), "updatedAt" = NOW()
      WHERE "tenantId" = ${tenantId} AND "id" = ${order.campaignId}
    `;
    await tx.order.update({ where: { id: order.id }, data: { campaignQuantity: 0 } });
  }

  if (order.userId && order.pointsUsed > 0) {
    await adjustPoints(tx, {
      tenantId,
      userId: order.userId,
      points: order.pointsUsed,
      type: "ORDER_CANCEL_POINTS_RETURN",
      orderId: order.id,
      description: `订单 ${order.orderNo} 取消退还积分`,
      dedupeKey: `order-cancel-points-return:${order.id}`,
    });
    await tx.order.update({ where: { id: order.id }, data: { pointsUsed: 0 } });
  }

  if (order.couponId) {
    await tx.$executeRaw`
      UPDATE "Coupon"
      SET "usedCount" = GREATEST("usedCount" - 1, 0), "updatedAt" = NOW()
      WHERE "tenantId" = ${tenantId} AND "id" = ${order.couponId}
    `;
  }
}

export async function cancelPendingOrder(
  tx: Tx,
  input: {
    tenantId: string;
    orderId: string;
    actorType: string;
    actorId?: string;
    reason?: string;
    expired?: boolean;
  },
) {
  const order = await tx.order.findFirst({ where: { id: input.orderId, tenantId: input.tenantId } });
  if (!order) throw badRequest("订单不存在");
  const toStatus: OrderStatus = input.expired ? "EXPIRED" : "CANCELLED";
  if (order.status === toStatus) return order;
  assertOrderTransition(order.status, toStatus);

  await releaseOrderReservation(
    tx,
    input.tenantId,
    order.id,
    input.expired ? "ORDER_EXPIRED_RELEASE" : "ORDER_CANCELLED_RELEASE",
  );
  const updated = await tx.order.update({
    where: { id: order.id },
    data: {
      status: toStatus,
      cancelledAt: input.expired ? order.cancelledAt : new Date(),
    },
  });
  // 非扫码支付单直接失败；扫码支付单同步 qrState（CHECK 联动约束），
  // REVIEW_REQUIRED 保留人工复核（可能已实际到账，不得随订单过期自动关闭，
  // 设备迟到回调亦可把 EXPIRED/REJECTED 转回 REVIEW_REQUIRED）。
  await tx.payment.updateMany({
    where: { tenantId: input.tenantId, orderId: order.id, status: "PENDING", qrState: null },
    data: { status: "FAILED", failureCode: toStatus, failureMessage: input.reason ?? toStatus },
  });
  await tx.payment.updateMany({
    where: {
      tenantId: input.tenantId,
      orderId: order.id,
      status: "PENDING",
      qrState: { in: ["AWAITING_SUBMISSION", "USER_SUBMITTED", "VERIFYING"] },
    },
    data: {
      status: "FAILED",
      qrState: input.expired ? "EXPIRED" : "REJECTED",
      qrStateVersion: { increment: 1 },
      qrVerifyClaimedAt: null,
      qrVerifyClaimedByDeviceId: null,
      failureCode: toStatus,
      failureMessage: input.reason ?? toStatus,
    },
  });
  await recordOrderEvent(tx, {
    tenantId: input.tenantId,
    orderId: order.id,
    fromStatus: order.status,
    toStatus,
    actorType: input.actorType,
    actorId: input.actorId,
    reason: input.reason,
  });
  await tx.outboxEvent.create({
    data: {
      tenantId: input.tenantId,
      aggregateType: "ORDER",
      aggregateId: order.id,
      eventType: input.expired ? "order.expired" : "order.cancelled",
      payload: { orderId: order.id, orderNo: order.orderNo },
    },
  });
  return updated;
}

export async function expireOrderIfNeeded(
  tx: Tx,
  tenantId: string,
  orderId: string,
): Promise<boolean> {
  const order = await tx.order.findFirst({
    where: { id: orderId, tenantId },
    select: { id: true, status: true, expiresAt: true },
  });
  if (!order || order.status !== "PENDING_PAYMENT" || !order.expiresAt || order.expiresAt > new Date()) {
    return false;
  }
  await cancelPendingOrder(tx, {
    tenantId,
    orderId,
    actorType: "SYSTEM",
    reason: "订单支付超时",
    expired: true,
  });
  return true;
}
