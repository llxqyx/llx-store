#!/usr/bin/env node
/**
 * LLX Store 安装向导。
 *
 * 用法：
 *   npm run install:wizard            交互式填写，生成 .env 并给出下一步命令
 *   node scripts/install-wizard.mjs --check   只检查环境与现有 .env，不写文件
 *   node scripts/install-wizard.mjs --yes --domain shop.example.com \
 *     --suffix example.com --admin-email owner@example.com
 *
 * 向导只生成配置文件，不连接数据库、不改 DNS、不签发证书。
 * 数据库初始化仍走 scripts/db-fresh-install.sh，泛域名与证书见
 * docs/泛域名与自动SSL教程.md。生成的密钥只写入 .env（权限 600），
 * 终端不回显。
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const checkOnly = args.includes("--check");
const yes = args.includes("--yes");

function checkEnvironment() {
  const problems = [];
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 20) problems.push(`Node.js 需要 20 或更高，当前 ${process.versions.node}`);
  for (const file of ["package.json", "apps/api/prisma/schema.prisma", "scripts/db-init.sql", ".env.example"]) {
    if (!existsSync(file)) problems.push(`缺少 ${file}，请在源码根目录运行向导`);
  }
  return problems;
}

function parseEnv(text) {
  const out = {};
  for (const line of text.split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

const problems = checkEnvironment();
if (problems.length) {
  console.error("环境检查未通过：");
  for (const p of problems) console.error(`- ${p}`);
  process.exit(1);
}
console.log(`环境检查通过：Node ${process.versions.node}，源码完整。`);

if (checkOnly) {
  if (!existsSync(".env")) {
    console.log("尚未生成 .env。运行 npm run install:wizard 开始安装。");
    process.exit(0);
  }
  const env = parseEnv(readFileSync(".env", "utf8"));
  const required = ["DATABASE_URL", "APP_DATABASE_URL", "REDIS_URL", "WORKER_INTERNAL_SECRET", "DATA_ENCRYPTION_KEY", "STORAGE_SIGNING_KEY", "AUTH_HASH_KEY"];
  const missing = required.filter((k) => !env[k] || env[k].includes("replace"));
  console.log(missing.length ? `.env 缺少或未填写：${missing.join("、")}` : ".env 必填项齐全。");
  console.log(`主站域名：${env.PUBLIC_STOREFRONT_URL ?? "未设置"}；分站后缀：${env.DOMAIN_SYSTEM_SUFFIX ?? "未设置"}；泛域名证书就绪：${env.WILDCARD_SSL_READY ?? "false"}`);
  process.exit(missing.length ? 1 : 0);
}

if (existsSync(".env") && !args.includes("--force")) {
  console.error("已存在 .env，向导不会覆盖。确认要重新生成时加 --force（旧文件请先自行备份）。");
  process.exit(1);
}

let answers = {
  domain: flag("domain") ?? "shop.example.com",
  suffix: flag("suffix") ?? "example.com",
  adminEmail: flag("admin-email") ?? "owner@example.com",
  dbHost: flag("db-host") ?? "127.0.0.1",
  dbName: flag("db-name") ?? "llx_store",
  wildcardSsl: flag("wildcard-ssl") ?? "false",
};

if (!yes) {
  const rl = createInterface({ input: stdin, output: stdout });
  const ask = async (label, fallback) => {
    const value = (await rl.question(`${label} [${fallback}]：`)).trim();
    return value || fallback;
  };
  console.log("\n按提示填写，括号内为默认值，直接回车采用默认值。\n");
  answers.domain = await ask("主站域名（不带 https://）", answers.domain);
  answers.suffix = await ask("分站二级域名后缀（分站为 前缀.后缀）", answers.suffix);
  answers.adminEmail = await ask("总部管理员邮箱", answers.adminEmail);
  answers.dbHost = await ask("PostgreSQL 地址", answers.dbHost);
  answers.dbName = await ask("数据库名", answers.dbName);
  answers.wildcardSsl = await ask("泛解析与通配符证书是否已在反向代理装好（true/false）", answers.wildcardSsl);
  rl.close();
}

const domain = answers.domain.replace(/^https?:\/\//, "").replace(/\/$/, "");
const secret = () => randomBytes(32).toString("base64url");
const dbPassword = () => randomBytes(24).toString("base64url");
const migrationPassword = dbPassword();
const appPassword = dbPassword();
const platformPassword = dbPassword();
const monitorPassword = dbPassword();
const adminPassword = randomBytes(12).toString("base64url");
const workerSecret = secret();

const env = `# LLX Store 配置（安装向导生成，勿提交到代码仓库）
NODE_ENV=production
DATABASE_URL=postgresql://llx:${migrationPassword}@${answers.dbHost}:5432/${answers.dbName}
APP_DATABASE_URL=postgresql://llx_app:${appPassword}@${answers.dbHost}:5432/${answers.dbName}
PLATFORM_DATABASE_URL=postgresql://llx_platform:${platformPassword}@${answers.dbHost}:5432/${answers.dbName}
MONITOR_DATABASE_URL=postgresql://llx_monitor:${monitorPassword}@${answers.dbHost}:5432/${answers.dbName}
PLATFORM_DB_PASSWORD=${platformPassword}
MONITOR_DB_PASSWORD=${monitorPassword}
REDIS_URL=redis://127.0.0.1:6379
API_HOST=127.0.0.1
API_PORT=4000
WORKER_INTERNAL_SECRET=${workerSecret}
DATA_ENCRYPTION_KEY=${secret()}
DATA_ENCRYPTION_KEY_ID=k1
STORAGE_SIGNING_KEY=${secret()}
AUTH_HASH_KEY=${secret()}
CORS_ORIGINS=https://${domain}
ALLOW_DEV_TENANT_HEADER=false
EXPOSE_DEV_AUTH_TOKENS=false
COOKIE_SECURE=true
TRUST_PROXY=false
TRUSTED_PROXIES=127.0.0.1
LOG_LEVEL=info
EMAIL_MOCK=false
STORAGE_MOCK=false
LOCAL_STORAGE_DIR=./storage
PUBLIC_STOREFRONT_URL=https://${domain}
PUBLIC_API_URL=https://${domain}
REQUIRE_ADMIN_MFA=true
WEBAUTHN_RP_ID=${domain}
WEBAUTHN_RP_NAME=LLX Store
WEBAUTHN_ORIGIN=https://${domain}
PLATFORM_ADMIN_EMAIL=${answers.adminEmail}
PLATFORM_ADMIN_PASSWORD=${adminPassword}
NEXT_PUBLIC_API_URL=https://${domain}
NEXT_PUBLIC_TENANT_SLUG=main
ADMIN_BASE_PATH=/admin
DOMAIN_SYSTEM_SUFFIX=${answers.suffix}
WILDCARD_SSL_READY=${answers.wildcardSsl === "true" ? "true" : "false"}
UPLOAD_SCAN_REQUIRED=false
UPLOAD_IMAGE_REENCODE=true
`;

writeFileSync(".env", env, { mode: 0o600 });
chmodSync(".env", 0o600);
// Worker 只持有内部密钥与受限监控连接（生产注入业务连接串会被拒绝启动）
const workerEnv = [
  "NODE_ENV=production",
  "REDIS_URL=redis://127.0.0.1:6379",
  "API_INTERNAL_URL=http://127.0.0.1:4000",
  `WORKER_INTERNAL_SECRET=${workerSecret}`,
  `MONITOR_DATABASE_URL=postgresql://llx_monitor:${monitorPassword}@${answers.dbHost}:5432/${answers.dbName}`,
  "WORKER_ID=llx-worker-1",
  "WORKER_CONCURRENCY=5",
  "",
].join("\n");
writeFileSync("worker.env", workerEnv, { mode: 0o600 });
chmodSync("worker.env", 0o600);

console.log(`
已生成 .env 与 worker.env（权限 600，密钥未在终端显示）。

总部管理员：${answers.adminEmail}
管理员初始密码已写入 .env 的 PLATFORM_ADMIN_PASSWORD，首次登录后请立即修改并绑定双因素认证。

接下来按顺序执行：
  1. 准备 PostgreSQL 16+ 与 Redis 7，创建数据库 ${answers.dbName}，
     并为迁移账号 llx 设置 .env 中 DATABASE_URL 对应的密码。
  2. npm ci
  3. npm run db:fresh-install && npm run bootstrap:main
  4. NEXT_PUBLIC_TENANT_SLUG=main NEXT_PUBLIC_API_URL=https://${domain} ADMIN_BASE_PATH=/admin npm run build
  5. 分别启动 API、Worker、前台（3000）、后台（3100），
     反向代理把 /v1 与 /health 转到 API、/admin 转到后台、其余转到前台。
  6. 分站泛域名 *.${answers.suffix} 的解析与通配符证书按
     docs/泛域名与自动SSL教程.md 配置，装好后把 WILDCARD_SSL_READY 改为 true 并重启 API。

检查配置随时运行：node scripts/install-wizard.mjs --check
`);
