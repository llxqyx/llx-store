#!/usr/bin/env node
// 迁移文件 SHA-256 完整性校验（外部清单，不依赖 Prisma）。
//
// 背景：已应用迁移文件被追加注释/篡改后，`prisma migrate deploy` 与
// `prisma migrate status` 均不校验已应用迁移的 checksum（隔离实测，
// 见 docs/安装升级回滚报告.md §5）。本脚本以仓库内清单
// scripts/migration-sha256-manifest.txt 为准，逐文件比对
// apps/api/prisma/migrations/*/migration.sql 的 SHA-256：
// - 清单有、文件缺失 -> 失败；
// - 文件有、清单无（新增迁移未登记）-> 失败；
// - 哈希不一致（历史迁移被改写/篡改）-> 失败；
// - 清单行格式错误、重复、路径越界 -> 失败。
// 任一失败 exit 1 并逐条打印；全部一致 exit 0。
//
// 用法：
//   node scripts/verify-migration-checksums.mjs            # 校验（发布/CI 门禁）
//   node scripts/verify-migration-checksums.mjs --list     # 校验并逐条枚举清单
//   node scripts/verify-migration-checksums.mjs --write    # 重新生成清单
//   node scripts/verify-migration-checksums.mjs --root <dir> --manifest <file>
//                                                          # 隔离/篡改负测用
//
// --write 只应在新增前向迁移后、经代码评审时执行；历史迁移修正一律
// 新增前向迁移，禁止改写历史文件后用 --write 掩盖。清单与迁移文件
// 同仓保存，防误改与漂移；防蓄意同时篡改两者须靠代码评审与发布包
// 签名/异地副本，清单本身不是签名。
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
export const MIGRATIONS_REL = join("apps", "api", "prisma", "migrations");
export const MANIFEST_REL = join("scripts", "migration-sha256-manifest.txt");

export function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/** 扫描 root 下全部 migration.sql，返回 Map<相对路径(posix), sha256>。 */
export function scanMigrations(root = repoRoot) {
  const dir = join(root, MIGRATIONS_REL);
  const entries = new Map();
  if (!existsSync(dir)) return entries;
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name, "migration.sql");
    if (!statSync(join(dir, name)).isDirectory() || !existsSync(file)) continue;
    const rel = relative(root, file).split(sep).join("/");
    entries.set(rel, sha256Hex(readFileSync(file)));
  }
  return entries;
}

export function renderManifest(entries) {
  const lines = [
    "# LLX Store 迁移文件 SHA-256 清单（scripts/verify-migration-checksums.mjs 生成）",
    "# 新增前向迁移后经评审执行 --write 更新；历史迁移禁止改写。",
  ];
  for (const [rel, hash] of [...entries.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`${hash}  ${rel}`);
  }
  return `${lines.join("\n")}\n`;
}

/** 解析清单文本，返回 { entries: Map, errors: string[] }。 */
export function parseManifest(text) {
  const entries = new Map();
  const errors = [];
  text.split("\n").forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const match = trimmed.match(/^([0-9a-f]{64}) {2}(\S+)$/);
    if (!match) {
      errors.push(`清单第 ${index + 1} 行格式错误：${trimmed}`);
      return;
    }
    const [, hash, rel] = match;
    if (
      rel.includes("..") ||
      rel.startsWith("/") ||
      !rel.startsWith("apps/api/prisma/migrations/") ||
      !rel.endsWith("/migration.sql")
    ) {
      errors.push(`清单第 ${index + 1} 行路径越界或非迁移文件：${rel}`);
      return;
    }
    if (entries.has(rel)) {
      errors.push(`清单重复登记：${rel}`);
      return;
    }
    entries.set(rel, hash);
  });
  if (entries.size === 0) errors.push("清单为空：无任何迁移登记");
  return { entries, errors };
}

/** 校验 root 下迁移文件与清单一致，返回错误数组（空=通过）。 */
export function verifyMigrationChecksums(root = repoRoot, manifestPath) {
  const manifest = manifestPath ?? join(root, MANIFEST_REL);
  if (!existsSync(manifest)) {
    return [`清单不存在：${relative(root, manifest)}（先经评审执行 --write 生成）`];
  }
  const { entries: expected, errors } = parseManifest(readFileSync(manifest, "utf8"));
  const actual = scanMigrations(root);
  if (actual.size === 0) errors.push("未扫描到任何 migration.sql");
  for (const [rel, hash] of expected) {
    if (!actual.has(rel)) errors.push(`清单登记但文件缺失：${rel}`);
    else if (actual.get(rel) !== hash) {
      errors.push(
        `SHA-256 不一致（迁移文件被改写/篡改）：${rel}\n  清单 ${hash}\n  实际 ${actual.get(rel)}`,
      );
    }
  }
  for (const rel of actual.keys()) {
    if (!expected.has(rel)) errors.push(`迁移文件未登记清单（新增迁移须经评审 --write）：${rel}`);
  }
  return errors;
}

function main(argv) {
  let root = repoRoot;
  let manifestPath;
  let write = false;
  let list = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--write") write = true;
    else if (argv[i] === "--list") list = true;
    else if (argv[i] === "--root") root = resolve(argv[++i]);
    else if (argv[i] === "--manifest") manifestPath = resolve(argv[++i]);
    else {
      console.error(`未知参数：${argv[i]}`);
      return 2;
    }
  }
  const manifest = manifestPath ?? join(root, MANIFEST_REL);
  if (write) {
    const entries = scanMigrations(root);
    if (entries.size === 0) {
      console.error("未扫描到任何 migration.sql，拒绝生成空清单");
      return 1;
    }
    writeFileSync(manifest, renderManifest(entries));
    console.log(`迁移 SHA-256 清单已生成：${entries.size} 个迁移 -> ${relative(root, manifest)}`);
    return 0;
  }
  const errors = verifyMigrationChecksums(root, manifest);
  if (errors.length > 0) {
    console.error(`迁移 SHA-256 校验失败（${errors.length} 项）：`);
    for (const error of errors) console.error(`- ${error}`);
    return 1;
  }
  const actual = scanMigrations(root);
  if (list) {
    // 按迁移目录名（Prisma 应用顺序）逐条枚举，供验收报告引用。
    [...actual.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .forEach(([rel, hash], index) => {
        const name = rel.split("/").at(-2);
        console.log(`${String(index + 1).padStart(2, "0")} ${name} ${hash}`);
      });
  }
  console.log(`迁移 SHA-256 校验通过：${actual.size} 个迁移文件与清单一致`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
