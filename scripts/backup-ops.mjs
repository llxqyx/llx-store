#!/usr/bin/env node
// LLX Store 备份运维工具：自动化入口、保留策略、历史记录、过期提醒、
// 备份包全覆盖校验清单、手动恢复前检查、异地 S3 模拟。
//
// 边界：本工具只在操作者显式配置的环境运行；备份/恢复仍由
// db-backup.sh / db-restore.sh 执行并保留其生产主机名拒绝规则。
// offsite-sim 只连接 127.0.0.1 本地模拟 S3（真实校验 SigV4），
// 不证明真实异地对象存储已联调；真实异地上传须另行配置与授权。
//
// 子命令：
//   run                 自动化一次：加锁 -> db-backup.sh -> 记录历史 ->
//                       保留清理 -> （可选）异地模拟 -> 新鲜度检查
//   record              追加一条历史记录（--status success|failure）
//   history             查看最近历史（--limit N）
//   check               新鲜度提醒检查：最近成功备份超过阈值则 exit 2
//                       并写告警文件（供 systemd/cron/监控采集）
//   retention           保留清理（--days N --keep-min N [--dry-run]）
//   bundle-manifest     生成/校验备份包 SHA256SUMS.txt 全覆盖清单与权限
//   pre-restore         手动恢复前检查（只读，不改目标库）
//   offsite-sim         异地 S3 模拟：上传/校验/下载比对/过期清理/负测
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync,
  readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const SUMS_NAME = "SHA256SUMS.txt";
const DENY_HOSTS = ["example.com", "*.example.com", "*.example.com", "llx-server"];

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (["dry-run", "write", "fix-permissions", "check-target"].includes(key)) opts[key] = true;
      else opts[key] = argv[++i];
    } else opts._.push(a);
  }
  return opts;
}
function backupDir(opts) {
  return resolve(opts.dir || process.env.BACKUP_DIR || "./backups");
}
function historyFile(opts) {
  return resolve(opts["history-file"] || process.env.BACKUP_HISTORY_FILE ||
    join(backupDir(opts), "backup-history.jsonl"));
}
function alertFile(opts) {
  return resolve(opts["alert-file"] || process.env.BACKUP_ALERT_FILE ||
    join(backupDir(opts), "backup-alert.txt"));
}
function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* 非 POSIX 平台忽略 */ }
}
function appendHistory(opts, event) {
  const file = historyFile(opts);
  ensurePrivateDir(dirname(file));
  const line = JSON.stringify({ at: new Date().toISOString(), ...event });
  appendFileSync(file, `${line}\n`, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* ignore */ }
  return file;
}
function readHistory(opts) {
  const file = historyFile(opts);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return { at: null, status: "unparsable", raw: line }; }
  });
}
function listBackups(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => /^llx-store-.*\.dump(\.enc)?$/.test(n))
    .map((n) => ({ name: n, path: join(dir, n), mtimeMs: statSync(join(dir, n)).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// ---------- bundle-manifest：全覆盖校验清单 + 权限 ----------
function walkFiles(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(path, base, out);
    else if (entry.isFile()) out.push(relative(base, path).split(sep).join("/"));
    else out.push(`__unsupported__:${relative(base, path).split(sep).join("/")}`);
  }
  return out;
}
function bundleManifest(opts) {
  const dir = resolve(opts._[0] || backupDir(opts));
  if (!existsSync(dir)) { console.error(`备份包目录不存在：${dir}`); return 1; }
  const sumsPath = join(dir, SUMS_NAME);
  if (opts.write) {
    const files = walkFiles(dir).filter((f) => f !== SUMS_NAME);
    const unsupported = files.filter((f) => f.startsWith("__unsupported__:"));
    if (unsupported.length) {
      console.error(`存在非普通文件（符号链接等），拒绝生成清单：${unsupported.join(", ")}`);
      return 1;
    }
    if (opts["fix-permissions"]) {
      const fix = (d) => {
        try { chmodSync(d, 0o700); } catch { /* ignore */ }
        for (const e of readdirSync(d, { withFileTypes: true })) {
          const p = join(d, e.name);
          if (e.isDirectory()) fix(p);
          else if (e.isFile()) { try { chmodSync(p, 0o600); } catch { /* ignore */ } }
        }
      };
      fix(dir);
    }
    const lines = files.map((f) => `${sha256File(join(dir, f))}  ${f}`);
    writeFileSync(sumsPath, `${lines.join("\n")}\n`, { mode: 0o600 });
    try { chmodSync(sumsPath, 0o600); } catch { /* ignore */ }
    console.log(`全覆盖校验清单已生成：${files.length} 个文件 -> ${sumsPath}`);
    return 0;
  }
  // 校验模式：覆盖完整性 + 哈希 + 权限（目录 700、文件 600/400）
  const errors = [];
  if (!existsSync(sumsPath)) errors.push(`缺少 ${SUMS_NAME}（先经评审执行 bundle-manifest --write）`);
  const listed = new Map();
  if (existsSync(sumsPath)) {
    readFileSync(sumsPath, "utf8").split("\n").filter(Boolean).forEach((line, i) => {
      const m = line.match(/^([0-9a-f]{64}) {2}(.+)$/);
      if (!m) { errors.push(`清单第 ${i + 1} 行格式错误`); return; }
      const [, hash, rel] = m;
      if (rel.includes("..") || rel.startsWith("/") || rel === SUMS_NAME) {
        errors.push(`清单第 ${i + 1} 行路径不合法：${rel}`); return;
      }
      if (listed.has(rel)) errors.push(`清单重复登记：${rel}`);
      listed.set(rel, hash);
    });
  }
  const actual = walkFiles(dir).filter((f) => f !== SUMS_NAME);
  for (const f of actual) {
    if (f.startsWith("__unsupported__:")) { errors.push(`非普通文件未纳入校验：${f.slice(16)}`); continue; }
    if (!listed.has(f)) errors.push(`文件未被校验清单覆盖：${f}`);
    else if (listed.get(f) !== sha256File(join(dir, f))) errors.push(`SHA-256 不一致（损坏/篡改）：${f}`);
    const mode = statSync(join(dir, f)).mode & 0o777;
    if (mode & 0o077) errors.push(`文件权限过宽（应 600，实际 ${mode.toString(8)}）：${f}`);
  }
  for (const rel of listed.keys()) {
    if (!existsSync(join(dir, rel))) errors.push(`清单登记但文件缺失：${rel}`);
  }
  const checkDirs = (d) => {
    const mode = statSync(d).mode & 0o777;
    if (mode & 0o077) errors.push(`目录权限过宽（应 700，实际 ${mode.toString(8)}）：${relative(dir, d) || "."}`);
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) checkDirs(join(d, e.name));
    }
  };
  checkDirs(dir);
  if (errors.length) {
    console.error(`备份包全覆盖校验失败（${errors.length} 项）：`);
    for (const e of errors) console.error(`- ${e}`);
    return 1;
  }
  console.log(`备份包全覆盖校验通过：${actual.length} 个文件全部纳入清单，哈希一致，目录 700 / 文件 600。`);
  return 0;
}

