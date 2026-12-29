#!/usr/bin/env bash
# QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
# LLX Store 本地安全审计（只读，不连接生产、不修改文件）。
#
# 检查项：
#   1. npm audit 依赖漏洞（AUDIT_SKIP_NPM=1 可跳过，如离线环境）；
#   2. 源码硬编码秘密模式（只报告文件:行号，不回显匹配内容）；
#   3. 仓库内不应存在的真实 .env 文件；
#   4. .env.example 的生产不安全默认值；
#   5. docker-compose 端口是否只绑定回环地址；
#   6. 生产环境关键防护代码是否存在（Mock 支付/邮件、开发令牌拒绝）；
#   7. 备份/恢复脚本的生产主机名保护是否存在。
#
# 退出码：0 全部通过；1 存在失败项；2 脚本自身错误。
# 环境变量：AUDIT_FAIL_SEVERITY=critical|high|moderate（默认 high，
# npm audit 达到该等级即失败）；AUDIT_SKIP_NPM=1 跳过依赖扫描。
# 本脚本不替代渗透测试、负载测试与第三方安全审计。
set -uo pipefail

cd "$(dirname "$0")/.." || exit 2
failures=0
warnings=0

pass() { printf '[通过] %s\n' "$1"; }
fail() { printf '[失败] %s\n' "$1"; failures=$((failures + 1)); }
warn() { printf '[警告] %s\n' "$1"; warnings=$((warnings + 1)); }

# ---- 1. npm audit ---------------------------------------------------------
if [[ "${AUDIT_SKIP_NPM:-}" == "1" ]]; then
  warn "已跳过 npm audit（AUDIT_SKIP_NPM=1），依赖漏洞未检查"
elif ! command -v npm >/dev/null 2>&1; then
  fail "未找到 npm，无法执行依赖漏洞扫描"
else
  audit_args=(--json)
  [[ -n "${AUDIT_REGISTRY:-}" ]] && audit_args+=(--registry="$AUDIT_REGISTRY")
  audit_json="$(npm audit "${audit_args[@]}" 2>/dev/null || true)"
  if [[ -z "$audit_json" ]]; then
    fail "npm audit 无输出（可能离线或无 package-lock.json）"
  else
    summary="$(printf '%s' "$audit_json" | node -e '
      let data = "";
      process.stdin.on("data", (c) => (data += c));
      process.stdin.on("end", () => {
        try {
          const parsed = JSON.parse(data);
          const v = parsed.metadata?.vulnerabilities;
          // 审计端点报错时 npm 也输出 JSON，但无 metadata；
          // 必须判失败，绝不能当作 0 漏洞通过。
          if (!v) { console.log("audit-error"); return; }
          console.log([v.info ?? 0, v.low ?? 0, v.moderate ?? 0, v.high ?? 0, v.critical ?? 0].join(" "));
        } catch { console.log("parse-error"); }
      });
    ')"
    if [[ "$summary" == "audit-error" ]]; then
      fail "npm audit 审计端点返回错误（网络策略/镜像不支持/离线），依赖漏洞未检查；可在 CI 或可达 registry 的环境重跑，或 AUDIT_SKIP_NPM=1 显式跳过"
    elif [[ "$summary" == "parse-error" ]]; then
      fail "npm audit 输出无法解析"
    else
      read -r v_info v_low v_moderate v_high v_critical <<< "$summary"
      printf '[信息] npm audit: info=%s low=%s moderate=%s high=%s critical=%s\n' \
        "$v_info" "$v_low" "$v_moderate" "$v_high" "$v_critical"
      case "${AUDIT_FAIL_SEVERITY:-high}" in
        critical) threshold_count=$v_critical ;;
        moderate) threshold_count=$((v_moderate + v_high + v_critical)) ;;
        *) threshold_count=$((v_high + v_critical)) ;;
      esac
      if [[ "$threshold_count" -gt 0 ]]; then
        fail "依赖漏洞达到失败等级 ${AUDIT_FAIL_SEVERITY:-high}（共 $threshold_count 个），请运行 npm audit 查看详情并升级"
      else
        pass "依赖漏洞未达到失败等级 ${AUDIT_FAIL_SEVERITY:-high}"
      fi
    fi
  fi
fi

