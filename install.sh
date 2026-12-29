#!/usr/bin/env bash
# QQ聊天群：1121430343，有问题加入群里问。官网：https://llxqy.me
# LLX Store 一键安装脚本（Ubuntu / Debian / CentOS，宝塔式一条命令）
#
# 在新服务器上以 root 执行一条短命令即可：
#   curl -sSL https://github.com/llxqyx/llx-store/releases/download/v1.2.1/install.sh | bash
# 交互提问走 /dev/tty，管道执行也能正常问答。
#
# 脚本是自包含的：身边没有源码时，会从托管地址下载源码包
# （默认 $LLX_DOWNLOAD_BASE/LLX-Store-1.2.1.zip），先校验 SHA-256
# （同目录的 LLX-Store-1.2.1.zip.sha256）再解压安装；
# 校验不过直接中止，不会拿没验过的包往下装。
#
# 脚本会：安装 Node.js 22 / PostgreSQL / Redis / Nginx，交互询问
# 域名、网站名称、管理员邮箱，生成密钥与 .env，建库迁移，构建，
# 写 systemd 服务并启动，配 Nginx 反向代理，可选申请
# Let's Encrypt 证书。
#
# 幂等：重复运行是升级/修复路径。已有 .env 的密钥与数据库密码会
# 复用，数据库与上传文件不删除，管理员密码不会被重置
# （需要重置时加 --reset-admin）。升级时重新下载最新源码包。
#
# 安全边界：支持 Ubuntu/Debian 与 CentOS/RHEL 系 + systemd；
# 数据库与 Redis 只监听本机；密钥只写入权限 600 的 .env /
# worker.env，不打印（自动生成的管理员初始密码只在首次安装
# 结束时显示一次）。下载地址默认指向 GitHub Release v1.2.1，
# 运行时可用 --download-base / 环境变量 LLX_DOWNLOAD_BASE 指定其他托管地址。
set -euo pipefail

INSTALL_DIR="${LLX_INSTALL_DIR:-/opt/llx-store}"
SERVICE_USER="llx-store"
DB_NAME="${LLX_DB_NAME:-llx_store}"
DOMAIN="${LLX_DOMAIN:-}"
SITE_NAME="${LLX_SITE_NAME:-}"
ADMIN_EMAIL="${LLX_ADMIN_EMAIL:-}"
ADMIN_PASSWORD="${LLX_ADMIN_PASSWORD:-}"
SUFFIX="${LLX_DOMAIN_SUFFIX:-}"
SLUG="${LLX_TENANT_SLUG:-main}"
SOURCE="${LLX_SOURCE:-}"
BRANCH="${LLX_BRANCH:-}"
# 源码包托管地址（GitHub Release v1.2.1）
DOWNLOAD_BASE="${LLX_DOWNLOAD_BASE:-https://github.com/llxqyx/llx-store/releases/download/v1.2.1}"
PACKAGE_FILE="${LLX_PACKAGE_FILE:-LLX-Store-1.2.1.zip}"
PACKAGE_URL="${LLX_PACKAGE_URL:-}"
PACKAGE_SHA256="${LLX_PACKAGE_SHA256:-}"
SSL_MODE="${LLX_SSL:-ask}"        # ask | yes | no
CERTBOT_EMAIL="${LLX_CERTBOT_EMAIL:-}"
ASSUME_YES=0
DRY_RUN=0
DOWNLOAD_ONLY=0
NO_VERIFY=0
RESET_ADMIN=0
GENERATED_ADMIN_PASSWORD=""

usage() {
  cat <<'EOF'
LLX Store 一键安装（Ubuntu / Debian / CentOS，需要 root）

一条命令安装：
  curl -sSL https://github.com/llxqyx/llx-store/releases/download/v1.2.1/install.sh | bash

也可以先下载再运行（可先看脚本内容）：
  wget -O install.sh https://github.com/llxqyx/llx-store/releases/download/v1.2.1/install.sh && bash install.sh

脚本身边没有源码时会自动下载源码包并校验 SHA-256 后安装；
在源码目录里运行时直接用本地源码。

选项（管道形式传参：curl -sSL https://github.com/llxqyx/llx-store/releases/download/v1.2.1/install.sh | bash -s -- --domain shop.example.com）：
  --domain <域名>        主站域名，如 shop.example.com（不带 https://）
  --site-name <名称>     网站名称，如 "我的商城"
  --admin-email <邮箱>   总部管理员邮箱（登录账号）
  --admin-password <密码> 管理员密码（至少 12 位；不填则交互输入或自动生成）
  --suffix <后缀>        分站二级域名后缀，如 example.com（分站为 前缀.example.com）
  --slug <标识>          主站标识，默认 main
  --download-base <地址> 源码包托管目录，默认 https://github.com/llxqyx/llx-store/releases/download/v1.2.1
                         （环境变量 LLX_DOWNLOAD_BASE 也可）
  --package-file <文件名> 托管目录下的源码包名，默认 LLX-Store-1.2.1.zip
  --package-url <链接>   源码包完整链接（优先于 --download-base）
  --package-sha256 <值>  源码包 SHA-256（不填则取同目录 .sha256/SHA256SUMS.txt）
  --no-verify            跳过源码包校验（不推荐，仅内网自建源时用）
  --source <来源>        源码来源：Git 仓库地址、本地目录、.zip/.tar.gz 包
                         （本地路径或 http(s) 链接）。不填时依次用脚本所在
                         目录、已安装目录，都没有则下载源码包
  --branch <分支>        Git 分支（配合 --source 的 Git 地址）
  --install-dir <目录>   安装目录，默认 /opt/llx-store
  --ssl                  申请 Let's Encrypt 证书（域名须已解析到本机）
  --no-ssl               不申请证书，先用 http
  --email <邮箱>         证书通知邮箱（默认用管理员邮箱）
  --reset-admin          重跑时按 .env 里的密码重置管理员密码
  --yes                  不交互，缺省值直接采用（须同时给出域名等必填项）
  --download-only        只下载、校验并解压源码包到安装目录，不装系统
  --dry-run              只打印将要执行的计划，不改动系统
  -h, --help             显示本说明

重复运行即升级/修复：复用已有密钥与数据库，不删数据。
EOF
}

