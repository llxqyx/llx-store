import type { Prisma } from "@prisma/client";
import { adjustPoints } from "./points-service.js";

type Tx = Prisma.TransactionClient;

export function refundRatioBps(refundedMinor: number, totalMinor: number): number {
  if (totalMinor <= 0) return 10000;
  return Math.min(Math.round((refundedMinor / totalMinor) * 10000), 10000);
}

export async function processRefundClawback(
  tx: Tx,
  input: {
    tenantId: string;
    orderId: string;
    refundId: string;
    refundAmountMinor: number;
    refundedMinorAfter: number;
    paymentAmountMinor: number;
  },
) {
  const existing = await tx.refundClawback.findUnique({
    where: { refundId: input.refundId },
  });
  if (existing) return existing;

  const order = await tx.order.findFirst({
    where: { id: input.orderId, tenantId: input.tenantId },
    include: { items: true },
  });
  if (!order) throw new Error("退款订单不存在");
  const ratioBps = refundRatioBps(input.refundedMinorAfter, input.paymentAmountMinor);
  const fullyRefunded = ratioBps >= 10000;
  const orderItemIds = order.items.map((item) => item.id);

  const deliveredCardKeys = await tx.cardKey.findMany({
    where: {
      tenantId: input.tenantId,
      orderItemId: { in: orderItemIds },
      status: "DELIVERED",
    },
    orderBy: { createdAt: "asc" },
  });
  const allCardKeys = await tx.cardKey.count({
    where: { tenantId: input.tenantId, orderItemId: { in: orderItemIds } },
  });
  const alreadyRevokedCardKeys = await tx.cardKey.count({
    where: {
      tenantId: input.tenantId,
      orderItemId: { in: orderItemIds },
      status: "REVOKED",
    },
  });
  const targetRevokedCardKeys = fullyRefunded
    ? allCardKeys
    : Math.ceil((allCardKeys * ratioBps) / 10000);
  const cardKeysToRevoke = deliveredCardKeys.slice(
    0,
    Math.max(targetRevokedCardKeys - alreadyRevokedCardKeys, 0),
  );
  if (cardKeysToRevoke.length > 0) {
    await tx.cardKey.updateMany({
      where: { id: { in: cardKeysToRevoke.map((item) => item.id) } },
      data: { status: "REVOKED" },
    });
  }

  const deliveredDeliveries = await tx.delivery.findMany({
    where: { tenantId: input.tenantId, orderId: order.id, status: "DELIVERED" },
    orderBy: { createdAt: "asc" },
  });
  const allDeliveries = await tx.delivery.count({
    where: { tenantId: input.tenantId, orderId: order.id },
  });
  const alreadyRevokedDeliveries = await tx.delivery.count({
    where: { tenantId: input.tenantId, orderId: order.id, status: "REVOKED" },
  });
  const targetRevokedDeliveries = fullyRefunded
    ? allDeliveries
    : Math.ceil((allDeliveries * ratioBps) / 10000);
  const deliveriesToRevoke = deliveredDeliveries.slice(
    0,
    Math.max(targetRevokedDeliveries - alreadyRevokedDeliveries, 0),
  );
  if (deliveriesToRevoke.length > 0) {
    await tx.delivery.updateMany({
      where: { id: { in: deliveriesToRevoke.map((item) => item.id) } },
      data: {
        status: "REVOKED",
        downloadTokenHash: null,
        downloadExpiresAt: new Date(),
      },
    });
  }

  let revokedMemberships = 0;
  let shortenedMembershipDays = 0;
  const memberships = await tx.membership.findMany({
    where: {
      tenantId: input.tenantId,
      orderItemId: { in: orderItemIds },
      status: { in: ["ACTIVE", "PAUSED"] },
    },
    include: { plan: true },
  });
  for (const membership of memberships) {
    const detail =
      membership.detail && typeof membership.detail === "object"
        ? (membership.detail as Record<string, unknown>)
        : {};
    const grantedDays = Number(detail.grantedDays ?? detail.lastGrantDays ?? membership.plan.durationDays);
    const alreadyClawedDays = Number(detail.refundClawedDays ?? 0);
    const targetClawedDays = fullyRefunded
      ? grantedDays
      : Math.floor((grantedDays * ratioBps) / 10000);
    const daysToShorten = Math.max(targetClawedDays - alreadyClawedDays, 0);
    if (daysToShorten === 0 && !fullyRefunded) continue;
    const newExpiresAt = new Date(
      membership.expiresAt.getTime() - daysToShorten * 24 * 60 * 60 * 1000,
    );
    const revoked = fullyRefunded || newExpiresAt <= new Date();
    await tx.membership.update({
      where: { id: membership.id },
      data: {
        expiresAt: revoked ? new Date() : newExpiresAt,
        status: revoked ? "REVOKED" : membership.status,
        detail: {
          ...detail,
          refundClawedDays: alreadyClawedDays + daysToShorten,
          refundClawbackAt: new Date().toISOString(),
        },
      },
    });
    await tx.entitlement.updateMany({
      where: { tenantId: input.tenantId, membershipId: membership.id },
      data: {
        expiresAt: revoked ? new Date() : newExpiresAt,
        status: revoked ? "REVOKED" : "ACTIVE",
      },
    });
    shortenedMembershipDays += daysToShorten;
    if (revoked) revokedMemberships += 1;
  }

  let reversedCommissionMinor = 0;
  const resellerOrders = await tx.resellerOrder.findMany({
    where: { tenantId: input.tenantId, orderId: order.id },
  });
  for (const resellerOrder of resellerOrders) {
    const targetReverse = fullyRefunded
      ? resellerOrder.commissionMinor
      : Math.floor((resellerOrder.commissionMinor * ratioBps) / 10000);
    const previousReversals = await tx.settlementEntry.aggregate({
      where: {
        tenantId: input.tenantId,
        referenceType: "RESELLER_ORDER",
        referenceId: resellerOrder.id,
        type: "COMMISSION_REVERSED",
      },
      _sum: { amountMinor: true },
    });
    const alreadyReversed = Math.abs(previousReversals._sum.amountMinor ?? 0);
    const amountToReverse = Math.max(targetReverse - alreadyReversed, 0);
    if (amountToReverse > 0) {
      const released = await tx.settlementEntry.findFirst({
        where: {
          tenantId: input.tenantId,
          referenceType: "RESELLER_ORDER",
          referenceId: resellerOrder.id,
          type: "COMMISSION_RELEASED",
        },
      });
      const available = await tx.settlementEntry.aggregate({
        where: {
          tenantId: input.tenantId,
          currency: resellerOrder.currency,
          status: "AVAILABLE",
        },
        _sum: { amountMinor: true },
      });
      const availableMinor = available._sum.amountMinor ?? 0;
      await tx.settlementEntry.create({
        data: {
          tenantId: input.tenantId,
          type: "COMMISSION_REVERSED",
          status: released ? "AVAILABLE" : "FROZEN",
          amountMinor: -amountToReverse,
          currency: resellerOrder.currency,
          balanceAfterMinor: released ? availableMinor - amountToReverse : availableMinor,
          referenceType: "RESELLER_ORDER",
          referenceId: resellerOrder.id,
          description: `订单 ${order.orderNo} 退款佣金冲正`,
        },
      });
      reversedCommissionMinor += amountToReverse;
    }
    if (fullyRefunded) {
      await tx.resellerOrder.update({
        where: { id: resellerOrder.id },
        data: { status: "REFUNDED" },
      });
    }
  }


  let pointsClawed = 0;
  let pointsReturned = 0;
  if (order.userId && (order.pointsEarned > 0 || order.pointsUsed > 0)) {
    const previous = await tx.refundClawback.aggregate({
      where: { tenantId: input.tenantId, orderId: order.id },
      _sum: { pointsClawed: true, pointsReturned: true },
    });
    const targetClawed = fullyRefunded
      ? order.pointsEarned
      : Math.floor((order.pointsEarned * ratioBps) / 10000);
    const targetReturned = fullyRefunded
      ? order.pointsUsed
      : Math.floor((order.pointsUsed * ratioBps) / 10000);
    pointsClawed = Math.max(targetClawed - (previous._sum.pointsClawed ?? 0), 0);
    pointsReturned = Math.max(targetReturned - (previous._sum.pointsReturned ?? 0), 0);
    if (pointsClawed > 0) {
      await adjustPoints(tx, {
        tenantId: input.tenantId,
        userId: order.userId,
        points: -pointsClawed,
        type: "REFUND_POINTS_CLAWBACK",
        orderId: order.id,
        description: `订单 ${order.orderNo} 退款回收积分`,
        dedupeKey: `refund-points-clawback:${input.refundId}`,
        allowNegative: true,
      });
    }
    if (pointsReturned > 0) {
      await adjustPoints(tx, {
        tenantId: input.tenantId,
        userId: order.userId,
        points: pointsReturned,
        type: "REFUND_POINTS_RETURN",
        orderId: order.id,
        description: `订单 ${order.orderNo} 退款退还已用积分`,
        dedupeKey: `refund-points-return:${input.refundId}`,
      });
    }
  }

  if (fullyRefunded) {
    if (order.campaignId && order.campaignQuantity > 0) {
      await tx.$executeRaw`
        UPDATE "MarketingCampaign"
        SET "soldCount" = GREATEST("soldCount" - ${order.campaignQuantity}, 0), "updatedAt" = NOW()
        WHERE "tenantId" = ${input.tenantId} AND "id" = ${order.campaignId}
      `;
      await tx.order.update({ where: { id: order.id }, data: { campaignQuantity: 0 } });
    }
    if (order.couponId) {
      await tx.coupon.updateMany({
        where: { id: order.couponId, tenantId: input.tenantId, usedCount: { gt: 0 } },
        data: { usedCount: { decrement: 1 } },
      });
    }
    await tx.invoiceRequest.updateMany({
      where: { tenantId: input.tenantId, orderId: order.id, status: { not: "VOIDED" } },
      data: { status: "VOIDED", note: "订单全额退款，发票作废" },
    });
    await tx.supplierOrder.updateMany({
      where: { tenantId: input.tenantId, orderId: order.id },
      data: { status: "FAILED", lastError: "订单已全额退款，供应商订单需人工冲正" },
    });
  }

  return tx.refundClawback.create({
    data: {
      tenantId: input.tenantId,
      orderId: order.id,
      refundId: input.refundId,
      refundRatioBps: ratioBps,
      fullyRefunded,
      revokedCardKeys: cardKeysToRevoke.length,
      revokedDeliveries: deliveriesToRevoke.length,
      revokedMemberships,
      shortenedMembershipDays,
      reversedCommissionMinor,
      pointsClawed,
      pointsReturned,
      detail: {
        refundAmountMinor: input.refundAmountMinor,
        refundedMinorAfter: input.refundedMinorAfter,
      },
    },
  });
}
