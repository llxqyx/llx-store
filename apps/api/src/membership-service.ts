import type { MembershipPlan, Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;

export function membershipExpiry(start: Date, durationDays: number, quantity = 1): Date {
  return new Date(start.getTime() + durationDays * quantity * 24 * 60 * 60 * 1000);
}

function entitlementEntries(plan: MembershipPlan): Array<{ key: string; value: unknown }> {
  if (Array.isArray(plan.entitlements)) {
    return (plan.entitlements as unknown[])
      .filter(
        (item): item is Record<string, unknown> =>
          Boolean(item && typeof item === "object" && !Array.isArray(item)),
      )
      .map((item) => ({ key: String(item.key ?? ""), value: item.value ?? true }))
      .filter((item) => item.key.length > 0);
  }
  if (plan.entitlements && typeof plan.entitlements === "object") {
    return Object.entries(plan.entitlements as Record<string, unknown>).map(([key, value]) => ({
      key,
      value,
    }));
  }
  return [{ key: `membership.${plan.code}`, value: true }];
}

export async function grantMembership(
  tx: Tx,
  input: {
    tenantId: string;
    tenantCustomerId: string;
    userId: string;
    plan: MembershipPlan;
    quantity?: number;
    source: string;
    orderItemId?: string;
    durationDays?: number;
  },
) {
  const quantity = input.quantity ?? 1;
  const durationDays = input.durationDays ?? input.plan.durationDays;
  const now = new Date();

  if (input.orderItemId) {
    const existingForOrder = await tx.membership.findFirst({
      where: {
        tenantId: input.tenantId,
        orderItemId: input.orderItemId,
        planId: input.plan.id,
      },
      include: { plan: true, entitlements: true },
    });
    if (existingForOrder) return existingForOrder;
  }

  const active = await tx.membership.findFirst({
    where: {
      tenantId: input.tenantId,
      tenantCustomerId: input.tenantCustomerId,
      planId: input.plan.id,
      status: "ACTIVE",
      expiresAt: { gt: now },
    },
    orderBy: { expiresAt: "desc" },
  });

  const startsAt = active?.startsAt ?? now;
  const expiresAt = membershipExpiry(
    active && active.expiresAt > now ? active.expiresAt : now,
    durationDays,
    quantity,
  );

  const membership = active
    ? await tx.membership.update({
        where: { id: active.id },
        data: {
          status: "ACTIVE",
          expiresAt,
          orderItemId: input.orderItemId ?? active.orderItemId,
          source: input.source,
          detail: {
            ...(active.detail && typeof active.detail === "object" ? active.detail : {}),
            lastGrantAt: now.toISOString(),
            lastGrantDays: durationDays * quantity,
          },
        },
      })
    : await tx.membership.create({
        data: {
          tenantId: input.tenantId,
          tenantCustomerId: input.tenantCustomerId,
          userId: input.userId,
          planId: input.plan.id,
          orderItemId: input.orderItemId,
          source: input.source,
          status: "ACTIVE",
          startsAt,
          expiresAt,
          detail: { grantedDays: durationDays * quantity },
        },
      });

  for (const entitlement of entitlementEntries(input.plan)) {
    await tx.entitlement.upsert({
      where: {
        tenantId_membershipId_key: {
          tenantId: input.tenantId,
          membershipId: membership.id,
          key: entitlement.key,
        },
      },
      update: {
        value: entitlement.value as never,
        status: "ACTIVE",
        startsAt,
        expiresAt,
      },
      create: {
        tenantId: input.tenantId,
        tenantCustomerId: input.tenantCustomerId,
        membershipId: membership.id,
        key: entitlement.key,
        value: entitlement.value as never,
        status: "ACTIVE",
        startsAt,
        expiresAt,
      },
    });
  }

  return tx.membership.findUnique({
    where: { id: membership.id },
    include: { plan: true, entitlements: true },
  });
}

export function effectiveMembershipStatus(membership: {
  status: string;
  expiresAt: Date;
}): string {
  if (membership.status === "ACTIVE" && membership.expiresAt <= new Date()) return "EXPIRED";
  return membership.status;
}