log()  { printf '\n==> %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '警告：%s\n' "$*" >&2; }
die()  { printf '错误：%s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="${2:?--domain 需要参数}"; shift 2 ;;
    --site-name) SITE_NAME="${2:?--site-name 需要参数}"; shift 2 ;;
    --admin-email) ADMIN_EMAIL="${2:?--admin-email 需要参数}"; shift 2 ;;
    --admin-password) ADMIN_PASSWORD="${2:?--admin-password 需要参数}"; shift 2 ;;
    --suffix) SUFFIX="${2:?--suffix 需要参数}"; shift 2 ;;
    --slug) SLUG="${2:?--slug 需要参数}"; shift 2 ;;
    --source) SOURCE="${2:?--source 需要参数}"; shift 2 ;;
    --branch) BRANCH="${2:?--branch 需要参数}"; shift 2 ;;
    --download-base) DOWNLOAD_BASE="${2:?--download-base 需要参数}"; shift 2 ;;
    --package-file) PACKAGE_FILE="${2:?--package-file 需要参数}"; shift 2 ;;
    --package-url) PACKAGE_URL="${2:?--package-url 需要参数}"; shift 2 ;;
    --package-sha256) PACKAGE_SHA256="${2:?--package-sha256 需要参数}"; shift 2 ;;
    --no-verify) NO_VERIFY=1; shift ;;
    --install-dir) INSTALL_DIR="${2:?--install-dir 需要参数}"; shift 2 ;;
    --email) CERTBOT_EMAIL="${2:?--email 需要参数}"; shift 2 ;;
    --ssl) SSL_MODE="yes"; shift ;;
    --no-ssl) SSL_MODE="no"; shift ;;
    --reset-admin) RESET_ADMIN=1; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --download-only) DOWNLOAD_ONLY=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知选项：$1（用 --help 查看用法）" ;;
  esac
done

# 管道执行（curl ... | bash）时 BASH_SOURCE 为空，脚本不在本地，
# SCRIPT_DIR 留空，后面走下载源码包路径。
SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

# 源码包下载地址：--package-url 优先，否则托管目录 + 包名
DOWNLOAD_BASE="${DOWNLOAD_BASE%/}"
if [[ -z "$PACKAGE_URL" ]]; then
  PACKAGE_URL="$DOWNLOAD_BASE/$PACKAGE_FILE"
fi
ENV_FILE="$INSTALL_DIR/.env"
WORKER_ENV_FILE="$INSTALL_DIR/worker.env"
MARKER_FILE="$INSTALL_DIR/.llx-installed"

# 从已有 .env 读一个值（不存在返回空）。只读不打印。
env_get() {
  local key="$1" value=""
  if [[ -f "$ENV_FILE" ]]; then
    value="$(grep -m1 "^${key}=" "$ENV_FILE" 2>/dev/null | cut -d= -f2- || true)"
    value="${value%\"}"; value="${value#\"}"
  fi
  printf '%s' "$value"
}

# 从 postgresql://用户:密码@主机/库 提取密码（提取不到返回空）
url_password() {
  local url="$1"
  if [[ "$url" =~ ^postgres(ql)?://[^:/@]+:([^@]+)@ ]]; then
    printf '%s' "${BASH_REMATCH[2]}"
  fi
}

gen_secret() { openssl rand -hex 32; }
gen_db_password() { openssl rand -hex 24; }

prompt() { # prompt 变量名 提示 默认值
  local var_name="$1" label="$2" fallback="$3" value=""
  if [[ "$ASSUME_YES" == 1 ]]; then
    printf -v "$var_name" '%s' "$fallback"
    return
  fi
  if [[ -r /dev/tty ]]; then
    read -r -p "$label [$fallback]：" value </dev/tty || value=""
  fi
  printf -v "$var_name" '%s' "${value:-$fallback}"
}

# ── 系统识别 ────────────────────────────────────────────────────────
OS_ID=""; OS_PRETTY=""; OS_FAMILY="unknown"
if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  OS_ID="${ID:-}"; OS_PRETTY="${PRETTY_NAME:-$OS_ID}"
  case " ${ID:-} ${ID_LIKE:-} " in
    *" ubuntu "*|*" debian "*) OS_FAMILY="debian" ;;
    *" centos "*|*" rhel "*|*" rocky "*|*" almalinux "*|*" fedora "*|*" ol "*) OS_FAMILY="rhel" ;;
  esac
fi
# 服务名两系不同：Debian 的 redis-server，RHEL 系的 redis
PG_SERVICE="postgresql"
REDIS_SERVICE="redis-server"
[[ "$OS_FAMILY" == "rhel" ]] && REDIS_SERVICE="redis"

# ── 下载与校验源码包 ────────────────────────────────────────────────
download_file() { # download_file <链接> <保存路径>
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1"
  else
    die "系统里没有 curl 也没有 wget，无法下载：$1"
  fi
}

