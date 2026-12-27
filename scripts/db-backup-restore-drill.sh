#!/usr/bin/env bash
# 数据库备份/恢复隔离演练：源库写入标记数据 -> 强制加密备份 ->
# 负测（无确认/错误口令/篡改校验/生产主机名均须拒绝且目标哨兵
# 数据完好）-> 恢复到目标库 -> 校验标记数据 -> 清理标记表。
# 只允许隔离环境使用，
# 生产主机名会被 db-backup.sh / db-restore.sh 直接拒绝。
#
# 用法：
#   DRILL_SOURCE_URL=postgresql://user:pass@127.0.0.1:5432/llx_drill_source \
#   DRILL_TARGET_URL=postgresql://user:pass@127.0.0.1:5432/llx_drill_target \
#   BACKUP_ENCRYPTION_PASSPHRASE='<至少32字符的演练口令>' \
#     bash scripts/db-backup-restore-drill.sh
#
# 要求：psql、pg_dump、pg_restore、openssl 已安装；源/目标为两个
# 不同的隔离数据库；目标库内容会被恢复覆盖，不得指向任何业务库。
set -euo pipefail
umask 077

: "${DRILL_SOURCE_URL:?请设置 DRILL_SOURCE_URL（隔离源库）}"
: "${DRILL_TARGET_URL:?请设置 DRILL_TARGET_URL（隔离目标库，将被覆盖）}"
: "${BACKUP_ENCRYPTION_PASSPHRASE:?请设置 BACKUP_ENCRYPTION_PASSPHRASE（演练口令，强制加密要求至少 32 字符）}"
if [[ "$DRILL_SOURCE_URL" == "$DRILL_TARGET_URL" ]]; then
  printf '源库与目标库不能相同。\n' >&2
  exit 2
fi
for tool in psql pg_dump pg_restore openssl sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || {
    printf '未找到 %s，请先安装 PostgreSQL 客户端工具与 openssl。\n' "$tool" >&2; exit 2; }
done

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib/pg-env.sh
source "$SCRIPT_DIR/lib/pg-env.sh"
# psql 以 libpq 环境变量连接源/目标库，切换目标时重新解析。
psql_source() { ( llx_setup_pg_env "$DRILL_SOURCE_URL" && psql "$@" ); }
psql_target() { ( llx_setup_pg_env "$DRILL_TARGET_URL" && psql "$@" ); }
DRILL_DIR="$(mktemp -d "${TMPDIR:-/tmp}/llx-db-drill-XXXXXX")"
MARKER="drill-$(date +%Y%m%d%H%M%S)-$$"
cleanup() {
  psql_source -v ON_ERROR_STOP=1 -q \
    -c 'DROP TABLE IF EXISTS llx_backup_drill_marker' >/dev/null 2>&1 || true
  psql_target -v ON_ERROR_STOP=1 -q \
    -c 'DROP TABLE IF EXISTS llx_backup_drill_marker' >/dev/null 2>&1 || true
  rm -rf "$DRILL_DIR"
}
trap cleanup EXIT

printf '[1/6] 源库写入标记数据 %s，目标库写入哨兵数据\n' "$MARKER"
psql_source -v ON_ERROR_STOP=1 -q \
  -c 'DROP TABLE IF EXISTS llx_backup_drill_marker' \
  -c 'CREATE TABLE llx_backup_drill_marker (id int PRIMARY KEY, marker text NOT NULL)' \
  -c "INSERT INTO llx_backup_drill_marker VALUES (1, '$MARKER'), (2, 'second-row')"
psql_target -v ON_ERROR_STOP=1 -q \
  -c 'DROP TABLE IF EXISTS llx_backup_drill_marker' \
  -c 'CREATE TABLE llx_backup_drill_marker (id int PRIMARY KEY, marker text NOT NULL)' \
  -c "INSERT INTO llx_backup_drill_marker VALUES (1, 'sentinel-before-restore')"

printf '[2/6] 强制加密备份源库\n'
backup_started="$(date +%s)"
BACKUP_REQUIRE_ENCRYPTION=yes DATABASE_URL="$DRILL_SOURCE_URL" BACKUP_DIR="$DRILL_DIR" BACKUP_RETENTION_DAYS=0 \
  bash "$SCRIPT_DIR/db-backup.sh"
