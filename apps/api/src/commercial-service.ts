import { badRequest, conflict } from "./errors.js";
import { isReservedLabel } from "./domain-service.js";

/**
 * 商业模式纯逻辑：套餐功能矩阵、价格、升级差价、周期/宽限/降级、
 * 层级防环与后代判断、脱敏统计、敏感字段过滤、幂等决策。
 * 不访问数据库、不做网络请求，便于单元测试；routes/commercial-center.ts
 * 只负责鉴权、事务与把本文件的判定落库。
 *
 * 价格说明：DEFAULT_STORE_PLANS 为 seed 建议价（分），priceStatus 恒为
 * PENDING_CONFIRMATION，总部在后台确认/改价前不得当作已定价对外承诺。
 */

export type BillingCycle = "MONTHLY" | "YEARLY";
export type PlanPriceStatus = "PENDING_CONFIRMATION" | "CONFIRMED";
export type StoreApplicationStatus =
  | "PENDING_PAYMENT"
  | "APPROVED"
  | "REJECTED"
  | "EXPIRED"
  | "CANCELLED";
export type StoreSubscriptionStatus = "ACTIVE" | "GRACE" | "SUSPENDED" | "CANCELLED";
export type PlatformSubscriptionOrderType = "NEW" | "RENEW" | "UPGRADE";
export type PlatformSubscriptionOrderStatus =
  | "PENDING"
  | "PAID"
  | "CANCELLED"
  | "EXPIRED"
  | "REFUNDED"
  | "PARTIALLY_REFUNDED";
export type SubscriptionReminderKind =
  | "EXPIRING_7D"
  | "EXPIRING_3D"
  | "EXPIRING_1D"
  | "GRACE_STARTED"
  | "SUSPENDED";

/** 到期后宽限天数：宽限期内店铺可继续经营，超期暂停（Tenant SUSPENDED）。 */
export const GRACE_DAYS = 7;
/** 申请开店预留有效期（小时）：过期未付款释放前缀/hostname。 */
export const APPLICATION_TTL_HOURS = 72;
export const DAY_MS = 86_400_000;

/** 功能矩阵：数值 -1 表示不限；布尔表示是否开通。 */
export interface PlanFeatures {
  maxProducts: number;
  maxMembers: number;
  maxChildStores: number;
  customDomain: boolean;
  subStores: boolean;
  subtreeStats: boolean;
  removeBranding: boolean;
  apiAccess: boolean;
  prioritySupport: boolean;
  marketing: boolean;
  merchants: boolean;
  warehouse: boolean;
  procurement: boolean;
  crm: boolean;
  contentAds: boolean;
  plugins: boolean;
  localization: boolean;
  enterpriseCenter: boolean;
  financeLedger: boolean;
  [key: string]: number | boolean;
}

export interface StorePlanLike {
  code: string;
  name: string;
  description?: string | null;
  monthlyPriceMinor: number;
  yearlyPriceMinor: number;
  currency?: string;
  priceStatus: PlanPriceStatus;
  features: PlanFeatures | Record<string, unknown>;
  sortOrder?: number;
  active?: boolean;
}

export const PLAN_RANK: Record<string, number> = { basic: 1, pro: 2, enterprise: 3 };

