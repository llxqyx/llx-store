import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { assertCsrf, requireTenantPermission, requireUser, writeTenantAudit } from "../auth.js";
import type { ApiConfig } from "../config.js";
import { withTenantTransaction } from "../db.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { calculateMerchantSplit, planRefundReversal, planSplitPosting, reconcileBalance, summarizeFinance, validatePurchaseReturn, validateReceiving } from "../consistency-service.js";
import { resolveTenant } from "../tenant.js";

const text = (max = 200) => z.string().trim().min(1).max(max);
const optionalText = (max = 500) => z.string().trim().max(max).optional().transform((v) => v || undefined);

export function registerOperationsCenterRoutes(app: FastifyInstance, prisma: PrismaClient, config: ApiConfig): void {
  async function admin(req: FastifyRequest) {
    const auth = await requireUser(req, prisma);
    const tenant = await resolveTenant(req, prisma, config);
    await requireTenantPermission(prisma, tenant, auth, "settings.manage");
    return { auth, tenant };
  }

  app.get("/v1/admin/operations-center", async (req) => {
    const { tenant } = await admin(req);
    const [purchaseOrders, supplierPayments, supplierReviews, afterSalesCases, fundAccounts, fundSplits, customerFollowUps, orders, products, refunds] = await withTenantTransaction(prisma, tenant.id, async (tx) => [
      await tx.purchaseOrder.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
      await tx.supplierPayment.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
      await tx.supplierReview.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
      await tx.afterSalesCase.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
      await tx.fundAccount.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
      await tx.fundSplit.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
      await tx.customerFollowUp.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 100 }),
      await tx.order.findMany({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" }, take: 500, select: { orderNo: true, email: true, status: true, totalMinor: true, createdAt: true } }),
      await tx.product.findMany({ where: { tenantId: tenant.id }, take: 500, select: { name: true, stock: true, status: true } }),
      await tx.refund.findMany({ where: { tenantId: tenant.id, status: { in: ["SUCCEEDED"] } }, take: 500, select: { amountMinor: true } }),
    ]);
    const paidOrders = orders.filter((x) => ["PAID", "PROCESSING", "FULFILLED"].includes(x.status));
    const refundOrders = orders.filter((x) => x.status === "REFUNDED");
    const customers = new Map<string, { email: string; orders: number; amountMinor: number }>();
    for (const order of paidOrders) {
      const item = customers.get(order.email) ?? { email: order.email, orders: 0, amountMinor: 0 };
      item.orders += 1; item.amountMinor += order.totalMinor; customers.set(order.email, item);
    }
    const summary = {
      orderCount: orders.length,
      paidOrderCount: paidOrders.length,
      salesMinor: paidOrders.reduce((s, x) => s + x.totalMinor, 0),
      refundMinor: refunds.reduce((s, x) => s + x.amountMinor, 0),
      refundRate: paidOrders.length ? refundOrders.length / paidOrders.length : 0,
      customerCount: customers.size,
      repeatCustomerCount: [...customers.values()].filter((x) => x.orders > 1).length,
      lowStockCount: products.filter((x) => x.status === "ACTIVE" && x.stock <= 5 && x.stock < 999999999).length,
      purchaseCostMinor: purchaseOrders.reduce((s, x) => s + x.totalMinor, 0),
      supplierPaidMinor: supplierPayments.reduce((s, x) => s + x.amountMinor, 0),
      afterSalesPending: afterSalesCases.filter((x) => x.status === "PENDING").length,
    };
    return { purchaseOrders, supplierPayments, supplierReviews, afterSalesCases, fundAccounts, fundSplits, customerFollowUps, summary, topCustomers: [...customers.values()].sort((a, b) => b.amountMinor - a.amountMinor).slice(0, 20) };
  });

  const create = (path: string, schema: z.ZodTypeAny, handler: (tx: any, tenantId: string, body: any) => Promise<any>) => {
    app.post(path, async (req, reply) => {
      const { auth, tenant } = await admin(req);
      assertCsrf(req, auth);
      const item = await withTenantTransaction(prisma, tenant.id, (tx) => handler(tx, tenant.id, schema.parse(req.body)));
      await writeTenantAudit(prisma, tenant.id, auth.user.id, "operations_center.created", path, item.id ?? tenant.id);
      return reply.code(201).send(item);
    });
  };

  create("/v1/admin/operations-center/purchase-orders", z.object({ supplierName: text(160), productName: text(200), quantity: z.number().int().positive(), unitCostMinor: z.number().int().nonnegative(), productId: optionalText(128), variantId: optionalText(128), warehouseId: optionalText(128), currency: z.string().trim().length(3).default("CNY"), idempotencyKey: optionalText(160), note: optionalText() }),
    async (tx, tenantId, body) => {
      if (body.idempotencyKey) { const existing = await tx.purchaseOrder.findFirst({ where: { tenantId, idempotencyKey: body.idempotencyKey } }); if (existing) return existing; }
      // 跨店引用防护：商品/规格/仓库如填写，必须属于当前店铺。
      if (body.productId && !await tx.product.findFirst({ where: { id: body.productId, tenantId } })) throw notFound("商品不存在或不属于当前店铺");
      if (body.variantId && !await tx.productVariant.findFirst({ where: { id: body.variantId, tenantId, ...(body.productId ? { productId: body.productId } : {}) } })) throw notFound("规格不存在或不属于当前店铺");
      if (body.warehouseId && !await tx.warehouse.findFirst({ where: { id: body.warehouseId, tenantId } })) throw notFound("仓库不存在或不属于当前店铺");
      return tx.purchaseOrder.create({ data: { tenantId, ...body, totalMinor: body.quantity * body.unitCostMinor } });
    });
  create("/v1/admin/operations-center/supplier-payments", z.object({ supplierName: text(160), purchaseOrderId: text(128), amountMinor: z.number().int().positive(), reference: optionalText(160), note: optionalText() }),
    async (tx, tenantId, body) => {
      const order = await tx.purchaseOrder.findFirst({ where: { id: body.purchaseOrderId, tenantId } });
      if (!order) throw badRequest("采购单不存在或不属于当前店铺");
      const paid = await tx.supplierPayment.aggregate({ where: { tenantId, purchaseOrderId: order.id }, _sum: { amountMinor: true } });
      if ((paid._sum.amountMinor ?? 0) + body.amountMinor > order.totalMinor) throw conflict("累计供应商付款不能超过采购应付总额");
      return tx.supplierPayment.create({ data: { tenantId, ...body, supplierName: order.supplierName } });
    });
  create("/v1/admin/operations-center/supplier-reviews", z.object({ supplierName: text(160), score: z.number().int().min(1).max(5), content: optionalText() }),
    (tx, tenantId, body) => tx.supplierReview.create({ data: { tenantId, ...body } }));
  create("/v1/admin/operations-center/after-sales", z.object({ orderNo: text(80), customerEmail: z.string().email(), type: z.enum(["REFUND", "RETURN", "EXCHANGE", "REPAIR", "COMPLAINT"]), reason: text(500), amountMinor: z.number().int().nonnegative().default(0), evidenceUrl: z.string().url().optional(), trackingNumber: optionalText(120) }),
    (tx, tenantId, body) => tx.afterSalesCase.create({ data: { tenantId, ...body, deadlineAt: new Date(Date.now() + 72 * 3600000) } }));
  create("/v1/admin/operations-center/fund-accounts", z.object({ ownerType: z.enum(["PLATFORM", "BRANCH", "MERCHANT", "SUPPLIER"]), ownerName: text(160), active: z.boolean().default(true) }).strict(),
    (tx, tenantId, body) => tx.fundAccount.upsert({ where: { tenantId_ownerType_ownerName: { tenantId, ownerType: body.ownerType, ownerName: body.ownerName } }, create: { tenantId, ...body }, update: { active: body.active } }));
  create("/v1/admin/operations-center/customer-follow-ups", z.object({ customerEmail: z.string().email(), tag: optionalText(80), level: optionalText(80), source: optionalText(120), note: text(1000) }),
    (tx, tenantId, body) => tx.customerFollowUp.create({ data: { tenantId, ...body } }));
  create("/v1/admin/operations-center/fund-splits", z.object({ orderNo: text(80), orderId: optionalText(128), merchantName: text(160), totalMinor: z.number().int().positive(), platformRateBps: z.number().int().min(0).max(10000).default(1000), branchRateBps: z.number().int().min(0).max(10000).default(2000), costMinor: z.number().int().nonnegative().optional(), estimatedCostMinor: z.number().int().nonnegative().optional() }),
    async (tx, tenantId, body) => {
      // 如指定 orderId，必须是当前店铺订单且订单号一致，禁止引用他店订单分账。
      if (body.orderId) {
        const order = await tx.order.findFirst({ where: { id: body.orderId, tenantId, orderNo: body.orderNo } });
        if (!order) throw notFound("订单不存在或不属于当前店铺");
      }
      let split; try { split = calculateMerchantSplit(body); } catch (e) { throw badRequest(e instanceof Error ? e.message : "分账计算失败"); }
      const existing = await tx.fundSplit.findFirst({ where: { tenantId, orderNo: body.orderNo, merchantName: body.merchantName } });
      if (existing && !["PENDING", "ESTIMATED", "CALCULATED"].includes(existing.status)) throw conflict("分账已进入结算流程，禁止覆盖重算");
      const data = { tenantId, orderNo: body.orderNo, orderId: body.orderId, merchantName: body.merchantName, totalMinor: split.totalMinor, platformMinor: split.platformMinor, branchMinor: split.branchMinor, merchantMinor: split.merchantMinor, costMinor: split.costMinor, costEstimated: split.costEstimated, status: split.status };
      return existing ? tx.fundSplit.update({ where: { id: existing.id }, data }) : tx.fundSplit.create({ data });
    });

  app.post("/v1/admin/operations-center/fund-splits/:id/post", async (req) => {
    const { auth, tenant } = await admin(req); assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const split = await tx.fundSplit.findFirst({ where: { id: params.id, tenantId: tenant.id } });
      if (!split) throw notFound("分账记录不存在");
      const existing = await tx.financeLedgerEntry.findMany({ where: { tenantId: tenant.id, referenceType: "FUND_SPLIT", referenceId: split.id }, orderBy: { createdAt: "asc" } });
      if (split.status === "POSTED" && existing.length) return { split, entries: existing, idempotent: true };
      const order = split.orderId ? await tx.order.findFirst({ where: { id: split.orderId, tenantId: tenant.id } }) : await tx.order.findFirst({ where: { orderNo: split.orderNo, tenantId: tenant.id } });
      let plan; try { plan = planSplitPosting(split, order?.status); } catch (e) { throw conflict(e instanceof Error ? e.message : "分账不能过账"); }
      const entries = [];
      for (const part of plan) {
        const prior = existing.find((x) => x.businessKey === part.businessKey);
        if (prior) { entries.push(prior); continue; }
        const account = await tx.fundAccount.upsert({ where: { tenantId_ownerType_ownerName: { tenantId: tenant.id, ownerType: part.ownerType, ownerName: part.ownerName } }, create: { tenantId: tenant.id, ownerType: part.ownerType, ownerName: part.ownerName, balanceMinor: part.amountMinor }, update: { balanceMinor: { increment: part.amountMinor } } });
        entries.push(await tx.financeLedgerEntry.create({ data: { tenantId: tenant.id, accountId: account.id, businessKey: part.businessKey, type: "INCOME", category: "ORDER_SPLIT", amountMinor: part.amountMinor, direction: "INCOME", reference: split.orderNo, referenceType: "FUND_SPLIT", referenceId: split.id, note: `订单分账过账 ${part.component}`, status: "POSTED", postedAt: new Date(), balanceAfterMinor: account.balanceMinor, createdBy: auth.user.id } }));
      }
      const posted = await tx.fundSplit.update({ where: { id: split.id }, data: { status: "POSTED" } });
      return { split: posted, entries, idempotent: existing.length > 0 };
    });
  });


  app.post("/v1/admin/operations-center/fund-splits/:id/refund-reversal", async (req) => {
    const { auth, tenant } = await admin(req); assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z.object({ refundId: text(128), refundMinor: z.number().int().positive() }).parse(req.body);
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const split = await tx.fundSplit.findFirst({ where: { id: params.id, tenantId: tenant.id } });
      if (!split) throw notFound("分账记录不存在");
      const existing = await tx.financeLedgerEntry.findMany({ where: { tenantId: tenant.id, businessKey: { startsWith: `refund:${body.refundId}:${split.id}:` } }, orderBy: { createdAt: "asc" } });
      if (existing.length) return { split, entries: existing, refundMinor: existing.reduce((sum,x)=>sum+Math.abs(x.amountMinor),0), idempotent: true };
      const refund = await tx.refund.findFirst({ where: { id: body.refundId, tenantId: tenant.id } });
      if (!refund) throw badRequest("真实退款记录不存在");
      if (!["SUCCEEDED"].includes(refund.status)) throw conflict("退款未确认成功，禁止冲正");
      if (body.refundMinor > refund.amountMinor) throw conflict("冲正金额不能超过真实退款金额");
      const priorReversals = await tx.financeLedgerEntry.findMany({ where: { tenantId: tenant.id, referenceType: "FUND_SPLIT_REFUND", referenceId: split.id } });
      const already = priorReversals.reduce((sum,x)=>sum+Math.abs(x.amountMinor),0);
      let plan; try { plan = planRefundReversal(split, body.refundId, body.refundMinor, already); } catch(e){ throw conflict(e instanceof Error?e.message:"退款冲正校验失败"); }
      const originals = await tx.financeLedgerEntry.findMany({ where: { tenantId: tenant.id, referenceType: "FUND_SPLIT", referenceId: split.id } });
      const entries=[];
      for(const part of plan.parts){
        if(part.reversalMinor<=0) continue;
        const original = originals.find(x=>x.businessKey===`split:${split.id}:${part.component}`);
        if(!original?.accountId) throw conflict(`缺少${part.component}原分账流水，禁止冲正`);
        const current = await tx.fundAccount.findFirst({ where:{id:original.accountId, tenantId:tenant.id} });
        if (!current || current.balanceMinor - current.frozenMinor < part.reversalMinor) throw conflict("账户可用余额不足，禁止冲正为负数");
        const account = await tx.fundAccount.update({ where:{id:original.accountId}, data:{balanceMinor:{decrement:part.reversalMinor}} });
        entries.push(await tx.financeLedgerEntry.create({ data:{ tenantId:tenant.id, accountId:account.id, businessKey:part.businessKey, type:"EXPENSE", category:"REFUND_REVERSAL", amountMinor:part.reversalMinor, direction:"EXPENSE", reference:split.orderNo, referenceType:"FUND_SPLIT_REFUND", referenceId:split.id, originalEntryId:original.id, note:`退款冲正 ${body.refundId} ${part.component} 尾差${part.roundingAdjustmentMinor}`, status:"POSTED", postedAt:new Date(), balanceAfterMinor:account.balanceMinor, createdBy:auth.user.id } }));
      }
      return { split, entries, plan, idempotent:false };
    });
  });

  app.get("/v1/admin/operations-center/finance-reconciliation", async (req) => {
    const { tenant } = await admin(req);
    const [accounts, entries] = await withTenantTransaction(prisma, tenant.id, async (tx) => [
      await tx.fundAccount.findMany({ where:{tenantId:tenant.id}, orderBy:{createdAt:"asc"} }),
      await tx.financeLedgerEntry.findMany({ where:{tenantId:tenant.id}, orderBy:{createdAt:"asc"} }),
    ]);
    const accountReports = accounts.map(account=>({ account, ...reconcileBalance(account.balanceMinor, account.frozenMinor, entries.filter(x=>x.accountId===account.id)) }));
    return { accounts:accountReports, summary:summarizeFinance(entries), balanced:accountReports.every(x=>x.balanced), differenceMinor:accountReports.reduce((s,x)=>s+x.differenceMinor,0) };
  });

  app.patch("/v1/admin/operations-center/purchase-orders/:id", async (req) => {
    const { auth, tenant } = await admin(req); assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z.object({ status: z.enum(["PENDING", "APPROVED", "REJECTED", "RECEIVED", "RETURNED", "CANCELLED", "PARTIALLY_RECEIVED"]).optional(), receiveQuantity: z.number().int().positive().optional(), returnQuantity: z.number().int().positive().optional(), productId: optionalText(128), variantId: optionalText(128), warehouseId: optionalText(128), idempotencyKey: optionalText(160) }).parse(req.body);
    if ((body.receiveQuantity !== undefined || body.returnQuantity !== undefined || body.status === "RECEIVED" || body.status === "RETURNED") && !body.idempotencyKey) throw badRequest("入库和退货必须提供 idempotencyKey");
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.purchaseOrder.findFirst({ where: { id: params.id, tenantId: tenant.id } });
      if (!existing) throw notFound("采购单不存在");
      const mapped = { ...existing, productId: body.productId ?? existing.productId, variantId: body.variantId ?? existing.variantId, warehouseId: body.warehouseId ?? existing.warehouseId };
      const reference = body.idempotencyKey ? `purchase:${existing.id}:${body.idempotencyKey}` : undefined;
      if (reference && await tx.inventoryMovement.findFirst({ where: { tenantId: tenant.id, reference } })) return existing;
      const wantsReceive = body.receiveQuantity !== undefined || body.status === "RECEIVED";
      const wantsReturn = body.returnQuantity !== undefined || body.status === "RETURNED";
      if (!wantsReceive && !wantsReturn) return tx.purchaseOrder.update({ where: { id: existing.id }, data: { status: body.status ?? existing.status, productId: mapped.productId, variantId: mapped.variantId, warehouseId: mapped.warehouseId } });
      if (!mapped.productId || !mapped.warehouseId) throw badRequest("历史采购单未人工映射商品和仓库，禁止入库或退货");
      const [product, warehouse] = await Promise.all([
        tx.product.findFirst({ where: { id: mapped.productId, tenantId: tenant.id } }),
        tx.warehouse.findFirst({ where: { id: mapped.warehouseId, tenantId: tenant.id, active: true } }),
      ]);
      if (!product || !warehouse) throw badRequest("商品或仓库不存在，或不属于当前店铺");
      if (mapped.variantId && !await tx.productVariant.findFirst({ where: { id: mapped.variantId, tenantId: tenant.id, productId: mapped.productId } })) throw badRequest("规格不存在，或不属于当前商品");
      if (wantsReceive) {
        if (!["APPROVED", "PARTIALLY_RECEIVED"].includes(existing.status)) throw conflict("采购单未批准，不能入库");
        const qty = body.receiveQuantity ?? (existing.quantity - existing.receivedQuantity);
        let check; try { check = validateReceiving({ quantity: existing.quantity, receivedQuantity: existing.receivedQuantity, receiveQuantity: qty, productId: mapped.productId, warehouseId: mapped.warehouseId }); } catch (e) { throw badRequest(e instanceof Error ? e.message : "入库校验失败"); }
        await tx.warehouseStock.upsert({ where: { tenantId_warehouseId_productId_variantId: { tenantId: tenant.id, warehouseId: mapped.warehouseId, productId: mapped.productId, variantId: mapped.variantId ?? "" } }, create: { tenantId: tenant.id, warehouseId: mapped.warehouseId, productId: mapped.productId, variantId: mapped.variantId ?? "", quantity: qty }, update: { quantity: { increment: qty } } });
        await tx.inventoryMovement.create({ data: { tenantId: tenant.id, warehouseId: mapped.warehouseId, productId: mapped.productId, type: "PURCHASE_RECEIVE", quantity: qty, reference: reference ?? `purchase:${existing.id}:receive:${existing.receivedQuantity + qty}`, note: `采购入库 ${existing.id}`, createdBy: auth.user.id } });
        if (product.stock < 999999999) await tx.product.update({ where: { id: product.id }, data: { stock: { increment: qty } } });
        return tx.purchaseOrder.update({ where: { id: existing.id }, data: { productId: mapped.productId, variantId: mapped.variantId, warehouseId: mapped.warehouseId, receivedQuantity: existing.receivedQuantity + qty, status: check.fullyReceived ? "RECEIVED" : "PARTIALLY_RECEIVED" } });
      }
      const qty = body.returnQuantity ?? (existing.receivedQuantity - existing.returnedQuantity);
      try { validatePurchaseReturn({ receivedQuantity: existing.receivedQuantity, returnedQuantity: existing.returnedQuantity, returnQuantity: qty }); } catch (e) { throw badRequest(e instanceof Error ? e.message : "退货校验失败"); }
      const stock = await tx.warehouseStock.findFirst({ where: { tenantId: tenant.id, warehouseId: mapped.warehouseId, productId: mapped.productId, variantId: mapped.variantId ?? "" } });
      if (!stock || stock.quantity < qty) throw conflict("仓库实物库存不足，不能采购退货");
      await tx.warehouseStock.update({ where: { id: stock.id }, data: { quantity: { decrement: qty } } });
      await tx.inventoryMovement.create({ data: { tenantId: tenant.id, warehouseId: mapped.warehouseId, productId: mapped.productId, type: "PURCHASE_RETURN", quantity: -qty, reference: reference ?? `purchase:${existing.id}:return:${existing.returnedQuantity + qty}`, note: `采购退货 ${existing.id}`, createdBy: auth.user.id } });
      if (product.stock < 999999999) await tx.product.update({ where: { id: product.id }, data: { stock: Math.max(0, product.stock - qty) } });
      const returnedQuantity = existing.returnedQuantity + qty;
      return tx.purchaseOrder.update({ where: { id: existing.id }, data: { productId: mapped.productId, variantId: mapped.variantId, warehouseId: mapped.warehouseId, returnedQuantity, status: returnedQuantity >= existing.receivedQuantity ? "RETURNED" : existing.status } });
    });
  });

  app.patch("/v1/admin/operations-center/after-sales/:id", async (req) => {
    const { auth, tenant } = await admin(req); assertCsrf(req, auth);
    const params = z.object({ id: text(128) }).parse(req.params);
    const body = z.object({ status: z.enum(["PENDING", "PROCESSING", "APPROVED", "REJECTED", "ARBITRATION", "COMPLETED"]), handlerNote: optionalText(1000), trackingNumber: optionalText(120) }).parse(req.body);
    return withTenantTransaction(prisma, tenant.id, async (tx) => {
      const existing = await tx.afterSalesCase.findFirst({ where: { id: params.id, tenantId: tenant.id } });
      if (!existing) throw notFound("售后记录不存在");
      return tx.afterSalesCase.update({ where: { id: existing.id }, data: body });
    });
  });
}
