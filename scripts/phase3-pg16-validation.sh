#!/usr/bin/env bash
# 迁移一致性隔离 PostgreSQL 16 验证（禁止生产）：
#   A 全新库 db-init -> 全部迁移（当前 48）-> db-init 收敛 -> 幂等重跑
#   B 43 迁移状态 -> 哨兵数据 -> 升级全部 -> db-init
#   C 44 迁移状态 -> 哨兵数据 -> 升级全部 -> db-init
#   D 43 状态加密备份（backup-ops run + 异地 S3 模拟）
#     -> 恢复前检查 -> 预建角色 -> 恢复 -> 43 核对 -> 升级全部 -> db-init
#   E 全部迁移（48）状态加密备份 -> 异地 S3 模拟 -> 恢复到新库
#     -> 48 核对/哨兵/幂等重跑 -> db-init
# 每条终态路径均校验 RLS 与三运行时角色权限（llx_app/llx_platform/
# llx_monitor），含 llx_app 实登录负测与租户上下文隔离实测。
# 全程本机临时集群（127.0.0.1 随机端口、合成口令、结束删除），
# 不连接任何生产主机；db-backup/db-restore 的生产拒绝规则照常生效。
#
# 口径：默认验证仓库全部迁移，且要求迁移文件数 = SHA-256 清单登记数
# （node scripts/verify-migration-checksums.mjs --list 逐条枚举）；
# 新增迁移未登记清单或清单漂移直接失败，不再固定旧子集（如 45）。
# PHASE3_MIGRATION_COUNT 仅供历史子集复演，设为小于总数时明确提示
# “子集验证，不代表全量”，终态对象断言按子集跳过未达迁移的部分。
#
# 前置：PATH 中有 PostgreSQL 16 的 postgres/initdb/psql/pg_dump/pg_restore
# 与 Node >=20；仓库依赖已安装（prisma 引擎与 @aws-sdk/client-s3 可用，
# 异地 S3 模拟需要后者）。以 root 运行时自动用 nobody 用户跑 postgres
# （postgres 拒绝 root）。
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
REPO="$PWD"

for tool in postgres initdb psql pg_dump pg_restore node openssl; do
  command -v "$tool" >/dev/null 2>&1 || { echo "缺少 $tool" >&2; exit 2; }
done
PG_VERSION="$(postgres --version)"
case "$PG_VERSION" in
  *" 16."*) ;;
  *) echo "要求 PostgreSQL 16，实际：$PG_VERSION" >&2; exit 2 ;;
esac
echo "PostgreSQL: $PG_VERSION / psql: $(psql --version) / node: $(node -v)"

echo "== 迁移校验清单枚举（文件与清单必须全覆盖一致）"
node scripts/verify-migration-checksums.mjs --list
ALL_MIGRATIONS="$(ls apps/api/prisma/migrations | grep -vc migration_lock)"
TOTAL_MIGRATIONS="${PHASE3_MIGRATION_COUNT:-$ALL_MIGRATIONS}"
if [[ "$TOTAL_MIGRATIONS" -gt "$ALL_MIGRATIONS" ]]; then
  echo "FAIL PHASE3_MIGRATION_COUNT=$TOTAL_MIGRATIONS 大于仓库迁移数 $ALL_MIGRATIONS" >&2
  exit 2
fi
if [[ "$TOTAL_MIGRATIONS" -lt "$ALL_MIGRATIONS" ]]; then
  echo "警告：子集验证前 $TOTAL_MIGRATIONS/$ALL_MIGRATIONS 个迁移，不代表全量一致性"
else
  echo "迁移口径：全量 $TOTAL_MIGRATIONS 个（与清单登记数一致）"
fi
# 子集口径时仍逐一核对前 N 项哈希（全量时上方 --list 已全覆盖校验）。
python3 - "$TOTAL_MIGRATIONS" <<'PYEOF'
import hashlib, pathlib, sys
limit = int(sys.argv[1])
manifest = {}
for line in pathlib.Path("scripts/migration-sha256-manifest.txt").read_text().splitlines():
    if line and not line.startswith("#"):
        h, rel = line.split("  ", 1); manifest[rel] = h