# 校验源码包 SHA-256：优先 --package-sha256，其次同目录
# <包名>.sha256，再其次同目录 SHA256SUMS.txt 里对应行。
# 拿不到校验值或校验不过都中止（--no-verify 可跳过，不推荐）。
verify_package() { # verify_package <本地包路径>
  local pkg="$1" expected="" actual="" sums=""
  if [[ "$NO_VERIFY" == 1 ]]; then
    warn "已按 --no-verify 跳过源码包校验"
    return 0
  fi
  command -v sha256sum >/dev/null 2>&1 || die "缺少 sha256sum，无法校验源码包"
  expected="$(printf '%s' "$PACKAGE_SHA256" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  if [[ -z "$expected" ]]; then
    if download_file "${PACKAGE_URL}.sha256" "$pkg.sha256" 2>/dev/null; then
      expected="$(awk 'NR==1{print tolower($1)}' "$pkg.sha256")"
    fi
  fi
  if [[ -z "$expected" ]]; then
    sums="$(dirname "$PACKAGE_URL")/SHA256SUMS.txt"
    if download_file "$sums" "$pkg.sums" 2>/dev/null; then
      expected="$(awk -v f="$(basename "$PACKAGE_URL")" \
        '$2==f || $2=="*"f {print tolower($1); exit}' "$pkg.sums")"
    fi
  fi
  [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || die "拿不到源码包校验值（${PACKAGE_URL}.sha256 或 SHA256SUMS.txt），中止安装。确认托管地址无误，或用 --package-sha256 指定"
  actual="$(sha256sum "$pkg" | awk '{print $1}')"
  if [[ "$actual" != "$expected" ]]; then
    die "源码包 SHA-256 校验不过，中止安装。期望 $expected，实际 $actual"
  fi
  info "源码包 SHA-256 校验通过"
}

# 下载源码包到临时目录并解压，SOURCE_DIR 指向解压后的源码根
fetch_package() { # 需要 TMP_DIR 已建好
  local pkg="$TMP_DIR/$(basename "$PACKAGE_URL")"
  info "下载源码包：$PACKAGE_URL"
  download_file "$PACKAGE_URL" "$pkg" \
    || die "源码包下载失败：$PACKAGE_URL（检查托管地址，或用 --download-base/--package-url 指定）"
  verify_package "$pkg"
  mkdir -p "$TMP_DIR/src"
  case "$pkg" in
    *.zip) unzip -q "$pkg" -d "$TMP_DIR/src" ;;
    *.tar.gz|*.tgz) tar -xzf "$pkg" -C "$TMP_DIR/src" ;;
    *) die "不认识的源码包格式：$PACKAGE_URL（只支持 .zip/.tar.gz）" ;;
  esac
  SOURCE_DIR="$TMP_DIR/src"
  if [[ ! -f "$SOURCE_DIR/package.json" ]]; then
    local found
    found="$(find "$SOURCE_DIR" -maxdepth 2 -name package.json -print -quit)"
    [[ -n "$found" ]] && SOURCE_DIR="$(dirname "$found")"
  fi
  [[ -f "$SOURCE_DIR/package.json" && -d "$SOURCE_DIR/apps/api" ]] \
    || die "下载的源码包不完整：缺少 package.json 或 apps/api"
}

