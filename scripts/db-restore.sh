#!/usr/bin/env bash
# LLX Store 数据库恢复（PostgreSQL 自定义格式，支持 .dump 与 .dump.enc）。
#
# 用法：
#   CONFIRM_RESTORE=yes \
#   DATABASE_URL=postgresql://user:pass@127.0.0.1:5432/llx_store_restore \
#     bash scripts/db-restore.sh ./backups/llx-store-YYYYMMDD-HHMMSS-<pid>.dump.enc
#
# 环境变量：
#   DATABASE_URL                    必填。目标库连接串，不打印、不进进程参数。
#   CONFIRM_RESTORE=yes             必填。恢复会覆盖目标库同名对象，默认拒绝。
#   BACKUP_ENCRYPTION_PASSPHRASE    恢复 .enc 备份时必填（或用下面的文件变量）。
#   BACKUP_ENCRYPTION_PASSPHRASE_FILE  从文件读取口令，文件优先。
#   BACKUP_DENY_HOSTS               额外拒绝的主机名，逗号分隔，支持 *.example.com。
#   ALLOW_MISSING_CHECKSUM=yes      备份旁无 .sha256 时仍恢复（不推荐）。
#   BACKUP_REQUIRE_MANIFEST=yes     要求 .manifest 清单存在且哈希一致。
# 清单存在时一律核对其中 sha256 与备份实际哈希；恢复前先以
# pg_restore --list 预检归档可读，预检失败时目标库保持未动。
#
# 生产保护（无覆盖开关）：目标主机为 example.com、*.example.com、*.example.com、
# llx-server 或命中 BACKUP_DENY_HOSTS 时一律拒绝；NODE_ENV=production 时拒绝。
# 生产恢复必须走单独批准的变更流程，不得用本脚本绕过。
set -euo pipefail
umask 077

: "${DATABASE_URL:?请先设置 DATABASE_URL}"
backup_file="${1:?用法：scripts/db-restore.sh <备份文件 .dump 或 .dump.enc>}"

if [[ ! -f "$backup_file" ]]; then
  printf '备份文件不存在：%s\n' "$backup_file" >&2
  exit 1
fi

# ---- 生产主机名保护 -------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib/pg-env.sh
source "$SCRIPT_DIR/lib/pg-env.sh"

DB_HOST="$(llx_parse_host "$DATABASE_URL")" || {
  printf '拒绝恢复：无法从 DATABASE_URL 解析主机名（仅支持 postgresql:// 或 postgres:// 连接串）。\n' >&2
  exit 3
}
llx_guard_production_host "$DB_HOST" "恢复" "no-override" || exit 3

# ---- 确认与校验 -----------------------------------------------------------
printf '警告：恢复会覆盖目标数据库（主机 %s）中的同名对象。\n' "$DB_HOST"
printf '请确认目标是隔离恢复环境，并已停止 API 与 Worker。\n'
if [[ "${CONFIRM_RESTORE:-}" != "yes" ]]; then
  printf '未执行恢复。确认后请设置 CONFIRM_RESTORE=yes 重新运行。\n' >&2
  exit 2
fi
command -v pg_restore >/dev/null 2>&1 || {
  printf '未找到 pg_restore，请先安装与目标库大版本匹配的 PostgreSQL 客户端工具。\n' >&2
  exit 2
}

if [[ -f "$backup_file.sha256" ]]; then
  ( cd "$(dirname "$backup_file")" && sha256sum --check "$(basename "$backup_file").sha256" )
elif [[ "${ALLOW_MISSING_CHECKSUM:-}" == "yes" ]]; then
  printf '警告：无 .sha256 校验文件，因 ALLOW_MISSING_CHECKSUM=yes 继续。\n' >&2
else
  printf '拒绝恢复：缺少 %s.sha256。如确知来源可信，设置 ALLOW_MISSING_CHECKSUM=yes。\n' \
    "$backup_file" >&2
  exit 2
