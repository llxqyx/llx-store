import { createHash, randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  ensureTenantCustomer,
  hashToken,
  requireTenantPermission,
  requireUser,
  writeTenantAudit,
} from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { badRequest, notFound } from "../errors.js";
import { resolveTenant } from "../tenant.js";
import { refundPayment } from "../refund-service.js";
import { reserveCardKeysForOrder } from "../card-key-service.js";

const ticketSchema = z.object({
  subject: z.string().trim().min(2).max(160),
  category: z.string().trim().min(1).max(40).default("GENERAL"),
  priority: z.enum(["LOW", "NORMAL", "HIGH", "URGENT"]).default("NORMAL"),
  orderNo: z.string().trim().min(1).max(80).optional(),
  message: z.string().trim().min(2).max(5000),
});

const afterSalesSchema = z.object({
  orderNo: z.string().trim().min(1).max(80),
  type: z.enum(["REFUND_ONLY", "RETURN_REFUND", "EXCHANGE", "RESEND", "REPAIR", "OTHER"]),
  reason: z.string().trim().min(2).max(200),
  description: z.string().trim().max(5000).optional(),
  requestedAmountMinor: z.number().int().positive().optional(),
});

export function registerSupportRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  config: ApiConfig,
): void {
  app.get("/v1/support/tickets", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    const [tickets, afterSales] = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [tickets, afterSales] = await Promise.all([
        tx.supportTicket.findMany({
          where: { tenantId: tenant.id, userId: auth.user.id },
          orderBy: { lastMessageAt: "desc" },
          take: 100,
          include: {
            order: { select: { orderNo: true } },
            messages: {
              where: { internalNote: false },
              orderBy: { createdAt: "asc" },
            },
          },
        }),
        tx.afterSalesRequest.findMany({
          where: { tenantId: tenant.id, userId: auth.user.id },
          orderBy: { createdAt: "desc" },
          take: 100,
          include: { order: { select: { orderNo: true } } },
        }),
      ]);
      return [tickets, afterSales] as const;
    });
    return { tickets, afterSales };
  });

  app.post("/v1/support/tickets", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const body = ticketSchema.parse(req.body);
    await ensureTenantCustomer(prisma, tenant, auth.user);
    const ticket = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const order = body.orderNo
        ? await tx.order.findFirst({
            where: { tenantId: tenant.id, orderNo: body.orderNo, userId: auth.user.id },
          })
        : null;
      if (body.orderNo && !order) throw notFound("订单不存在或不属于当前账号");
      const customer = await tx.tenantCustomer.findUniqueOrThrow({
        where: { tenantId_userId: { tenantId: tenant.id, userId: auth.user.id } },
      });
      const ticket = await tx.supportTicket.create({
        data: {
          tenantId: tenant.id,
          tenantCustomerId: customer.id,
          userId: auth.user.id,
          orderId: order?.id,
          subject: body.subject,
          category: body.category,
          priority: body.priority,
        },
      });
      await tx.supportTicketMessage.create({
        data: {
          tenantId: tenant.id,
          ticketId: ticket.id,
          senderUserId: auth.user.id,
          senderType: "CUSTOMER",
          body: body.message,
        },
      });
      return tx.supportTicket.findUniqueOrThrow({
        where: { id: ticket.id },
        include: { messages: true, order: { select: { orderNo: true } } },
      });
    });
    return reply.code(201).send({ ticket });
  });

  app.post("/v1/support/tickets/:ticketId/messages", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const params = z.object({ ticketId: z.string().min(1).max(128) }).parse(req.params);
    const body = z.object({ message: z.string().trim().min(1).max(5000), attachmentUrl: z.string().url().max(2000).optional() }).parse(req.body);
    const ticket = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.supportTicket.findFirst({
        where: { id: params.ticketId, tenantId: tenant.id, userId: auth.user.id },
      });
      if (!existing) throw notFound("工单不存在");
      if (existing.status === "CLOSED") throw badRequest("工单已关闭");
      await tx.supportTicketMessage.create({
        data: {
          tenantId: tenant.id,
          ticketId: existing.id,
          senderUserId: auth.user.id,
          senderType: "CUSTOMER",
          body: body.message,
          attachmentUrl: body.attachmentUrl,
        },
      });
      await tx.outboxEvent.create({
        data: {
          tenantId: tenant.id,
          aggregateType: "SUPPORT_TICKET",
          aggregateId: existing.id,
          eventType: "support.ticket_replied",
          payload: { ticketId: existing.id, subject: existing.subject },
        },
      });
      return tx.supportTicket.update({
        where: { id: existing.id },
        data: { status: "WAITING_SUPPORT", lastMessageAt: new Date() },
        include: { messages: { where: { internalNote: false }, orderBy: { createdAt: "asc" } } },
      });
    });
    return reply.code(201).send({ ticket });
  });

  app.post("/v1/support/after-sales", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const body = afterSalesSchema.parse(req.body);
    await ensureTenantCustomer(prisma, tenant, auth.user);
    const request = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const order = await tx.order.findFirst({
        where: { tenantId: tenant.id, orderNo: body.orderNo, userId: auth.user.id },
      });
      if (!order) throw notFound("订单不存在或不属于当前账号");
      if (body.requestedAmountMinor && body.requestedAmountMinor > order.totalMinor) {
        throw badRequest("申请金额不能超过订单总额");
      }
      const customer = await tx.tenantCustomer.findUniqueOrThrow({
        where: { tenantId_userId: { tenantId: tenant.id, userId: auth.user.id } },
      });
      const ticket = await tx.supportTicket.create({
        data: {
          tenantId: tenant.id,
          tenantCustomerId: customer.id,
          userId: auth.user.id,
          orderId: order.id,
          subject: `售后申请：${body.reason}`,
          category: "AFTER_SALES",
          priority: "HIGH",
        },
      });
      await tx.supportTicketMessage.create({
        data: {
          tenantId: tenant.id,
          ticketId: ticket.id,
          senderUserId: auth.user.id,
          senderType: "CUSTOMER",
          body: body.description ?? body.reason,
        },
      });
      return tx.afterSalesRequest.create({
        data: {
          tenantId: tenant.id,
          tenantCustomerId: customer.id,
          userId: auth.user.id,
          orderId: order.id,
          ticketId: ticket.id,
          type: body.type,
          reason: body.reason,
          description: body.description,
          requestedAmountMinor: body.requestedAmountMinor,
          currency: order.currency,
        },
        include: { order: { select: { orderNo: true } } },
      });
    });
    return reply.code(201).send({ request });
  });

  app.patch("/v1/support/after-sales/:requestId/return-tracking", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    const params = z.object({ requestId: z.string().min(1).max(128) }).parse(req.params);
    const body = z
      .object({
        returnCarrier: z.string().trim().min(1).max(80),
        returnTrackingNumber: z.string().trim().min(3).max(80),
      })
      .parse(req.body);
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.afterSalesRequest.findFirst({
        where: { id: params.requestId, tenantId: tenant.id, userId: auth.user.id },
      });
      if (!existing) throw notFound("售后申请不存在");
      return tx.afterSalesRequest.update({
        where: { id: existing.id },
        data: { ...body, status: "PROCESSING" },
      });
    });
    return { request: result };
  });

  app.get("/v1/admin/support", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    await requireTenantPermission(prisma, tenant, auth, "orders.read");
    const [tickets, afterSales] = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const [tickets, afterSales] = await Promise.all([
        tx.supportTicket.findMany({
          where: { tenantId: tenant.id },
          orderBy: [{ status: "asc" }, { lastMessageAt: "desc" }],
          take: 100,
          include: {
            user: { select: { email: true } },
            order: { select: { orderNo: true } },
            messages: { orderBy: { createdAt: "asc" } },
          },
        }),
        tx.afterSalesRequest.findMany({
          where: { tenantId: tenant.id },
          orderBy: { createdAt: "desc" },
          take: 100,
          include: {
            user: { select: { email: true } },
            order: { select: { orderNo: true, totalMinor: true, currency: true } },
          },
        }),
      ]);
      return [tickets, afterSales] as const;
    });
    return { tickets, afterSales };
  });

  app.post("/v1/admin/support/tickets/:ticketId/messages", async (req, reply) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "orders.read");
    const params = z.object({ ticketId: z.string().min(1).max(128) }).parse(req.params);
    const body = z
      .object({
        message: z.string().trim().min(1).max(5000),
        internalNote: z.boolean().default(false),
        status: z
          .enum(["OPEN", "WAITING_CUSTOMER", "WAITING_SUPPORT", "RESOLVED", "CLOSED"])
          .optional(),
      })
      .parse(req.body);
    const ticket = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.supportTicket.findFirst({
        where: { id: params.ticketId, tenantId: tenant.id },
      });
      if (!existing) throw notFound("工单不存在");
      await tx.supportTicketMessage.create({
        data: {
          tenantId: tenant.id,
          ticketId: existing.id,
          senderUserId: auth.user.id,
          senderType: "SUPPORT",
          body: body.message,
          internalNote: body.internalNote,
        },
      });
      return tx.supportTicket.update({
        where: { id: existing.id },
        data: {
          assignedUserId: auth.user.id,
          status: body.status ?? (body.internalNote ? existing.status : "WAITING_CUSTOMER"),
          lastMessageAt: new Date(),
          resolvedAt: body.status === "RESOLVED" ? new Date() : existing.resolvedAt,
        },
        include: { messages: { orderBy: { createdAt: "asc" } } },
      });
    });
    return reply.code(201).send({ ticket });
  });

  app.patch("/v1/admin/support/after-sales/:requestId", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "orders.read");
    const params = z.object({ requestId: z.string().min(1).max(128) }).parse(req.params);
    const body = z
      .object({
        status: z.enum([
          "PENDING",
          "APPROVED",
          "REJECTED",
          "WAITING_RETURN",
          "PROCESSING",
          "COMPLETED",
          "CANCELLED",
        ]),
        approvedAmountMinor: z.number().int().nonnegative().optional(),
        adminNote: z.string().trim().max(1000).optional(),
      })
      .parse(req.body);
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.afterSalesRequest.findFirst({
        where: { id: params.requestId, tenantId: tenant.id },
        include: { order: true },
      });
      if (!existing) throw notFound("售后申请不存在");
      if (
        body.approvedAmountMinor !== undefined &&
        body.approvedAmountMinor > existing.order.totalMinor
      ) {
        throw badRequest("批准金额不能超过订单总额");
      }
      const updated = await tx.afterSalesRequest.update({
        where: { id: existing.id },
        data: {
          status: body.status,
          approvedAmountMinor: body.approvedAmountMinor ?? existing.approvedAmountMinor,
          adminNote: body.adminNote ?? existing.adminNote,
        },
      });
      return { updated, existing };
    });
    let request = result.updated;
    const approvedAmount = body.approvedAmountMinor ?? result.existing.approvedAmountMinor ?? result.existing.requestedAmountMinor;
    if (
      ((body.status === "APPROVED" && result.existing.type === "REFUND_ONLY") ||
        (body.status === "COMPLETED" &&
          (result.existing.type === "REFUND_ONLY" || result.existing.type === "RETURN_REFUND"))) &&
      approvedAmount &&
      approvedAmount > 0 &&
      !result.existing.refundId
    ) {
      const payment = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.payment.findFirst({
          where: {
            tenantId: tenant.id,
            orderId: result.existing.orderId,
            status: { in: ["PAID", "PARTIALLY_REFUNDED"] },
          },
          orderBy: { createdAt: "desc" },
        }),
      );
      if (!payment) throw badRequest("订单没有可退款的支付记录");
      const refund = await refundPayment(prisma, config, tenant, {
        paymentId: payment.id,
        amountMinor: approvedAmount,
        reason: `售后申请 ${result.existing.id} 自动退款`,
        idempotencyKey: `after-sales-refund:${result.existing.id}`,
        actorUserId: auth.user.id,
      });
      // 退款状态机收敛前不宣称售后完成：成功才 COMPLETED；
      // 处理中/待确认/未知保持 PROCESSING 待查退款对账；
      // 明确失败保持 APPROVED 并关联退款单，供管理员重试（新幂等键）。
      request = await withTenantTransaction(prisma, tenant.id, (tx) =>
        tx.afterSalesRequest.update({
          where: { id: result.existing.id },
          data: {
            refundId: refund.id,
            status:
              refund.status === "SUCCEEDED"
                ? "COMPLETED"
                : refund.status === "FAILED" || refund.status === "CANCELLED"
                  ? "APPROVED"
                  : "PROCESSING",
          },
        }),
      );
    }
    const finalRequest = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = result.existing;
      if (existing.ticketId) {
        await tx.supportTicketMessage.create({
          data: {
            tenantId: tenant.id,
            ticketId: existing.ticketId,
            senderUserId: auth.user.id,
            senderType: "SUPPORT",
            body: `售后状态更新为 ${body.status}${body.adminNote ? `：${body.adminNote}` : ""}`,
          },
        });
        await tx.supportTicket.update({
          where: { id: existing.ticketId },
          data: {
            status: body.status === "COMPLETED" ? "RESOLVED" : "WAITING_CUSTOMER",
            lastMessageAt: new Date(),
          },
        });
      }
      return request;
    });
    request = finalRequest;
    await writeTenantAudit(
      prisma,
      tenant.id,
      auth.user.id,
      "after_sales.updated",
      "AfterSalesRequest",
      request.id,
      { status: request.status },
    );
    return { request };
  });

  app.post("/v1/admin/support/after-sales/:requestId/inspect", async (req) => {
    const tenant = await resolveTenant(req, prisma, config);
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    await requireTenantPermission(prisma, tenant, auth, "orders.manage");
    const params = z.object({ requestId: z.string().min(1).max(128) }).parse(req.params);
    const body = z
      .object({
        restockedQuantity: z.number().int().min(0).max(10000).default(0),
        inspectionNote: z.string().trim().max(1000).optional(),
        complete: z.boolean().default(true),
        exchangeDiffMinor: z.number().int().min(-100000000).max(100000000).default(0),
      })
      .parse(req.body ?? {});
    const result = await withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.afterSalesRequest.findFirst({
        where: { id: params.requestId, tenantId: tenant.id },
        include: { order: { include: { items: true } } },
      });
      if (!existing) throw notFound("售后申请不存在");
      if (existing.inspectedAt) return existing;
      const physicalItems = existing.order.items.filter((item) => item.productKind === "PHYSICAL");
      const maxRestock = physicalItems.reduce((sum, item) => sum + item.quantity, 0);
      if (body.restockedQuantity > maxRestock) throw badRequest("重新入库数量超过订单实物数量");
      let remaining = body.restockedQuantity;
      for (const item of physicalItems) {
        if (remaining <= 0) break;
        const quantity = Math.min(remaining, item.quantity);
        if (item.variantId) {
          await tx.productVariant.update({
            where: { id: item.variantId },
            data: { stock: { increment: quantity } },
          });
        } else {
          await tx.product.update({
            where: { id: item.productId },
            data: { stock: { increment: quantity } },
          });
        }
        await tx.inventoryLedger.create({
          data: {
            tenantId: tenant.id,
            productId: item.productId,
            variantId: item.variantId,
            deltaStock: quantity,
            reason: "AFTER_SALES_RESTOCK",
            referenceType: "AFTER_SALES",
            referenceId: existing.id,
          },
        });
        remaining -= quantity;
      }

      let exchangeOrderId = existing.exchangeOrderId;
      if (existing.type === "EXCHANGE" && !exchangeOrderId) {
        const sourceItems = existing.orderItemId
          ? existing.order.items.filter((item) => item.id === existing.orderItemId)
          : existing.order.items;
        if (sourceItems.length === 0) throw badRequest("换货商品不存在");
        for (const item of sourceItems) {
          if (item.productKind === "SERVICE" || item.productKind === "MEMBERSHIP") continue;
          const reserved = item.variantId
            ? await tx.$executeRaw`
                UPDATE "ProductVariant"
                SET "reservedStock" = "reservedStock" + ${item.quantity}, "updatedAt" = NOW()
                WHERE "tenantId" = ${tenant.id} AND "id" = ${item.variantId}
                  AND "stock" - "reservedStock" >= ${item.quantity}
              `
            : await tx.$executeRaw`
                UPDATE "Product"
                SET "reservedStock" = "reservedStock" + ${item.quantity}, "updatedAt" = NOW()
                WHERE "tenantId" = ${tenant.id} AND "id" = ${item.productId}
                  AND "stock" - "reservedStock" >= ${item.quantity}
              `;
          if (reserved !== 1) throw badRequest("换货商品库存不足");
        }
        const subtotalMinor = sourceItems.reduce((sum, item) => sum + item.lineTotalMinor, 0);
        const exchangeOrder = await tx.order.create({
          data: {
            tenantId: tenant.id,
            userId: existing.userId,
            tenantCustomerId: existing.tenantCustomerId,
            accessTokenHash: hashToken(randomBytes(32).toString("hex")),
            orderNo: `LLXEX${Date.now().toString(36).toUpperCase()}${randomBytes(3).toString("hex").toUpperCase()}`,
            email: existing.order.email,
            shippingAddress: existing.order.shippingAddress ?? undefined,
            status: body.exchangeDiffMinor > 0 ? "PENDING_PAYMENT" : "PROCESSING",
            subtotalMinor,
            discountMinor: Math.max(subtotalMinor - body.exchangeDiffMinor, 0),
            totalMinor: Math.max(body.exchangeDiffMinor, 0),
            currency: existing.order.currency,
            baseCurrency: existing.order.baseCurrency,
            sourceType: "AFTER_SALES_EXCHANGE",
            sourceId: existing.id,
            idempotencyKey: `after-sales-exchange:${existing.id}`,
            requestHash: createHash("sha256").update(existing.id).digest("hex"),
            paidAt: body.exchangeDiffMinor > 0 ? null : new Date(),
            expiresAt: body.exchangeDiffMinor > 0 ? new Date(Date.now() + 30 * 60 * 1000) : null,
            items: {
              create: sourceItems.map((item) => ({
                productId: item.productId,
                variantId: item.variantId,
                productSku: item.productSku,
                productName: item.productName,
                variantName: item.variantName,
                productKind: item.productKind,
                fulfillmentMode: item.fulfillmentMode,
                quantity: item.quantity,
                unitPriceMinor: item.unitPriceMinor,
                lineTotalMinor: item.lineTotalMinor,
              })),
            },
          },
          include: { items: true },
        });
        await reserveCardKeysForOrder(tx, tenant.id, exchangeOrder.id);
        exchangeOrderId = exchangeOrder.id;
        for (const item of exchangeOrder.items) {
          await tx.fulfillmentTask.create({
            data: {
              tenantId: tenant.id,
              orderId: exchangeOrder.id,
              orderItemId: item.id,
              mode: item.fulfillmentMode,
              status: "PENDING",
              detail: { afterSalesId: existing.id, exchange: true },
            },
          });
          await tx.inventoryLedger.create({
            data: {
              tenantId: tenant.id,
              productId: item.productId,
              variantId: item.variantId,
              deltaReserved: item.quantity,
              reason: "AFTER_SALES_EXCHANGE_RESERVATION",
              referenceType: "AFTER_SALES",
              referenceId: existing.id,
            },
          });
        }
        if (exchangeOrder.items.some((item) => item.productKind === "PHYSICAL")) {
          await tx.shipment.create({
            data: {
              tenantId: tenant.id,
              orderId: exchangeOrder.id,
              status: "PENDING",
              detail: { afterSalesId: existing.id, exchange: true },
            },
          });
        }
        await tx.orderEvent.create({
          data: {
            tenantId: tenant.id,
            orderId: exchangeOrder.id,
            toStatus: body.exchangeDiffMinor > 0 ? "PENDING_PAYMENT" : "PROCESSING",
            actorType: "USER",
            actorId: auth.user.id,
            reason: body.exchangeDiffMinor > 0 ? "售后换货生成补差价订单" : "售后换货生成发货订单",
          },
        });
        await tx.outboxEvent.create({
          data: {
            tenantId: tenant.id,
            aggregateType: "ORDER",
            aggregateId: exchangeOrder.id,
            eventType: "order.exchange_created",
            payload: { orderId: exchangeOrder.id, orderNo: exchangeOrder.orderNo, afterSalesId: existing.id },
          },
        });
      }
      return tx.afterSalesRequest.update({
        where: { id: existing.id },
        data: {
          exchangeOrderId,
          exchangeDiffMinor: body.exchangeDiffMinor,
          inspectedAt: new Date(),
          inspectionNote: body.inspectionNote,
          restockedQuantity: body.restockedQuantity,
          status: body.complete ? "COMPLETED" : "PROCESSING",
        },
      });
    });
    await writeTenantAudit(
      prisma,
      tenant.id,
      auth.user.id,
      "after_sales.inspected",
      "AfterSalesRequest",
      result.id,
      { restockedQuantity: result.restockedQuantity },
    );
    return { request: result };
  });
}