# --download-only：只下载校验解压，不问配置、不装系统
if [[ "$DOWNLOAD_ONLY" == 1 ]]; then
  [[ "$INSTALL_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "安装目录须为不含空格与特殊字符的绝对路径：$INSTALL_DIR"
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT
  SOURCE_DIR=""
  fetch_package
  mkdir -p "$INSTALL_DIR"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --exclude '.env' --exclude 'worker.env' --exclude 'storage/' \
      "$SOURCE_DIR/" "$INSTALL_DIR/"
  else
    cp -a "$SOURCE_DIR/." "$INSTALL_DIR/"
  fi
  info "源码已下载并校验，解压到 $INSTALL_DIR（未安装系统软件、未改配置）"
  exit 0
fi

# ── 参数补全与校验 ──────────────────────────────────────────────────
EXISTING_DOMAIN=""
if [[ -f "$ENV_FILE" ]]; then
  EXISTING_DOMAIN="$(env_get PUBLIC_STOREFRONT_URL)"
  EXISTING_DOMAIN="${EXISTING_DOMAIN#https://}"
  EXISTING_DOMAIN="${EXISTING_DOMAIN#http://}"
  EXISTING_DOMAIN="${EXISTING_DOMAIN%%/*}"
fi

[[ -n "$DOMAIN" ]] || DOMAIN="$EXISTING_DOMAIN"
prompt DOMAIN "主站域名（不带 https://）" "${DOMAIN:-shop.example.com}"
DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN#http://}"; DOMAIN="${DOMAIN%%/*}"
DOMAIN="$(printf '%s' "$DOMAIN" | tr '[:upper:]' '[:lower:]')"
[[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || die "域名格式不正确：$DOMAIN"

[[ -n "$SITE_NAME" ]] || SITE_NAME="$(env_get MAIN_STORE_NAME)"
prompt SITE_NAME "网站名称" "${SITE_NAME:-我的商城}"

[[ -n "$ADMIN_EMAIL" ]] || ADMIN_EMAIL="$(env_get PLATFORM_ADMIN_EMAIL)"
prompt ADMIN_EMAIL "总部管理员邮箱" "${ADMIN_EMAIL:-owner@example.com}"
[[ "$ADMIN_EMAIL" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] \
  || die "管理员邮箱格式不正确：$ADMIN_EMAIL"

if [[ -z "$SUFFIX" ]]; then
  SUFFIX="$(env_get DOMAIN_SYSTEM_SUFFIX)"
fi
if [[ -z "$SUFFIX" ]]; then
  # shop.example.com → example.com；example.com → example.com
  SUFFIX="${DOMAIN#*.}"
  [[ "$SUFFIX" == *.* ]] || SUFFIX="$DOMAIN"
fi
prompt SUFFIX "分站二级域名后缀" "$SUFFIX"

[[ "$SLUG" =~ ^[a-z0-9][a-z0-9-]{1,62}$ ]] || die "主站标识格式不正确：$SLUG"
[[ "$DB_NAME" =~ ^[a-z_][a-z0-9_]*$ ]] || die "数据库名格式不正确：$DB_NAME"
[[ "$INSTALL_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "安装目录须为不含空格与特殊字符的绝对路径：$INSTALL_DIR"

IS_LOCAL_DOMAIN=0
case "$DOMAIN" in
  localhost|127.*|192.168.*|10.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*)
    IS_LOCAL_DOMAIN=1 ;;
esac
if [[ "$IS_LOCAL_DOMAIN" == 1 && "$SSL_MODE" == "yes" ]]; then
  warn "域名 $DOMAIN 是本机/内网地址，不能申请公开证书，改为 http。"
  SSL_MODE="no"
fi
if [[ "$SSL_MODE" == "ask" ]]; then
  if [[ "$ASSUME_YES" == 1 || "$IS_LOCAL_DOMAIN" == 1 ]]; then
    SSL_MODE="no"
  else
    ANSWER=""
    prompt ANSWER "是否申请 Let's Encrypt 证书（域名须已解析到本机）y/n" "y"
    case "$ANSWER" in y|Y|yes|YES) SSL_MODE="yes" ;; *) SSL_MODE="no" ;; esac
  fi
fi
[[ -n "$CERTBOT_EMAIL" ]] || CERTBOT_EMAIL="$ADMIN_EMAIL"

if [[ "$DRY_RUN" == 1 ]]; then
  SOURCE_PLAN="$SOURCE"
  if [[ -z "$SOURCE_PLAN" ]]; then
    if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/package.json" ]]; then
      SOURCE_PLAN="$SCRIPT_DIR（脚本所在目录）"
    elif [[ -f "$INSTALL_DIR/package.json" && ! -f "$ENV_FILE" ]]; then
      SOURCE_PLAN="$INSTALL_DIR（已解压源码）"
    else
      SOURCE_PLAN="下载 $PACKAGE_URL 并校验 SHA-256"
      [[ "$NO_VERIFY" == 1 ]] && SOURCE_PLAN="$SOURCE_PLAN（已跳过校验）"
    fi
  fi
  cat <<EOF
[dry-run] 将要执行的计划（未改动系统）：
  系统要求      Ubuntu/Debian/CentOS + systemd，root 运行（当前识别：${OS_PRETTY:-未知}，${OS_FAMILY} 系）
  安装软件      Node.js 22（已有 >=20 则跳过）、PostgreSQL、Redis、Nginx$([[ "$SSL_MODE" == yes ]] && printf '、Certbot')
  源码来源      $SOURCE_PLAN
  安装目录      $INSTALL_DIR（运行用户 $SERVICE_USER）
  主站域名      $DOMAIN（$([[ "$SSL_MODE" == yes ]] && printf 'https，申请证书' || printf 'http')）
  网站名称      $SITE_NAME
  管理员        $ADMIN_EMAIL
  分站后缀      $SUFFIX（分站为 前缀.$SUFFIX，泛解析与通配符证书另行配置）
  数据库        $DB_NAME（迁移/运行时/平台/监控四角色分离，密码自动生成）
  服务          llx-store-api / llx-store-worker / llx-store-storefront / llx-store-admin
  反向代理      Nginx：/ → 前台 3000，/admin → 后台 3100，/v1 与 /health → API 4000
  已有安装      $([[ -f "$ENV_FILE" ]] && printf '检测到 .env，将复用密钥与数据（升级/修复）' || printf '未检测到，按全新安装处理')
EOF
  exit 0
fi

# ── 系统检查 ────────────────────────────────────────────────────────
[[ "$(id -u)" == 0 ]] || die "请用 root 运行（宝塔式命令直接以 root 执行即可）"
case "$OS_FAMILY" in
  debian|rhel) ;;
  *) die "只支持 Ubuntu/Debian 与 CentOS/RHEL 系，当前系统：${OS_PRETTY:-未知}" ;;
esac
command -v systemctl >/dev/null 2>&1 || die "缺少 systemd，本脚本不适用于此环境"
export DEBIAN_FRONTEND=noninteractive

# 包管理器封装：Debian 系 apt，RHEL 系 dnf（老 CentOS 回退 yum）
DNF=""
if [[ "$OS_FAMILY" == "rhel" ]]; then
  if command -v dnf >/dev/null 2>&1; then DNF="dnf";
  elif command -v yum >/dev/null 2>&1; then DNF="yum";
  else die "找不到 dnf/yum，无法安装软件"; fi
fi
pkg_install() {
  if [[ "$OS_FAMILY" == "debian" ]]; then
    apt-get install -y -qq "$@" >/dev/null
  else
    "$DNF" install -y -q "$@" >/dev/null
  fi
}

# ── 安装系统软件 ────────────────────────────────────────────────────
log "安装系统软件（PostgreSQL、Redis、Nginx 等）"
if [[ "$OS_FAMILY" == "debian" ]]; then
  apt-get update -qq
  pkg_install curl ca-certificates gnupg git unzip rsync openssl sudo \
    build-essential python3 postgresql redis-server nginx
else
  # EPEL 提供 certbot 等包；装不上不阻断主流程（证书步骤再报错）
  "$DNF" install -y -q epel-release >/dev/null 2>&1 || true
  pkg_install curl ca-certificates git unzip rsync openssl sudo \
    gcc-c++ make python3 postgresql-server postgresql redis nginx \
    policycoreutils-python-utils
  # RHEL 系 PostgreSQL 需要先初始化数据目录
  if [[ ! -f /var/lib/pgsql/data/PG_VERSION ]]; then
    postgresql-setup --initdb >/dev/null 2>&1 \
      || die "PostgreSQL 初始化失败，手动执行 postgresql-setup --initdb 查看报错"
  fi
  # RHEL 默认 pg_hba 对本机 TCP 用 ident，应用走密码连接，改成 scram
  PG_HBA=/var/lib/pgsql/data/pg_hba.conf
  if [[ -f "$PG_HBA" ]] && grep -Eq '^[[:space:]]*host[[:space:]].*[[:space:]]ident[[:space:]]*$' "$PG_HBA"; then
    cp -a "$PG_HBA" "$PG_HBA.llx-bak"
    sed -i -E 's/^([[:space:]]*host[[:space:]].*[[:space:]])ident([[:space:]]*)$/\1scram-sha-256\2/' "$PG_HBA"
    info "已把 pg_hba.conf 本机 TCP 认证改为 scram-sha-256（备份 $PG_HBA.llx-bak）"
  fi
fi
info "基础软件就绪"

NODE_OK=0
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || printf '0')"
  [[ "$NODE_MAJOR" =~ ^[0-9]+$ && "$NODE_MAJOR" -ge 20 ]] && NODE_OK=1
fi
if [[ "$NODE_OK" == 0 ]]; then
  log "安装 Node.js 22"
  if [[ "$OS_FAMILY" == "debian" ]]; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
    pkg_install nodejs
  else
    curl -fsSL https://rpm.nodesource.com/setup_22.x | bash - >/dev/null
    pkg_install nodejs
  fi
fi
info "Node.js $(node --version)，npm $(npm --version)"

systemctl enable --now "$PG_SERVICE" "$REDIS_SERVICE" nginx >/dev/null 2>&1 || true
systemctl is-active --quiet "$PG_SERVICE" || die "PostgreSQL 启动失败，查看：systemctl status $PG_SERVICE"
systemctl is-active --quiet "$REDIS_SERVICE" || die "Redis 启动失败，查看：systemctl status $REDIS_SERVICE"

if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  NOLOGIN_SHELL=/usr/sbin/nologin
  [[ -x "$NOLOGIN_SHELL" ]] || NOLOGIN_SHELL=/sbin/nologin
  useradd --system --home-dir "$INSTALL_DIR" --shell "$NOLOGIN_SHELL" "$SERVICE_USER"
fi
mkdir -p "$INSTALL_DIR" "$INSTALL_DIR/storage"

# ── 取得源码 ────────────────────────────────────────────────────────
log "准备源码"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
SOURCE_DIR=""

fetch_source() {
  if [[ -z "$SOURCE" ]]; then
    if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/package.json" && -d "$SCRIPT_DIR/apps/api" ]]; then
      SOURCE_DIR="$SCRIPT_DIR"
    elif [[ -f "$INSTALL_DIR/package.json" && ! -f "$ENV_FILE" ]]; then
      # --download-only 预先解压好的源码
      SOURCE_DIR="$INSTALL_DIR"
    else
      # 宝塔式：脚本独立运行（或已装过要升级），下载源码包并校验
      fetch_package
    fi
    return
  fi
  case "$SOURCE" in
    *.git|git@*|https://github.com/*|https://gitee.com/*)
      if [[ -d "$INSTALL_DIR/.git" ]]; then
        git -C "$INSTALL_DIR" fetch --quiet origin
        if [[ -n "$BRANCH" ]]; then
          git -C "$INSTALL_DIR" checkout --quiet "$BRANCH"
        fi
        git -C "$INSTALL_DIR" pull --quiet --ff-only
        SOURCE_DIR="$INSTALL_DIR"
      else
        if [[ -n "$BRANCH" ]]; then
          git clone --quiet --branch "$BRANCH" "$SOURCE" "$TMP_DIR/src"
        else
          git clone --quiet "$SOURCE" "$TMP_DIR/src"
        fi
        SOURCE_DIR="$TMP_DIR/src"
      fi
      ;;
    http://*|https://*)
      info "下载源码包"
      PACKAGE_URL="$SOURCE"
      download_file "$SOURCE" "$TMP_DIR/pkg"
      verify_package "$TMP_DIR/pkg"
      mkdir -p "$TMP_DIR/src"
      case "$SOURCE" in
        *.zip*) unzip -q "$TMP_DIR/pkg" -d "$TMP_DIR/src" ;;
        *) tar -xzf "$TMP_DIR/pkg" -C "$TMP_DIR/src" ;;
      esac
      SOURCE_DIR="$TMP_DIR/src"
      ;;
    *.zip)
      [[ -f "$SOURCE" ]] || die "源码包不存在：$SOURCE"
      mkdir -p "$TMP_DIR/src"
      unzip -q "$SOURCE" -d "$TMP_DIR/src"
      SOURCE_DIR="$TMP_DIR/src"
      ;;
    *.tar.gz|*.tgz)
      [[ -f "$SOURCE" ]] || die "源码包不存在：$SOURCE"
      mkdir -p "$TMP_DIR/src"
      tar -xzf "$SOURCE" -C "$TMP_DIR/src"
      SOURCE_DIR="$TMP_DIR/src"
      ;;
    *)
      [[ -d "$SOURCE" ]] || die "源码来源不存在：$SOURCE"
      SOURCE_DIR="$(cd "$SOURCE" && pwd)"
      ;;
  esac
  # 压缩包常见一层顶目录，自动下钻到含 package.json 的那层
  if [[ ! -f "$SOURCE_DIR/package.json" ]]; then
    local found
    found="$(find "$SOURCE_DIR" -maxdepth 2 -name package.json -print -quit)"
    [[ -n "$found" ]] && SOURCE_DIR="$(dirname "$found")"
  fi
  [[ -f "$SOURCE_DIR/package.json" && -d "$SOURCE_DIR/apps/api" ]] \
    || die "源码不完整：$SOURCE_DIR 里缺少 package.json 或 apps/api"
}
fetch_source

