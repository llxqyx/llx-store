import type { PrismaClient } from "@prisma/client";
import {
  normalizeSuffixOptions,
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
): Promise<SystemDomainSuffixLike[]> {
  try {
    const rows = await prisma.systemDomainSuffix.findMany({
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      take: 100,
    });
    return normalizeSuffixOptions(rows, fallbackSuffix);
  } catch (error) {
    if ((error as { code?: string }).code === "P2021") {
      return normalizeSuffixOptions([], fallbackSuffix);
    }
    throw error;
  }
}

export function serializeSuffixOption(option: SystemDomainSuffixLike) {
  return {
    id: option.id ?? null,
    suffix: option.suffix,
    enabled: option.enabled,
    isDefault: option.isDefault,
    sortOrder: option.sortOrder ?? 0,
  };
}
