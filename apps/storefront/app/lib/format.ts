const statusLabels: Record<string, string> = {
  ACTIVE: "正常",
  AWAITING_SUBMISSION: "等待提交凭证",
  USER_SUBMITTED: "凭证已提交待核验",
  VERIFYING: "核验中",
  REVIEW_REQUIRED: "待人工复核",
  CONFIRMED: "已确认到账",
  CREATED: "退款已创建",
  SUBMITTING: "退款提交中",
  UNKNOWN: "退款结果确认中",
  APPROVED: "已批准",
  CANCELLED: "已取消",
  CLOSED: "已关闭",
  COMPLETED: "已完成",
  DELIVERED: "已交付",
  EXPIRED: "已过期",
  FAILED: "失败",
  FULFILLED: "已完成",
  HIDDEN: "已隐藏",
  OPEN: "进行中",
  PAID: "已支付",
  PARTIALLY_REFUNDED: "部分退款",
  PENDING: "待处理",
  PENDING_PAYMENT: "待支付",
  PROCESSING: "处理中",
  REFUNDED: "已退款",
  REJECTED: "已拒绝",
  RESOLVED: "已解决",
  REVOKED: "已撤销",
  SHIPPED: "已发货",
  SUCCEEDED: "已成功",
  ORDER_CREATED: "已生成订单",
  QUEUED: "总部待履约",
  CENTRAL_STOCK_SHORTAGE: "总库存不足",
  WAITING_CUSTOMER: "等待客户回复",
  WAITING_MANUAL: "等待人工处理",
  WAITING_RETURN: "等待退货",
  WAITING_SUPPORT: "等待客服回复",
  ARCHIVED: "已归档",
  DRAFT: "草稿",
  ESCALATED: "已升级处理",
  INVITED: "已邀请",
  ISSUED: "已开具",
  PENDING_VERIFICATION: "待验证",
  PRIVATE: "私有",
  PUBLIC: "公开",
  READY: "可用",
  SENT: "已发送",
  SUSPENDED: "已停用",
  UPLOADING: "上传中",
  VERIFIED: "已验证",
  VOIDED: "已作废",
  WAITING: "等待中",
  FROZEN: "已冻结",
  PENDING_REVIEW: "待审核",
  OFFLINE: "已下架",
  ON_SALE: "已上架",
  SETTLED: "已结算",
  AVAILABLE: "可提现",
  REVERSED: "已冲正",
};

export function statusLabel(status: string | null | undefined) {
  if (!status) return "未知状态";
  return statusLabels[status] ?? "其他状态";
}

export function formatDateTime(value: string | Date | null | undefined) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}