// ---------- retention：保留清理（保底份数 + 标记目录） ----------
function retention(opts) {
  const dir = backupDir(opts);
  const days = Number(opts.days ?? process.env.BACKUP_RETENTION_DAYS ?? 14);
  const keepMin = Number(opts["keep-min"] ?? process.env.BACKUP_KEEP_MIN ?? 3);
  if (!Number.isInteger(days) || days < 0 || !Number.isInteger(keepMin) || keepMin < 0) {
    console.error("--days / --keep-min 必须是非负整数"); return 2;
  }
  if (!existsSync(join(dir, ".llx-backup-dir"))) {
    console.error(`拒绝清理：${dir} 无 .llx-backup-dir 标记（防误删业务目录）`);
    return 2;
  }
  const backups = listBackups(dir);
  const cutoff = Date.now() - days * 86400_000;
  const victims = days === 0 ? [] : backups.slice(keepMin).filter((b) => b.mtimeMs < cutoff);
  // 孤儿 sidecar（本体已删）一并清理，避免清单残留误导
  const orphans = readdirSync(dir)
    .filter((n) => /^llx-store-.*\.dump(\.enc)?\.(sha256|manifest)$/.test(n))
    .filter((n) => !existsSync(join(dir, n.replace(/\.(sha256|manifest)$/, ""))))
    .filter((n) => days > 0 && statSync(join(dir, n)).mtimeMs < cutoff);
  for (const v of victims) {
    console.log(`${opts["dry-run"] ? "[dry-run] 将删除" : "删除"}过期备份 ${v.name}（含 .sha256/.manifest）`);
    if (!opts["dry-run"]) for (const s of ["", ".sha256", ".manifest"]) rmSync(`${v.path}${s}`, { force: true });
  }
  for (const o of orphans) {
    console.log(`${opts["dry-run"] ? "[dry-run] 将删除" : "删除"}孤儿校验文件 ${o}`);
    if (!opts["dry-run"]) rmSync(join(dir, o), { force: true });
  }
  console.log(`保留策略完成：现存 ${backups.length} 份，保底保留最新 ${keepMin} 份，` +
    `本次${opts["dry-run"] ? "拟" : ""}清理 ${victims.length} 份过期备份、${orphans.length} 个孤儿文件。`);
  return 0;
}