# ---- 2. 硬编码秘密模式 ------------------------------------------------------
# 排除依赖、构建产物、测试与本地模拟脚本（其中含明确标注的 mock 凭据）、
# 文档与 .env.example。只输出文件:行号，避免把疑似秘密写进日志。
secret_hits="$(
  grep -RInE \
    --exclude-dir=node_modules --exclude-dir=.next --exclude-dir=dist \
    --exclude-dir=.git --exclude='*.md' --exclude='.env.example' \
    --exclude='package-lock.json' \
    -e '-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----' \
    -e 'AKIA[0-9A-Z]{16}' \
    -e 'ghp_[A-Za-z0-9]{30,}' \
    -e 'sk-[A-Za-z0-9]{32,}' \
    apps packages scripts infrastructure 2>/dev/null \
    | grep -vE '/test/|mock|local-test' \
    | cut -d: -f1,2 || true
)"
if [[ -n "$secret_hits" ]]; then
  fail "疑似硬编码秘密（文件:行号）："
  printf '%s\n' "$secret_hits" | sed 's/^/       /'
else
  pass "未发现私钥/AWS Key/GitHub Token/第三方 API Key 模式的硬编码秘密"
fi

# ---- 3. 真实 .env 文件 ------------------------------------------------------
env_files="$(find . -maxdepth 3 -name '.env' -o -maxdepth 3 -name '.env.local' 2>/dev/null \
  | grep -v node_modules || true)"
if [[ -n "$env_files" ]]; then
  warn "工作区存在真实环境文件（确认未提交仓库、未外发）：$(printf '%s' "$env_files" | tr '\n' ' ')"
else
  pass "工作区无真实 .env / .env.local 文件"
fi
if grep -qx '.env' .gitignore 2>/dev/null; then
  pass ".gitignore 已忽略 .env"
else
  fail ".gitignore 未忽略 .env，真实配置可能被提交"
fi

# ---- 4. .env.example 不安全默认值 -------------------------------------------
if [[ -f .env.example ]]; then
  unsafe=""
  grep -qE '^NODE_ENV=production' .env.example && unsafe="$unsafe NODE_ENV=production"
  grep -qE '^EMAIL_MOCK=true' .env.example && unsafe="$unsafe EMAIL_MOCK=true"
  grep -qE '^STORAGE_MOCK=true' .env.example && unsafe="$unsafe STORAGE_MOCK=true"
  grep -qE '^MOCK_PAYMENT_SECRET=.+' .env.example && unsafe="$unsafe MOCK_PAYMENT_SECRET已填写"
  if [[ -n "$unsafe" ]]; then
    fail ".env.example 存在不安全默认值：$unsafe"
  else
    pass ".env.example 无生产不安全默认值（Mock 默认关闭、模拟支付密钥未填写）"
  fi
else
  warn "缺少 .env.example"
fi

# ---- 5. docker-compose 端口绑定 ---------------------------------------------
if [[ -f docker-compose.yml ]]; then
  exposed="$(grep -E '^\s*-\s*"?[0-9]+:[0-9]+' docker-compose.yml || true)"
  if [[ -n "$exposed" ]]; then
    fail "docker-compose 存在未绑定回环地址的端口映射：$(printf '%s' "$exposed" | tr '\n' ' ')"
  else
    pass "docker-compose 端口均绑定回环地址或未映射"
  fi
fi

# ---- 6. 生产防护代码 ---------------------------------------------------------
check_code() { # 描述 文件 模式
  if grep -qE "$3" "$2" 2>/dev/null; then pass "$1"; else fail "$1（未在 $2 找到防护代码）"; fi
}
check_code "生产拒绝 Mock 支付密钥" apps/api/src/config.ts 'MOCK_PAYMENT_SECRET must not be set in production'
check_code "生产拒绝开发认证令牌暴露" apps/api/src/config.ts 'EXPOSE_DEV_AUTH_TOKENS must be false in production'
check_code "生产拒绝邮件 Mock" apps/api/src/email-service.ts 'EMAIL_MOCK_FORBIDDEN'
check_code "未配置 SMTP 返回 501" apps/api/src/email-service.ts 'EMAIL_NOT_CONFIGURED'
check_code "登录风险步进验证已接入登录路由" apps/api/src/routes/auth.ts 'assessLoginRisk'

# ---- 7. 备份/恢复生产保护 -----------------------------------------------------
check_code "生产主机名拒绝名单存在" scripts/lib/pg-env.sh 'example\.me'
check_code "备份脚本调用生产保护" scripts/db-backup.sh 'llx_guard_production_host'
check_code "恢复脚本调用生产保护（无覆盖）" scripts/db-restore.sh 'no-override'
check_code "恢复脚本默认拒绝（CONFIRM_RESTORE）" scripts/db-restore.sh 'CONFIRM_RESTORE'

printf '\n安全审计完成：失败 %s 项，警告 %s 项。\n' "$failures" "$warnings"
printf '说明：本审计不替代渗透测试、负载测试与第三方安全审计。\n'
[[ "$failures" -eq 0 ]]
