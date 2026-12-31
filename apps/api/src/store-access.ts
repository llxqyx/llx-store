/**
 * 后台切换店铺的访问判定（前后端共用同一口径，服务端为准）。
 *
 * 规则（防越权，勿放宽）：
 * - 只有 ACTIVE 店铺的 ACTIVE 成员可以切换进入经营后台（MANAGE）。
 * - PENDING（待开通：待审核或待确认收款）/ SUSPENDED（已停用）店铺，
 *   成员与总部都不能切换进入经营后台；成员可只读查看订阅与申请状态，
 *   总部在「平台管理 · 店铺管理」审核开通 / 拒绝 / 重新开通（READ_ONLY）。
 * - 总部平台管理员不是下级店铺成员时，即使店铺 ACTIVE 也不能切换进入
 *   下级经营后台，只能查看脱敏统计或处理店铺状态（READ_ONLY）。
 * - 非成员且非总部：UNAVAILABLE，调用方必须以通用 404 回应，不泄露
 *   店铺是否存在、名称或状态。
 */

export type StoreAccessMode = "MANAGE" | "READ_ONLY" | "UNAVAILABLE";

export interface StoreSwitchAccess {
  /** 是否可切换进入该店经营后台。 */
  switchable: boolean;
  mode: StoreAccessMode;
  reasonCode:
    | "STORE_ACTIVE"
    | "STORE_PENDING_ACTIVATION"
    | "STORE_SUSPENDED"
    | "HQ_READ_ONLY"
    | "STORE_NOT_ACCESSIBLE"
    | "STORE_STATUS_UNKNOWN";
  /** 给后台用户看的明确提示（中文，与其它接口 message 口径一致）。 */
  message: string;
  /** 总部是否可在平台管理中处理该店状态（审核开通/拒绝/停用/重新开通）。 */
  headquartersManageable: boolean;
}

export function storeSwitchAccess(input: {
  status: string;
  isMember: boolean;
  isPlatformAdmin: boolean;
}): StoreSwitchAccess {
  const { status, isMember, isPlatformAdmin } = input;
  if (!isMember && !isPlatformAdmin) {
    return {
      switchable: false,
      mode: "UNAVAILABLE",
      reasonCode: "STORE_NOT_ACCESSIBLE",
      message: "没有该店铺的管理权限",
      headquartersManageable: false,
    };
  }
  if (status === "PENDING") {
    return {
      switchable: false,
      mode: "READ_ONLY",
      reasonCode: "STORE_PENDING_ACTIVATION",
      message:
        "店铺待开通（待审核或待确认收款），开通前不能切换进入经营后台；" +
        "可只读查看订阅与申请状态，总部可在「平台管理 · 店铺管理」审核开通或拒绝。",
      headquartersManageable: isPlatformAdmin,
    };
  }
  if (status === "SUSPENDED") {
    return {
      switchable: false,
      mode: "READ_ONLY",
      reasonCode: "STORE_SUSPENDED",
      message:
        "店铺已停用，不能切换进入经营后台；可只读查看订阅状态，" +
        "总部可在「平台管理 · 店铺管理」重新开通。",
      headquartersManageable: isPlatformAdmin,
    };
  }
  if (status === "ACTIVE") {
    if (isMember) {
      return {
        switchable: true,
        mode: "MANAGE",
        reasonCode: "STORE_ACTIVE",
        message: "店铺已开通，可切换进入经营后台。",
        headquartersManageable: isPlatformAdmin,
      };
    }
    return {
      switchable: false,
      mode: "READ_ONLY",
      reasonCode: "HQ_READ_ONLY",
      message:
        "总部不能切换进入下级店铺后台经营；仅可查看脱敏统计，" +
        "或在「平台管理 · 店铺管理」处理店铺状态。",
      headquartersManageable: true,
    };
  }
  return {
    switchable: false,
    mode: "UNAVAILABLE",
    reasonCode: "STORE_STATUS_UNKNOWN",
    message: "店铺状态异常，暂不能切换进入经营后台，请联系总部处理。",
    headquartersManageable: isPlatformAdmin,
  };
}

/**
 * 店铺类型判定（商家 / 分站 / 主站严格分离，全后台共用同一口径）。
 * - MERCHANT：商家入驻自动生成的商家独立店铺（Merchant.shopTenantId 指向它，
 *   无套餐订阅），不是分站，不计入分站数、不进分站切换列表。
 * - BRANCH：真分站——有套餐订阅，或挂在上级店铺下的非商家子店铺
 *   （分站申请付款开通后建店并写订阅；总部手工建的下级店铺亦属分站）。
 * - MAIN：无上级、无订阅的主站/平台店铺，不计入分站数。
 */
export type TenantKind = "MAIN" | "BRANCH" | "MERCHANT";

export function tenantKind(input: {
  isMerchantShop?: boolean | null;
  parentTenantId?: string | null;
  hasSubscription?: boolean | null;
}): TenantKind {
  if (input.isMerchantShop) return "MERCHANT";
  if (input.hasSubscription || input.parentTenantId) return "BRANCH";
  return "MAIN";
}

/**
 * 商家店铺 id 集合：Merchant 表有 RLS，普通连接无租户上下文时
 * merchantShop 关系会被过滤为空，商家会被误判为分站。分类判定必须
 * 用平台连接按 shopTenantId 窄查（只回 id），调用方须先做权限校验。
 */
export async function merchantShopTenantIds(
  platformPrisma: { merchant: { findMany: (args: any) => Promise<Array<{ shopTenantId: string | null }>> } },
  tenantIds: string[],
): Promise<Set<string>> {
  if (!tenantIds.length) return new Set();
  const rows = await platformPrisma.merchant.findMany({
    where: { shopTenantId: { in: tenantIds } },
    select: { shopTenantId: true },
  });
  return new Set(rows.map((r) => r.shopTenantId).filter((v): v is string => Boolean(v)));
}

export function isBranchTenant(input: Parameters<typeof tenantKind>[0]): boolean {
  return tenantKind(input) === "BRANCH";
}
