import { badRequest } from "./errors.js";

/**
 * 违禁词（总部后台维护）：商家申请资料命中任一启用违禁词时不自动通过，
 * 转人工审核（申请保持 PENDING，命中词落库供管理员核对）；未命中则
 * 提交即自动通过并生成商家域名与独立后台。
 *
 * 匹配口径：NFKC 规范化 + 转小写 + 去除空白/标点/分隔符/零宽字符后做
 * 子串匹配，防「违 禁 词」「违-禁-词」式拆字绕过。违禁词本身同样按此
 * 口径规范化后唯一存储，重复添加（含拆字等价写法）返回冲突。
 */

export interface ForbiddenWordLike {
  id?: string;
  word: string;
  category?: string | null;
  enabled: boolean;
  note?: string | null;
}

export interface ForbiddenWordHit {
  word: string;
  field: string;
}

/** 展示/存储口径：去首尾空白、合并内部空白、转小写（保留原文可读性）。 */
export function normalizeForbiddenWord(input: unknown): string {
  if (typeof input !== "string") throw badRequest("违禁词不能为空");
  const word = input.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  if (!word) throw badRequest("违禁词不能为空");
  if (word.length > 64) throw badRequest("违禁词不能超过 64 个字符");
  if (!normalizeForMatch(word)) throw badRequest("违禁词不能只包含标点或空白");
  return word;
}

/** 匹配口径：只保留字母/数字（含汉字），其余分隔符全部去除。 */
export function normalizeForMatch(input: string): string {
  return input
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * 对申请字段逐一匹配启用违禁词。fields 为 [字段名, 文本] 列表；
 * 返回去重后的命中清单（同词多字段只记首个字段）。
 */
export function matchForbiddenWords(
  fields: Array<[string, string | null | undefined]>,
  words: ForbiddenWordLike[],
): ForbiddenWordHit[] {
  const enabled = words
    .filter((item) => item.enabled)
    .map((item) => ({ word: item.word, key: normalizeForMatch(item.word) }))
    .filter((item) => item.key.length > 0);
  if (enabled.length === 0) return [];
  const hits: ForbiddenWordHit[] = [];
  const seen = new Set<string>();
  for (const [field, text] of fields) {
    if (!text) continue;
    const normalized = normalizeForMatch(text);
    if (!normalized) continue;
    for (const item of enabled) {
      if (seen.has(item.word)) continue;
      if (normalized.includes(item.key)) {
        seen.add(item.word);
        hits.push({ word: item.word, field });
      }
    }
  }
  return hits;
}

export interface MerchantAutoReviewDecision {
  /** true=未命中违禁词，提交即自动通过；false=命中，转人工审核。 */
  autoApprove: boolean;
  reviewMode: "AUTO" | "MANUAL";
  hits: ForbiddenWordHit[];
}

/** 商家申请自动审核判定：只看违禁词命中，不做其它隐含拒绝。 */
export function decideMerchantAutoReview(
  application: {
    name: string;
    contactName?: string | null;
    businessScope?: string | null;
    domainPrefix?: string | null;
  },
  words: ForbiddenWordLike[],
): MerchantAutoReviewDecision {
  const hits = matchForbiddenWords(
    [
      ["name", application.name],
      ["contactName", application.contactName],
      ["businessScope", application.businessScope],
      ["domainPrefix", application.domainPrefix],
    ],
    words,
  );
  return {
    autoApprove: hits.length === 0,
    reviewMode: hits.length === 0 ? "AUTO" : "MANUAL",
    hits,
  };
}

export function serializeForbiddenWord(row: ForbiddenWordLike & Record<string, unknown>) {
  return {
    id: row.id ?? null,
    word: row.word,
    category: row.category ?? null,
    enabled: row.enabled,
    note: row.note ?? null,
    createdByUserId: (row.createdByUserId as string | null) ?? null,
    updatedByUserId: (row.updatedByUserId as string | null) ?? null,
    createdAt: row.createdAt ?? null,
    updatedAt: row.updatedAt ?? null,
  };
}
