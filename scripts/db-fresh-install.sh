#!/usr/bin/env bash
# LLX Store 全新安装一键脚本：前置检查 → 预建 llx_app/llx_platform →
# Prisma 迁移 → 重跑 db-init 收敛 → 角色/RLS 验证。
#
# 为什么必须先预建角色：历史迁移存在无条件 GRANT ... TO llx_app，
# 全新库无该角色时迁移会在历史迁移处失败并留下 failed migration，
# 后续前向迁移无法补救。本脚本在迁移前做角色存在性前置检查，
# 缺失即提前报错，绝不先跑迁移再补救。
#
# 必填环境变量（密码只经环境变量注入，不写进脚本/仓库/命令历史）：
#   ADMIN_DATABASE_URL     数据库管理员连接串（建议超级用户，指向目标库）
#   DATABASE_URL           迁移角色连接串（Prisma migrate 使用，拥有业务表）
#   APP_DATABASE_URL       llx_app 运行时连接串（密码须与 LLX_APP_PASSWORD 一致）
#   PLATFORM_DATABASE_URL  llx_platform 连接串（密码须与 LLX_PLATFORM_PASSWORD 一致）
#   LLX_APP_PASSWORD       llx_app 强密码（>=16 位）
#   LLX_PLATFORM_PASSWORD  llx_platform 强密码（>=16 位，与 app 密码不同）
#   MONITOR_DATABASE_URL   llx_monitor 连接串（Worker 专用受限监控角色）
#   LLX_MONITOR_PASSWORD   llx_monitor 强密码（>=16 位，与上两者不同）
# 可选：
#   LLX_MIGRATION_ROLE     迁移角色名（默认取 DATABASE_URL 的用户名）
#
# 安全边界：命中生产拒绝名单的主机一律拒绝（无覆盖开关）；
# 本脚本只做全新安装/幂等重跑，不删除任何数据、不改 pg_hba。
set -euo pipefail

cd "$(dirname "$0")/.."
# shellcheck source=lib/pg-env.sh
source scripts/lib/pg-env.sh

fail() { printf '前置检查失败：%s\n' "$1" >&2; exit 2; }

# ── 前置检查 1：工具与必填变量 ──────────────────────────────────────
command -v psql >/dev/null 2>&1 || fail '缺少 psql 客户端'
command -v node >/dev/null 2>&1 || fail '缺少 Node.js（>=20）'
command -v npm >/dev/null 2>&1 || fail '缺少 npm'
for var in ADMIN_DATABASE_URL DATABASE_URL APP_DATABASE_URL \
           PLATFORM_DATABASE_URL MONITOR_DATABASE_URL \
           LLX_APP_PASSWORD LLX_PLATFORM_PASSWORD LLX_MONITOR_PASSWORD; do
  [[ -n "${!var:-}" ]] || fail "缺少环境变量 $var"
done