migs = sorted(d.name for d in pathlib.Path("apps/api/prisma/migrations").iterdir()
              if d.is_dir())[:limit]
assert len(migs) == limit, f"迁移不足 {limit}"
for name in migs:
    rel = f"apps/api/prisma/migrations/{name}/migration.sql"
    actual = hashlib.sha256(pathlib.Path(rel).read_bytes()).hexdigest()
    assert manifest.get(rel) == actual, f"清单不一致: {rel}"
print(f"前 {limit} 个迁移 SHA-256 与清单一致")
PYEOF

WORK="$(mktemp -d "${TMPDIR:-/tmp}/llx-phase3-pg16-XXXXXX")"
# /tmp 为小 tmpfs 时请设 TMPDIR 到大磁盘目录（如 workspace 隐藏目录），结束自动删除
PORT=$(( (RANDOM % 20000) + 30000 ))
ADMIN_PW="phase3-admin-$(openssl rand -hex 12)"
APP_PW="phase3-app-$(openssl rand -hex 12)"
PLATFORM_PW="phase3-platform-$(openssl rand -hex 12)"
MONITOR_PW="phase3-monitor-$(openssl rand -hex 12)"
BACKUP_PW="phase3-backup-passphrase-$(openssl rand -hex 16)"
export LLX_APP_PASSWORD="$APP_PW" LLX_PLATFORM_PASSWORD="$PLATFORM_PW" LLX_MONITOR_PASSWORD="$MONITOR_PW"