/** seed 建议价（分）：basic 29/290 元，pro 69/690 元，enterprise 199/1990 元。 */
export const DEFAULT_STORE_PLANS: StorePlanLike[] = [
  {
    code: "basic",
    name: "基础版",
    description: "适合刚起步的单店经营（建议价，待总部确认）",
    monthlyPriceMinor: 2900,
    yearlyPriceMinor: 29000,
    currency: "CNY",
    priceStatus: "PENDING_CONFIRMATION",
    sortOrder: 10,
    active: true,
    features: {
      maxProducts: 100,
      maxMembers: 3,
      maxChildStores: 0,
      customDomain: false,
      subStores: false,
      subtreeStats: false,
      removeBranding: false,
      apiAccess: false,
      prioritySupport: false,
      marketing: false,
      merchants: false,
      warehouse: false,
      procurement: false,
      crm: false,
      contentAds: true,
      plugins: false,
      localization: false,
      enterpriseCenter: false,
      financeLedger: false,
    },
  },
  {
    code: "pro",
    name: "专业版",
    description: "适合成长型店铺与小规模分店网络（建议价，待总部确认）",
    monthlyPriceMinor: 6900,
    yearlyPriceMinor: 69000,
    currency: "CNY",
    priceStatus: "PENDING_CONFIRMATION",
    sortOrder: 20,
    active: true,
    features: {
      maxProducts: 2000,
      maxMembers: 20,
      maxChildStores: 20,
      customDomain: true,
      subStores: true,
      subtreeStats: true,
      removeBranding: true,
      apiAccess: false,
      prioritySupport: false,
      marketing: true,
      merchants: true,
      warehouse: true,
      procurement: false,
      crm: true,
      contentAds: true,
      plugins: true,
      localization: true,
      enterpriseCenter: false,
      financeLedger: true,
    },
  },
  {
    code: "enterprise",
    name: "企业版",
    description: "适合多层级分店网络与品牌连锁（建议价，待总部确认）",
    monthlyPriceMinor: 19900,
    yearlyPriceMinor: 199000,
    currency: "CNY",
    priceStatus: "PENDING_CONFIRMATION",
    sortOrder: 30,
    active: true,
    features: {
      maxProducts: -1,
      maxMembers: -1,
      maxChildStores: -1,
      customDomain: true,
      subStores: true,
      subtreeStats: true,
      removeBranding: true,
      apiAccess: true,
      prioritySupport: true,
      marketing: true,
      merchants: true,
      warehouse: true,
      procurement: true,
      crm: true,
      contentAds: true,
      plugins: true,
      localization: true,
      enterpriseCenter: true,
      financeLedger: true,
    },
  },
];

export function planRank(code: string): number {
  return PLAN_RANK[code] ?? 0;
}

export function priceForPlan(plan: Pick<StorePlanLike, "monthlyPriceMinor" | "yearlyPriceMinor">, cycle: BillingCycle): number {
  const price = cycle === "YEARLY" ? plan.yearlyPriceMinor : plan.monthlyPriceMinor;
  if (!Number.isInteger(price) || price < 0) throw badRequest("套餐价格配置不正确");
  return price;
}

export function hasFeature(features: Record<string, unknown> | PlanFeatures, key: string): boolean {
  return features[key] === true;
}

/** 配额判定：limit 为 -1（不限）或缺失时放行；used 达到上限即拒绝新增。 */
export function withinLimit(features: Record<string, unknown> | PlanFeatures, key: string, used: number): boolean {
  const limit = features[key];
  if (typeof limit !== "number" || limit < 0) return true;
  return used < limit;
}

/* ------------------------------------------------------------------ */
/* 周期 / 宽限 / 状态                                                  */
/* ------------------------------------------------------------------ */

/** 按自然月/年推进周期（UTC，月末钳制：1/31 + 1 月 = 2/28）。 */
export function addCycle(from: Date, cycle: BillingCycle): Date {
  const d = new Date(from.getTime());
  const day = d.getUTCDate();
  if (cycle === "YEARLY") d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  if (d.getUTCDate() !== day) d.setUTCDate(0); // 溢出到下月时回退到本月最后一天
  return d;
}

export function cycleDays(cycle: BillingCycle): number {
  return cycle === "YEARLY" ? 365 : 30;
}

export function graceEndsAt(periodEnd: Date): Date {
  return new Date(periodEnd.getTime() + GRACE_DAYS * DAY_MS);
}

export interface SubscriptionLike {
  planCode: string;
  cycle: BillingCycle;
  status: StoreSubscriptionStatus;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  graceEndsAt?: Date | null;
  pendingPlanCode?: string | null;
  pendingCycle?: BillingCycle | null;
  effectiveAt?: Date | null;
}

/**
 * 由时间推导订阅应处状态（不改库）：
 * 未到期 ACTIVE；到期后 7 天宽限 GRACE；超宽限 SUSPENDED。
 * 已取消保持 CANCELLED；总部手动冻结的 SUSPENDED 在未到期时不自动恢复，
 * 只有续费确认/总部恢复才回到 ACTIVE（由调用方区分冻结原因）。
 */
export function subscriptionStateAt(sub: SubscriptionLike, now: Date): StoreSubscriptionStatus {
  if (sub.status === "CANCELLED") return "CANCELLED";
  if (now < sub.currentPeriodEnd) return sub.status === "SUSPENDED" ? "SUSPENDED" : "ACTIVE";
  const graceEnd = sub.graceEndsAt ?? graceEndsAt(sub.currentPeriodEnd);
  if (now < graceEnd) return "GRACE";
  return "SUSPENDED";
}

export function remainingDays(periodEnd: Date, now: Date): number {
  return Math.max(0, Math.ceil((periodEnd.getTime() - now.getTime()) / DAY_MS));
}

