#!/usr/bin/env bash
# LLX Store 数据库备份（PostgreSQL 自定义格式）。
#
# 用法：
#   DATABASE_URL=postgresql://user:pass@127.0.0.1:5432/llx_store \
#     bash scripts/db-backup.sh
#
# 环境变量：
#   DATABASE_URL                    必填。连接串只经环境传入，不打印、不进进程参数。
#   BACKUP_DIR                      备份目录，默认 ./backups（权限收紧为 700）。
#   BACKUP_RETENTION_DAYS           保留天数，默认 14；0 表示不清理旧备份。
#   BACKUP_ENCRYPTION_PASSPHRASE    设置后用 openssl AES-256-CBC(PBKDF2) 加密，
#                                   产物为 .dump.enc，明文备份随即删除。
#   BACKUP_ENCRYPTION_PASSPHRASE_FILE  从文件读取口令（与上者二选一，文件优先）。
#   BACKUP_DENY_HOSTS               额外拒绝的主机名，逗号分隔，支持 *.example.com。
#   ALLOW_PRODUCTION_BACKUP=yes     仅在已批准的生产备份窗口内显式设置，
#                                   否则拒绝生产主机名与 NODE_ENV=production。
#                                   生产窗口强制加密且口令至少 32 字符。
#   BACKUP_REQUIRE_ENCRYPTION=yes   强制加密（口令至少 32 字符），
#                                   未设口令时拒绝生成明文备份。
#
# 产物：llx-store-YYYYMMDD-HHMMSS-<pid>.dump[.enc] 及同名 .sha256 校验文件
# 与 .manifest 清单（大小/哈希/加密状态/归档条目数，不含主机与凭据；
# 清单应与备份分离保存，恢复时如存在会核对哈希）。
# 恢复见 scripts/db-restore.sh。备份文件含全部业务数据，必须加密异地保存。
set -euo pipefail
umask 077

: "${DATABASE_URL:?请先设置 DATABASE_URL}"

# ---- 生产主机名保护 -------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib/pg-env.sh
source "$SCRIPT_DIR/lib/pg-env.sh"

DB_HOST="$(llx_parse_host "$DATABASE_URL")" || {
  printf '拒绝备份：无法从 DATABASE_URL 解析主机名（仅支持 postgresql:// 或 postgres:// 连接串）。\n' >&2
  exit 3
}
llx_guard_production_host "$DB_HOST" "备份" "allow-override" || exit 3

# ---- 参数校验 -------------------------------------------------------------
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
if ! [[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]]; then
  printf 'BACKUP_RETENTION_DAYS 必须是非负整数，当前值无效。\n' >&2
  exit 2
fi
command -v pg_dump >/dev/null 2>&1 || {
  printf '未找到 pg_dump，请先安装与目标库大版本匹配的 PostgreSQL 客户端工具。\n' >&2
  exit 2
}

PASSPHRASE=""
if [[ -n "${BACKUP_ENCRYPTION_PASSPHRASE_FILE:-}" ]]; then
  [[ -f "$BACKUP_ENCRYPTION_PASSPHRASE_FILE" ]] || {
    printf '口令文件不存在：%s\n' "$BACKUP_ENCRYPTION_PASSPHRASE_FILE" >&2; exit 2; }
  PASSPHRASE="$(cat "$BACKUP_ENCRYPTION_PASSPHRASE_FILE")"
elif [[ -n "${BACKUP_ENCRYPTION_PASSPHRASE:-}" ]]; then
  PASSPHRASE="$BACKUP_ENCRYPTION_PASSPHRASE"
fi
REQUIRE_ENCRYPTION=0
if [[ "${BACKUP_REQUIRE_ENCRYPTION:-}" == "yes" || "${ALLOW_PRODUCTION_BACKUP:-}" == "yes" ]]; then
  REQUIRE_ENCRYPTION=1
fi
if [[ "$REQUIRE_ENCRYPTION" -eq 1 && -z "$PASSPHRASE" ]]; then
  printf '拒绝备份：已要求强制加密（BACKUP_REQUIRE_ENCRYPTION 或生产备份窗口），但未设置加密口令。\n' >&2
  exit 2