backup_file="$(find "$DRILL_DIR" -maxdepth 1 -name '*.dump.enc' | head -n 1)"
[[ -n "$backup_file" && -f "$backup_file.sha256" && -f "$backup_file.manifest" ]] || {
  printf '加密备份、校验文件或清单未生成。\n' >&2; exit 1; }
backup_seconds=$(( $(date +%s) - backup_started ))
if find "$DRILL_DIR" -maxdepth 1 -name '*.dump' | grep -q .; then
  printf '加密备份后仍残留明文 .dump，演练失败。\n' >&2; exit 1
fi
printf '加密备份产物：%s（无明文残留）\n' "$(basename "$backup_file")"

printf '[3/6] 校验 SHA-256 与备份清单\n'
( cd "$DRILL_DIR" && sha256sum --check "$(basename "$backup_file").sha256" )
grep -q '^encrypted=yes$' "$backup_file.manifest" || {
  printf '备份清单未标记 encrypted=yes，演练失败。\n' >&2; exit 1; }

printf '[4/6] 负测：无确认/错误口令/篡改校验/生产主机名均须拒绝且目标哨兵完好\n'
expect_rejected() {
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then
    printf '负测失败：%s 本应被拒绝却成功。\n' "$name" >&2; exit 1
  fi
  printf '负测通过：%s 已拒绝。\n' "$name"
}
expect_rejected "无 CONFIRM_RESTORE" \
  env DATABASE_URL="$DRILL_TARGET_URL" bash "$SCRIPT_DIR/db-restore.sh" "$backup_file"
expect_rejected "错误解密口令" \
  env CONFIRM_RESTORE=yes DATABASE_URL="$DRILL_TARGET_URL" \
  BACKUP_ENCRYPTION_PASSPHRASE='wrong-passphrase-for-drill-000000' \
  bash "$SCRIPT_DIR/db-restore.sh" "$backup_file"
tampered="$DRILL_DIR/tampered.dump.enc"
cp "$backup_file" "$tampered"
cp "$backup_file.sha256" "$tampered.sha256"
printf 'x' >> "$tampered"
expect_rejected "篡改后校验不一致" \
  env CONFIRM_RESTORE=yes DATABASE_URL="$DRILL_TARGET_URL" \
  bash "$SCRIPT_DIR/db-restore.sh" "$tampered"
rm -f "$tampered" "$tampered.sha256"
expect_rejected "生产主机名恢复" \
  env CONFIRM_RESTORE=yes \
  DATABASE_URL='postgresql://drill:drill@shop.example.com:5432/llx_drill' \
  bash "$SCRIPT_DIR/db-restore.sh" "$backup_file"
sentinel="$(psql_target -v ON_ERROR_STOP=1 -At \
  -c 'SELECT marker FROM llx_backup_drill_marker WHERE id = 1')"
if [[ "$sentinel" != "sentinel-before-restore" ]]; then
  printf '负测后目标哨兵数据被破坏：%s\n' "$sentinel" >&2; exit 1
fi
printf '负测后目标哨兵数据完好。\n'

printf '[5/6] 恢复到目标库\n'
restore_started="$(date +%s)"
CONFIRM_RESTORE=yes DATABASE_URL="$DRILL_TARGET_URL" \
  bash "$SCRIPT_DIR/db-restore.sh" "$backup_file"

restore_seconds=$(( $(date +%s) - restore_started ))
printf '[6/6] 校验目标库标记数据\n'
restored="$(psql_target -v ON_ERROR_STOP=1 -At \
  -c 'SELECT marker FROM llx_backup_drill_marker WHERE id = 1')"
count="$(psql_target -v ON_ERROR_STOP=1 -At \
  -c 'SELECT count(*) FROM llx_backup_drill_marker')"
if [[ "$restored" != "$MARKER" || "$count" != "2" ]]; then
  printf '恢复校验失败：marker=%s count=%s，期望 marker=%s count=2\n' \
    "$restored" "$count" "$MARKER" >&2
  exit 1
fi
printf '演练通过：标记 %s 已恢复，行数 %s；备份约 %ss，恢复约 %ss（隔离小数据，不代表生产 RTO）。\n' \
  "$restored" "$count" "$backup_seconds" "$restore_seconds"
printf '说明：隔离演练不等于生产备份复演；生产备份仍须单独授权后在隔离环境复演。\n'