/** 续费新周期：未到期从原到期日续，已到期/宽限/暂停从付款时刻起算。 */
export function renewalPeriod(sub: SubscriptionLike | null, cycle: BillingCycle, now: Date): { start: Date; end: Date } {
  const start = sub && sub.currentPeriodEnd > now ? sub.currentPeriodEnd : now;
  return { start, end: addCycle(start, cycle) };
}

/* ------------------------------------------------------------------ */
/* 升级差价 / 降级                                                     */
/* ------------------------------------------------------------------ */

/**
 * 升级差价：只补当前周期剩余天数的日价差，周期结束日不变。
 * 日价 = 套餐周期价 / 周期天数；差价向上取整到分，下限 0。
 * 同级或降级不产生差价（降级走 pending，下周期生效）。
 */
export function upgradeProrationMinor(input: {
  currentPlan: StorePlanLike;
  currentCycle: BillingCycle;
  targetPlan: StorePlanLike;
  targetCycle: BillingCycle;
  currentPeriodEnd: Date;
  now: Date;
}): number {
  const currentDaily = priceForPlan(input.currentPlan, input.currentCycle) / cycleDays(input.currentCycle);
  const targetDaily = priceForPlan(input.targetPlan, input.targetCycle) / cycleDays(input.targetCycle);
  const diffDaily = targetDaily - currentDaily;
  if (diffDaily <= 0) return 0;
  // 减去浮点 epsilon，避免整除差价被误向上取整 1 分。
  return Math.max(0, Math.ceil(diffDaily * remainingDays(input.currentPeriodEnd, input.now) - 1e-9));
}

export function isUpgrade(fromCode: string, toCode: string): boolean {
  return planRank(toCode) > planRank(fromCode);
}
export function isDowngrade(fromCode: string, toCode: string): boolean {
  return planRank(toCode) < planRank(fromCode);
}

/** 降级排期：校验确为降级，生效日 = 当前周期结束日，不退款、不立即生效。 */
export function planDowngrade(
  sub: SubscriptionLike,
  targetPlanCode: string,
  targetCycle: BillingCycle,
): { pendingPlanCode: string; pendingCycle: BillingCycle; effectiveAt: Date } {
  if (!isDowngrade(sub.planCode, targetPlanCode) && targetCycle === sub.cycle) {
    throw badRequest("目标套餐不是降级；升级请创建升级订单，同套餐请续费");
  }
  if (planRank(targetPlanCode) === 0) throw badRequest("目标套餐不存在");
  return { pendingPlanCode: targetPlanCode, pendingCycle: targetCycle, effectiveAt: sub.currentPeriodEnd };
}

/** 待生效变更是否到期（降级在周期结束时由扫描应用）。 */
export function pendingChangeDue(sub: SubscriptionLike, now: Date): boolean {
  return Boolean(sub.pendingPlanCode && sub.effectiveAt && now >= sub.effectiveAt);
}

/* ------------------------------------------------------------------ */
/* 申请开店：前缀校验                                                  */
/* ------------------------------------------------------------------ */

const PREFIX_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

/** 店铺前缀（同时是 Tenant.slug 与系统二级域名标签）：3-32 位小写字母开头。 */
export function validateStorePrefix(input: unknown, extraReserved: string[] = []): { ok: true; prefix: string } | { ok: false; reason: string } {
  if (typeof input !== "string") return { ok: false, reason: "店铺前缀不能为空" };
  const prefix = input.trim().toLowerCase();
  if (!PREFIX_RE.test(prefix)) {
    return { ok: false, reason: "店铺前缀需为 3-32 位小写字母、数字或连字符，以字母开头、字母或数字结尾" };
  }
  if (prefix.includes("--")) return { ok: false, reason: "店铺前缀不能包含连续连字符" };
  if (isReservedLabel(prefix, extraReserved)) {
    return { ok: false, reason: `「${prefix}」是平台保留词，不能用作店铺前缀` };
  }
  return { ok: true, prefix };
}

export function assertStorePrefix(input: unknown, extraReserved: string[] = []): string {
  const checked = validateStorePrefix(input, extraReserved);
  if (!checked.ok) throw badRequest(checked.reason);
  return checked.prefix;
}

/* ------------------------------------------------------------------ */
/* 层级：路径 / 后代 / 防环                                            */
/* ------------------------------------------------------------------ */