// ---------- check：新鲜度提醒 ----------
function check(opts) {
  const maxAgeHours = Number(opts["max-age-hours"] ?? process.env.BACKUP_MAX_AGE_HOURS ?? 26);
  const dir = backupDir(opts);
  const history = readHistory(opts);
  const lastSuccess = [...history].reverse().find((h) => h.status === "success");
  const problems = [];
  let ageHours = null;
  if (!lastSuccess) problems.push("历史记录中无成功备份");
  else {
    ageHours = (Date.now() - Date.parse(lastSuccess.at)) / 3600_000;
    if (!Number.isFinite(ageHours) || ageHours > maxAgeHours) {
      problems.push(`最近成功备份 ${lastSuccess.at}，已 ${ageHours?.toFixed(1)} 小时，超过阈值 ${maxAgeHours} 小时`);
    }
    if (lastSuccess.file && !existsSync(join(dir, basename(lastSuccess.file)))) {
      problems.push(`历史记录的备份文件已不存在：${basename(lastSuccess.file)}`);
    }
  }
  const newest = listBackups(dir)[0];
  if (!newest) problems.push("备份目录中无备份文件");
  else {
    for (const s of [".sha256", ".manifest"]) {
      if (!existsSync(`${newest.path}${s}`)) problems.push(`最新备份缺少 ${s}：${newest.name}`);
    }
  }
  const alert = alertFile(opts);
  if (problems.length) {
    ensurePrivateDir(dirname(alert));
    writeFileSync(alert,
      `LLX Store 备份提醒 ${new Date().toISOString()}\n${problems.map((p) => `- ${p}`).join("\n")}\n` +
      "请检查备份调度（systemd timer/cron）、磁盘空间与口令配置，并手动补跑一次备份。\n",
      { mode: 0o600 });
    console.error(`备份提醒：${problems.join("；")}（告警文件 ${alert}）`);
    return 2;
  }
  rmSync(alert, { force: true });
  console.log(`备份新鲜度正常：最近成功 ${lastSuccess.at}（${ageHours.toFixed(1)} 小时前，阈值 ${maxAgeHours} 小时），最新备份 ${newest.name} 校验文件齐全。`);
  return 0;
}