run_pg() { # postgres 服务端命令：root 时降权 nobody
  if [[ "$(id -u)" -eq 0 ]]; then
    runuser -u nobody -- env HOME="$WORK" LD_LIBRARY_PATH="${LD_LIBRARY_PATH:-}" \
      PATH="$PATH" "$@"
  else "$@"; fi
}
cleanup() {
  run_pg pg_ctl -D "$WORK/data" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT
mkdir -p "$WORK/data" "$WORK/sock" "$WORK/backups43" "$WORK/backups48"
if [[ "$(id -u)" -eq 0 ]]; then chown -R nobody:nogroup "$WORK"; fi
chmod 700 "$WORK"

echo "== 初始化隔离集群 127.0.0.1:$PORT（fsync=off 仅测试加速）"
printf '%s' "$ADMIN_PW" > "$WORK/pwfile"; chmod 600 "$WORK/pwfile"
if [[ "$(id -u)" -eq 0 ]]; then chown nobody:nogroup "$WORK/pwfile"; fi
run_pg initdb -D "$WORK/data" -U llx --auth=scram-sha-256 --pwfile="$WORK/pwfile" >/dev/null
run_pg pg_ctl -D "$WORK/data" -l "$WORK/pg.log" -w \
  -o "-p $PORT -h 127.0.0.1 -k $WORK/sock -c fsync=off" start >/dev/null
rm -f "$WORK/pwfile"

url() { printf 'postgresql://llx:%s@127.0.0.1:%s/%s' "$ADMIN_PW" "$PORT" "$1"; }
psql_db() { # db sql（迁移/管理员角色）
  PGPASSWORD="$ADMIN_PW" psql -h 127.0.0.1 -p "$PORT" -U llx -d "$1" \
    -v ON_ERROR_STOP=1 -At -c "$2"
}
psql_app() { # db sql（llx_app 实登录）
  PGPASSWORD="$APP_PW" psql -h 127.0.0.1 -p "$PORT" -U llx_app -d "$1" \
    -v ON_ERROR_STOP=1 -At -c "$2"
}
db_init() { # db
  PGPASSWORD="$ADMIN_PW" psql -h 127.0.0.1 -p "$PORT" -U llx -d "$1" \
    -v ON_ERROR_STOP=1 -q \
    -c '\getenv llx_app_password LLX_APP_PASSWORD' \
    -c '\getenv llx_platform_password LLX_PLATFORM_PASSWORD' \
    -c '\getenv llx_monitor_password LLX_MONITOR_PASSWORD' \
    -v llx_migration_role=llx -f scripts/db-init.sql >/dev/null
}
migrate() { # db [schema]
  DATABASE_URL="$(url "$1")" npx prisma migrate deploy \
    --schema "${2:-$WORK/prisma-full/schema.prisma}" >/dev/null
}
assert_eq() { # label expected actual
  if [[ "$2" != "$3" ]]; then echo "FAIL $1：期望 $2，实际 $3" >&2; exit 1; fi
  echo "PASS $1 = $3"
}
migration_count() { psql_db "$1" "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL"; }
latest_migration() { psql_db "$1" "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name DESC LIMIT 1"; }
table_count() { psql_db "$1" "SELECT count(*) FROM pg_tables WHERE schemaname='public'"; }
rls_count() { psql_db "$1" "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relrowsecurity AND c.relforcerowsecurity"; }
role_flags() { psql_db "$1" "SELECT count(*) FROM pg_roles WHERE rolname IN ('llx_app','llx_platform','llx_monitor') AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication"; }
make_subset() { # count dir
  mkdir -p "$2/migrations"
  cp apps/api/prisma/schema.prisma "$2/schema.prisma"
  cp apps/api/prisma/migrations/migration_lock.toml "$2/migrations/"
  ls apps/api/prisma/migrations | grep -v migration_lock | sort | head -n "$1" |
    while IFS= read -r m; do cp -r "apps/api/prisma/migrations/$m" "$2/migrations/"; done
  assert_eq "子集 $1 迁移数" "$1" "$(ls "$2/migrations" | grep -vc migration_lock)"
}
insert_sentinel() { # db tenant-id slug
  psql_db "$1" "INSERT INTO \"Tenant\" (id, slug, name, mode, \"updatedAt\") VALUES ('$2','$3','Phase3 Shop','INDEPENDENT', now())" >/dev/null
  psql_db "$1" "INSERT INTO \"Category\" (id, \"tenantId\", slug, name, \"updatedAt\") VALUES ('$2-cat','$2','sentinel-cat','Sentinel', now())" >/dev/null
}
# 终态 RLS/角色权限断言：db label tenant-id（哨兵租户，含 Category 行）
assert_rls_roles() {
  local db="$1" label="$2" tenant="$3"
  assert_eq "$label 三运行时角色最小属性" "3" "$(role_flags "$db")"
  assert_eq "$label llx_app 迁移表权限数" "0" \
    "$(psql_db "$db" "SELECT has_table_privilege('llx_app','public.\"_prisma_migrations\"','SELECT')::int + has_table_privilege('llx_app','public.\"_prisma_migrations\"','INSERT')::int + has_table_privilege('llx_app','public.\"_prisma_migrations\"','UPDATE')::int + has_table_privilege('llx_app','public.\"_prisma_migrations\"','DELETE')::int + has_table_privilege('llx_app','public.\"_prisma_migrations\"','TRUNCATE')::int")"
  assert_eq "$label llx_monitor 业务表权限表数" "0" \
    "$(psql_db "$db" "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p') AND (has_table_privilege('llx_monitor',c.oid,'SELECT') OR has_table_privilege('llx_monitor',c.oid,'INSERT') OR has_table_privilege('llx_monitor',c.oid,'UPDATE') OR has_table_privilege('llx_monitor',c.oid,'DELETE'))")"
  assert_eq "$label llx_platform 可 DELETE 表数" "0" \
    "$(psql_db "$db" "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p') AND has_table_privilege('llx_platform',c.oid,'DELETE')")"
  assert_eq "$label llx_app 建表权限(public)" "f" \
    "$(psql_db "$db" "SELECT has_schema_privilege('llx_app','public','CREATE')")"
  if [[ "$TOTAL_MIGRATIONS" -ge 47 ]]; then
    # 47 号迁移限权：UserAvatarAsset 仅 SELECT/INSERT/UPDATE，db-init 重跑不得补 DELETE
    assert_eq "$label UserAvatarAsset llx_app 权限 S/I/U/D" "true,true,true,false" \
      "$(psql_db "$db" "SELECT has_table_privilege('llx_app','public.\"UserAvatarAsset\"','SELECT') || ',' || has_table_privilege('llx_app','public.\"UserAvatarAsset\"','INSERT') || ',' || has_table_privilege('llx_app','public.\"UserAvatarAsset\"','UPDATE') || ',' || has_table_privilege('llx_app','public.\"UserAvatarAsset\"','DELETE')")"
    assert_eq "$label UserAvatarAsset FORCE RLS" "t" \
      "$(psql_db "$db" "SELECT c.relrowsecurity AND c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='UserAvatarAsset'")"
    assert_eq "$label UserAvatarAsset 策略数" "3" \
      "$(psql_db "$db" "SELECT count(*) FROM pg_policies WHERE schemaname='public' AND tablename='UserAvatarAsset'")"
    if psql_app "$db" "DELETE FROM \"UserAvatarAsset\"" >/dev/null 2>&1; then
      echo "FAIL $label llx_app 可 DELETE UserAvatarAsset" >&2; exit 1
    fi
    echo "PASS $label llx_app DELETE UserAvatarAsset 被拒绝"
  fi
  if [[ "$TOTAL_MIGRATIONS" -ge 48 ]]; then
    assert_eq "$label 44-48 枚举/列对象" "4" \
      "$(psql_db "$db" "SELECT (EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid WHERE t.typname='TenantMemberRole' AND e.enumlabel='FINANCE_READONLY'))::int + ((SELECT count(*) FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid WHERE t.typname='PaymentProviderType' AND e.enumlabel IN ('ALIPAY','WECHAT_PAY')) = 2)::int + (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='Notification' AND column_name='category'))::int + (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='Refund' AND column_name='stateVersion'))::int")"
  fi
  # llx_app 实登录负测与租户隔离实测
  if psql_app "$db" "SELECT count(*) FROM _prisma_migrations" >/dev/null 2>&1; then
    echo "FAIL $label llx_app 可读 _prisma_migrations" >&2; exit 1
  fi
  echo "PASS $label llx_app 读迁移表被拒绝"
  if psql_app "$db" "CREATE TABLE public.llx_probe (id int)" >/dev/null 2>&1; then
    echo "FAIL $label llx_app 可建表" >&2; exit 1
  fi
  echo "PASS $label llx_app 建表被拒绝"
  assert_eq "$label 无租户上下文哨兵 Category 可见数" "0" \
    "$(psql_app "$db" "SELECT count(*) FROM \"Category\" WHERE slug='sentinel-cat'")"
  assert_eq "$label 本租户上下文哨兵 Category 可见数" "1" \
    "$(PGPASSWORD="$APP_PW" psql -h 127.0.0.1 -p "$PORT" -U llx_app -d "$db" -v ON_ERROR_STOP=1 -At \
      -c "SELECT set_config('app.current_tenant_id','$tenant',false)" \
      -c "SELECT count(*) FROM \"Category\" WHERE slug='sentinel-cat'" | tail -n 1)"
  assert_eq "$label 他租户上下文哨兵 Category 可见数" "0" \
    "$(PGPASSWORD="$APP_PW" psql -h 127.0.0.1 -p "$PORT" -U llx_app -d "$db" -v ON_ERROR_STOP=1 -At \
      -c "SELECT set_config('app.current_tenant_id','other-tenant',false)" \
      -c "SELECT count(*) FROM \"Category\" WHERE slug='sentinel-cat'" | tail -n 1)"
  echo "$label 表 $(table_count "$db")；FORCE RLS $(rls_count "$db")；最新 $(latest_migration "$db")"
}

