import { badRequest, conflict } from "./errors.js";

/**
 * 商家中心领域逻辑（商家≠分站）：
 * - 商家是平台店铺内入驻经营者，隶属单个租户，没有独立租户/域名/套餐/后台；
 * - 入驻申请审核通过时在同事务创建 Merchant，冻结/恢复同步 Merchant 与其商品；
 * - 结算按订单生成并快照佣金率，审核通过后计入可提现余额；
 * - 提现只做申请与审核记录，真实打款在线下完成，不冒充自动出款。
 */

export const MERCHANT_SCOPE = "MERCHANT_IN_PLATFORM" as const;
export const DEFAULT_COMMISSION_RATE_BPS = 1000;
export const SETTLEABLE_ORDER_STATUSES = ["PAID", "PROCESSING", "FULFILLED"] as const;

type Tx = any;

export function calculateCommission(grossMinor: number, commissionRateBps: number): {
  grossMinor: number;
  commissionRateBps: number;
  commissionMinor: number;
  netMinor: number;
} {
  if (!Number.isInteger(grossMinor) || grossMinor < 0) {
    throw badRequest("结算金额必须是非负整数（分）");
  }
  if (!Number.isInteger(commissionRateBps) || commissionRateBps < 0 || commissionRateBps > 10000) {
    throw badRequest("佣金率必须在 0 到 10000 基点之间");
  }
  const commissionMinor = Math.floor((grossMinor * commissionRateBps) / 10000);
  return { grossMinor, commissionRateBps, commissionMinor, netMinor: grossMinor - commissionMinor };
}

/** 订单明细归属某商家的判定条件：优先下单快照，存量 NULL 行按商品现归属回退。 */
export function merchantOrderItemWhere(tenantId: string, merchantId: string): Record<string, unknown> {
  return {
    tenantId,
    OR: [
      { merchantId },
      { merchantId: null, product: { merchantId } },
    ],
  };
}

export interface MerchantBalance {
  currency: string;
  approvedNetMinor: number;
  pendingSettlementNetMinor: number;
  withdrawalHeldMinor: number;
  withdrawalPaidMinor: number;
  availableMinor: number;
}

/**
 * 可提现余额 = 已审核结算净额 - 提现占用（PENDING/APPROVED/PAID）。
 * REJECTED/CANCELLED 提现不占用。按币种分别计算，不跨币种抵扣。
 */
export async function merchantBalances(
  tx: Tx,
  tenantId: string,
  merchantId: string,
): Promise<MerchantBalance[]> {
  const [settlements, withdrawals] = await Promise.all([
    tx.merchantSettlement.findMany({
      where: { tenantId, merchantId, status: { in: ["PENDING", "APPROVED"] } },
      select: { status: true, netMinor: true, currency: true },
    }),
    tx.merchantWithdrawal.findMany({
      where: { tenantId, merchantId, status: { in: ["PENDING", "APPROVED", "PAID"] } },
      select: { status: true, amountMinor: true, currency: true },
    }),
  ]);
  const byCurrency = new Map<string, MerchantBalance>();
  const bucket = (currency: string): MerchantBalance => {
    let row = byCurrency.get(currency);
    if (!row) {
      row = {
        currency,
        approvedNetMinor: 0,
        pendingSettlementNetMinor: 0,
        withdrawalHeldMinor: 0,
        withdrawalPaidMinor: 0,
        availableMinor: 0,
      };
      byCurrency.set(currency, row);
    }
    return row;
  };
  for (const item of settlements) {
    const row = bucket(item.currency);
    if (item.status === "APPROVED") row.approvedNetMinor += item.netMinor;
    else row.pendingSettlementNetMinor += item.netMinor;
  }
  for (const item of withdrawals) {
    const row = bucket(item.currency);
    if (item.status === "PAID") row.withdrawalPaidMinor += item.amountMinor;
    else row.withdrawalHeldMinor += item.amountMinor;
  }
  for (const row of byCurrency.values()) {
    row.availableMinor = row.approvedNetMinor - row.withdrawalHeldMinor - row.withdrawalPaidMinor;
  }
  return [...byCurrency.values()].sort((a, b) => a.currency.localeCompare(b.currency));
}