// ---------- pre-restore：手动恢复前检查（只读） ----------
function hostDenied(host) {
  const extra = (process.env.BACKUP_DENY_HOSTS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return [...DENY_HOSTS, ...extra].some((p) =>
    p.startsWith("*.") ? host.endsWith(p.slice(1)) : host === p);
}
function preRestore(opts) {
  const file = opts._[0] ? resolve(opts._[0]) : null;
  const results = [];
  const ok = (name, pass, detail = "") => results.push({ name, pass, detail });
  if (!file || !existsSync(file)) {
    console.error("用法：backup-ops.mjs pre-restore <备份文件 .dump|.dump.enc> [--check-target]");
    return 2;
  }
  const mode = statSync(file).mode & 0o777;
  ok("备份文件权限 600", !(mode & 0o077), `实际 ${mode.toString(8)}`);
  const actualSha = sha256File(file);
  const shaFile = `${file}.sha256`;
  ok(".sha256 校验文件存在", existsSync(shaFile));
  if (existsSync(shaFile)) {
    const expected = readFileSync(shaFile, "utf8").trim().split(/\s+/)[0];
    ok(".sha256 与文件一致", expected === actualSha);
  }
  const manifestFile = `${file}.manifest`;
  ok(".manifest 清单存在", existsSync(manifestFile));
  let manifest = {};
  if (existsSync(manifestFile)) {
    manifest = Object.fromEntries(readFileSync(manifestFile, "utf8").split("\n")
      .filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    ok("清单 sha256 一致", manifest.sha256 === actualSha);
    ok("清单 bytes 一致", Number(manifest.bytes) === statSync(file).size,
      `清单 ${manifest.bytes} / 实际 ${statSync(file).size}`);
    ok("清单 file 名一致", manifest.file === basename(file));
    ok("清单 encrypted 标记与后缀一致",
      (manifest.encrypted === "yes") === file.endsWith(".enc"));
  }
  // 归档可读性：.enc 先解密到 600 临时文件；有 pg_restore 则 --list 预检，
  // 无则至少校验自定义格式魔数 PGDMP 并明确提示未做完整预检。
  let plain = file; let tmpPlain = null;
  if (file.endsWith(".enc")) {
    const passFile = process.env.BACKUP_ENCRYPTION_PASSPHRASE_FILE;
    const passphrase = passFile ? readFileSync(passFile, "utf8").trim()
      : process.env.BACKUP_ENCRYPTION_PASSPHRASE;
    ok("加密备份口令已提供", Boolean(passphrase));
    if (passphrase) {
      tmpPlain = join(tmpdir(), `llx-prerestore-${randomUUID()}.dump`);
      const dec = spawnSync("openssl",
        ["enc", "-d", "-aes-256-cbc", "-pbkdf2", "-iter", "200000",
          "-in", file, "-out", tmpPlain, "-pass", "env:BACKUP_ENCRYPTION_PASSPHRASE"],
        { env: { ...process.env, BACKUP_ENCRYPTION_PASSPHRASE: passphrase }, encoding: "utf8" });
      ok("加密备份可解密（口令正确）", dec.status === 0);
      if (dec.status === 0) { try { chmodSync(tmpPlain, 0o600); } catch { /* ignore */ } plain = tmpPlain; }
    }
  }
  if (plain && existsSync(plain)) {
    const head = readFileSync(plain).subarray(0, 5).toString("latin1");
    ok("归档为 PostgreSQL 自定义格式（PGDMP）", head === "PGDMP");
    const list = spawnSync("pg_restore", ["--list", plain], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (list.error?.code === "ENOENT") {
      ok("pg_restore --list 预检", false, "本机无 pg_restore，未做完整预检，恢复前须在装有 PG 客户端的机器复检");
    } else {
      ok("pg_restore --list 预检", list.status === 0);
      if (list.status === 0 && manifest.archive_entries && manifest.archive_entries !== "unknown") {
        const entries = list.stdout.split("\n").filter((l) => l && !l.startsWith(";")).length;
        ok("归档条目数与清单一致", entries === Number(manifest.archive_entries),
          `清单 ${manifest.archive_entries} / 实际 ${entries}`);
      }
    }
  }
  if (tmpPlain) rmSync(tmpPlain, { force: true });
  // 目标库检查（可选，只读查询）：生产拒绝、版本、运行时角色预建、迁移数
  const url = process.env.DATABASE_URL;
  if (url) {
    let host = "";
    try { host = new URL(url).hostname.toLowerCase(); } catch { /* below */ }
    ok("目标主机不在生产拒绝名单", Boolean(host) && !hostDenied(host), host || "无法解析 DATABASE_URL");
    ok("NODE_ENV 非 production", process.env.NODE_ENV !== "production");
    if (opts["check-target"] && host && !hostDenied(host)) {
      const u = new URL(url);
      const env = { ...process.env, PGHOST: u.hostname, PGPORT: u.port || "5432",
        PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password),
        PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, "")) };
      const q = spawnSync("psql", ["-v", "ON_ERROR_STOP=1", "-At", "-c",
        "SELECT current_setting('server_version') || '|' || " +
        "(SELECT count(*) FROM pg_roles WHERE rolname IN ('llx_app','llx_platform','llx_monitor')) || '|' || " +
        "COALESCE(to_regclass('public._prisma_migrations')::text, 'no-table')"],
        { env, encoding: "utf8" });
      if (q.error?.code === "ENOENT") ok("目标库只读查询", false, "本机无 psql");
      else if (q.status !== 0) ok("目标库只读查询", false, "连接/查询失败（详情不打印凭据）");
      else {
        const [version, roles, migrationsTable] = q.stdout.trim().split("|");
        let migrations = "no-table（空库）";
        if (migrationsTable !== "no-table") {
          const mq = spawnSync("psql", ["-v", "ON_ERROR_STOP=1", "-At", "-c",
            "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL"],
            { env, encoding: "utf8" });
          migrations = mq.status === 0 ? mq.stdout.trim() : "查询失败";
        }
        ok("目标库 PostgreSQL 版本", /^1[6-9]\.|^[2-9]\d\./.test(version), version);
        ok("运行时角色已预建（llx_app/llx_platform/llx_monitor）", roles === "3",
          `已存在 ${roles}/3；缺失时先跑 scripts/db-init.sql 再恢复，否则 RLS 策略引用角色会中断恢复`);
        ok("目标库当前已应用迁移数（记录）", true, migrations);
      }
    }
  } else {
    ok("DATABASE_URL 已设置（目标确认）", false, "未设置：只能做文件侧检查");
  }
  for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.name}${r.detail ? `（${r.detail}）` : ""}`);
  const failed = results.filter((r) => !r.pass).length;
  console.log(failed
    ? `恢复前检查未通过（${failed} 项 FAIL）：不要执行恢复，先处理上述问题。`
    : "恢复前检查全部通过。仍须：停止 API/Worker、备份目标库现状、CONFIRM_RESTORE=yes 后用 db-restore.sh 恢复，恢复后重跑 db-init.sql 收敛授权。");
  return failed ? 1 : 0;
}

// ---------- offsite-sim：异地 S3 模拟 ----------
async function offsiteSim(opts) {
  const file = opts._[0] ? resolve(opts._[0]) : listBackups(backupDir(opts))[0]?.path;
  if (!file || !existsSync(file)) { console.error("无可上传的备份文件"); return 2; }
  const { createMockS3Server } = await import("./lib/mock-s3.mjs");
  const { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand,
    DeleteObjectCommand, ListObjectsV2Command } = await import("@aws-sdk/client-s3");
  const accessKeyId = "MOCKACCESSKEYLOCAL01";
  const secretAccessKey = "mock-secret-for-local-test-only-0123456789";
  const bucket = "llx-store-backup-offsite-sim";
  const mock = await createMockS3Server({ accessKeyId, secretAccessKey, region: "auto" });
  try {
    const client = new S3Client({ region: "auto", endpoint: mock.endpoint, forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey } });
    const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
    const prefix = `backups/${stamp}/`;
    const uploaded = [];
    for (const suffix of ["", ".sha256", ".manifest"]) {
      const local = `${file}${suffix}`;
      if (!existsSync(local)) { console.error(`缺少 ${local}，异地副本必须含校验文件与清单`); return 1; }
      const key = `${prefix}${basename(local)}`;
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: readFileSync(local) }));
      const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      if (head.ContentLength !== statSync(local).size) throw new Error(`Head 大小不一致：${key}`);
      uploaded.push(key);
    }
    // 下载回读并比对哈希，证明异地副本可取回验真
    const got = await client.send(new GetObjectCommand({ Bucket: bucket, Key: uploaded[0] }));
    const body = Buffer.from(await got.Body.transformToByteArray());
    const roundTrip = createHash("sha256").update(body).digest("hex") === sha256File(file);
    if (!roundTrip) throw new Error("异地模拟下载回读哈希不一致");
    // 保留清理模拟：预置过期/近期对象，按日期前缀删除过期、保留近期
    const oldKey = "backups/20200101/llx-store-old.dump.enc";
    const recentKey = `backups/${stamp}/llx-store-recent.dump.enc`;
    for (const k of [oldKey, recentKey]) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: k, Body: Buffer.from("sim") }));
    }
    const listed = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: "backups/" }));
    const keys = (listed.Contents ?? []).map((o) => o.Key);
    const retentionDays = Number(opts.days ?? process.env.BACKUP_RETENTION_DAYS ?? 14);
    const cutoff = new Date(Date.now() - retentionDays * 86400_000)
      .toISOString().slice(0, 10).replaceAll("-", "");
    let deleted = 0;
    for (const key of keys) {
      const datePart = key.split("/")[1] ?? "";
      if (/^\d{8}$/.test(datePart) && datePart < cutoff) {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
        deleted += 1;
      }
    }
    const after = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: "backups/" }));
    const afterKeys = (after.Contents ?? []).map((o) => o.Key);
    if (afterKeys.includes(oldKey) || !afterKeys.includes(recentKey)) {
      throw new Error("异地保留清理模拟结果不正确");
    }
    // 负测：错误密钥必须被拒绝
    const bad = new S3Client({ region: "auto", endpoint: mock.endpoint, forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey: "wrong-secret-wrong-secret-wrong" } });
    let rejected = false;
    try { await bad.send(new HeadObjectCommand({ Bucket: bucket, Key: uploaded[0] })); }
    catch { rejected = true; }
    if (!rejected) throw new Error("错误密钥未被模拟 S3 拒绝");
    console.log(`异地 S3 模拟通过：上传 ${uploaded.length} 个对象（备份+校验+清单）到 ${prefix}，` +
      `Head 大小一致，下载回读 SHA-256 一致；保留清理删除过期 ${deleted} 个、保留近期；错误密钥被拒绝。`);
    console.log("注意：这是 127.0.0.1 本地模拟，不证明真实异地对象存储、桶策略、生命周期与跨地域复制已联调。");
    return 0;
  } finally { await mock.close(); }
}

// ---------- run：自动化入口 ----------
async function run(opts) {
  const dir = backupDir(opts);
  ensurePrivateDir(dir);
  const lockPath = join(dir, ".backup.lock");
  let lockFd;
  try { lockFd = openSync(lockPath, "wx", 0o600); }
  catch {
    console.error(`已有备份在运行（锁文件 ${lockPath}）；确认无进程后手动删除锁再重试。`);
    return 2;
  }
  const started = Date.now();
  try {
    writeFileSync(lockFd, `${process.pid} ${new Date().toISOString()}\n`);
    // 首跑认领标记：目录为空或只有本工具文件（锁/历史/告警）时写入
    // .llx-backup-dir，否则 db-backup.sh 会因“非空无标记”跳过清理、
    // retention 也会拒绝。目录已有其他文件时不认领（防误删业务目录）。
    const marker = join(dir, ".llx-backup-dir");
    if (!existsSync(marker)) {
      const own = new Set([".backup.lock", basename(historyFile(opts)), basename(alertFile(opts))]);
      const others = readdirSync(dir).filter((n) => !own.has(n));
      if (others.length === 0) {
        writeFileSync(marker, "llx-store backup directory\n", { mode: 0o600 });
      } else {
        console.error(`警告：备份目录 ${dir} 非空且无标记，未认领；保留清理将被拒绝，请人工确认后放置 .llx-backup-dir。`);
      }
    }
    const backup = spawnSync("bash", [join(scriptDir, "db-backup.sh")],
      { env: { ...process.env, BACKUP_DIR: dir, BACKUP_RETENTION_DAYS: "0" },
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    process.stdout.write(backup.stdout ?? "");
    process.stderr.write(backup.stderr ?? "");
    if (backup.status !== 0) {
      appendHistory(opts, { status: "failure", stage: "db-backup", exitCode: backup.status,
        durationMs: Date.now() - started });
      ensurePrivateDir(dirname(alertFile(opts)));
      writeFileSync(alertFile(opts),
        `LLX Store 备份失败 ${new Date().toISOString()}（db-backup.sh exit=${backup.status}）。请查调度日志。\n`,
        { mode: 0o600 });
      return backup.status || 1;
    }
    const newest = listBackups(dir)[0];
    appendHistory(opts, { status: "success", file: newest?.name ?? null,
      bytes: newest ? statSync(newest.path).size : null,
      sha256: newest ? sha256File(newest.path) : null,
      durationMs: Date.now() - started });
    const retentionCode = retention(opts);
    if (retentionCode !== 0) return retentionCode;
    if (process.env.BACKUP_OFFSITE_SIM === "yes") {
      const simCode = await offsiteSim({ ...opts, _: newest ? [newest.path] : [] });
      appendHistory(opts, { status: simCode === 0 ? "offsite-sim-success" : "offsite-sim-failure" });
      if (simCode !== 0) return simCode;
    }
    return check(opts);
  } finally {
    try { closeSync(lockFd); } catch { /* ignore */ }
    try { unlinkSync(lockPath); } catch { /* ignore */ }
  }
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const opts = parseArgs(rest);
  switch (cmd) {
    case "run": return run(opts);
    case "record": {
      if (!["success", "failure"].includes(opts.status)) {
        console.error("record 需要 --status success|failure"); return 2;
      }
      const file = appendHistory(opts, { status: opts.status, file: opts.file ?? null,
        note: opts.note ?? null });
      console.log(`历史已记录：${file}`); return 0;
    }
    case "history": {
      const limit = Number(opts.limit ?? 20);
      for (const h of readHistory(opts).slice(-limit)) console.log(JSON.stringify(h));
      return 0;
    }
    case "check": return check(opts);
    case "retention": return retention(opts);
    case "bundle-manifest": return bundleManifest(opts);
    case "pre-restore": return preRestore(opts);
    case "offsite-sim": return offsiteSim(opts);
    default:
      console.error("用法：backup-ops.mjs run|record|history|check|retention|bundle-manifest|pre-restore|offsite-sim");
      return 2;
  }
}
process.exit(await main(process.argv.slice(2)));
