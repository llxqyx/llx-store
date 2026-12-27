// 推广员（分销推广码）规则：推广码在结算时校验并快照到订单，
// 佣金按下单时费率、已支付订单金额派生计算，退款订单不计佣。
// 不在支付回调里另记一本账，避免与订单状态不一致。

export const REFERRAL_PAID_STATUSES = ["PAID", "PROCESSING", "FULFILLED"] as const;

export function normalizeReferralCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export function isValidReferralCode(code: string): boolean {
  return /^[A-Z0-9][A-Z0-9_-]{2,39}$/.test(code);
}

export function referralCommissionMinor(totalMinor: number, rateBps: number): number {
  if (totalMinor <= 0 || rateBps <= 0) return 0;
  return Math.floor((totalMinor * rateBps) / 10000);
}

export interface ReferralOrderLike {
  status: string;
  totalMinor: number;
  referralRateBps: number | null;
}

export function summarizeReferralOrders(orders: ReferralOrderLike[]): {
  paidOrders: number;
  paidAmountMinor: number;
  commissionMinor: number;
} {
  let paidOrders = 0;
  let paidAmountMinor = 0;
  let commissionMinor = 0;
  for (const order of orders) {
    if (!(REFERRAL_PAID_STATUSES as readonly string[]).includes(order.status)) continue;
    paidOrders += 1;
    paidAmountMinor += order.totalMinor;
    commissionMinor += referralCommissionMinor(order.totalMinor, order.referralRateBps ?? 0);
  }
  return { paidOrders, paidAmountMinor, commissionMinor };
}