export function serializeMerchant(merchant: any): any {
  return { ...merchant, scope: MERCHANT_SCOPE };
}

export function serializeWithdrawal(withdrawal: any): any {
  const { encryptedPayoutAccount: _encrypted, ...rest } = withdrawal;
  const masked = `****${withdrawal.payoutAccountLast4}`;
  return {
    ...rest,
    payoutAccountMasked: masked,
    // 客户中心商家工作台字段别名（同一数据的两种命名，值保持一致）。
    method: withdrawal.payoutMethod,
    accountName: withdrawal.payoutAccountName,
    accountNoMasked: masked,
  };
}

/** 冻结商家：状态置 FROZEN 且在售商品下架为 DRAFT（恢复不自动上架）。 */
export async function freezeMerchant(
  tx: Tx,
  tenantId: string,
  merchant: any,
  reason?: string,
): Promise<any> {
  const updated = await tx.merchant.update({
    where: { id: merchant.id },
    data: { status: "FROZEN", frozenReason: reason ?? merchant.frozenReason ?? null, frozenAt: new Date() },
  });
  await tx.product.updateMany({
    where: { tenantId, merchantId: merchant.id, status: "ACTIVE" },
    data: { status: "DRAFT" },
  });
  if (merchant.applicationId) {
    await tx.merchantApplication.updateMany({
      where: { id: merchant.applicationId, tenantId },
      data: { status: "FROZEN" },
    });
  }
  return updated;
}

export async function unfreezeMerchant(tx: Tx, tenantId: string, merchant: any): Promise<any> {
  const updated = await tx.merchant.update({
    where: { id: merchant.id },
    data: { status: "ACTIVE", frozenReason: null, frozenAt: null },
  });
  if (merchant.applicationId) {
    await tx.merchantApplication.updateMany({
      where: { id: merchant.applicationId, tenantId },
      data: { status: "APPROVED" },
    });
  }
  return updated;
}

/**
 * 审核商家入驻申请（管理员，须在租户事务内调用）：
 * - APPROVED：同事务创建 Merchant（已存在则恢复/更新佣金率），不创建
 *   租户、域名、套餐订阅或店铺后台账号；
 * - FROZEN：同步冻结 Merchant 及其在售商品；
 * - REJECTED / PENDING：已建商家的申请不可直接拒绝/退回，须先冻结商家。
 */
export async function reviewMerchantApplication(
  tx: Tx,
  input: {
    tenantId: string;
    application: any;
    status: "PENDING" | "APPROVED" | "REJECTED" | "FROZEN";
    reviewNote?: string;
    commissionRateBps?: number;
    reviewerUserId: string;
  },
): Promise<{ application: any; merchant: any | null }> {
  const { tenantId, application, status, reviewNote, commissionRateBps, reviewerUserId } = input;
  if (commissionRateBps !== undefined) calculateCommission(0, commissionRateBps);
  let merchant = application.userId
    ? await tx.merchant.findFirst({ where: { tenantId, userId: application.userId } })
    : null;

  if (status === "APPROVED") {
    if (!application.userId) {
      throw badRequest("该申请未绑定注册账号，无法开通商家工作台；请申请人登录后重新提交");
    }
    if (!merchant) {
      merchant = await tx.merchant.create({
        data: {
          tenantId,
          applicationId: application.id,
          userId: application.userId,
          name: application.name,
          contactName: application.contactName,
          contactEmail: application.contactEmail,
          contactPhone: application.contactPhone ?? null,
          businessScope: application.businessScope ?? null,
          status: "ACTIVE",
          commissionRateBps: commissionRateBps ?? DEFAULT_COMMISSION_RATE_BPS,
          approvedByUserId: reviewerUserId,
          approvedAt: new Date(),
        },
      });
    } else {
      merchant = await tx.merchant.update({
        where: { id: merchant.id },
        data: {
          applicationId: merchant.applicationId ?? application.id,
          status: "ACTIVE",
          frozenReason: null,
          frozenAt: null,
          commissionRateBps: commissionRateBps ?? merchant.commissionRateBps,
          approvedByUserId: merchant.approvedByUserId ?? reviewerUserId,
          approvedAt: merchant.approvedAt ?? new Date(),
        },
      });
    }
  } else if (status === "FROZEN") {
    if (merchant && merchant.status !== "FROZEN") {
      merchant = await freezeMerchant(tx, tenantId, merchant, reviewNote);
    }
  } else if (merchant) {
    throw conflict(
      status === "REJECTED"
        ? "该申请已开通商家，不能直接拒绝；请先冻结商家"
        : "该申请已开通商家，不能退回待审核；请通过冻结/恢复管理商家状态",
    );
  }

  const updatedApplication = await tx.merchantApplication.update({
    where: { id: application.id },
    data: {
      status,
      reviewNote: reviewNote ?? application.reviewNote ?? null,
      reviewedByUserId: reviewerUserId,
      reviewedAt: new Date(),
    },
  });
  return { application: updatedApplication, merchant };
}

