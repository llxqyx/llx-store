#!/usr/bin/env node
/**
 * 五语核心文案完整性检查（独立副本本地检查，不连生产）。
 *
 * 校验 apps/admin/app/lib/i18n.ts 词典：
 * - 每行恰好 1 键 + 5 语（简/繁/英/日/韩），译文非空；
 * - 无重复键（重复会静默覆盖，先前 missingI18nKeys 查不出）；
 * - {占位符} 集合五语一致；
 * - 企业/商业/域名/财务/支付/通知/状态核心前缀键数达下限；
 * - 后台 tsx 中 tr("...")/t(locale, "...") 引用的字面键都存在；
 * - 商业/域名组件状态表里的状态码都有 status.* 五语键。
 * 任一问题退出码 1 并逐条打印；通过时打印各前缀键数。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const i18nPath = path.join(root, "apps/admin/app/lib/i18n.ts");
const source = readFileSync(i18nPath, "utf8");

const LOCALES = ["zh-CN", "zh-TW", "en-US", "ja-JP", "ko-KR"];
const CORE_MINIMUMS = {
  "enterprise.": 25,
  "commercial.": 40,
  "domain.": 40,
  "finance.": 15,
  "payment.": 25,
  "notification.": 5,
  "status.": 80,
};

/** 提取一行 ROWS 条目中的全部字符串字面量（处理转义）。 */
function stringLiterals(line) {
  const out = [];
  const re = /"((?:\\.|[^"\\])*)"/g;
  let match;
  while ((match = re.exec(line)) !== null) {
    out.push(match[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\"));
  }
  return out;
}

const rows = [];
for (const line of source.split("\n")) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('["')) continue;
  const literals = stringLiterals(trimmed);
  if (literals.length >= 2 && literals[0].includes(".")) rows.push(literals);
}

const issues = [];
const byKey = new Map();
for (const literals of rows) {
  const [key, ...texts] = literals;
  if (byKey.has(key)) issues.push(`${key}: 重复定义`);
  byKey.set(key, texts);
  if (texts.length !== LOCALES.length) {
    issues.push(`${key}: 应有 ${LOCALES.length} 语，实际 ${texts.length}`);
    continue;
  }
  texts.forEach((text, index) => {
    if (!text.trim()) issues.push(`${key}: ${LOCALES[index]} 译文为空`);
  });
  const placeholders = texts.map((text) =>
    [...text.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort().join(","),
  );
  if (new Set(placeholders).size > 1) {
    issues.push(`${key}: 占位符五语不一致（${placeholders.join(" / ")}）`);
  }
}

const counts = {};
for (const key of byKey.keys()) {
  const prefix = `${key.split(".")[0]}.`;
  counts[prefix] = (counts[prefix] ?? 0) + 1;
}
for (const [prefix, minimum] of Object.entries(CORE_MINIMUMS)) {
  if ((counts[prefix] ?? 0) < minimum) {
    issues.push(`${prefix}*: 核心键 ${counts[prefix] ?? 0} 个，低于下限 ${minimum}`);
  }
}

// 后台引用的字面键必须存在（动态模板键 nav.${id} 等不在此列）。
function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (/\.(ts|tsx)$/.test(name)) yield full;
  }
}
const referenced = new Set();
for (const file of walk(path.join(root, "apps/admin/app"))) {
  const text = readFileSync(file, "utf8");
  for (const match of text.matchAll(/\btr\("([^"]+)"/g)) referenced.add(match[1]);
  for (const match of text.matchAll(/\bt\([^,]+,\s*"([^"]+)"/g)) referenced.add(match[1]);
}
for (const key of referenced) {
  if (!byKey.has(key)) issues.push(`引用了不存在的文案键：${key}`);
}

// 商业/域名状态表中的状态码必须有 status.* 五语键。
for (const rel of [
  "apps/admin/app/components/commercial-center.tsx",
  "apps/admin/app/components/domain-center.tsx",
]) {
  const text = readFileSync(path.join(root, rel), "utf8");
  const table = text.match(/const statusLabels: Record<string, string> = \{([\s\S]*?)\n\};/);
  if (!table) continue;
  for (const match of table[1].matchAll(/^\s*([A-Z][A-Z0-9_]*):/gm)) {
    const key = `status.${match[1]}`;
    if (!byKey.has(key)) issues.push(`${rel} 状态 ${match[1]} 缺少 ${key} 五语键`);
  }
}

console.log(`词典键总数：${byKey.size}（五语：${LOCALES.join(" / ")}）`);
for (const [prefix, count] of Object.entries(counts).sort()) {
  console.log(`  ${prefix}* ${count}`);
}
console.log(`后台字面引用键：${referenced.size} 个`);
if (issues.length) {
  console.error(`\n五语完整性检查失败（${issues.length} 项）：`);
  for (const issue of issues) console.error(`  - ${issue}`);
  process.exit(1);
}
console.log("五语完整性检查通过：无重复键、无空译文、占位符一致、核心前缀齐全、引用键均存在。");