/** hierarchyPath 形如 /rootId/childId/，根节点为 /selfId/；存量未回填为 /。 */
export function buildHierarchyPath(parentPath: string | null | undefined, tenantId: string): string {
  const base = parentPath && parentPath.startsWith("/") && parentPath.length > 1 ? parentPath : "/";
  return `${base}${tenantId}/`;
}

export function pathDepth(path: string): number {
  return path.split("/").filter(Boolean).length - 1 < 0 ? 0 : path.split("/").filter(Boolean).length - 1;
}

/** target 是否为 ancestor 的严格后代（按路径段边界，避免 id 前缀误判）。 */
export function isDescendantPath(ancestorPath: string, targetPath: string): boolean {
  if (!ancestorPath || ancestorPath === "/" || !targetPath) return false;
  return targetPath.length > ancestorPath.length && targetPath.startsWith(ancestorPath);
}

export function isDirectChildPath(ancestorPath: string, targetPath: string): boolean {
  return isDescendantPath(ancestorPath, targetPath) && pathDepth(targetPath) === pathDepth(ancestorPath) + 1;
}

export interface TenantNodeLike {
  id: string;
  parentTenantId?: string | null;
  hierarchyPath?: string | null;
}

/**
 * 把 tenantId 的上级改为 newParentId 是否成环：沿 newParent 的祖先链上溯，
 * 遇到 tenantId 自身即成环；同时用路径做快速判定。数据损坏（环已存在）时
 * 以访问集截断并视为成环拒绝。
 */
export function wouldCreateCycle(nodes: TenantNodeLike[], tenantId: string, newParentId: string | null): boolean {
  if (!newParentId) return false;
  if (newParentId === tenantId) return true;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const self = byId.get(tenantId);
  const parent = byId.get(newParentId);
  if (self?.hierarchyPath && parent?.hierarchyPath && isDescendantPath(self.hierarchyPath, parent.hierarchyPath)) {
    return true;
  }
  const seen = new Set<string>();
  let cursor: TenantNodeLike | undefined = parent;
  while (cursor) {
    if (cursor.id === tenantId) return true;
    if (seen.has(cursor.id)) return true; // 存量已成环，拒绝再挂
    seen.add(cursor.id);
    cursor = cursor.parentTenantId ? byId.get(cursor.parentTenantId) : undefined;
  }
  return false;
}

export function collectDescendants<T extends TenantNodeLike>(nodes: T[], ancestor: TenantNodeLike): T[] {
  if (!ancestor.hierarchyPath || ancestor.hierarchyPath === "/") {
    // 路径未回填时退化为 parentTenantId 广度遍历。
    const out: T[] = [];
    const queue = [ancestor.id];
    const seen = new Set(queue);
    while (queue.length) {
      const current = queue.shift()!;
      for (const node of nodes) {
        if (node.parentTenantId === current && !seen.has(node.id)) {
          seen.add(node.id);
          out.push(node);
          queue.push(node.id);
        }
      }
    }
    return out;
  }
  return nodes.filter((n) => n.id !== ancestor.id && isDescendantPath(ancestor.hierarchyPath!, n.hierarchyPath ?? ""));
}

/* ------------------------------------------------------------------ */
/* 权限判定（纯函数，供路由与测试共用）                                */
/* ------------------------------------------------------------------ */

export type TenantRoleLike = "OWNER" | "ADMIN" | "OPERATOR" | "SUPPORT" | "FINANCE" | "FINANCE_READONLY";

/** 订阅/开店相关写操作仅店主与管理员。 */
export function canManageStoreSubscription(role: TenantRoleLike | null | undefined, memberStatus = "ACTIVE"): boolean {
  return memberStatus === "ACTIVE" && (role === "OWNER" || role === "ADMIN");
}

/**
 * 上级查看下级统计：必须是祖先店的 OWNER/ADMIN，且目标为严格后代。
 * 上级对下级只有只读统计，没有任何写权限（路由层不提供下级写接口）。
 */
export function canViewSubtreeStats(input: {
  actorTenant: TenantNodeLike;
  actorRole: TenantRoleLike | null | undefined;
  actorMemberStatus?: string;
  targetTenant: TenantNodeLike;
}): boolean {
  if (!canManageStoreSubscription(input.actorRole, input.actorMemberStatus ?? "ACTIVE")) return false;
  if (input.actorTenant.id === input.targetTenant.id) return false;
  if (input.actorTenant.hierarchyPath && input.targetTenant.hierarchyPath) {
    return isDescendantPath(input.actorTenant.hierarchyPath, input.targetTenant.hierarchyPath);
  }
  return input.targetTenant.parentTenantId === input.actorTenant.id;
}

