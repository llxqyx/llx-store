#!/usr/bin/env bash
# LLX Store 商家/分站系统域名自动 SSL。
# 商家/分站申请开通后域名写入 TenantDomain（ACTIVE+VERIFIED），本脚本由
# systemd timer 周期运行：为尚无证书的系统域名自动 certbot HTTP-01 签发、
# 生成独立 Nginx HTTPS 站点并 reload，证书状态回写数据库供后台真实显示。
# 续期由 certbot 自带 timer 负责，deploy hook reload nginx。
# 只处理后缀池启用后缀下的域名；不改 DNS、不动其他站点。
set -u

DB_NAME="${LLX_DB_NAME:-llx_store}"
WEBROOT="${ACME_WEBROOT:-/var/www/letsencrypt}"
STATE_DIR="/var/lib/llx-domain-ssl"
LOG_TAG="llx-domain-ssl"
mkdir -p "$STATE_DIR"

log() { echo "[$LOG_TAG] $*"; logger -t "$LOG_TAG" "$*" 2>/dev/null || true; }

psql_db() { sudo -u postgres psql -d "$DB_NAME" -Atc "$1"; }

# 启用后缀下的 ACTIVE+VERIFIED 域名（商家/分站系统域名）。
HOSTS=$(psql_db "select d.hostname || '|' || case when exists (select 1 from \"Merchant\" m where m.hostname=d.hostname) then 'MERCHANT' else 'BRANCH' end from \"TenantDomain\" d where d.\"domainStatus\"='ACTIVE' and d.\"verificationStatus\"='VERIFIED' and exists (select 1 from \"SystemDomainSuffix\" s where s.enabled and d.hostname like '%.' || s.suffix) order by d.hostname;" 2>/dev/null) || {
  log "数据库查询失败，本轮跳过"; exit 0;
}

changed=0
for entry in $HOSTS; do
  host="${entry%%|*}"
  purpose="${entry##*|}"
  case "$host" in *[!a-z0-9.-]*|"") continue;; esac
  cert="/etc/letsencrypt/live/$host/fullchain.pem"
  site="/etc/nginx/sites-available/llx-domain-$host.conf"
  link="/etc/nginx/sites-enabled/llx-domain-$host.conf"

  if [ ! -f "$cert" ]; then
    # 失败退避：同一域名 5 分钟内不重复尝试，避免触发签发限流；
    # 开通后下一轮扫描（2 分钟内）即签发，不再长时间等待。
    stamp="$STATE_DIR/$host.last-try"
    now=$(date +%s)
    if [ -f "$stamp" ] && [ $((now - $(cat "$stamp" 2>/dev/null || echo 0))) -lt 300 ]; then
      continue
    fi
    log "为 $host 签发证书（HTTP-01）"
    if certbot certonly --webroot -w "$WEBROOT" -d "$host" --non-interactive --agree-tos --keep-until-expiring >>"$STATE_DIR/certbot.log" 2>&1; then
      log "$host 证书签发成功"
    else
      echo "$now" > "$stamp"
      log "$host 证书签发失败，详情见 $STATE_DIR/certbot.log"
      psql_db "update \"TenantDomain\" set \"sslStatus\"='PENDING', \"sslLastCheckedAt\"=now(), \"lastSslDetail\"=jsonb_build_object('detail','自动签发失败，系统将重试；请检查域名解析是否指向本服务器','source','auto-ssl') where hostname='$host';" >/dev/null 2>&1 || true
      continue
    fi
  fi

  # 商家域名 /admin 绝不进总部/官网后台：跳商家后台；分站 /admin 为分站后台。
  if [ "$purpose" = "MERCHANT" ]; then
    admin_location='    location = /admin { return 302 /merchant-admin; }
    location /admin/ { return 302 /merchant-admin; }'
  else
    admin_location='    location /admin { proxy_pass http://llx_store_admin; }'
  fi
  tmp_site=$(mktemp)
  cat > "$tmp_site" <<EOF
