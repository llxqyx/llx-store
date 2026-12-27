import type { Prisma, PrismaClient, Tenant } from "@prisma/client";
import { withTenantTransaction } from "./db.js";

type Tx = Prisma.TransactionClient;

export function calculateResellerEarnings(input: {
  salePriceMinor: number;
  wholesaleMinor: number;
  quantity: number;
  commissionBps: number;
}): { saleMinor: number; wholesaleMinor: number; profitMinor: number; commissionMinor: number } {
  const saleMinor = input.salePriceMinor * input.quantity;
  const wholesaleMinor = input.wholesaleMinor * input.quantity;
  const profitMinor = saleMinor - wholesaleMinor;
  const platformFee = Math.floor((Math.max(profitMinor, 0) * input.commissionBps) / 10000);
  return {
    saleMinor,
    wholesaleMinor,
    profitMinor,
    commissionMinor: profitMinor - platformFee,
  };
}

async function availableBalance(tx: Tx, tenantId: string, currency: string): Promise<number> {
  const result = await tx.settlementEntry.aggregate({
    where: { tenantId, currency, status: "AVAILABLE" },
    _sum: { amountMinor: true },
  });
  return result._sum.amountMinor ?? 0;
}

export async function processResellerOrder(
  prisma: PrismaClient,
  tenant: Tenant,
  orderId: string,
): Promise<{ created: number; released: number }> {
  return withTenantTransaction(prisma, tenant.id, async (tx) => {
    const order = await tx.order.findFirst({
      where: { id: orderId, tenantId: tenant.id },
      include: { items: true },
    });
    if (!order || !["PAID", "PROCESSING", "FULFILLED"].includes(order.status)) {
      return { created: 0, released: 0 };
    }
    let created = 0;
    let released = 0;

    for (const item of order.items) {
      const listing = await tx.resellerListing.findFirst({
        where: { tenantId: tenant.id, localProductId: item.productId, active: true },
        include: { catalogProduct: true },
      });
      if (!listing) continue;
      const earnings = calculateResellerEarnings({
        salePriceMinor: item.unitPriceMinor,
        wholesaleMinor: listing.catalogProduct.wholesaleMinor,
        quantity: item.quantity,
        commissionBps: listing.commissionBps,
      });
      const existing = await tx.resellerOrder.findUnique({
        where: { tenantId_orderItemId: { tenantId: tenant.id, orderItemId: item.id } },
      });
      const resellerOrder =
        existing ??
        (await tx.resellerOrder.create({
          data: {
            tenantId: tenant.id,
            orderId: order.id,
            orderItemId: item.id,
            listingId: listing.id,
            catalogProductId: listing.catalogProductId,
            quantity: item.quantity,
            wholesaleMinor: earnings.wholesaleMinor,
            saleMinor: earnings.saleMinor,
            profitMinor: earnings.profitMinor,
            commissionMinor: earnings.commissionMinor,
            currency: order.currency,
            status: order.status === "FULFILLED" ? "FULFILLED" : "PAID",
          },
        }));
      if (!existing) {
        created += 1;
        if (listing.catalogProduct.stock !== null) {
          const decremented = await tx.$executeRaw`
            UPDATE "CentralCatalogProduct"
            SET "stock" = "stock" - ${item.quantity}, "updatedAt" = NOW()
            WHERE "id" = ${listing.catalogProductId} AND "stock" >= ${item.quantity}
          `;
          if (decremented !== 1) {
            await tx.resellerOrder.update({
              where: { id: resellerOrder.id },
              data: { centralStatus: "CENTRAL_STOCK_SHORTAGE" },
            });
          } else {
            await tx.resellerOrder.update({
              where: { id: resellerOrder.id },
              data: {
                centralStatus: order.status === "FULFILLED" ? "FULFILLED" : "QUEUED",
                centralOrderNo: `CENTRAL-${order.orderNo}-${item.id.slice(-6).toUpperCase()}`,
              },
            });
          }
        } else {
          await tx.resellerOrder.update({
            where: { id: resellerOrder.id },
            data: {
              centralStatus: order.status === "FULFILLED" ? "FULFILLED" : "QUEUED",
              centralOrderNo: `CENTRAL-${order.orderNo}-${item.id.slice(-6).toUpperCase()}`,
            },
          });
        }
        const balance = await availableBalance(tx, tenant.id, order.currency);
        await tx.settlementEntry.create({
          data: {
            tenantId: tenant.id,
            type: "COMMISSION_FROZEN",
            status: "FROZEN",
            amountMinor: earnings.commissionMinor,
            currency: order.currency,
            balanceAfterMinor: balance,
            referenceType: "RESELLER_ORDER",
            referenceId: resellerOrder.id,
            description: `分销订单 ${order.orderNo} 佣金冻结`,
            availableAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          },
        });
      }

      if (order.status === "FULFILLED") {
        const releasedEntry = await tx.settlementEntry.findFirst({
          where: {
            tenantId: tenant.id,
            referenceType: "RESELLER_ORDER",
            referenceId: resellerOrder.id,
            type: "COMMISSION_RELEASED",
          },
        });
        if (!releasedEntry) {
          const balance = await availableBalance(tx, tenant.id, order.currency);
          await tx.settlementEntry.create({
            data: {
              tenantId: tenant.id,
              type: "COMMISSION_RELEASED",
              status: "AVAILABLE",
              amountMinor: resellerOrder.commissionMinor,
              currency: order.currency,
              balanceAfterMinor: balance + resellerOrder.commissionMinor,
              referenceType: "RESELLER_ORDER",
              referenceId: resellerOrder.id,
              description: `分销订单 ${order.orderNo} 佣金释放`,
            },
          });
          await tx.resellerOrder.update({
            where: { id: resellerOrder.id },
            data: { status: "FULFILLED", centralStatus: "FULFILLED" },
          });
          released += 1;
        }
      }
    }
    return { created, released };
  });
}

export async function settlementSummary(tx: Tx, tenantId: string) {
  const entries = await tx.settlementEntry.findMany({ where: { tenantId } });
  const availableMinor = entries
    .filter((entry) => entry.status === "AVAILABLE")
    .reduce((sum, entry) => sum + entry.amountMinor, 0);
  const frozenMinor = entries
    .filter((entry) => entry.type === "COMMISSION_FROZEN")
    .reduce((sum, entry) => sum + entry.amountMinor, 0);
  const releasedMinor = entries
    .filter((entry) => entry.type === "COMMISSION_RELEASED")
    .reduce((sum, entry) => sum + entry.amountMinor, 0);
  return {
    availableMinor,
    frozenMinor: Math.max(frozenMinor - releasedMinor, 0),
    totalCommissionMinor: releasedMinor,
  };
}