# ── 前置检查 2：密码强度与占位值 ────────────────────────────────────
check_password() {
  local name="$1" value="$2"
  [[ ${#value} -ge 16 ]] || fail "$name 少于 16 位"
  case "$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]')" in
    *change_me*|*replace-with*|*请替换*) fail "$name 仍是占位值" ;;
  esac
}
check_password LLX_APP_PASSWORD "$LLX_APP_PASSWORD"
check_password LLX_PLATFORM_PASSWORD "$LLX_PLATFORM_PASSWORD"
check_password LLX_MONITOR_PASSWORD "$LLX_MONITOR_PASSWORD"
[[ "$LLX_APP_PASSWORD" != "$LLX_PLATFORM_PASSWORD" ]] \
  || fail 'LLX_APP_PASSWORD 与 LLX_PLATFORM_PASSWORD 不得相同（角色分离）'
[[ "$LLX_MONITOR_PASSWORD" != "$LLX_APP_PASSWORD" \
   && "$LLX_MONITOR_PASSWORD" != "$LLX_PLATFORM_PASSWORD" ]] \
  || fail 'LLX_MONITOR_PASSWORD 不得与 app/platform 密码相同（角色分离）'

# ── 前置检查 3：连接串可解析、目标库一致、非生产主机 ────────────────
url_field() { # url field(host|dbname|username)
  node -e '
    const url = new URL(process.argv[1]);
    if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") process.exit(3);
    const field = process.argv[2];
    if (field === "host") console.log(url.searchParams.get("host") || decodeURIComponent(url.hostname));
    else if (field === "dbname") console.log(decodeURIComponent(url.pathname.replace(/^\//, "")));
    else if (field === "username") console.log(decodeURIComponent(url.username));
  ' "$1" "$2" 2>/dev/null || fail "连接串无法解析（仅支持 postgresql://）：$3"
}
ADMIN_HOST="$(llx_parse_host "$ADMIN_DATABASE_URL")" || fail 'ADMIN_DATABASE_URL 无法解析主机'
llx_guard_production_host "$ADMIN_HOST" '全新安装' no-override
ADMIN_DB="$(url_field "$ADMIN_DATABASE_URL" dbname ADMIN_DATABASE_URL)"
for var in DATABASE_URL APP_DATABASE_URL PLATFORM_DATABASE_URL MONITOR_DATABASE_URL; do
  host="$(llx_parse_host "${!var}")" || fail "$var 无法解析主机"
  llx_guard_production_host "$host" '全新安装' no-override
  db="$(url_field "${!var}" dbname "$var")"
  [[ "$db" == "$ADMIN_DB" ]] || fail "$var 的数据库名与 ADMIN_DATABASE_URL 不一致"
done
APP_USER="$(url_field "$APP_DATABASE_URL" username APP_DATABASE_URL)"
PLATFORM_USER="$(url_field "$PLATFORM_DATABASE_URL" username PLATFORM_DATABASE_URL)"
[[ "$APP_USER" == 'llx_app' ]] || fail 'APP_DATABASE_URL 的用户名必须是 llx_app'
[[ "$PLATFORM_USER" == 'llx_platform' ]] || fail 'PLATFORM_DATABASE_URL 的用户名必须是 llx_platform'
MONITOR_USER="$(url_field "$MONITOR_DATABASE_URL" username MONITOR_DATABASE_URL)"
[[ "$MONITOR_USER" == 'llx_monitor' ]] || fail 'MONITOR_DATABASE_URL 的用户名必须是 llx_monitor'
MIGRATION_ROLE="${LLX_MIGRATION_ROLE:-$(url_field "$DATABASE_URL" username DATABASE_URL)}"
[[ -n "$MIGRATION_ROLE" ]] || fail '无法确定迁移角色，请设置 LLX_MIGRATION_ROLE'

# ── 前置检查 4：管理员可连接、迁移角色存在 ──────────────────────────
llx_setup_pg_env "$ADMIN_DATABASE_URL"
psql -v ON_ERROR_STOP=1 -Atc 'SELECT 1' >/dev/null \
  || fail '管理员连接失败，请检查 ADMIN_DATABASE_URL 与数据库状态'
role_exists="$(psql -v ON_ERROR_STOP=1 -Atc \
  "SELECT count(*) FROM pg_roles WHERE rolname = '$MIGRATION_ROLE'")"
[[ "$role_exists" == '1' ]] \
  || fail "迁移角色 $MIGRATION_ROLE 不存在：请先创建目标数据库与迁移角色"

run_db_init() {
  # 密码经 psql \getenv 从环境变量读入，不进入进程参数。
  psql -v ON_ERROR_STOP=1 \
    -c '\getenv llx_app_password LLX_APP_PASSWORD' \
    -c '\getenv llx_platform_password LLX_PLATFORM_PASSWORD' \
    -c '\getenv llx_monitor_password LLX_MONITOR_PASSWORD' \
    -v llx_migration_role="$MIGRATION_ROLE" \
    -f scripts/db-init.sql
}

printf '== 1/4 预建 llx_app / llx_platform / llx_monitor（db-init） ==\n'
run_db_init

# ── 前置检查 5：迁移前角色必须已存在（历史迁移无条件 GRANT 依赖） ──
for role in llx_app llx_platform llx_monitor; do
  exists="$(psql -v ON_ERROR_STOP=1 -Atc \
    "SELECT count(*) FROM pg_roles WHERE rolname = '$role'")"
  [[ "$exists" == '1' ]] || fail "角色 $role 预建失败，禁止继续迁移"
done
printf '角色前置检查通过：llx_app、llx_platform、llx_monitor 已存在，迁移角色 %s\n' "$MIGRATION_ROLE"

printf '== 2/4 执行 Prisma 迁移 ==\n'
DATABASE_URL="$DATABASE_URL" npm run db:migrate:deploy

printf '== 3/4 重跑 db-init 收敛授权与平台策略 ==\n'
run_db_init

printf '== 4/4 验证角色属性与 RLS 覆盖 ==\n'
psql -v ON_ERROR_STOP=1 -At <<'SQL'
SELECT 'role:' || rolname || ' login=' || rolcanlogin
       || ' super=' || rolsuper || ' bypassrls=' || rolbypassrls
FROM pg_roles WHERE rolname IN ('llx_app', 'llx_platform', 'llx_monitor') ORDER BY rolname;
SELECT 'monitor_table_privileges:' || count(*) FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND (has_table_privilege('llx_monitor', c.oid, 'SELECT')
       OR has_table_privilege('llx_monitor', c.oid, 'INSERT')
       OR has_table_privilege('llx_monitor', c.oid, 'UPDATE')
       OR has_table_privilege('llx_monitor', c.oid, 'DELETE'));
SELECT 'rls_tables:' || count(*) FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r'
  AND c.relrowsecurity AND c.relforcerowsecurity;
SELECT 'tenant_domain_rls:' || relrowsecurity FROM pg_class
WHERE relname = 'TenantDomain';
SELECT 'app_delete_tenant_domain:'
       || has_table_privilege('llx_app', 'public."TenantDomain"', 'DELETE');
SELECT 'app_update_subscription_plan:'
       || has_column_privilege('llx_app', 'public."StoreSubscription"', 'planCode', 'UPDATE');
SELECT 'app_update_subscription_autorenew:'
       || has_column_privilege('llx_app', 'public."StoreSubscription"', 'autoRenew', 'UPDATE');
SQL

printf '全新安装完成。API 配置 APP_DATABASE_URL 与 PLATFORM_DATABASE_URL，Worker 只配置 MONITOR_DATABASE_URL，迁移/种子仍用 DATABASE_URL。\n'