make_subset "$TOTAL_MIGRATIONS" "$WORK/prisma-full"

echo "== A 全新库：db-init -> $TOTAL_MIGRATIONS 迁移 -> db-init"
psql_db postgres "CREATE DATABASE llx_fresh" >/dev/null
db_init llx_fresh
migrate llx_fresh
db_init llx_fresh
assert_eq "A 已应用迁移" "$TOTAL_MIGRATIONS" "$(migration_count llx_fresh)"
insert_sentinel llx_fresh phase3-tenant-a phase3-shop-a
assert_rls_roles llx_fresh A phase3-tenant-a
migrate llx_fresh
db_init llx_fresh
assert_eq "A 重复迁移+db-init 后仍" "$TOTAL_MIGRATIONS" "$(migration_count llx_fresh)"
assert_rls_roles llx_fresh "A(幂等后)" phase3-tenant-a

for base in 43 44; do
  echo "== 准备 $base 迁移子集并升级（路径 $([[ $base == 43 ]] && echo B || echo C)）"
  make_subset "$base" "$WORK/prisma$base"
  db="llx_up$base"
  psql_db postgres "CREATE DATABASE $db" >/dev/null
  db_init "$db"
  migrate "$db" "$WORK/prisma$base/schema.prisma"
  db_init "$db"
  assert_eq "$base 升级前迁移" "$base" "$(migration_count "$db")"
  echo "$base 升级前最新：$(latest_migration "$db")"
  insert_sentinel "$db" "phase3-tenant-$base" "phase3-shop-$base"
  migrate "$db"
  db_init "$db"
  assert_eq "$base 升级后迁移" "$TOTAL_MIGRATIONS" "$(migration_count "$db")"
  assert_eq "$base 哨兵租户保留" "1" \
    "$(psql_db "$db" "SELECT count(*) FROM \"Tenant\" WHERE slug='phase3-shop-$base'")"
  assert_rls_roles "$db" "$base->${TOTAL_MIGRATIONS}" "phase3-tenant-$base"