fi
if [[ -n "$PASSPHRASE" ]]; then
  command -v openssl >/dev/null 2>&1 || {
    printf '已设置加密口令但未找到 openssl，拒绝生成明文备份。\n' >&2; exit 2; }
  min_passphrase=16
  [[ "$REQUIRE_ENCRYPTION" -eq 1 ]] && min_passphrase=32
  if [[ ${#PASSPHRASE} -lt $min_passphrase ]]; then
    printf '加密口令至少 %s 个字符。\n' "$min_passphrase" >&2; exit 2
  fi
fi

BACKUP_DIR="${BACKUP_DIR:-./backups}"
# 保留清理只允许作用于本脚本认领过的目录（标记文件）：目录预先存在
# 且非空又无标记时（如 BACKUP_DIR 误配到业务目录），跳过清理防误删。
prune_allowed=1
if [[ -d "$BACKUP_DIR" && ! -f "$BACKUP_DIR/.llx-backup-dir" ]] && \
   [[ -n "$(ls -A "$BACKUP_DIR" 2>/dev/null)" ]]; then
  prune_allowed=0
  printf '警告：备份目录 %s 非空且无 .llx-backup-dir 标记，本次跳过保留清理。\n' "$BACKUP_DIR" >&2
fi
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR" 2>/dev/null || true
if [[ "$prune_allowed" -eq 1 ]]; then
  printf 'llx-store backup directory\n' > "$BACKUP_DIR/.llx-backup-dir"
  chmod 600 "$BACKUP_DIR/.llx-backup-dir" 2>/dev/null || true
fi

timestamp="$(date +%Y%m%d-%H%M%S)"
plain="$BACKUP_DIR/llx-store-$timestamp-$$.dump"
tmp_plain="$plain.partial"
cleanup() { rm -f "$tmp_plain"; }
trap cleanup EXIT

# 连接串解析为 libpq 环境变量，密码不出现在进程参数中。
llx_setup_pg_env "$DATABASE_URL" || exit 3
pg_dump \
  --format=custom --no-owner --no-acl --file="$tmp_plain"
mv "$tmp_plain" "$plain"
trap - EXIT

# 加密前验证归档可读并统计条目数；归档损坏时不产出“成功”备份。
archive_entries="unknown"
if command -v pg_restore >/dev/null 2>&1; then
  if ! archive_list="$(pg_restore --list "$plain" 2>/dev/null)"; then
    printf '备份归档校验失败（pg_restore --list 无法读取），已删除该备份。\n' >&2
    rm -f "$plain"
    exit 1
  fi
  archive_entries="$(printf '%s\n' "$archive_list" | grep -vc '^;' || true)"
  unset archive_list
fi

output="$plain"
if [[ -n "$PASSPHRASE" ]]; then
  output="$plain.enc"
  # 口令经环境变量传给 openssl，不进进程参数。
  BACKUP_ENCRYPTION_PASSPHRASE="$PASSPHRASE" openssl enc -aes-256-cbc -pbkdf2 \
    -iter 200000 -salt -in "$plain" -out "$output.partial" \
    -pass env:BACKUP_ENCRYPTION_PASSPHRASE
  mv "$output.partial" "$output"
  rm -f "$plain"
fi
unset PASSPHRASE BACKUP_ENCRYPTION_PASSPHRASE

# 校验文件只写文件名，便于在备份目录内 sha256sum --check。
( cd "$BACKUP_DIR" && sha256sum "$(basename "$output")" > "$(basename "$output").sha256" )
chmod 600 "$output" "$output.sha256" 2>/dev/null || true
output_sha256="$(awk '{print $1}' "$output.sha256")"
output_bytes="$(stat -c %s "$output" 2>/dev/null || stat -f %z "$output")"
{
  printf 'format_version=1\n'
  printf 'created_at_utc=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'file=%s\n' "$(basename "$output")"
  printf 'bytes=%s\n' "$output_bytes"
  printf 'sha256=%s\n' "$output_sha256"
  printf 'encrypted=%s\n' "$([[ "$output" == *.enc ]] && printf yes || printf no)"
  printf 'archive_entries=%s\n' "$archive_entries"
  printf 'pg_dump_version=%s\n' "$(pg_dump --version 2>/dev/null | head -n 1)"
} > "$output.manifest"
chmod 600 "$output.manifest" 2>/dev/null || true
printf '备份完成：%s\n' "$output"
printf '校验文件：%s.sha256\n' "$output"
printf '备份清单：%s.manifest（建议与备份分离保存）\n' "$output"

# ---- 保留策略 -------------------------------------------------------------
if [[ "$RETENTION_DAYS" -gt 0 && "$prune_allowed" -eq 1 ]]; then
  pruned=0
  while IFS= read -r -d '' old; do
    rm -f "$old" "$old.sha256" "$old.manifest"
    pruned=$((pruned + 1))
  done < <(find "$BACKUP_DIR" -maxdepth 1 -type f \
    \( -name 'llx-store-*.dump' -o -name 'llx-store-*.dump.enc' \) \
    -mtime "+$RETENTION_DAYS" -print0)
  if [[ "$pruned" -gt 0 ]]; then
    printf '按保留 %s 天策略清理旧备份 %s 份。\n' "$RETENTION_DAYS" "$pruned"
  fi
fi