/** 跨店访问判定：成员店或平台管理员才可，普通用户不可跨店。 */
export function canAccessTenant(input: {
  memberTenantIds: string[];
  targetTenantId: string;
  isPlatformAdmin: boolean;
}): boolean {
  return input.isPlatformAdmin || input.memberTenantIds.includes(input.targetTenantId);
}

/* ------------------------------------------------------------------ */
/* 脱敏与敏感字段过滤                                                  */
/* ------------------------------------------------------------------ */

export const SENSITIVE_FIELDS: ReadonlySet<string> = new Set([
  "email", "phone", "password", "passwordHash", "token", "tokenHash",
  "secret", "apiKey", "accessToken", "refreshToken", "cardKey", "cardKeys",
  "customerEmail", "customerPhone", "shippingAddress", "address",
  "verificationToken", "verificationTokenHash", "mfaSecret", "mfaSecretEncrypted",
  "providerTradeId", "idempotencyKey", "inviteCode", "sessionToken", "adminPasswordHash", "adminPassword",
]);

/** 递归剔除敏感字段（对象/数组），返回新对象，不改原值。 */
export function stripSensitiveFields<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => stripSensitiveFields(item)) as T;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_FIELDS.has(key)) continue;
      out[key] = stripSensitiveFields(v);
    }
    return out as T;
  }
  return value;
}

export interface SubtreeStoreStat {
  tenantId: string;
  name: string;
  slug: string;
  depth: number;
  direct: boolean;
  status: string;
  planCode: string | null;
  productCount: number;
  paidOrderCount: number;
  revenueMinor: number;
  memberCount: number;
}

/**
 * 脱敏汇总：只保留店铺级聚合计数与金额，不含任何客户/订单明细/联系方式。
 * 输入即便混入敏感字段也会被剔除（见 stripSensitiveFields）。
 */
export function summarizeSubtreeStats(stats: SubtreeStoreStat[]): {
  storeCount: number;
  directCount: number;
  indirectCount: number;
  productCount: number;
  paidOrderCount: number;
  revenueMinor: number;
  memberCount: number;
  stores: SubtreeStoreStat[];
} {
  const stores = stripSensitiveFields(stats).map((s) => ({
    tenantId: s.tenantId,
    name: s.name,
    slug: s.slug,
    depth: s.depth,
    direct: s.direct,
    status: s.status,
    planCode: s.planCode,
    productCount: s.productCount,
    paidOrderCount: s.paidOrderCount,
    revenueMinor: s.revenueMinor,
    memberCount: s.memberCount,
  }));
  const sum = (pick: (s: SubtreeStoreStat) => number) => stores.reduce((acc, s) => acc + pick(s), 0);
  return {
    storeCount: stores.length,
    directCount: stores.filter((s) => s.direct).length,
    indirectCount: stores.filter((s) => !s.direct).length,
    productCount: sum((s) => s.productCount),
    paidOrderCount: sum((s) => s.paidOrderCount),
    revenueMinor: sum((s) => s.revenueMinor),
    memberCount: sum((s) => s.memberCount),
    stores,
  };
}

/* ------------------------------------------------------------------ */
/* 幂等决策                                                            */
/* ------------------------------------------------------------------ */

export interface OrderLike {
  status: PlatformSubscriptionOrderStatus;
  expiresAt?: Date | null;
  amountMinor: number;
  refundMinor?: number;
}

export type ConfirmDecision =
  | { action: "confirm" }
  | { action: "already_paid" }
  | { action: "reject"; reason: string };

/** 支付确认幂等：已 PAID 直接回放成功（不重复建店/续费）；终态拒绝。 */
export function decidePaymentConfirmation(order: OrderLike, now: Date): ConfirmDecision {
  if (order.status === "PAID" || order.status === "PARTIALLY_REFUNDED") return { action: "already_paid" };
  if (order.status === "REFUNDED") return { action: "reject", reason: "订单已全额退款，不能再次确认" };
  if (order.status === "CANCELLED") return { action: "reject", reason: "订单已取消" };
  if (order.status === "EXPIRED" || (order.expiresAt && order.expiresAt <= now)) {
    return { action: "reject", reason: "订单已过期，请重新创建" };
  }
  return { action: "confirm" };
}

