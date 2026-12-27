#!/usr/bin/env bash
set -euo pipefail

API_URL="${API_URL:-http://127.0.0.1:4000}"
STOREFRONT_URL="${STOREFRONT_URL:-http://127.0.0.1:3000}"
ADMIN_URL="${ADMIN_URL:-http://127.0.0.1:3100}"

check() {
  local name="$1"
  local url="$2"
  printf '检查 %s：%s\n' "$name" "$url"
  curl --fail --silent --show-error --max-time 10 "$url" >/dev/null
}

check "API 健康" "$API_URL/health"
check "API 就绪" "$API_URL/ready"
check "店铺前台" "$STOREFRONT_URL/"
check "管理后台" "$ADMIN_URL/"
printf '全部健康检查通过。\n'