/**
 * 为商家生成结算单：扫描已付款订单中归属该商家的明细，按订单聚合。
 * 已生成过的订单跳过（唯一约束兜底）；指定 orderId 时只处理该订单，
 * 无可结算明细或订单未付款时明确报错，不生成零额结算。
 */
export async function generateMerchantSettlements(
  tx: Tx,
  input: { tenantId: string; merchant: any; orderId?: string },
): Promise<{ created: any[]; skippedOrderIds: string[] }> {
  const { tenantId, merchant, orderId } = input;
  const items = await tx.orderItem.findMany({
    where: merchantOrderItemWhere(tenantId, merchant.id),
    orderBy: { createdAt: "asc" },
    take: 5000,
  });
  const orderIds = [...new Set(items.map((item: any) => item.orderId as string))];
  const orders = orderIds.length
    ? await tx.order.findMany({ where: { tenantId, id: { in: orderIds } } })
    : [];
  const orderById = new Map<string, any>(orders.map((order: any) => [order.id, order]));

  if (orderId) {
    const order = orderById.get(orderId);
    if (!order) throw badRequest("该订单不存在或不含此商家的商品");
    if (!SETTLEABLE_ORDER_STATUSES.includes(order.status)) {
      throw badRequest(`订单状态为 ${order.status}，未付款/已退款订单不可结算`);
    }
  }

  const existing = await tx.merchantSettlement.findMany({
    where: { tenantId, merchantId: merchant.id },
    select: { orderId: true },
  });
  const settledOrderIds = new Set(existing.map((row: any) => row.orderId as string));

  const byOrder = new Map<string, any[]>();
  for (const item of items) {
    if (orderId && item.orderId !== orderId) continue;
    const order = orderById.get(item.orderId);
    if (!order || !SETTLEABLE_ORDER_STATUSES.includes(order.status)) continue;
    byOrder.set(item.orderId, [...(byOrder.get(item.orderId) ?? []), item]);
  }

  const created: any[] = [];
  const skippedOrderIds: string[] = [];
  for (const [currentOrderId, orderItems] of byOrder) {
    if (settledOrderIds.has(currentOrderId)) {
      skippedOrderIds.push(currentOrderId);
      continue;
    }
    const order = orderById.get(currentOrderId);
    const grossMinor = orderItems.reduce((sum: number, item: any) => sum + item.lineTotalMinor, 0);
    const calc = calculateCommission(grossMinor, merchant.commissionRateBps);
    created.push(
      await tx.merchantSettlement.create({
        data: {
          tenantId,
          merchantId: merchant.id,
          orderId: currentOrderId,
          orderNo: order.orderNo,
          grossMinor: calc.grossMinor,
          commissionRateBps: calc.commissionRateBps,
          commissionMinor: calc.commissionMinor,
          netMinor: calc.netMinor,
          currency: order.currency,
          itemCount: orderItems.reduce((sum: number, item: any) => sum + item.quantity, 0),
          status: "PENDING",
        },
      }),
    );
  }
  if (orderId && created.length === 0 && skippedOrderIds.length === 0) {
    throw badRequest("该订单没有可结算的商家明细");
  }
  return { created, skippedOrderIds };
}
