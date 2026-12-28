import { createHash, randomBytes } from "node:crypto";
import type { Prisma, PrismaClient, Tenant } from "@prisma/client";
import type { ApiConfig } from "./config.js";
import { withTenantTransaction } from "./db.js";
import { badRequest, conflict, notFound } from "./errors.js";
import { recordOrderEvent } from "./order-service.js";
import { decryptSecret, encryptSecret } from "./secret.js";
import { GenericSupplierAdapter, MockSupplierAdapter, type SupplierAdapter } from "./supplier-adapters.js";
import { grantMembership } from "./membership-service.js";

type Tx = Prisma.TransactionClient;

function hashValue(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function consumeInventory(tx: Tx, tenantId: string, orderItemId: string): Promise<void> {
  const item = await tx.orderItem.findFirst({ where: { id: orderItemId, tenantId } });
  if (!item || item.productKind === "SERVICE" || item.productKind === "MEMBERSHIP") return;
  const existing = await tx.inventoryLedger.findFirst({
    where: { tenantId, referenceType: "ORDER_FULFILLED", referenceId: item.orderId, productId: item.productId, variantId: item.variantId },
  });
  if (existing) return;
  if (item.variantId) {
    await tx.$executeRaw`
      UPDATE "ProductVariant"
      SET "stock" = GREATEST("stock" - ${item.quantity}, 0),
          "reservedStock" = GREATEST("reservedStock" - ${item.quantity}, 0),
          "updatedAt" = NOW()
      WHERE "tenantId" = ${tenantId} AND "id" = ${item.variantId}
    `;
  } else {
    await tx.$executeRaw`
      UPDATE "Product"
      SET "stock" = GREATEST("stock" - ${item.quantity}, 0),
          "reservedStock" = GREATEST("reservedStock" - ${item.quantity}, 0),
          "updatedAt" = NOW()
      WHERE "tenantId" = ${tenantId} AND "id" = ${item.productId}
    `;
  }
  await tx.inventoryLedger.create({
    data: {
      tenantId,
      productId: item.productId,
      variantId: item.variantId,
      deltaStock: -item.quantity,
      deltaReserved: -item.quantity,
      reason: "ORDER_FULFILLED_CONSUME",
      referenceType: "ORDER_FULFILLED",
      referenceId: item.orderId,
    },
  });
}

async function refreshOrderFulfillmentStatus(tx: Tx, tenantId: string, orderId: string): Promise<void> {
  const order = await tx.order.findFirst({ where: { id: orderId, tenantId } });
  if (!order || (order.status !== "PAID" && order.status !== "PROCESSING")) return;
  const tasks = await tx.fulfillmentTask.findMany({ where: { tenantId, orderId } });
  if (tasks.length === 0) return;
  const allSucceeded = tasks.every((task) => task.status === "SUCCEEDED");
  const toStatus = allSucceeded ? "FULFILLED" : "PROCESSING";
  if (order.status !== toStatus) {
    await tx.order.update({ where: { id: order.id }, data: { status: toStatus } });
    await recordOrderEvent(tx, {
      tenantId,
      orderId: order.id,
      fromStatus: order.status,
      toStatus,
      actorType: "FULFILLMENT",
      reason: allSucceeded ? "全部履约任务完成" : "履约处理中",
    });
    await tx.outboxEvent.create({
      data: {
        tenantId,
        aggregateType: "ORDER",
        aggregateId: order.id,
        eventType: allSucceeded ? "order.fulfilled" : "order.processing",
        payload: { orderId: order.id, orderNo: order.orderNo },
      },
    });
  }
}

function supplierAdapter(type: "MOCK" | "GENERIC_API"): SupplierAdapter {
  return type === "MOCK" ? new MockSupplierAdapter() : new GenericSupplierAdapter();
}

export async function processPaidOrderFulfillment(
  prisma: PrismaClient,
  config: ApiConfig,
  tenant: Tenant,
  orderId: string,
): Promise<{ tasks: number; succeeded: number; waiting: number; failed: number }> {
  const order = await withTenantTransaction(prisma, tenant.id, async (tx) => {
    const value = await tx.order.findFirst({
      where: { id: orderId, tenantId: tenant.id },
      include: { items: true },
    });
    if (!value) throw notFound("订单不存在");
    if (value.status !== "PAID" && value.status !== "PROCESSING" && value.status !== "FULFILLED") {
      throw conflict("只有已支付订单可以履约");
    }
    for (const item of value.items) {
      await tx.fulfillmentTask.upsert({
        where: { tenantId_orderItemId: { tenantId: tenant.id, orderItemId: item.id } },
        update: {},
        create: {
          tenantId: tenant.id,
          orderId: value.id,
          orderItemId: item.id,
          mode: item.fulfillmentMode,
          status: "PENDING",
        },
      });
    }
    return value;
  });

  let succeeded = 0;
  let waiting = 0;
  let failed = 0;

  for (const item of order.items) {
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const task = await tx.fulfillmentTask.findUnique({
        where: { tenantId_orderItemId: { tenantId: tenant.id, orderItemId: item.id } },
      });
      if (!task) return "failed" as const;
      if (task.status === "SUCCEEDED") return "succeeded" as const;
      if (["WAITING_MANUAL", "WAITING_SUPPLIER", "WAITING_SHIPMENT"].includes(task.status)) {
        return "waiting" as const;
      }
      if (task.attempts >= task.maxAttempts) {
        await tx.fulfillmentTask.update({
          where: { id: task.id },
          data: { status: "ESCALATED", lastError: task.lastError ?? "超过最大重试次数" },
        });
        return "failed" as const;
      }

      await tx.fulfillmentTask.update({
        where: { id: task.id },
        data: { status: "PROCESSING", attempts: { increment: 1 }, lastError: null },
      });

      try {
        if (item.productKind === "PHYSICAL") {
          await tx.shipment.upsert({
            where: { tenantId_orderId: { tenantId: tenant.id, orderId: order.id } },
            update: {},
            create: { tenantId: tenant.id, orderId: order.id, status: "PENDING" },
          });
          await tx.fulfillmentTask.update({
            where: { id: task.id },
            data: { status: "WAITING_SHIPMENT", detail: { message: "等待仓库发货" } },
          });
          return "waiting" as const;
        }

        if (item.productKind === "MEMBERSHIP") {
          const fullOrder = await tx.order.findFirst({ where: { id: order.id, tenantId: tenant.id } });
          if (!fullOrder?.tenantCustomerId || !fullOrder.userId) {
            throw new Error("会员商品需要登录客户账号后才能自动开通");
          }
          const plan = await tx.membershipPlan.findFirst({
            where: { tenantId: tenant.id, productId: item.productId, active: true },
            orderBy: { createdAt: "asc" },
          });
          if (!plan) throw new Error("会员商品未绑定会员计划");
          const membership = await grantMembership(tx, {
            tenantId: tenant.id,
            tenantCustomerId: fullOrder.tenantCustomerId,
            userId: fullOrder.userId,
            plan,
            quantity: item.quantity,
            source: "ORDER",
            orderItemId: item.id,
          });
          const existingDelivery = await tx.delivery.findFirst({
            where: { tenantId: tenant.id, orderItemId: item.id, type: "MEMBERSHIP" },
          });
          if (!existingDelivery && membership) {
            await tx.delivery.create({
              data: {
                tenantId: tenant.id,
                orderId: order.id,
                orderItemId: item.id,
                type: "MEMBERSHIP",
                status: "DELIVERED",
                encryptedContent: encryptSecret(
                  JSON.stringify({
                    content: `${plan.name} 已开通，有效期至 ${membership.expiresAt.toISOString()}`,
                    membershipId: membership.id,
                    planCode: plan.code,
                    expiresAt: membership.expiresAt.toISOString(),
                  }),
                  config.dataEncryptionKeyring,

                  "delivery-content",
                ),
                deliveredAt: new Date(),
              },
            });
          }
          await tx.fulfillmentTask.update({
            where: { id: task.id },
            data: { status: "SUCCEEDED", completedAt: new Date() },
          });
          return "succeeded" as const;
        }

        if (item.fulfillmentMode === "MANUAL" || item.productKind === "SERVICE") {
          await tx.fulfillmentTask.update({
            where: { id: task.id },
            data: {
              status: "WAITING_MANUAL",
              detail: { message: "等待运营人员人工交付" },
            },
          });
          return "waiting" as const;
        }

        if (item.fulfillmentMode === "SUPPLIER_API") {
          const supplierProduct = await tx.supplierProduct.findFirst({
            where: { tenantId: tenant.id, localProductId: item.productId, active: true },
            include: { supplier: true },
            orderBy: { createdAt: "asc" },
          });
          if (!supplierProduct || !supplierProduct.supplier.enabled) {
            throw new Error("商品未绑定已启用的供应商商品");
          }
          const supplierOrder = await tx.supplierOrder.upsert({
            where: { tenantId_orderItemId: { tenantId: tenant.id, orderItemId: item.id } },
            update: { attempts: { increment: 1 } },
            create: {
              tenantId: tenant.id,
              supplierId: supplierProduct.supplierId,
              supplierProductId: supplierProduct.id,
              orderId: order.id,
              orderItemId: item.id,
              status: "PENDING",
              quantity: item.quantity,
              costMinor: supplierProduct.costMinor * item.quantity,
              currency: supplierProduct.currency,
              attempts: 1,
            },
          });
          if (supplierOrder.status === "SUCCEEDED") {
            await tx.fulfillmentTask.update({
              where: { id: task.id },
              data: { status: "SUCCEEDED", completedAt: new Date() },
            });
            return "succeeded" as const;
          }
          const adapter = supplierAdapter(supplierProduct.supplier.type);
          const supplierResult = await adapter.submitOrder({
            orderNo: order.orderNo,
            supplierSku: supplierProduct.supplierSku,
            quantity: item.quantity,
            idempotencyKey: supplierOrder.id,
          });
          await tx.supplierOrder.update({
            where: { id: supplierOrder.id },
            data: {
              supplierOrderId: supplierResult.supplierOrderId,
              status: supplierResult.status,
              result: supplierResult.detail as never,
              lastError: supplierResult.status === "FAILED" ? "供应商返回失败" : null,
            },
          });
          if (supplierResult.status === "SUCCEEDED") {
            const existingDelivery = await tx.delivery.findFirst({
              where: { tenantId: tenant.id, orderItemId: item.id, type: "SUPPLIER" },
            });
            if (!existingDelivery) {
              await tx.delivery.create({
                data: {
                  tenantId: tenant.id,
                  orderId: order.id,
                  orderItemId: item.id,
                  type: "SUPPLIER",
                  status: "DELIVERED",
                  encryptedContent: supplierResult.deliveryContent
                    ? encryptSecret(JSON.stringify({ content: supplierResult.deliveryContent }), config.dataEncryptionKeyring, "delivery-content")
                    : null,
                  deliveredAt: new Date(),
                },
              });
            }
            await consumeInventory(tx, tenant.id, item.id);
            await tx.fulfillmentTask.update({
              where: { id: task.id },
              data: { status: "SUCCEEDED", completedAt: new Date() },
            });
            return "succeeded" as const;
          }
          await tx.fulfillmentTask.update({
            where: { id: task.id },
            data: { status: "WAITING_SUPPLIER", detail: { supplierOrderId: supplierResult.supplierOrderId } },
          });
          return "waiting" as const;
        }

        if (item.productKind === "CARD_KEY") {
          const existing = await tx.cardKey.findMany({
            where: { tenantId: tenant.id, orderItemId: item.id, status: "DELIVERED" },
          });
          // 下单时锁定的卡密优先转已发；锁定不足（历史订单/释放后迟到到账）
          // 再从可用池补齐。
          const reservedKeys = await tx.cardKey.findMany({
            where: { tenantId: tenant.id, orderItemId: item.id, status: "RESERVED" },
            orderBy: { reservedAt: "asc" },
            take: Math.max(item.quantity - existing.length, 0),
          });
          if (reservedKeys.length > 0) {
            await tx.cardKey.updateMany({
              where: { id: { in: reservedKeys.map((key) => key.id) }, status: "RESERVED" },
              data: { status: "DELIVERED", deliveredAt: new Date() },
            });
          }
          if (existing.length + reservedKeys.length < item.quantity) {
            const needed = item.quantity - existing.length - reservedKeys.length;
            const rows = item.variantId
              ? await tx.$queryRaw<Array<{ id: string }>>`
                  SELECT "id" FROM "CardKey"
                  WHERE "tenantId" = ${tenant.id}
                    AND "productId" = ${item.productId}
                    AND "variantId" = ${item.variantId}
                    AND "status" = 'AVAILABLE'
                    AND ("expiresAt" IS NULL OR "expiresAt" > NOW())
                  ORDER BY "createdAt" ASC
                  LIMIT ${needed}
                  FOR UPDATE SKIP LOCKED
                `
              : await tx.$queryRaw<Array<{ id: string }>>`
                  SELECT "id" FROM "CardKey"
                  WHERE "tenantId" = ${tenant.id}
                    AND "productId" = ${item.productId}
                    AND "variantId" IS NULL
                    AND "status" = 'AVAILABLE'
                    AND ("expiresAt" IS NULL OR "expiresAt" > NOW())
                  ORDER BY "createdAt" ASC
                  LIMIT ${needed}
                  FOR UPDATE SKIP LOCKED
                `;
            if (rows.length < needed) {
              throw new Error(`卡密库存不足：需要 ${needed} 个可用卡密`);
            }
            await tx.cardKey.updateMany({
              where: { id: { in: rows.map((row) => row.id) } },
              data: { status: "DELIVERED", orderItemId: item.id, deliveredAt: new Date() },
            });
          }
          const deliveredKeys = await tx.cardKey.findMany({
            where: { tenantId: tenant.id, orderItemId: item.id, status: "DELIVERED" },
            orderBy: { deliveredAt: "asc" },
          });
          const existingDelivery = await tx.delivery.findFirst({
            where: { tenantId: tenant.id, orderItemId: item.id, type: "CARD_KEY" },
          });
          if (!existingDelivery) {
            await tx.delivery.create({
              data: {
                tenantId: tenant.id,
                orderId: order.id,
                orderItemId: item.id,
                type: "CARD_KEY",
                status: "DELIVERED",
                encryptedContent: encryptSecret(
                  JSON.stringify({
                    cardKeys: deliveredKeys.map((key) => decryptSecret(key.encryptedValue, config.dataEncryptionKeyring, "card-key")),
                  }),
                  config.dataEncryptionKeyring,

                  "delivery-content",
                ),
                deliveredAt: new Date(),
              },
            });
          }
          await consumeInventory(tx, tenant.id, item.id);
          await tx.fulfillmentTask.update({
            where: { id: task.id },
            data: { status: "SUCCEEDED", completedAt: new Date() },
          });
          return "succeeded" as const;
        }

        if (item.productKind === "DIGITAL_FILE") {
          const asset = await tx.digitalAsset.findFirst({
            where: { tenantId: tenant.id, productId: item.productId, active: true },
            orderBy: { createdAt: "asc" },
          });
          if (!asset) throw new Error("数字商品未配置可下载文件");
          const existingDelivery = await tx.delivery.findFirst({
            where: { tenantId: tenant.id, orderItemId: item.id, type: "DIGITAL_FILE" },
          });
          if (!existingDelivery) {
            const downloadToken = randomBytes(32).toString("base64url");
            await tx.delivery.create({
              data: {
                tenantId: tenant.id,
                orderId: order.id,
                orderItemId: item.id,
                digitalAssetId: asset.id,
                type: "DIGITAL_FILE",
                status: "DELIVERED",
                encryptedContent: encryptSecret(
                  JSON.stringify({ assetName: asset.name, downloadToken }),
                  config.dataEncryptionKeyring,

                  "delivery-content",
                ),
                downloadTokenHash: hashValue(downloadToken),
                downloadExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
                deliveredAt: new Date(),
              },
            });
          }
          await consumeInventory(tx, tenant.id, item.id);
          await tx.fulfillmentTask.update({
            where: { id: task.id },
            data: { status: "SUCCEEDED", completedAt: new Date() },
          });
          return "succeeded" as const;
        }

        await tx.fulfillmentTask.update({
          where: { id: task.id },
          data: { status: "WAITING_MANUAL", detail: { message: "等待人工确认交付方式" } },
        });
        return "waiting" as const;
      } catch (error) {
        const message = error instanceof Error ? error.message : "履约失败";
        const attempts = task.attempts + 1;
        await tx.fulfillmentTask.update({
          where: { id: task.id },
          data: {
            status: attempts >= task.maxAttempts ? "ESCALATED" : "FAILED",
            lastError: message,
            nextRetryAt: new Date(Date.now() + Math.min(attempts * 60_000, 30 * 60_000)),
          },
        });
        return "failed" as const;
      }
    });

    if (result === "succeeded") succeeded += 1;
    else if (result === "waiting") waiting += 1;
    else failed += 1;
  }

  await withTenantTransaction(prisma, tenant.id, (tx) =>
    refreshOrderFulfillmentStatus(tx, tenant.id, order.id),
  );
  return { tasks: order.items.length, succeeded, waiting, failed };
}

