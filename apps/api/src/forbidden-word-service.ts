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

export const FORBIDDEN_RISK_LEVELS = ["LOW", "MEDIUM", "HIGH", "CRITICAL"] as const;
export type ForbiddenRiskLevel = (typeof FORBIDDEN_RISK_LEVELS)[number];
export const FORBIDDEN_ACTIONS = ["BLOCK", "MANUAL_REVIEW", "FLAG_ALLOW", "REQUIRE_QUALIFICATION"] as const;
export type ForbiddenAction = (typeof FORBIDDEN_ACTIONS)[number];

export interface ForbiddenWordLike {
  id?: string;
  word: string;
  category?: string | null;
  enabled: boolean;
  note?: string | null;
  riskLevel?: string | null;
  action?: string | null;
}

export interface ForbiddenWordHit {
  word: string;
  field: string;
  category?: string | null;
  riskLevel: ForbiddenRiskLevel;
  action: ForbiddenAction;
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

/** 分隔符：中英文逗号、顿号、分号、换行；空格仅在明确选择时拆分。 */
export function splitForbiddenWordText(input: string, splitBySpace = false): string[] {
  const pattern = splitBySpace ? /[,，、;；\r\n\s]+/u : /[,，、;；\r\n]+/u;
  return input.split(pattern);
}

export interface ParsedForbiddenWords {
  words: string[];
  invalid: string[];
  duplicateInInput: number;
}

/** 批量解析：去空格、过滤空、校验长度/标点、按匹配口径去重。 */
export function parseForbiddenWords(input: string, splitBySpace = false): ParsedForbiddenWords {
  const words: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  let duplicateInInput = 0;
  for (const raw of splitForbiddenWordText(input, splitBySpace)) {
    const token = raw.trim();
    if (!token) continue;
    let word: string;
    try {
      word = normalizeForbiddenWord(token);
    } catch {
      invalid.push(token.slice(0, 80));
      continue;
    }
    const key = normalizeForMatch(word);
    if (seen.has(key)) {
      duplicateInInput += 1;
      continue;
    }
    seen.add(key);
    words.push(word);
  }
  return { words, invalid, duplicateInInput };
}

/** TXT 按分隔符解析；CSV 取每行第一列（跳过表头），列内仍可含分隔符串。 */
export function parseForbiddenWordImport(content: string, format: "txt" | "csv", splitBySpace = false): ParsedForbiddenWords {
  if (format === "txt") return parseForbiddenWords(content, splitBySpace);
  const cells: string[] = [];
  for (const line of content.split(/\r\n|\r|\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // 简单 CSV 第一列：支持双引号包裹与引号内逗号。
    let cell = "";
    if (trimmed.startsWith('"')) {
      let i = 1;
      while (i < trimmed.length) {
        if (trimmed[i] === '"') {
          if (trimmed[i + 1] === '"') { cell += '"'; i += 2; continue; }
          break;
        }
        cell += trimmed[i];
        i += 1;
      }
    } else {
      cell = trimmed.split(/[,，]/)[0] ?? "";
    }
    cell = cell.trim();
    if (!cell || ["word", "keyword", "违禁词", "关键词"].includes(cell.toLowerCase())) continue;
    cells.push(cell);
  }
  return parseForbiddenWords(cells.join("\n"), splitBySpace);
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
    .map((item) => ({
      word: item.word,
      key: normalizeForMatch(item.word),
      category: item.category ?? null,
      riskLevel: (FORBIDDEN_RISK_LEVELS.includes(item.riskLevel as ForbiddenRiskLevel)
        ? item.riskLevel : "MEDIUM") as ForbiddenRiskLevel,
      action: (FORBIDDEN_ACTIONS.includes(item.action as ForbiddenAction)
        ? item.action : "MANUAL_REVIEW") as ForbiddenAction,
    }))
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
        hits.push({ word: item.word, field, category: item.category, riskLevel: item.riskLevel, action: item.action });
      }
    }
  }
  return hits;
}

export interface MerchantAutoReviewDecision {
  /** true=可自动通过（未命中或仅标记风险放行）；false=拦截/人工/补资质。 */
  autoApprove: boolean;
  reviewMode: "AUTO" | "MANUAL";
  /** 最严处理方式；未命中为 null。 */
  action: ForbiddenAction | null;
  hits: ForbiddenWordHit[];
}

const ACTION_PRIORITY: Record<ForbiddenAction, number> = {
  BLOCK: 4, REQUIRE_QUALIFICATION: 3, MANUAL_REVIEW: 2, FLAG_ALLOW: 1,
};

/** 商家申请自动审核判定：只看违禁词命中，不做其它隐含拒绝。 */
export function decideMerchantAutoReview(
  application: {
    name: string;
    contactName?: string | null;
    businessScope?: string | null;
    domainPrefix?: string | null;
    qualificationUrl?: string | null;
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
  const action = hits.length
    ? hits.reduce((best, hit) => (ACTION_PRIORITY[hit.action] > ACTION_PRIORITY[best] ? hit.action : best), hits[0].action)
    : null;
  // 仅标记风险的词允许提交并自动通过（命中仍落库）；其余处理方式均不自动通过，
  // 避免把金融/医疗等可能合法经营的词一律封禁——由规则配置决定处理方式。
  const autoApprove = action === null || action === "FLAG_ALLOW";
  return {
    autoApprove,
    reviewMode: autoApprove ? "AUTO" : "MANUAL",
    action,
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
    riskLevel: row.riskLevel ?? "MEDIUM",
    action: row.action ?? "MANUAL_REVIEW",
    createdByUserId: (row.createdByUserId as string | null) ?? null,
    updatedByUserId: (row.updatedByUserId as string | null) ?? null,
    createdAt: row.createdAt ?? null,
    updatedAt: row.updatedAt ?? null,
  };
}