done

echo "== D 43 状态加密备份（自动化+异地 S3 模拟）-> 恢复 -> 升级 $TOTAL_MIGRATIONS"
psql_db postgres "CREATE DATABASE llx_src43" >/dev/null
db_init llx_src43
migrate llx_src43 "$WORK/prisma43/schema.prisma"
db_init llx_src43
insert_sentinel llx_src43 phase3-tenant-d phase3-shop-d
assert_eq "D 源库迁移" "43" "$(migration_count llx_src43)"

DATABASE_URL="$(url llx_src43)" BACKUP_DIR="$WORK/backups43" \
  BACKUP_REQUIRE_ENCRYPTION=yes BACKUP_ENCRYPTION_PASSPHRASE="$BACKUP_PW" \
  BACKUP_OFFSITE_SIM=yes BACKUP_RETENTION_DAYS=14 BACKUP_KEEP_MIN=3 \
  node scripts/backup-ops.mjs run
BACKUP_FILE="$(find "$WORK/backups43" -maxdepth 1 -name '*.dump.enc' | head -n 1)"
[[ -n "$BACKUP_FILE" ]] || { echo "FAIL D 未生成加密备份" >&2; exit 1; }
if find "$WORK/backups43" -maxdepth 1 -name '*.dump' | grep -q .; then
  echo "FAIL D 加密后残留明文" >&2; exit 1
fi
echo "PASS D 加密备份无明文残留：$(basename "$BACKUP_FILE")（$(stat -c%s "$BACKUP_FILE") 字节）"
node scripts/backup-ops.mjs history --dir "$WORK/backups43"
node scripts/backup-ops.mjs bundle-manifest "$WORK/backups43" --write --fix-permissions
node scripts/backup-ops.mjs bundle-manifest "$WORK/backups43"

psql_db postgres "CREATE DATABASE llx_restored43" >/dev/null
db_init llx_restored43
echo "-- D 恢复前检查（目标角色已预建）"
DATABASE_URL="$(url llx_restored43)" BACKUP_ENCRYPTION_PASSPHRASE="$BACKUP_PW" \
  node scripts/backup-ops.mjs pre-restore "$BACKUP_FILE" --check-target
echo "-- D 执行恢复"
CONFIRM_RESTORE=yes DATABASE_URL="$(url llx_restored43)" \
  BACKUP_REQUIRE_MANIFEST=yes BACKUP_ENCRYPTION_PASSPHRASE="$BACKUP_PW" \
  bash scripts/db-restore.sh "$BACKUP_FILE"
db_init llx_restored43
assert_eq "D 恢复后迁移（43 状态）" "43" "$(migration_count llx_restored43)"
assert_eq "D 恢复后哨兵租户" "1" \
  "$(psql_db llx_restored43 "SELECT count(*) FROM \"Tenant\" WHERE slug='phase3-shop-d'")"