export async function completeManualFulfillment(
  prisma: PrismaClient,
  config: ApiConfig,
  tenant: Tenant,
  taskId: string,
  content: string,
  actorUserId: string,
) {
  return withTenantTransaction(prisma, tenant.id, async (tx) => {
    const task = await tx.fulfillmentTask.findFirst({
      where: { id: taskId, tenantId: tenant.id },
      include: { orderItem: true },
    });
    if (!task) throw notFound("履约任务不存在");
    if (task.status === "SUCCEEDED") return task;
    if (!["WAITING_MANUAL", "FAILED", "ESCALATED", "PENDING"].includes(task.status)) {
      throw conflict("当前履约任务不能人工交付");
    }
    const existingDelivery = await tx.delivery.findFirst({
      where: { tenantId: tenant.id, orderItemId: task.orderItemId, type: "MANUAL" },
    });
    if (!existingDelivery) {
      await tx.delivery.create({
        data: {
          tenantId: tenant.id,
          orderId: task.orderId,
          orderItemId: task.orderItemId,
          type: "MANUAL",
          status: "DELIVERED",
          encryptedContent: encryptSecret(JSON.stringify({ content }), config.dataEncryptionKeyring, "delivery-content"),
          deliveredAt: new Date(),
        },
      });
    }
    await consumeInventory(tx, tenant.id, task.orderItemId);
    const updated = await tx.fulfillmentTask.update({
      where: { id: task.id },
      data: {
        status: "SUCCEEDED",
        assignedUserId: actorUserId,
        completedAt: new Date(),
        lastError: null,
      },
    });
    await refreshOrderFulfillmentStatus(tx, tenant.id, task.orderId);
    return updated;
  });
}