/** 申请幂等：同用户同 key 同内容回放；同 key 不同内容冲突。 */
export function decideApplicationReplay(
  existing: { prefix: string; planCode: string; billingCycle: BillingCycle; storeName: string; hostname?: string } | null,
  incoming: { prefix: string; planCode: string; billingCycle: BillingCycle; storeName: string; hostname?: string },
): "create" | "replay" {
  if (!existing) return "create";
  const same =
    existing.prefix === incoming.prefix &&
    existing.planCode === incoming.planCode &&
    existing.billingCycle === incoming.billingCycle &&
    existing.storeName === incoming.storeName &&
    // 同前缀换后缀是不同域名，幂等键不得回放成旧后缀申请。
    (!incoming.hostname || !existing.hostname || existing.hostname === incoming.hostname);
  if (!same) throw conflict("Idempotency-Key 已用于不同的开店申请");
  return "replay";
}

/** 退款金额校验：累计退款不得超过实付。 */
export function assertRefundWithinPaid(order: OrderLike, refundMinor: number): void {
  if (!Number.isInteger(refundMinor) || refundMinor <= 0) throw badRequest("退款金额必须为正整数（分）");
  if ((order.refundMinor ?? 0) + refundMinor > order.amountMinor) {
    throw badRequest("累计退款不能超过订单金额");
  }
}

/* ------------------------------------------------------------------ */
/* 提醒排期                                                            */
/* ------------------------------------------------------------------ */

export function reminderSchedule(periodEnd: Date): Array<{ kind: SubscriptionReminderKind; scheduledFor: Date }> {
  return [
    { kind: "EXPIRING_7D", scheduledFor: new Date(periodEnd.getTime() - 7 * DAY_MS) },
    { kind: "EXPIRING_3D", scheduledFor: new Date(periodEnd.getTime() - 3 * DAY_MS) },
    { kind: "EXPIRING_1D", scheduledFor: new Date(periodEnd.getTime() - 1 * DAY_MS) },
    { kind: "GRACE_STARTED", scheduledFor: new Date(periodEnd.getTime()) },
    { kind: "SUSPENDED", scheduledFor: graceEndsAt(periodEnd) },
  ];
}

/** 当前时刻应已生成（且未生成过）的提醒种类，dedupeKey 由路由拼订阅+周期。 */
export function dueReminders(periodEnd: Date, now: Date): SubscriptionReminderKind[] {
  return reminderSchedule(periodEnd)
    .filter((item) => item.scheduledFor <= now)
    .map((item) => item.kind);
}

export function reminderDedupeKey(subscriptionId: string, periodEnd: Date, kind: SubscriptionReminderKind): string {
  return `${subscriptionId}:${periodEnd.toISOString()}:${kind}`;
}

/** 订单金额：NEW/RENEW 为套餐全价，UPGRADE 为剩余天数差价。 */
export function subscriptionOrderAmountMinor(input: {
  type: PlatformSubscriptionOrderType;
  targetPlan: StorePlanLike;
  cycle: BillingCycle;
  current?: { plan: StorePlanLike; cycle: BillingCycle; currentPeriodEnd: Date } | null;
  now: Date;
}): number {
  if (input.type === "UPGRADE") {
    if (!input.current) throw badRequest("升级订单缺少当前订阅");
    if (!isUpgrade(input.current.plan.code, input.targetPlan.code) && input.cycle === input.current.cycle) {
      throw badRequest("目标套餐不是升级；降级请排期到下周期生效");
    }
    return upgradeProrationMinor({
      currentPlan: input.current.plan,
      currentCycle: input.current.cycle,
      targetPlan: input.targetPlan,
      targetCycle: input.cycle,
      currentPeriodEnd: input.current.currentPeriodEnd,
      now: input.now,
    });
  }
  return priceForPlan(input.targetPlan, input.cycle);
}

/** 套餐功能补齐：存量套餐记录缺少新功能键时按套餐档位默认值补齐，
 *  后台菜单与功能判定共用同一口径，避免旧数据把菜单全关掉。 */
export function planFeaturesWithDefaults(
  code: string,
  features: Record<string, unknown> | PlanFeatures | null | undefined,
): Record<string, number | boolean> {
  const seed = DEFAULT_STORE_PLANS.find((item) => item.code === code);
  const base: Record<string, number | boolean> = {};
  for (const [key, value] of Object.entries(seed?.features ?? {})) {
    if (typeof value === "number" || typeof value === "boolean") base[key] = value;
  }
  for (const [key, value] of Object.entries(features ?? {})) {
    if (typeof value === "number" || typeof value === "boolean") base[key] = value;
  }
  return base;
}
