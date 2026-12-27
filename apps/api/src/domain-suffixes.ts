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
    return [
      ...normalizeSuffixOptions(rows, fallbacks.branch, "BRANCH"),
      ...normalizeSuffixOptions(rows, fallbacks.merchant, "MERCHANT"),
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
    purpose: normalizeSuffixPurpose(option.purpose),
    enabled: option.enabled,
    isDefault: option.isDefault,
    sortOrder: option.sortOrder ?? 0,
  };
}
