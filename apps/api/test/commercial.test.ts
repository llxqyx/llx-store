import { describe, expect, it } from "vitest";
import {
  DEFAULT_STORE_PLANS,
  GRACE_DAYS,
  addCycle,
  assertRefundWithinPaid,
  buildHierarchyPath,
  canAccessTenant,
  canManageStoreSubscription,
  canViewSubtreeStats,
  collectDescendants,
  decideApplicationReplay,
  decidePaymentConfirmation,
  dueReminders,
  graceEndsAt,
  hasFeature,
  isDescendantPath,
  isDirectChildPath,
  pendingChangeDue,
  planDowngrade,
  priceForPlan,
  reminderDedupeKey,
  remainingDays,
  renewalPeriod,
  stripSensitiveFields,
  subscriptionOrderAmountMinor,
  subscriptionStateAt,
  summarizeSubtreeStats,
  upgradeProrationMinor,
  validateStorePrefix,
  withinLimit,
  wouldCreateCycle,
  type SubscriptionLike,
} from "../src/commercial-service.js";

const now = new Date("2026-12-25T12:00:00.000Z");
const day = 86_400_000;
const basic = DEFAULT_STORE_PLANS[0];
const pro = DEFAULT_STORE_PLANS[1];
const enterprise = DEFAULT_STORE_PLANS[2];

function sub(overrides: Partial<SubscriptionLike> = {}): SubscriptionLike {
  return {
    planCode: "basic",
    cycle: "MONTHLY",
    status: "ACTIVE",
    currentPeriodStart: now,
    currentPeriodEnd: new Date(now.getTime() + 30 * day),
    ...overrides,
  };
}

