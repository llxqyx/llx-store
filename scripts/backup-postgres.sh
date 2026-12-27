#!/usr/bin/env bash
# 旧版入口（保留兼容）：一律委托 db-backup.sh，继承其生产主机名
# 保护、加密、SHA-256 与连接串不进进程参数等全部口径。
# 历史版本曾把含密码的连接串传给 pg_dump 参数且无生产保护，禁止恢复。
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
printf '提示：backup-postgres.sh 已委托 db-backup.sh 执行。\n' >&2
exec bash "$SCRIPT_DIR/db-backup.sh" "$@"