if [[ "$(cd "$SOURCE_DIR" && pwd)" != "$(cd "$INSTALL_DIR" && pwd)" ]]; then
  # 同步源码；.env、上传文件、依赖与构建产物不在同步范围内，已有数据保留
  rsync -a --delete \
    --exclude '.env' --exclude 'worker.env' --exclude '.llx-installed' \
    --exclude 'storage/' --exclude 'node_modules/' --exclude '.next/' \
    --exclude 'dist/' --exclude '.git/' --exclude '.cache/' --exclude '.npm/' \
    "$SOURCE_DIR/" "$INSTALL_DIR/"
fi
info "源码已就位：$INSTALL_DIR"

# ── 生成/复用密钥与配置 ─────────────────────────────────────────────
log "生成配置（已有密钥自动复用）"
MIGRATION_PW="$(url_password "$(env_get DATABASE_URL)")"
APP_PW="$(url_password "$(env_get APP_DATABASE_URL)")"
PLATFORM_PW="$(url_password "$(env_get PLATFORM_DATABASE_URL)")"
MONITOR_PW="$(url_password "$(env_get MONITOR_DATABASE_URL)")"
[[ -n "$MIGRATION_PW" ]] || MIGRATION_PW="$(gen_db_password)"
[[ -n "$APP_PW" ]] || APP_PW="$(gen_db_password)"
[[ -n "$PLATFORM_PW" ]] || PLATFORM_PW="$(gen_db_password)"
[[ -n "$MONITOR_PW" ]] || MONITOR_PW="$(gen_db_password)"