migrate llx_restored43
db_init llx_restored43
assert_eq "D 恢复后升级迁移" "$TOTAL_MIGRATIONS" "$(migration_count llx_restored43)"
assert_eq "D 升级后哨兵租户保留" "1" \
  "$(psql_db llx_restored43 "SELECT count(*) FROM \"Tenant\" WHERE slug='phase3-shop-d'")"
assert_rls_roles llx_restored43 D phase3-tenant-d

echo "== E $TOTAL_MIGRATIONS 状态加密备份 -> 异地 S3 模拟 -> 恢复新库核对"
# 源库用 A 全新终态（含哨兵）；备份后显式再跑一次 offsite-sim 枚举证据
DATABASE_URL="$(url llx_fresh)" BACKUP_DIR="$WORK/backups48" \
  BACKUP_REQUIRE_ENCRYPTION=yes BACKUP_ENCRYPTION_PASSPHRASE="$BACKUP_PW" \
  BACKUP_OFFSITE_SIM=yes BACKUP_RETENTION_DAYS=14 BACKUP_KEEP_MIN=3 \
  node scripts/backup-ops.mjs run
BACKUP48_FILE="$(find "$WORK/backups48" -maxdepth 1 -name '*.dump.enc' | head -n 1)"
[[ -n "$BACKUP48_FILE" ]] || { echo "FAIL E 未生成加密备份" >&2; exit 1; }
if find "$WORK/backups48" -maxdepth 1 -name '*.dump' | grep -q .; then
  echo "FAIL E 加密后残留明文" >&2; exit 1
fi
echo "PASS E 加密备份无明文残留：$(basename "$BACKUP48_FILE")（$(stat -c%s "$BACKUP48_FILE") 字节）"
node scripts/backup-ops.mjs offsite-sim "$BACKUP48_FILE" --dir "$WORK/backups48"
node scripts/backup-ops.mjs history --dir "$WORK/backups48"
node scripts/backup-ops.mjs bundle-manifest "$WORK/backups48" --write --fix-permissions
node scripts/backup-ops.mjs bundle-manifest "$WORK/backups48"

psql_db postgres "CREATE DATABASE llx_restored48" >/dev/null
db_init llx_restored48
echo "-- E 恢复前检查（目标角色已预建）"
DATABASE_URL="$(url llx_restored48)" BACKUP_ENCRYPTION_PASSPHRASE="$BACKUP_PW" \
  node scripts/backup-ops.mjs pre-restore "$BACKUP48_FILE" --check-target
echo "-- E 执行恢复"
CONFIRM_RESTORE=yes DATABASE_URL="$(url llx_restored48)" \
  BACKUP_REQUIRE_MANIFEST=yes BACKUP_ENCRYPTION_PASSPHRASE="$BACKUP_PW" \
  bash scripts/db-restore.sh "$BACKUP48_FILE"
db_init llx_restored48
assert_eq "E 恢复后迁移" "$TOTAL_MIGRATIONS" "$(migration_count llx_restored48)"
assert_eq "E 恢复后哨兵租户" "1" \
  "$(psql_db llx_restored48 "SELECT count(*) FROM \"Tenant\" WHERE slug='phase3-shop-a'")"
migrate llx_restored48
db_init llx_restored48
assert_eq "E 恢复后重复迁移幂等" "$TOTAL_MIGRATIONS" "$(migration_count llx_restored48)"
assert_rls_roles llx_restored48 E phase3-tenant-a

echo "== 负测：生产主机名恢复拒绝"
if CONFIRM_RESTORE=yes DATABASE_URL="postgresql://llx:x@shop.example.com:5432/llx" \
    bash scripts/db-restore.sh "$BACKUP48_FILE" >/dev/null 2>&1; then
  echo "FAIL 生产主机名恢复未被拒绝" >&2; exit 1
fi
echo "PASS 生产主机名恢复被拒绝"

echo "迁移一致性 PG16 验证全部通过（A 全新 $TOTAL_MIGRATIONS / B 43 升级 / C 44 升级 / D 43 备份恢复后升级 / E $TOTAL_MIGRATIONS 备份+S3 模拟恢复）。"
echo "说明：隔离小数据、fsync=off、S3 为 127.0.0.1 模拟，不代表生产 RTO 或真实异地联调；未连接生产。"
