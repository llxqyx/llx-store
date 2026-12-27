import type { Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;

export function pointsForAmount(amountMinor: number): number {
  return Math.floor(amountMinor / 100);
}

export function pointsDiscountMinor(points: number): number {
  return points;
}

export async function adjustPoints(
  tx: Tx,
  input: {
    tenantId: string;
    userId: string;
    points: number;
    type: string;
    orderId?: string;
    description?: string;
    dedupeKey?: string;
    allowNegative?: boolean;
  },
) {
  if (input.dedupeKey) {
    const existing = await tx.pointEntry.findUnique({
      where: { tenantId_dedupeKey: { tenantId: input.tenantId, dedupeKey: input.dedupeKey } },
    });
    if (existing) return existing;
  }
  const account = await tx.pointAccount.upsert({
    where: { tenantId_userId: { tenantId: input.tenantId, userId: input.userId } },
    create: { tenantId: input.tenantId, userId: input.userId },
    update: {},
  });
  const balanceAfter = account.balance + input.points;
  if (balanceAfter < 0 && !input.allowNegative) throw new Error("积分余额不足");
  await tx.pointAccount.update({
    where: { id: account.id },
    data: {
      balance: balanceAfter,
      totalEarned: input.points > 0 ? { increment: input.points } : undefined,
      totalUsed: input.points < 0 ? { increment: Math.abs(input.points) } : undefined,
    },
  });
  return tx.pointEntry.create({
    data: {
      tenantId: input.tenantId,
      pointAccountId: account.id,
      userId: input.userId,
      type: input.type,
      points: input.points,
      balanceAfter,
      orderId: input.orderId,
      description: input.description,
      dedupeKey: input.dedupeKey,
      expiresAt: input.points > 0 ? new Date(Date.now() + 365 * 24 * 60 * 60 * 1000) : null,
    },
  });
}
