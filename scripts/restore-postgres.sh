#!/usr/bin/env bash
# 旧版入口（保留兼容）：一律委托 db-restore.sh，继承其生产主机名
# 拒绝（无覆盖开关）、CONFIRM_RESTORE、SHA-256 必验与解密口径。
# 历史版本曾把含密码的连接串传给 pg_restore 参数且校验可选，禁止恢复。
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
printf '提示：restore-postgres.sh 已委托 db-restore.sh 执行。\n' >&2
exec bash "$SCRIPT_DIR/db-restore.sh" "$@"