# LLX Store 系统域名 $host（自动生成，勿手改；商家/分站独立 HTTPS）
server {
    listen 80;
    listen [::]:80;
    server_name $host;
    server_tokens off;
    location ^~ /.well-known/acme-challenge/ {
        root $WEBROOT;
        default_type "text/plain";
    }
    location / { return 301 https://\$host\$request_uri; }
}
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name $host;
    server_tokens off;
    client_max_body_size 20m;
    ssl_certificate /etc/letsencrypt/live/$host/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$host/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    gzip on;
    gzip_types text/css application/javascript application/json image/svg+xml;
    gzip_min_length 1024;
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_set_header X-Forwarded-Host \$host;
    location ^~ /v1/storage/mock-upload/ {
        proxy_pass http://llx_store_api;
        proxy_request_buffering off;
        proxy_connect_timeout 10s;
        proxy_send_timeout 180s;
        proxy_read_timeout 180s;
        client_max_body_size 20m;
    }
    location /v1/ {
        proxy_pass http://llx_store_api;
        proxy_connect_timeout 10s;
        proxy_send_timeout 120s;
        proxy_read_timeout 120s;
    }
    location = /health { proxy_pass http://llx_store_api; }
    location = /ready { proxy_pass http://llx_store_api; }
$admin_location
    location /_next/static/ {
        proxy_pass http://llx_store_storefront;
        proxy_hide_header Cache-Control;
        add_header Cache-Control "public, max-age=31536000, immutable" always;
    }
    location / {
        proxy_pass http://llx_store_storefront;
        proxy_hide_header Cache-Control;
        add_header Cache-Control "no-store, no-cache, must-revalidate" always;
    }
}
EOF
  if [ ! -f "$site" ] || ! cmp -s "$tmp_site" "$site"; then
    cp "$tmp_site" "$site"
    ln -sf "$site" "$link"
    changed=1
    log "已生成/更新 $host 的 HTTPS 站点配置"
  fi
  rm -f "$tmp_site"

  # 回写真实证书状态（到期/签发者），后台域名管理据此显示。
  expiry=$(openssl x509 -in "$cert" -noout -enddate 2>/dev/null | cut -d= -f2)
  issuer=$(openssl x509 -in "$cert" -noout -issuer 2>/dev/null | sed -n 's/.*O *= *\([^,]*\).*/\1/p' | sed "s/'/''/g")
  if [ -n "$expiry" ]; then
    psql_db "update \"TenantDomain\" set \"sslStatus\"='VALID', \"sslExpiresAt\"='$expiry'::timestamptz, \"sslIssuer\"='$issuer', \"sslLastCheckedAt\"=now(), \"lastSslDetail\"=jsonb_build_object('detail','自动签发证书已生效，系统自动续期','source','auto-ssl') where hostname='$host';" >/dev/null 2>&1 || true
  fi
done

# 清理已删除/未绑定域名的残留站点：域名绑定删除后，自动生成的
# Nginx 站点必须同步删除，打开该域名只应得到 404（前台中间件或
# 默认站点），不能继续以店铺站点对外。证书文件保留给 certbot
# 续期管理，站点引用删除后不再对外提供服务。
for site in /etc/nginx/sites-available/llx-domain-*.conf; do
  [ -e "$site" ] || continue
  host=$(basename "$site" .conf)
  host=${host#llx-domain-}
  case "$host" in *[!a-z0-9.-]*|"") continue;; esac
  if ! printf '%s\n' "$HOSTS" | grep -q "^$host|"; then
    rm -f "$site" "/etc/nginx/sites-enabled/llx-domain-$host.conf"
    changed=1
    log "已删除未绑定域名 $host 的残留 HTTPS 站点配置"
  fi
done

if [ "$changed" = "1" ]; then
  if nginx -t >>"$STATE_DIR/certbot.log" 2>&1; then
    systemctl reload nginx && log "nginx 已 reload，新域名 HTTPS 生效"
  else
    log "nginx -t 失败，未 reload，请检查新站点配置"
    exit 1
  fi
fi
exit 0