fi

# ---- 清单核对（如存在） ---------------------------------------------------
if [[ -f "$backup_file.manifest" ]]; then
  manifest_sha256="$(awk -F= '$1 == "sha256" {print $2}' "$backup_file.manifest" | head -n 1)"
  actual_sha256="$(sha256sum "$backup_file" | awk '{print $1}')"
  if [[ -z "$manifest_sha256" || "$manifest_sha256" != "$actual_sha256" ]]; then
    printf '拒绝恢复：备份清单 .manifest 中的 sha256 与备份文件不一致。\n' >&2
    exit 2
  fi
  printf '备份清单哈希核对通过。\n'
elif [[ "${BACKUP_REQUIRE_MANIFEST:-}" == "yes" ]]; then
  printf '拒绝恢复：缺少 %s.manifest（BACKUP_REQUIRE_MANIFEST=yes）。\n' "$backup_file" >&2
  exit 2
fi

# ---- 解密（如需） ---------------------------------------------------------
restore_input="$backup_file"
tmp_plain=""
cleanup() { if [[ -n "$tmp_plain" ]]; then rm -f "$tmp_plain"; fi; }
trap cleanup EXIT
if [[ "$backup_file" == *.enc ]]; then
  command -v openssl >/dev/null 2>&1 || {
    printf '恢复加密备份需要 openssl。\n' >&2; exit 2; }
  PASSPHRASE=""
  if [[ -n "${BACKUP_ENCRYPTION_PASSPHRASE_FILE:-}" ]]; then
    [[ -f "$BACKUP_ENCRYPTION_PASSPHRASE_FILE" ]] || {
      printf '口令文件不存在：%s\n' "$BACKUP_ENCRYPTION_PASSPHRASE_FILE" >&2; exit 2; }
    PASSPHRASE="$(cat "$BACKUP_ENCRYPTION_PASSPHRASE_FILE")"
  elif [[ -n "${BACKUP_ENCRYPTION_PASSPHRASE:-}" ]]; then
    PASSPHRASE="$BACKUP_ENCRYPTION_PASSPHRASE"
  fi
  [[ -n "$PASSPHRASE" ]] || {
    printf '恢复 .enc 备份须设置 BACKUP_ENCRYPTION_PASSPHRASE 或 BACKUP_ENCRYPTION_PASSPHRASE_FILE。\n' >&2
    exit 2; }
  tmp_plain="$(mktemp "${TMPDIR:-/tmp}/llx-restore-XXXXXX.dump")"
  chmod 600 "$tmp_plain"
  BACKUP_ENCRYPTION_PASSPHRASE="$PASSPHRASE" openssl enc -d -aes-256-cbc -pbkdf2 \
    -iter 200000 -in "$backup_file" -out "$tmp_plain" \
    -pass env:BACKUP_ENCRYPTION_PASSPHRASE
  unset PASSPHRASE BACKUP_ENCRYPTION_PASSPHRASE
  restore_input="$tmp_plain"
fi

# 恢复前预检归档可读，避免 --clean 已删对象后才发现归档损坏。
if ! pg_restore --list "$restore_input" >/dev/null 2>&1; then
  printf '拒绝恢复：备份归档无法读取（pg_restore --list 失败），目标库未被修改。\n' >&2
  exit 2
fi

# 连接串解析为 libpq 环境变量，密码不出现在进程参数中。
llx_setup_pg_env "$DATABASE_URL" || exit 3
pg_restore --dbname="$PGDATABASE" \
  --clean --if-exists --no-owner --no-acl --exit-on-error "$restore_input"
printf '恢复完成。下一步：重跑 scripts/db-init.sql 收敛运行时账号授权（备份为 --no-acl），\n'
printf '再运行迁移状态检查、健康检查并抽查关键数据（店铺/订单/支付退款/审计连续性）。\n'