describe("商业模式纯逻辑", () => {
  it("1. seed 建议价与待确认状态：basic/pro/enterprise 月年价", () => {
    expect(DEFAULT_STORE_PLANS.map((p) => [p.code, p.monthlyPriceMinor, p.yearlyPriceMinor])).toEqual([
      ["basic", 2900, 29000],
      ["pro", 6900, 69000],
      ["enterprise", 19900, 199000],
    ]);
    expect(DEFAULT_STORE_PLANS.every((p) => p.priceStatus === "PENDING_CONFIRMATION")).toBe(true);
    expect(priceForPlan(pro, "MONTHLY")).toBe(6900);
    expect(priceForPlan(pro, "YEARLY")).toBe(69000);
  });

  it("2. 功能矩阵：基础版无分店/自定义域名，企业版不限量", () => {
    expect(hasFeature(basic.features, "subStores")).toBe(false);
    expect(hasFeature(pro.features, "subStores")).toBe(true);
    expect(hasFeature(enterprise.features, "apiAccess")).toBe(true);
    expect(withinLimit(basic.features, "maxProducts", 99)).toBe(true);
    expect(withinLimit(basic.features, "maxProducts", 100)).toBe(false);
    expect(withinLimit(enterprise.features, "maxProducts", 999_999)).toBe(true);
    expect(withinLimit(basic.features, "maxChildStores", 0)).toBe(false);
  });

  it("3. 前缀校验：格式、保留词、连续连字符", () => {
    expect(validateStorePrefix("my-shop2")).toEqual({ ok: true, prefix: "my-shop2" });
    expect(validateStorePrefix("MyShop")).toEqual({ ok: true, prefix: "myshop" });
    expect(validateStorePrefix("ab").ok).toBe(false);
    expect(validateStorePrefix("1shop").ok).toBe(false);
    expect(validateStorePrefix("-shop").ok).toBe(false);
    expect(validateStorePrefix("my--shop").ok).toBe(false);
    expect(validateStorePrefix("admin").ok).toBe(false);
    expect(validateStorePrefix("pay").ok).toBe(false);
    expect(validateStorePrefix("brandx", ["brandx"]).ok).toBe(false);
  });

  it("4. 周期推进：自然月/年与月末钳制", () => {
    expect(addCycle(new Date("2026-01-31T00:00:00Z"), "MONTHLY").toISOString()).toBe("2026-02-28T00:00:00.000Z");
    expect(addCycle(now, "MONTHLY").toISOString()).toBe("2027-01-25T12:00:00.000Z");
    expect(addCycle(now, "YEARLY").toISOString()).toBe("2027-12-25T12:00:00.000Z");
  });

  it("5. 套餐状态：未到期 ACTIVE、宽限 7 天 GRACE、超期 SUSPENDED", () => {
    const end = new Date(now.getTime() + 10 * day);
    expect(subscriptionStateAt(sub({ currentPeriodEnd: end }), now)).toBe("ACTIVE");
    expect(subscriptionStateAt(sub({ currentPeriodEnd: end }), new Date(end.getTime() + 1))).toBe("GRACE");
    expect(
      subscriptionStateAt(sub({ currentPeriodEnd: end }), new Date(end.getTime() + (GRACE_DAYS - 1) * day)),
    ).toBe("GRACE");
    expect(subscriptionStateAt(sub({ currentPeriodEnd: end }), graceEndsAt(end))).toBe("SUSPENDED");
    expect(subscriptionStateAt(sub({ status: "CANCELLED", currentPeriodEnd: end }), now)).toBe("CANCELLED");
    // 总部手动冻结（未到期 SUSPENDED）不自动恢复。
    expect(subscriptionStateAt(sub({ status: "SUSPENDED", currentPeriodEnd: end }), now)).toBe("SUSPENDED");
  });

  it("6. 续费周期：未到期顺延、已过期从付款时刻起算", () => {
    const end = new Date(now.getTime() + 10 * day);
    const early = renewalPeriod(sub({ currentPeriodEnd: end }), "MONTHLY", now);
    expect(early.start).toEqual(end);
    const late = renewalPeriod(sub({ currentPeriodEnd: new Date(now.getTime() - day) }), "YEARLY", now);
    expect(late.start).toEqual(now);
    expect(late.end).toEqual(addCycle(now, "YEARLY"));
    expect(renewalPeriod(null, "MONTHLY", now).start).toEqual(now);
  });

  it("7. 升级差价按剩余天数：basic→pro 月付剩 15 天补一半差价", () => {
    const amount = upgradeProrationMinor({
      currentPlan: basic,
      currentCycle: "MONTHLY",
      targetPlan: pro,
      targetCycle: "MONTHLY",
      currentPeriodEnd: new Date(now.getTime() + 15 * day),
      now,
    });
    // (6900-2900)/30*15 = 2000
    expect(amount).toBe(2000);
    // 剩余 0 天不补差价；降级方向差价为 0。
    expect(
      upgradeProrationMinor({
        currentPlan: basic, currentCycle: "MONTHLY", targetPlan: pro, targetCycle: "MONTHLY",
        currentPeriodEnd: now, now,
      }),
    ).toBe(0);
    expect(
      upgradeProrationMinor({
        currentPlan: pro, currentCycle: "MONTHLY", targetPlan: basic, targetCycle: "MONTHLY",
        currentPeriodEnd: new Date(now.getTime() + 15 * day), now,
      }),
    ).toBe(0);
    expect(remainingDays(new Date(now.getTime() + 36 * 3_600_000), now)).toBe(2);
  });

  it("8. 订单金额：NEW/RENEW 全价、UPGRADE 差价、伪升级拒绝", () => {
    expect(subscriptionOrderAmountMinor({ type: "NEW", targetPlan: pro, cycle: "YEARLY", now })).toBe(69000);
    expect(subscriptionOrderAmountMinor({ type: "RENEW", targetPlan: basic, cycle: "MONTHLY", now })).toBe(2900);
    expect(
      subscriptionOrderAmountMinor({
        type: "UPGRADE", targetPlan: enterprise, cycle: "MONTHLY", now,
        current: { plan: pro, cycle: "MONTHLY", currentPeriodEnd: new Date(now.getTime() + 30 * day) },
      }),
    ).toBe(19900 - 6900);
    expect(() =>
      subscriptionOrderAmountMinor({
        type: "UPGRADE", targetPlan: basic, cycle: "MONTHLY", now,
        current: { plan: pro, cycle: "MONTHLY", currentPeriodEnd: new Date(now.getTime() + 30 * day) },
      }),
    ).toThrow();
  });

  it("9. 降级排期：下周期生效、伪降级拒绝、到期判定", () => {
    const current = sub({ planCode: "pro" });
    const scheduled = planDowngrade(current, "basic", "MONTHLY");
    expect(scheduled.pendingPlanCode).toBe("basic");
    expect(scheduled.effectiveAt).toEqual(current.currentPeriodEnd);
    expect(() => planDowngrade(sub({ planCode: "basic" }), "pro", "MONTHLY")).toThrow();
    expect(pendingChangeDue({ ...current, ...scheduled }, now)).toBe(false);
    expect(pendingChangeDue({ ...current, ...scheduled }, current.currentPeriodEnd)).toBe(true);
  });

  it("10. 支付确认幂等：已 PAID 回放、终态/过期拒绝、待付可确认", () => {
    expect(decidePaymentConfirmation({ status: "PAID", amountMinor: 2900 }, now)).toEqual({ action: "already_paid" });
    expect(decidePaymentConfirmation({ status: "PARTIALLY_REFUNDED", amountMinor: 2900 }, now).action).toBe("already_paid");
    expect(decidePaymentConfirmation({ status: "PENDING", amountMinor: 2900 }, now)).toEqual({ action: "confirm" });
    expect(decidePaymentConfirmation({ status: "CANCELLED", amountMinor: 2900 }, now).action).toBe("reject");
    expect(decidePaymentConfirmation({ status: "REFUNDED", amountMinor: 2900 }, now).action).toBe("reject");
    expect(
      decidePaymentConfirmation(
        { status: "PENDING", amountMinor: 2900, expiresAt: new Date(now.getTime() - 1) },
        now,
      ).action,
    ).toBe("reject");
  });

  it("11. 申请幂等：同 key 同内容回放、不同内容冲突", () => {
    const incoming = { prefix: "myshop", planCode: "pro", billingCycle: "MONTHLY" as const, storeName: "我的店" };
    expect(decideApplicationReplay(null, incoming)).toBe("create");
    expect(decideApplicationReplay({ ...incoming }, incoming)).toBe("replay");
    expect(() => decideApplicationReplay({ ...incoming, prefix: "other" }, incoming)).toThrow();
  });

  it("12. 退款校验：累计不超过实付", () => {
    expect(() => assertRefundWithinPaid({ status: "PAID", amountMinor: 2900, refundMinor: 1000 }, 1900)).not.toThrow();
    expect(() => assertRefundWithinPaid({ status: "PAID", amountMinor: 2900, refundMinor: 1000 }, 1901)).toThrow();
    expect(() => assertRefundWithinPaid({ status: "PAID", amountMinor: 2900 }, 0)).toThrow();
  });

  it("13. 层级路径与后代判断：段边界、直接/间接", () => {
    const rootPath = buildHierarchyPath("/", "root");
    const childPath = buildHierarchyPath(rootPath, "child");
    const grandPath = buildHierarchyPath(childPath, "grand");
    expect(rootPath).toBe("/root/");
    expect(grandPath).toBe("/root/child/grand/");
    expect(isDescendantPath(rootPath, grandPath)).toBe(true);
    expect(isDescendantPath(rootPath, rootPath)).toBe(false);
    expect(isDescendantPath("/root/", "/rootx/child/")).toBe(false);
    expect(isDirectChildPath(rootPath, childPath)).toBe(true);
    expect(isDirectChildPath(rootPath, grandPath)).toBe(false);
  });

  it("14. 防环：挂到自身/后代拒绝，正常挂载放行，存量环拒绝", () => {
    const nodes = [
      { id: "root", parentTenantId: null, hierarchyPath: "/root/" },
      { id: "child", parentTenantId: "root", hierarchyPath: "/root/child/" },
      { id: "grand", parentTenantId: "child", hierarchyPath: "/root/child/grand/" },
      { id: "other", parentTenantId: null, hierarchyPath: "/other/" },
    ];
    expect(wouldCreateCycle(nodes, "root", "root")).toBe(true);
    expect(wouldCreateCycle(nodes, "root", "grand")).toBe(true);
    expect(wouldCreateCycle(nodes, "child", "grand")).toBe(true);
    expect(wouldCreateCycle(nodes, "other", "child")).toBe(false);
    expect(wouldCreateCycle(nodes, "child", null)).toBe(false);
    const cyclic = [
      { id: "a", parentTenantId: "b", hierarchyPath: "/" },
      { id: "b", parentTenantId: "a", hierarchyPath: "/" },
      { id: "c", parentTenantId: null, hierarchyPath: "/c/" },
    ];
    expect(wouldCreateCycle(cyclic, "c", "a")).toBe(true);
    expect(collectDescendants(nodes, nodes[0]).map((n) => n.id).sort()).toEqual(["child", "grand"]);
  });

  it("15. 权限判断：订阅写仅 OWNER/ADMIN，跨店需成员或平台管理员", () => {
    expect(canManageStoreSubscription("OWNER")).toBe(true);
    expect(canManageStoreSubscription("ADMIN")).toBe(true);
    expect(canManageStoreSubscription("OPERATOR")).toBe(false);
    expect(canManageStoreSubscription("FINANCE")).toBe(false);
    expect(canManageStoreSubscription("OWNER", "DISABLED")).toBe(false);
    expect(canManageStoreSubscription(null)).toBe(false);
    expect(canAccessTenant({ memberTenantIds: ["t1"], targetTenantId: "t2", isPlatformAdmin: false })).toBe(false);
    expect(canAccessTenant({ memberTenantIds: ["t1"], targetTenantId: "t1", isPlatformAdmin: false })).toBe(true);
    expect(canAccessTenant({ memberTenantIds: [], targetTenantId: "t2", isPlatformAdmin: true })).toBe(true);
  });

  it("16. 上级只读统计权限：祖先管理员可看后代，平级/下级/普通成员不可", () => {
    const root = { id: "root", hierarchyPath: "/root/" };
    const child = { id: "child", parentTenantId: "root", hierarchyPath: "/root/child/" };
    const sibling = { id: "sib", parentTenantId: null, hierarchyPath: "/sib/" };
    expect(canViewSubtreeStats({ actorTenant: root, actorRole: "OWNER", targetTenant: child })).toBe(true);
    expect(canViewSubtreeStats({ actorTenant: root, actorRole: "OPERATOR", targetTenant: child })).toBe(false);
    expect(canViewSubtreeStats({ actorTenant: child, actorRole: "OWNER", targetTenant: root })).toBe(false);
    expect(canViewSubtreeStats({ actorTenant: root, actorRole: "OWNER", targetTenant: sibling })).toBe(false);
    expect(canViewSubtreeStats({ actorTenant: root, actorRole: "OWNER", targetTenant: root })).toBe(false);
  });

  it("17. 敏感字段过滤：递归剔除邮箱/令牌/邀请码等，不改原对象", () => {
    const input = {
      id: "o1",
      email: "a@example.com",
      inviteCode: "SECRET1234",
      nested: { tokenHash: "x", amountMinor: 2900, list: [{ phone: "138", ok: 1 }] },
    };
    const cleaned = stripSensitiveFields(input) as Record<string, unknown>;
    expect(cleaned).toEqual({ id: "o1", nested: { amountMinor: 2900, list: [{ ok: 1 }] } });
    expect(input.email).toBe("a@example.com");
  });

  it("18. 脱敏统计汇总：直接+间接聚合且不含敏感字段", () => {
    const leaky = {
      tenantId: "c1", name: "子店", slug: "c1", depth: 1, direct: true, status: "ACTIVE",
      planCode: "pro", productCount: 10, paidOrderCount: 5, revenueMinor: 10000, memberCount: 2,
      // 混入的敏感字段必须被剔除
      email: "leak@example.com", inviteCode: "LEAK",
    };
    const summary = summarizeSubtreeStats([
      leaky,
      {
        tenantId: "g1", name: "孙店", slug: "g1", depth: 2, direct: false, status: "ACTIVE",
        planCode: "basic", productCount: 3, paidOrderCount: 2, revenueMinor: 3000, memberCount: 1,
      },
    ]);
    expect(summary.storeCount).toBe(2);
    expect(summary.directCount).toBe(1);
    expect(summary.indirectCount).toBe(1);
    expect(summary.revenueMinor).toBe(13000);
    expect(summary.paidOrderCount).toBe(7);
    expect(JSON.stringify(summary)).not.toContain("leak@example.com");
    expect(JSON.stringify(summary)).not.toContain("LEAK");
  });

  it("19. 提醒排期与去重键：到期前 7/3/1 天、宽限、暂停", () => {
    const end = new Date(now.getTime() + 3 * day);
    expect(dueReminders(end, now)).toEqual(["EXPIRING_7D", "EXPIRING_3D"]);
    expect(dueReminders(end, new Date(end.getTime() + GRACE_DAYS * day))).toEqual([
      "EXPIRING_7D", "EXPIRING_3D", "EXPIRING_1D", "GRACE_STARTED", "SUSPENDED",
    ]);
    expect(reminderDedupeKey("sub1", end, "EXPIRING_3D")).toBe(`sub1:${end.toISOString()}:EXPIRING_3D`);
  });
});
