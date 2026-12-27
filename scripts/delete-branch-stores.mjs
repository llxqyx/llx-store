#!/usr/bin/env node
/**
 * 删除所有分店/分站，只保留主站（默认 slug=main）。
 *
 * 安全门禁（缺一不可，全部满足才执行删除）：
 * 1. 默认干跑：只列出将删除的店铺与各表行数，不改任何数据；
 * 2. 执行必须显式传 --execute --confirm DELETE-ALL-BRANCHES；
 * 3. 执行前先 pg_dump 全库备份到备份目录，备份失败立即中止；
 * 4. 主站 slug 必须存在且唯一，目标集合永不包含主站；
 * 5. 删除在单个事务内完成，结束校验只剩主站才提交。
 *
 * 删除范围：除主站外的全部 Tenant（含分站与商家店铺）及其
 * tenantId 关联数据、全部未开通的分站申请（含待付款，避免删完
 * 付款确认又建站）与分站订阅订单。用户账号、平台管理员、
 * 域名后缀池、套餐、域名策略保留；商家记录保留但解除店铺绑定
 * （可重新生成商家域名与后台）。--keep-merchant-shops 时保留
 * 商家店铺租户，只删分站。
 *
 * 连接：优先 ADMIN_DATABASE_URL（需能 pg_dump 且可设置
 * session_replication_role 的数据库管理员连接），否则 DATABASE_URL；
 * 也可用 --env-file 指定服务器 .env 路径读取。连接串不打印。
 *
 * 用法（服务器上）：
 *   node scripts/delete-branch-stores.mjs --env-file /path/.env
 *   node scripts/delete-branch-stores.mjs --env-file /path/.env \
 *     --execute --confirm DELETE-ALL-BRANCHES
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
function argValue(name, fallback = null) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}
const keepSlug = argValue("--keep", "main");
const execute = args.includes("--execute");
const confirm = argValue("--confirm", "");
const keepMerchantShops = args.includes("--keep-merchant-shops");
const backupDir = argValue("--backup-dir", "/root/llx-store-backups");
const envFile = argValue("--env-file", null);

if (execute && confirm !== "DELETE-ALL-BRANCHES") {
  console.error("拒绝执行：必须传 --confirm DELETE-ALL-BRANCHES");
  process.exit(2);
}
if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(keepSlug)) {
  console.error(`拒绝执行：主站标识不合法：${keepSlug}`);
  process.exit(2);
}

function readEnvFile(path) {
  const values = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!match) continue;
    values[match[1]] = match[2].replace(/^["']|["']$/g, "");
  }
  return values;
}
const fileEnv = envFile ? readEnvFile(envFile) : {};
const databaseUrl =
  process.env.ADMIN_DATABASE_URL
  ?? fileEnv.ADMIN_DATABASE_URL
  ?? process.env.DATABASE_URL
  ?? fileEnv.DATABASE_URL;
if (!databaseUrl) {
  console.error("拒绝执行：未找到 ADMIN_DATABASE_URL / DATABASE_URL（可用 --env-file 指定）");
  process.exit(2);
}

let url;
try {
  url = new URL(databaseUrl);
} catch {
  console.error("拒绝执行：数据库连接串格式不正确");
  process.exit(2);
}
const pgEnv = {
  ...process.env,
  // 管理员连接可用 Unix socket 形式 postgresql://postgres@/库名
  // （本机 peer 认证的超级用户，绕过 FORCE RLS 做全库备份）；
  // 主机名为空时走默认 socket 目录。
  PGHOST: url.searchParams.get("host") || url.hostname || "/var/run/postgresql",
  PGPORT: url.port || "5432",
  PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, "")),
  PGUSER: decodeURIComponent(url.username),
  PGPASSWORD: decodeURIComponent(url.password),
  PGSSLMODE: url.searchParams.get("sslmode") ?? process.env.PGSSLMODE ?? "prefer",
};

function psql(sql, { tuplesOnly = true } = {}) {
  const result = spawnSync(
    "psql",
    ["-v", "ON_ERROR_STOP=1", ...(tuplesOnly ? ["-At", "-F", "\t"] : []), "-c", sql],
    { env: pgEnv, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    throw new Error(`psql 执行失败：${(result.stderr || result.stdout || "").trim()}`);
  }
  return result.stdout.trim();
}

function psqlScript(script) {
  const result = spawnSync("psql", ["-v", "ON_ERROR_STOP=1", "-At", "-F", "\t"], {
    env: pgEnv,
    input: script,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`psql 脚本失败（事务已回滚）：${(result.stderr || result.stdout || "").trim()}`);
  }
  return result.stdout.trim();
}

const keepRows = psql(
  `SELECT id, slug, name, status FROM "Tenant" WHERE slug = '${keepSlug}'`,
);
if (!keepRows) {
  console.error(`拒绝执行：主站 slug=${keepSlug} 不存在，先确认主站标识`);
  process.exit(2);
}
const [keepId, , keepName] = keepRows.split("\n")[0].split("\t");
console.log(`保留主站：${keepName}（${keepSlug}，id=${keepId}）`);

const merchantShopFilter = keepMerchantShops
  ? `AND id NOT IN (SELECT "shopTenantId" FROM "Merchant" WHERE "shopTenantId" IS NOT NULL)`
  : "";
const targetWhere = `slug <> '${keepSlug}' ${merchantShopFilter}`;
const targets = psql(
  `SELECT id, slug, name, status, COALESCE("parentTenantId", '') FROM "Tenant" WHERE ${targetWhere} ORDER BY "createdAt"`,
);
const targetRows = targets ? targets.split("\n").map((line) => line.split("\t")) : [];
console.log(`将删除店铺 ${targetRows.length} 个${keepMerchantShops ? "（保留商家店铺）" : "（含商家店铺）"}：`);
for (const [, slug, name, status] of targetRows) {
  console.log(`  - ${name}（${slug}，${status}）`);
}
if (targetRows.length === 0) {
  console.log("没有需要删除的分店/分站，已是只剩主站状态。");
  process.exit(0);
}

const tenantIdTables = psql(
  `SELECT table_name FROM information_schema.columns
   WHERE table_schema = 'public' AND column_name = 'tenantId'
     AND table_name <> 'Tenant'
   ORDER BY table_name`,
).split("\n").filter(Boolean);

const targetIdsSql = `(SELECT id FROM "Tenant" WHERE ${targetWhere})`;
console.log("关联数据行数（将随店铺删除）：");
for (const table of tenantIdTables) {
  const count = psql(
    `SELECT count(*) FROM "${table}" WHERE "tenantId" IN ${targetIdsSql}`,
  );
  if (Number(count) > 0) console.log(`  ${table}: ${count}`);
}
for (const [label, sql] of [
  ["StoreApplication（分站申请，含待付款）",
    `SELECT count(*) FROM "StoreApplication"`],
  ["PlatformSubscriptionOrder（分站订阅订单）",
    `SELECT count(*) FROM "PlatformSubscriptionOrder" WHERE "tenantId" IN ${targetIdsSql} OR "applicationId" IS NOT NULL`],
  ["Merchant（解除店铺绑定，记录保留）",
    `SELECT count(*) FROM "Merchant" WHERE "shopTenantId" IN ${targetIdsSql}`],
]) {
  console.log(`  ${label}: ${psql(sql)}`);
}

if (!execute) {
  console.log("\n干跑结束，未修改任何数据。确认无误后加 --execute --confirm DELETE-ALL-BRANCHES 执行（执行前自动全库备份）。");
  process.exit(0);
}

mkdirSync(backupDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupPath = join(backupDir, `pre-delete-branches-${stamp}.sql.gz`);
console.log(`\n备份数据库到 ${backupPath} …`);
const dump = spawnSync(
  "bash",
  ["-c", `pg_dump --no-owner --no-privileges | gzip -c > '${backupPath.replace(/'/g, "'\\''")}'`],
  { env: pgEnv, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
);
if (dump.status !== 0 || !existsSync(backupPath) || statSync(backupPath).size < 1024) {
  console.error(`拒绝执行：备份失败，已中止删除。${(dump.stderr || "").trim()}`);
  process.exit(1);
}
console.log(`备份完成：${backupPath}（${statSync(backupPath).size} 字节）`);

const deleteStatements = tenantIdTables
  .map((table) => `DELETE FROM "${table}" WHERE "tenantId" IN (SELECT id FROM _delete_targets);`)
  .join("\n");
const script = `
BEGIN;
CREATE TEMP TABLE _delete_targets ON COMMIT DROP AS
  SELECT id FROM "Tenant" WHERE ${targetWhere};
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM _delete_targets WHERE id = '${keepId}') THEN
    RAISE EXCEPTION '目标集合包含主站，拒绝删除';
  END IF;
END $$;
SET LOCAL session_replication_role = replica;
UPDATE "Merchant"
   SET "shopTenantId" = NULL, hostname = NULL, "domainSuffix" = NULL
 WHERE "shopTenantId" IN (SELECT id FROM _delete_targets);
DELETE FROM "PlatformSubscriptionOrder"
 WHERE "tenantId" IN (SELECT id FROM _delete_targets)
    OR "applicationId" IS NOT NULL;
DELETE FROM "StoreApplication";
${deleteStatements}
UPDATE "Tenant" SET "parentTenantId" = NULL
 WHERE id = '${keepId}' AND "parentTenantId" IN (SELECT id FROM _delete_targets);
DELETE FROM "Tenant" WHERE id IN (SELECT id FROM _delete_targets);
SET LOCAL session_replication_role = origin;
DO $$
DECLARE remaining integer;
BEGIN
  SELECT count(*) INTO remaining FROM "Tenant" WHERE slug <> '${keepSlug}'
    ${keepMerchantShops
      ? `AND id NOT IN (SELECT "shopTenantId" FROM "Merchant" WHERE "shopTenantId" IS NOT NULL)`
      : ""};
  IF remaining <> 0 THEN
    RAISE EXCEPTION '删除后仍有 % 个非主站店铺，回滚', remaining;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "Tenant" WHERE id = '${keepId}') THEN
    RAISE EXCEPTION '主站丢失，回滚';
  END IF;
END $$;
COMMIT;
SELECT 'remaining_tenants', count(*) FROM "Tenant";
SELECT 'keep_slug', slug FROM "Tenant" WHERE id = '${keepId}';
`;
console.log("执行删除事务…");
console.log(psqlScript(script));
console.log(`删除完成：只保留主站 ${keepSlug}。备份在 ${backupPath}，如需回滚用该备份恢复。`);
