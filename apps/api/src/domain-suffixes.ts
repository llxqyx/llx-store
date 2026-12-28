import type { PrismaClient } from "@prisma/client";
import {
  normalizeSuffixOptions,
  normalizeSuffixPurpose,
  type DomainSuffixPurpose,
  type SystemDomainSuffixLike,
} from "./domain-service.js";

/**
 * 可选域名后缀列表的数据库读取（商业申请与域名中心共用）。
 * 表为空或前向迁移未执行（P2021）时回退单后缀配置，保证存量行为不变；
 * 其他数据库错误照常抛出，不静默掩盖。
 */
export async function loadSuffixOptions(
  prisma: PrismaClient,
  fallbackSuffix?: string | null,
  purpose: DomainSuffixPurpose = "BRANCH",
): Promise<SystemDomainSuffixLike[]> {
  try {
    const rows = await prisma.systemDomainSuffix.findMany({
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      take: 100,
    });
    return normalizeSuffixOptions(rows, fallbackSuffix, purpose);
  } catch (error) {
    if ((error as { code?: string }).code === "P2021") {
      return normalizeSuffixOptions([], fallbackSuffix, purpose);
    }
    throw error;
  }
}

/** 总部后台列表：两个用途的后缀一并返回（各自默认位独立）。 */
export async function loadAllSuffixOptions(
  prisma: PrismaClient,
  fallbacks: { branch?: string | null; merchant?: string | null } = {},
): Promise<SystemDomainSuffixLike[]> {
  try {
    const rows = await prisma.systemDomainSuffix.findMany({
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      take: 100,
    });
    if (rows.length === 0) {
      return [
        ...normalizeSuffixOptions([], fallbacks.branch, "BRANCH"),
        ...normalizeSuffixOptions([], fallbacks.merchant, "MERCHANT"),
      ];
    }
    // 总部列表按存储行原样返回（BOTH 只显示一行，适用范围=两者）；
    // 申请侧仍按用途分别过滤，BOTH 在两池都可选。
    const seen = new Set<string>();
    const stored = rows
      .filter((row) => {
        if (seen.has(row.suffix)) return false;
        seen.add(row.suffix);
        return true;
      })
      .map((row) => ({ ...row, sortOrder: row.sortOrder ?? 0 }));
    // 某池无存储行时补该池默认后缀（与申请侧回退一致），避免总部看不到。
    // 默认位按池归一：每池至多一个默认（BOTH 同时占两池默认位）。
    const defaultSeen = { BRANCH: false, MERCHANT: false };
    for (const row of stored) {
      if (!row.isDefault || !row.enabled) { row.isDefault = false; continue; }
      const pools = row.purpose === "BOTH" ? ["BRANCH", "MERCHANT"] as const
        : [row.purpose === "MERCHANT" ? "MERCHANT" : "BRANCH"] as const;
      if (pools.some((pool) => defaultSeen[pool])) { row.isDefault = false; continue; }
      for (const pool of pools) defaultSeen[pool] = true;
    }
    const hasBranch = stored.some((row) => row.purpose === "BRANCH" || row.purpose === "BOTH");
    const hasMerchant = stored.some((row) => row.purpose === "MERCHANT" || row.purpose === "BOTH");
    return [
      ...stored,
      ...(hasBranch ? [] : normalizeSuffixOptions([], fallbacks.branch, "BRANCH")),
      ...(hasMerchant ? [] : normalizeSuffixOptions([], fallbacks.merchant, "MERCHANT")),
    ];
  } catch (error) {
    if ((error as { code?: string }).code === "P2021") {
      return [
        ...normalizeSuffixOptions([], fallbacks.branch, "BRANCH"),
        ...normalizeSuffixOptions([], fallbacks.merchant, "MERCHANT"),
      ];
    }
    throw error;
  }
}

export function serializeSuffixOption(option: SystemDomainSuffixLike) {
  return {
    id: option.id ?? null,
    suffix: option.suffix,
    purpose: option.purpose === "BOTH" ? "BOTH" : normalizeSuffixPurpose(option.purpose),
    enabled: option.enabled,
    isDefault: option.isDefault,
    sortOrder: option.sortOrder ?? 0,
  };
}
