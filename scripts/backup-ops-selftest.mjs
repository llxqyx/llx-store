#!/usr/bin/env node
// backup-ops.mjs 自测（隔离临时目录，不连接任何数据库/生产）：
// 全覆盖清单（未覆盖/篡改/权限过宽/缺失均须检出）、保留保底、
// 历史与过期提醒、恢复前检查、异地 S3 模拟。
// 用法：node scripts/backup-ops-selftest.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ops = join(dirname(fileURLToPath(import.meta.url)), "backup-ops.mjs");
const root = mkdtempSync(join(tmpdir(), "llx-backup-ops-"));
const run = (args, env = {}) => spawnSync("node", [ops, ...args],
  { encoding: "utf8", env: { ...process.env, ...env } });
let passed = 0;
const check = (name, fn) => { fn(); passed += 1; console.log(`PASS ${name}`); };

try {
  // ---- 全覆盖清单：含嵌套 systemd/计数文件（此前 SHA256SUMS 未覆盖类） ----
  const bundle = join(root, "bundle");
  mkdirSync(join(bundle, "systemd"), { recursive: true });
  writeFileSync(join(bundle, "llx_store.dump"), "PGDMP-fake-archive");
  writeFileSync(join(bundle, "source.tar.gz"), "src");
  writeFileSync(join(bundle, "systemd", "llx-api.service"), "[Unit]\n");
  writeFileSync(join(bundle, "pre-counts.txt"), "migrations=43\n");
  chmodSync(bundle, 0o755); // 故意过宽
  check("无清单时校验失败", () => assert.notEqual(run(["bundle-manifest", bundle]).status, 0));
  check("生成清单+收紧权限后校验通过（4 文件全覆盖）", () => {
    assert.equal(run(["bundle-manifest", bundle, "--write", "--fix-permissions"]).status, 0);
    const r = run(["bundle-manifest", bundle]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /4 个文件全部纳入/);
  });
  check("新增未覆盖文件被检出", () => {
    writeFileSync(join(bundle, "extra.txt"), "x", { mode: 0o600 });
    const r = run(["bundle-manifest", bundle]);
    assert.notEqual(r.status, 0); assert.match(r.stderr, /未被校验清单覆盖：extra\.txt/);
    rmSync(join(bundle, "extra.txt"));
  });
  check("篡改被检出", () => {
    writeFileSync(join(bundle, "pre-counts.txt"), "migrations=99\n", { mode: 0o600 });
    const r = run(["bundle-manifest", bundle]);
    assert.notEqual(r.status, 0); assert.match(r.stderr, /SHA-256 不一致/);
    writeFileSync(join(bundle, "pre-counts.txt"), "migrations=43\n", { mode: 0o600 });
  });
  check("权限过宽（644）被检出", () => {
    chmodSync(join(bundle, "source.tar.gz"), 0o644);
    const r = run(["bundle-manifest", bundle]);
    assert.notEqual(r.status, 0); assert.match(r.stderr, /权限过宽/);
    chmodSync(join(bundle, "source.tar.gz"), 0o600);
    assert.equal(run(["bundle-manifest", bundle]).status, 0);
  });

  // ---- 保留策略：保底份数 + 孤儿 sidecar + 标记保护 ----
  const dir = join(root, "backups");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const mkBackup = (name, ageDays) => {
    const body = Buffer.from(`PGDMP-${name}`);
    writeFileSync(join(dir, name), body, { mode: 0o600 });
    const sha = createHash("sha256").update(body).digest("hex");
    writeFileSync(join(dir, `${name}.sha256`), `${sha}  ${name}\n`, { mode: 0o600 });
    writeFileSync(join(dir, `${name}.manifest`),
      `format_version=1\nfile=${name}\nbytes=${body.length}\nsha256=${sha}\nencrypted=no\narchive_entries=unknown\n`,
      { mode: 0o600 });
    const t = new Date(Date.now() - ageDays * 86400_000);
    for (const s of ["", ".sha256", ".manifest"]) utimesSync(join(dir, `${name}${s}`), t, t);
    return join(dir, name);
  };
  const newest = mkBackup("llx-store-20261226-010000-1.dump", 0);
  mkBackup("llx-store-20261201-010000-2.dump", 25);
  mkBackup("llx-store-20261101-010000-3.dump", 55);
  mkBackup("llx-store-20261001-010000-4.dump", 85);
  writeFileSync(join(dir, "llx-store-orphan.dump.sha256"), "x\n", { mode: 0o600 });
  const old = new Date(Date.now() - 90 * 86400_000);
  utimesSync(join(dir, "llx-store-orphan.dump.sha256"), old, old);
  check("无标记目录拒绝保留清理", () =>
    assert.notEqual(run(["retention", "--dir", dir, "--days", "14"]).status, 0));
  writeFileSync(join(dir, ".llx-backup-dir"), "llx-store backup directory\n", { mode: 0o600 });
  check("retention dry-run 不删文件", () => {
    const r = run(["retention", "--dir", dir, "--days", "14", "--keep-min", "2", "--dry-run"]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(join(dir, "llx-store-20261001-010000-4.dump")));
  });
  check("retention 保底 2 份、删过期与孤儿", () => {
    const r = run(["retention", "--dir", dir, "--days", "14", "--keep-min", "2"]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(newest));
    assert.ok(existsSync(join(dir, "llx-store-20261201-010000-2.dump")), "保底第 2 份保留");
    assert.ok(!existsSync(join(dir, "llx-store-20261101-010000-3.dump")));
    assert.ok(!existsSync(join(dir, "llx-store-20261001-010000-4.dump.sha256")));
    assert.ok(!existsSync(join(dir, "llx-store-orphan.dump.sha256")));
  });

  // ---- 历史与过期提醒 ----
  check("无成功历史时 check 提醒 exit=2 并写告警", () => {
    const r = run(["check", "--dir", dir, "--max-age-hours", "26"]);
    assert.equal(r.status, 2);
    assert.ok(existsSync(join(dir, "backup-alert.txt")));
  });
  check("记录成功后 check 通过且告警清除", () => {
    assert.equal(run(["record", "--dir", dir, "--status", "success",
      "--file", "llx-store-20261226-010000-1.dump"]).status, 0);
    const r = run(["check", "--dir", dir, "--max-age-hours", "26"]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existsSync(join(dir, "backup-alert.txt")));
    assert.match(run(["history", "--dir", dir]).stdout, /"status":"success"/);
  });

  // ---- 恢复前检查（文件侧；本机无 pg_restore 时该项 FAIL 属预期） ----
  check("pre-restore 文件侧检查逐项输出", () => {
    const r = run(["pre-restore", newest],
      { DATABASE_URL: "postgresql://u:p@127.0.0.1:55432/llx_iso" });
    assert.match(r.stdout, /PASS  \.sha256 与文件一致/);
    assert.match(r.stdout, /PASS  清单 sha256 一致/);
    assert.match(r.stdout, /PASS  目标主机不在生产拒绝名单/);
    // 有 pg_restore 时应全过；无则仅该项 FAIL（失败关闭）
    if (r.status !== 0) assert.match(r.stdout, /FAIL  pg_restore --list 预检/);
  });
  check("pre-restore 生产主机名 FAIL", () => {
    const r = run(["pre-restore", newest],
      { DATABASE_URL: "postgresql://u:p@shop.example.com:5432/llx" });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /FAIL  目标主机不在生产拒绝名单/);
  });
  check("pre-restore 篡改后 sha FAIL", () => {
    writeFileSync(newest, "PGDMP-tampered", { mode: 0o600 });
    const r = run(["pre-restore", newest],
      { DATABASE_URL: "postgresql://u:p@127.0.0.1:55432/llx_iso" });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /FAIL  \.sha256 与文件一致/);
  });

  // ---- 异地 S3 模拟 ----
  const offsite = mkBackup("llx-store-20261226-020000-5.dump", 0);
  check("offsite-sim 上传/回读/保留清理/负测", () => {
    const r = run(["offsite-sim", offsite, "--days", "14"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /异地 S3 模拟通过/);
    assert.match(r.stdout, /不证明真实异地/);
  });

  console.log(`backup-ops 自测通过：${passed} 组。`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
