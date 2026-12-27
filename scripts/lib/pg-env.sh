# shellcheck shell=bash
# 备份/恢复/演练脚本共用：连接串主机解析、生产主机名保护、
# 以及把 DATABASE_URL 安全地转换为 libpq 环境变量。
#
# 为什么不直接把连接串传给 pg_dump/psql 参数：参数会出现在进程列表中，
# 含密码时可被同机其他用户看到。PGDATABASE 环境变量又只接受裸库名，
# 不解析 URI。因此用 Node（本项目运行时依赖，>=20）解析 URI，
# 设置 PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE 等环境变量；
# 密码只存在于进程环境，不进参数、不打印。

# 从连接串解析主机名（小写）；无法解析时返回非零，调用方应拒绝执行。
llx_parse_host() {
  local url="$1" rest authority host
  case "$url" in
    postgresql://*|postgres://*) rest="${url#*://}" ;;
    *) return 1 ;;
  esac
  authority="${rest%%/*}"
  authority="${authority%%\?*}"
  case "$authority" in
    *@*) authority="${authority##*@}" ;;
  esac
  if [[ "$authority" == \[*\]* ]]; then
    host="${authority#\[}"; host="${host%%\]*}"
  else
    host="${authority%%:*}"
  fi
  # ?host=/path/to/socket 形式的 Unix 套接字视为本机
  if [[ -z "$host" && "$url" == *"?host="* ]]; then
    host="localhost"
  fi
  [[ -n "$host" ]] || return 1
  printf '%s' "$host" | tr '[:upper:]' '[:lower:]'
}

llx_host_matches() { # host pattern（pattern 可为 *.example.com）
  local host="$1" pattern="$2"
  if [[ "$pattern" == \*.* ]]; then
    [[ "$host" == *".${pattern#\*.}" ]]
  else
    [[ "$host" == "$pattern" ]]
  fi
}

# 检查目标主机是否命中生产拒绝名单。
# $1=主机名 $2=动作名（备份/恢复） $3=allow-override|no-override
# allow-override 时 ALLOW_PRODUCTION_BACKUP=yes 可放行（仅备份）；
# no-override 时一律拒绝（恢复）。
llx_guard_production_host() {
  local host="$1" action="$2" mode="$3" pattern
  local -a deny=(example.com '*.example.com' '*.example.com' llx-server)
  if [[ -n "${BACKUP_DENY_HOSTS:-}" ]]; then
    local -a extra_deny=()
    IFS=',' read -r -a extra_deny <<< "$BACKUP_DENY_HOSTS"
    deny+=("${extra_deny[@]}")
  fi
  for pattern in "${deny[@]}"; do
    pattern="$(printf '%s' "$pattern" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
    [[ -n "$pattern" ]] || continue
    if llx_host_matches "$host" "$pattern"; then
      if [[ "$mode" == "allow-override" && "${ALLOW_PRODUCTION_BACKUP:-}" == "yes" ]]; then
        printf '警告：目标主机 %s 命中生产拒绝名单 %s，因 ALLOW_PRODUCTION_BACKUP=yes 继续%s。\n' \
          "$host" "$pattern" "$action" >&2
        return 0
      fi
      printf '拒绝%s：目标主机 %s 命中生产拒绝名单 %s。\n' "$action" "$host" "$pattern" >&2
      if [[ "$mode" == "allow-override" ]]; then
        printf '如确为已批准的生产备份窗口，请显式设置 ALLOW_PRODUCTION_BACKUP=yes。\n' >&2
      else
        printf '本脚本不提供覆盖开关；生产恢复须走单独批准的变更流程。\n' >&2
      fi
      return 3
    fi
  done
  if [[ "${NODE_ENV:-}" == "production" ]]; then
    if [[ "$mode" == "allow-override" && "${ALLOW_PRODUCTION_BACKUP:-}" == "yes" ]]; then
      return 0
    fi
    printf '拒绝%s：NODE_ENV=production%s。\n' "$action" \
      "$([[ "$mode" == "allow-override" ]] && printf ' 且未设置 ALLOW_PRODUCTION_BACKUP=yes')" >&2
    return 3
  fi
  return 0
}

# 把 $1 连接串解析为 libpq 环境变量并 export。
# 仅透传白名单内的查询参数，避免任意参数注入。
llx_setup_pg_env() {
  local url="$1"
  command -v node >/dev/null 2>&1 || {
    printf '需要 Node.js >=20 解析数据库连接串（避免密码进入进程参数）。\n' >&2
    return 2
  }
  local assignments
  assignments="$(node -e '
    const url = new URL(process.argv[1]);
    if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") process.exit(3);
    const q = (v) => "'"'"'" + String(v).replace(/'"'"'/g, "'"'"'\\'"'"''"'"'") + "'"'"'";
    const out = [];
    const set = (k, v) => { if (v !== undefined && v !== "") out.push(`export ${k}=${q(v)}`); };
    const socketHost = url.searchParams.get("host");
    set("PGHOST", socketHost || decodeURIComponent(url.hostname));
    set("PGPORT", url.port || "5432");
    set("PGUSER", decodeURIComponent(url.username));
    set("PGPASSWORD", decodeURIComponent(url.password));
    set("PGDATABASE", decodeURIComponent(url.pathname.replace(/^\//, "")));
    const allow = {
      sslmode: "PGSSLMODE", sslcert: "PGSSLCERT", sslkey: "PGSSLKEY",
      sslrootcert: "PGSSLROOTCERT", connect_timeout: "PGCONNECT_TIMEOUT",
      application_name: "PGAPPNAME", keepalives: "PGKEEPALIVES",
      target_session_attrs: "PGTARGETSESSIONATTRS",
    };
    for (const [param, env] of Object.entries(allow)) {
      const value = url.searchParams.get(param);
      if (value) set(env, value);
    }
    console.log(out.join("\n"));
  ' "$url")" || {
    printf '无法解析数据库连接串（仅支持 postgresql:// 或 postgres://）。\n' >&2
    return 3
  }
  eval "$assignments"
}
