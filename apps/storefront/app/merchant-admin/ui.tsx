"use client";

/** 商家后台共享件：状态文案、分页、提示条。金额一律以分计。 */

/**
 * 接口数据归一化：字段缺失、类型不符或前后端版本不一致时
 * 按空值处理并正常渲染，不让单个字段异常导致整页打不开。
 */
export function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export function asNumber(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : 0;
}

export function asText(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

export const merchantStatusLabel: Record<string, string> = {
  ACTIVE: "经营中",
  FROZEN: "已冻结",
};
export const applicationStatusLabel: Record<string, string> = {
  PENDING: "待审核",
  APPROVED: "已入驻",
  REJECTED: "已拒绝",
  FROZEN: "已冻结",
};
export const productStatusLabel: Record<string, string> = {
  DRAFT: "已下架",
  ACTIVE: "已上架",
  ARCHIVED: "已归档",
};
export const orderStatusLabel: Record<string, string> = {
  PENDING_PAYMENT: "待支付",
  PAID: "待发货",
  PROCESSING: "处理中",
  FULFILLED: "已完成",
  CANCELLED: "已取消",
  EXPIRED: "已过期",
  REFUNDED: "已退款",
  PARTIALLY_REFUNDED: "部分退款",
};
export const settlementStatusLabel: Record<string, string> = {
  PENDING: "待审核",
  APPROVED: "已入账",
  REJECTED: "已拒绝",
};
export const withdrawalStatusLabel: Record<string, string> = {
  PENDING: "待审核",
  APPROVED: "已通过待打款",
  PAID: "已打款",
  REJECTED: "已拒绝",
  CANCELLED: "已取消",
};
export const payoutMethodLabel: Record<string, string> = {
  BANK: "银行卡",
  ALIPAY: "支付宝",
  WECHAT: "微信",
};

export function label(map: Record<string, string>, status: string | null | undefined): string {
  if (!status) return "未知状态";
  return map[status] ?? status;
}

export function commissionText(bps: number | null | undefined): string {
  if (bps === null || bps === undefined || !Number.isFinite(bps)) {
    return "以平台结算规则为准";
  }
  return `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
}

export function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function Notice({ error, message }: { error: string | null; message: string | null }) {
  return (
    <>
      {error ? <p className="mc-alert mc-alert-error" role="alert">{error}</p> : null}
      {message ? <p className="mc-alert mc-alert-success" role="status">{message}</p> : null}
    </>
  );
}

export function Pagination({
  page,
  total,
  pageSize,
  onPage,
}: {
  page: number;
  total: number;
  pageSize: number;
  onPage: (page: number) => void;
}) {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  if (totalPages <= 1) return null;
  return (
    <div className="mc-pagination">
      <button type="button" disabled={page <= 1} onClick={() => onPage(page - 1)}>上一页</button>
      <span>第 {page} / {totalPages} 页，共 {total} 条</span>
      <button type="button" disabled={page >= totalPages} onClick={() => onPage(page + 1)}>下一页</button>
    </div>
  );
}

export const PAGE_SIZE = 20;