export async function updateShipment(
  prisma: PrismaClient,
  tenant: Tenant,
  shipmentId: string,
  input: { carrier?: string; trackingNumber?: string; status: "SHIPPED" | "IN_TRANSIT" | "DELIVERED" | "RETURNED" | "CANCELLED" },
) {
  return withTenantTransaction(prisma, tenant.id, async (tx) => {
    const shipment = await tx.shipment.findFirst({ where: { id: shipmentId, tenantId: tenant.id } });
    if (!shipment) throw notFound("发货记录不存在");
    if ((input.status === "SHIPPED" || input.status === "IN_TRANSIT") && !input.trackingNumber && !shipment.trackingNumber) {
      throw badRequest("发货必须填写物流单号");
    }
    const updated = await tx.shipment.update({
      where: { id: shipment.id },
      data: {
        carrier: input.carrier ?? shipment.carrier,
        trackingNumber: input.trackingNumber ?? shipment.trackingNumber,
        status: input.status,
        shippedAt: input.status === "SHIPPED" ? new Date() : shipment.shippedAt,
        deliveredAt: input.status === "DELIVERED" ? new Date() : shipment.deliveredAt,
      },
    });
    if (["SHIPPED", "IN_TRANSIT", "DELIVERED"].includes(input.status)) {
      const tasks = await tx.fulfillmentTask.findMany({
        where: { tenantId: tenant.id, orderId: shipment.orderId, status: "WAITING_SHIPMENT" },
      });
      for (const task of tasks) {
        await consumeInventory(tx, tenant.id, task.orderItemId);
        await tx.fulfillmentTask.update({
          where: { id: task.id },
          data: { status: "SUCCEEDED", completedAt: new Date() },
        });
      }
      await refreshOrderFulfillmentStatus(tx, tenant.id, shipment.orderId);
    }
    return updated;
  });
}

export function decodeDeliveryContent(
  encryptedContent: string | null,
  config: ApiConfig,
): Record<string, unknown> | null {
  if (!encryptedContent) return null;
  try {
    return JSON.parse(decryptSecret(encryptedContent, config.dataEncryptionKeyring, "delivery-content")) as Record<string, unknown>;
  } catch {
    return null;
  }
}