WORKER_SECRET="$(env_get WORKER_INTERNAL_SECRET)"
DATA_KEY="$(env_get DATA_ENCRYPTION_KEY)"
STORAGE_KEY="$(env_get STORAGE_SIGNING_KEY)"
AUTH_KEY="$(env_get AUTH_HASH_KEY)"
[[ ${#WORKER_SECRET} -ge 32 ]] || WORKER_SECRET="$(gen_secret)"
[[ ${#DATA_KEY} -ge 32 ]] || DATA_KEY="$(gen_secret)"
[[ ${#STORAGE_KEY} -ge 32 ]] || STORAGE_KEY="$(gen_secret)"
[[ ${#AUTH_KEY} -ge 32 ]] || AUTH_KEY="$(gen_secret)"

if [[ -z "$ADMIN_PASSWORD" ]]; then
  ADMIN_PASSWORD="$(env_get PLATFORM_ADMIN_PASSWORD)"
fi
if [[ -z "$ADMIN_PASSWORD" && "$ASSUME_YES" == 0 && -r /dev/tty ]]; then
  read -r -s -p "管理员密码（至少 12 位，直接回车自动生成）：" ADMIN_PASSWORD </dev/tty || ADMIN_PASSWORD=""
  printf '\n'
  if [[ -n "$ADMIN_PASSWORD" ]]; then
    CONFIRM=""
    read -r -s -p "再输一次确认：" CONFIRM </dev/tty || CONFIRM=""
    printf '\n'
    [[ "$ADMIN_PASSWORD" == "$CONFIRM" ]] || die "两次输入的密码不一致"
  fi
fi
if [[ -z "$ADMIN_PASSWORD" ]]; then
  ADMIN_PASSWORD="$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-20)"
  GENERATED_ADMIN_PASSWORD="$ADMIN_PASSWORD"
fi
[[ ${#ADMIN_PASSWORD} -ge 12 ]] || die "管理员密码至少 12 位"

# ── Nginx 站点（先 http，证书成功后再切 https 口径） ────────────────
log "配置 Nginx 反向代理"
# Debian 系 sites-available/enabled，RHEL 系 conf.d
if [[ "$OS_FAMILY" == "debian" ]]; then
  NGINX_CONF=/etc/nginx/sites-available/llx-store.conf
else
  NGINX_CONF=/etc/nginx/conf.d/llx-store.conf
fi
cat > "$NGINX_CONF" <<EOF
server {
    listen 80;
    server_name $DOMAIN;

    client_max_body_size 20m;

    location /v1/ {
        proxy_pass http://127.0.0.1:4000;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
    location = /health {
        proxy_pass http://127.0.0.1:4000;
        proxy_set_header Host \$host;
    }
    location = /ready {
        proxy_pass http://127.0.0.1:4000;
        proxy_set_header Host \$host;
    }
    location /admin {
        proxy_pass http://127.0.0.1:3100;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
EOF
if [[ "$OS_FAMILY" == "debian" ]]; then
  ln -sf "$NGINX_CONF" /etc/nginx/sites-enabled/llx-store.conf
fi
# SELinux enforcing 时 Nginx 反向代理需要放行网络连接
if command -v getenforce >/dev/null 2>&1 && [[ "$(getenforce)" == "Enforcing" ]]; then
  setsebool -P httpd_can_network_connect 1 || warn "SELinux 布尔值设置失败，Nginx 代理可能 502"
fi
nginx -t >/dev/null
systemctl reload nginx

SCHEME="http"
if [[ "$SSL_MODE" == "yes" ]]; then
  log "申请 Let's Encrypt 证书（$DOMAIN）"
  pkg_install certbot python3-certbot-nginx
  if certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos \
       -m "$CERTBOT_EMAIL" --redirect; then
    SCHEME="https"
    info "证书申请成功，已启用 https 并自动续期"
  else
    warn "证书申请失败（常见原因：域名还没解析到本机、80 端口未放行）。"
    warn "先按 http 继续安装；解析生效后重跑本脚本加 --ssl 即可补上。"
  fi
fi
COOKIE_SECURE="false"
[[ "$SCHEME" == "https" ]] && COOKIE_SECURE="true"
BASE_URL="$SCHEME://$DOMAIN"

# 站名等可能含空格的值用双引号包裹，systemd EnvironmentFile 可正确解析
q() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"; }

umask 077
cat > "$ENV_FILE" <<EOF
# LLX Store 配置（install.sh 生成/维护，勿提交到代码仓库）
NODE_ENV=production
MAIN_STORE_NAME=$(q "$SITE_NAME")
DATABASE_URL=postgresql://llx:${MIGRATION_PW}@127.0.0.1:5432/${DB_NAME}
APP_DATABASE_URL=postgresql://llx_app:${APP_PW}@127.0.0.1:5432/${DB_NAME}
PLATFORM_DATABASE_URL=postgresql://llx_platform:${PLATFORM_PW}@127.0.0.1:5432/${DB_NAME}
MONITOR_DATABASE_URL=postgresql://llx_monitor:${MONITOR_PW}@127.0.0.1:5432/${DB_NAME}
REDIS_URL=redis://127.0.0.1:6379
API_HOST=127.0.0.1
API_PORT=4000
API_INTERNAL_URL=http://127.0.0.1:4000
WORKER_INTERNAL_SECRET=${WORKER_SECRET}
DATA_ENCRYPTION_KEY=${DATA_KEY}
DATA_ENCRYPTION_KEY_ID=k1
STORAGE_SIGNING_KEY=${STORAGE_KEY}
AUTH_HASH_KEY=${AUTH_KEY}
CORS_ORIGINS=${BASE_URL}
ALLOW_DEV_TENANT_HEADER=false
EXPOSE_DEV_AUTH_TOKENS=false
COOKIE_SECURE=${COOKIE_SECURE}
TRUST_PROXY=true
TRUSTED_PROXIES=127.0.0.1,::1
LOG_LEVEL=info
EMAIL_MOCK=false
STORAGE_MOCK=false
LOCAL_STORAGE_DIR=${INSTALL_DIR}/storage
PUBLIC_STOREFRONT_URL=${BASE_URL}
PUBLIC_API_URL=${BASE_URL}
REQUIRE_ADMIN_MFA=true
WEBAUTHN_RP_ID=${DOMAIN}
WEBAUTHN_RP_NAME=$(q "$SITE_NAME")
WEBAUTHN_ORIGIN=${BASE_URL}
PLATFORM_ADMIN_EMAIL=${ADMIN_EMAIL}
PLATFORM_ADMIN_PASSWORD=$(q "$ADMIN_PASSWORD")
NEXT_PUBLIC_API_URL=${BASE_URL}
NEXT_PUBLIC_TENANT_SLUG=${SLUG}
NEXT_PUBLIC_ADMIN_URL=/admin
ADMIN_BASE_PATH=/admin
DOMAIN_SYSTEM_SUFFIX=${SUFFIX}
WILDCARD_SSL_READY=false
UPLOAD_SCAN_REQUIRED=false
UPLOAD_IMAGE_REENCODE=true
EOF
# Worker 只持有内部密钥与受限监控连接，不注入业务连接串与数据密钥
cat > "$WORKER_ENV_FILE" <<EOF
NODE_ENV=production
REDIS_URL=redis://127.0.0.1:6379
API_INTERNAL_URL=http://127.0.0.1:4000
WORKER_INTERNAL_SECRET=${WORKER_SECRET}
MONITOR_DATABASE_URL=postgresql://llx_monitor:${MONITOR_PW}@127.0.0.1:5432/${DB_NAME}
WORKER_ID=llx-worker-1
WORKER_CONCURRENCY=5
EOF
chmod 600 "$ENV_FILE" "$WORKER_ENV_FILE"
info "配置已写入 $ENV_FILE（权限 600）"

# ── 数据库：建角色建库 → 迁移 ───────────────────────────────────────
log "初始化数据库"
# 一次性安装管理员角色：密码随机生成、不落盘，装完即禁用登录
INSTALLER_PW="$(gen_db_password)"
sudo -u postgres psql -v ON_ERROR_STOP=1 -q <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'llx_installer') THEN
    CREATE ROLE llx_installer LOGIN SUPERUSER PASSWORD '${INSTALLER_PW}';
  ELSE
    ALTER ROLE llx_installer LOGIN SUPERUSER PASSWORD '${INSTALLER_PW}';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'llx') THEN
    CREATE ROLE llx LOGIN PASSWORD '${MIGRATION_PW}';
  ELSE
    ALTER ROLE llx LOGIN PASSWORD '${MIGRATION_PW}';
  END IF;
END \$\$;
SQL
DB_EXISTS="$(sudo -u postgres psql -Atc "SELECT count(*) FROM pg_database WHERE datname = '${DB_NAME}'")"
if [[ "$DB_EXISTS" != "1" ]]; then
  sudo -u postgres createdb -O llx "$DB_NAME"
fi
info "数据库 $DB_NAME 就绪"

chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"
chmod 750 "$INSTALL_DIR"
chmod 600 "$ENV_FILE" "$WORKER_ENV_FILE"

log "安装依赖（npm ci）"
sudo -u "$SERVICE_USER" env HOME="$INSTALL_DIR" npm_config_cache="$INSTALL_DIR/.npm" \
  bash -c "cd '$INSTALL_DIR' && npm ci --no-audit --no-fund" >/dev/null
info "依赖安装完成"

log "执行数据库迁移"
# db-fresh-install 自带生产主机保护，NODE_ENV 不能是 production
sudo -u "$SERVICE_USER" env HOME="$INSTALL_DIR" NODE_ENV=development \
  ADMIN_DATABASE_URL="postgresql://llx_installer:${INSTALLER_PW}@127.0.0.1:5432/${DB_NAME}" \
  DATABASE_URL="postgresql://llx:${MIGRATION_PW}@127.0.0.1:5432/${DB_NAME}" \
  APP_DATABASE_URL="postgresql://llx_app:${APP_PW}@127.0.0.1:5432/${DB_NAME}" \
  PLATFORM_DATABASE_URL="postgresql://llx_platform:${PLATFORM_PW}@127.0.0.1:5432/${DB_NAME}" \
  MONITOR_DATABASE_URL="postgresql://llx_monitor:${MONITOR_PW}@127.0.0.1:5432/${DB_NAME}" \
  LLX_APP_PASSWORD="$APP_PW" \
  LLX_PLATFORM_PASSWORD="$PLATFORM_PW" \
  LLX_MONITOR_PASSWORD="$MONITOR_PW" \
  bash -c "cd '$INSTALL_DIR' && bash scripts/db-fresh-install.sh"
# 安装管理员用完即禁用，重跑时脚本会重新启用并轮换密码
sudo -u postgres psql -v ON_ERROR_STOP=1 -qc "ALTER ROLE llx_installer NOLOGIN"
info "迁移完成，安装管理员角色已禁用"

if [[ ! -f "$MARKER_FILE" || "$RESET_ADMIN" == 1 ]]; then
  log "创建主站与总部管理员"
  sudo -u "$SERVICE_USER" env HOME="$INSTALL_DIR" \
    bash -c "cd '$INSTALL_DIR' && node scripts/bootstrap-main-store.mjs"
  date -u +%FT%TZ > "$MARKER_FILE"
  chown "$SERVICE_USER:$SERVICE_USER" "$MARKER_FILE"
else
  info "已初始化过，跳过建站（管理员密码不变；重置加 --reset-admin）"
fi

# ── 构建 ────────────────────────────────────────────────────────────
log "构建（API、Worker、前台、后台）"
sudo -u "$SERVICE_USER" env HOME="$INSTALL_DIR" npm_config_cache="$INSTALL_DIR/.npm" \
  NEXT_PUBLIC_API_URL="$BASE_URL" \
  NEXT_PUBLIC_TENANT_SLUG="$SLUG" \
  NEXT_PUBLIC_ADMIN_URL="/admin" \
  ADMIN_BASE_PATH="/admin" \
  bash -c "cd '$INSTALL_DIR' && npm run build" >/dev/null
info "构建完成"

# ── systemd 服务 ────────────────────────────────────────────────────
log "写入 systemd 服务并启动"
NODE_BIN="$(command -v node)"
NPM_BIN="$(command -v npm)"

write_unit() { # 名称 描述 EnvironmentFile ExecStart
  cat > "/etc/systemd/system/$1.service" <<EOF
[Unit]
Description=$2
After=network.target ${PG_SERVICE}.service ${REDIS_SERVICE}.service
Wants=${PG_SERVICE}.service ${REDIS_SERVICE}.service

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_USER
WorkingDirectory=$INSTALL_DIR
EnvironmentFile=$3
Environment=NODE_ENV=production
ExecStart=$4
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ReadWritePaths=$INSTALL_DIR/storage

[Install]
WantedBy=multi-user.target
EOF
}

write_unit llx-store-api "LLX Store API" "$ENV_FILE" \
  "$NODE_BIN $INSTALL_DIR/apps/api/dist/server.js"
write_unit llx-store-worker "LLX Store Worker" "$WORKER_ENV_FILE" \
  "$NODE_BIN $INSTALL_DIR/apps/worker/dist/index.js"
write_unit llx-store-storefront "LLX Store 前台" "$ENV_FILE" \
  "$NPM_BIN --workspace @llx/storefront run start -- -H 127.0.0.1"
write_unit llx-store-admin "LLX Store 后台" "$ENV_FILE" \
  "$NPM_BIN --workspace @llx/admin run start -- -H 127.0.0.1"

systemctl daemon-reload
systemctl enable llx-store-api llx-store-worker llx-store-storefront llx-store-admin >/dev/null 2>&1
systemctl restart llx-store-api llx-store-worker llx-store-storefront llx-store-admin

# 防火墙已启用时放行 80/443（未启用不擅自开启）
UFW_STATUS=""
command -v ufw >/dev/null 2>&1 && UFW_STATUS="$(ufw status 2>/dev/null || true)"
if [[ "$UFW_STATUS" == *"Status: active"* ]]; then
  ufw allow 80/tcp >/dev/null || true
  ufw allow 443/tcp >/dev/null || true
  info "已在 ufw 放行 80/443"
fi
if command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld; then
  firewall-cmd --permanent --add-service=http >/dev/null || true
  firewall-cmd --permanent --add-service=https >/dev/null || true
  firewall-cmd --reload >/dev/null || true
  info "已在 firewalld 放行 http/https"
fi

# ── 健康检查 ────────────────────────────────────────────────────────
log "健康检查"
HEALTH_OK=0
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:4000/health" >/dev/null 2>&1; then
    HEALTH_OK=1
    break
  fi
  sleep 2
done
if [[ "$HEALTH_OK" == 1 ]]; then
  info "API 健康检查通过"
else
  warn "API 健康检查未通过，查看日志：journalctl -u llx-store-api -n 50"
fi
for svc in llx-store-api llx-store-worker llx-store-storefront llx-store-admin; do
  if systemctl is-active --quiet "$svc"; then
    info "$svc 运行中"
  else
    warn "$svc 未运行，查看日志：journalctl -u $svc -n 50"
  fi
done
if curl -fsS -H "Host: $DOMAIN" "http://127.0.0.1/" >/dev/null 2>&1; then
  info "前台经 Nginx 访问正常"
else
  warn "前台经 Nginx 暂未响应（服务可能还在启动），稍后访问 $BASE_URL 确认"
fi

cat <<EOF

安装完成。

  网站        $BASE_URL
  管理后台    $BASE_URL/admin
  管理员      $ADMIN_EMAIL
EOF
if [[ -n "$GENERATED_ADMIN_PASSWORD" ]]; then
  cat <<EOF
  初始密码    $GENERATED_ADMIN_PASSWORD
              （只显示这一次；首次登录后请立即修改并绑定双因素认证）
EOF
fi
cat <<EOF

常用命令：
  systemctl status llx-store-api llx-store-worker llx-store-storefront llx-store-admin
  journalctl -u llx-store-api -f

升级/修复：重新运行本脚本即可，密钥、数据库与上传文件保留。
分站泛域名（*.$SUFFIX）的解析与通配符证书见 docs/泛域名与自动SSL教程.md。
支付、邮件等渠道在后台「插件集成」里填写配置后启用。
EOF
