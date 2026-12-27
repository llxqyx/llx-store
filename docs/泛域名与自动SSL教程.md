# 分站泛域名与自动 SSL 配置

分站域名形如 `abc.example.com`。用户在客户中心填好站名、前缀、套餐、
SEO 和后台账号，付款确认后系统自动建店、分配这个域名、写入站名与
SEO，并把管理员账号设为店主。要让新分站域名一开通就能打开，还差
服务器侧三件事：泛解析、通配符证书、反向代理按域名转发。这三件
配好一次，之后每个新分站都不用再单独申请证书。

## 1. 泛解析

在域名服务商处给 `example.com` 加一条记录：

| 类型 | 主机记录 | 记录值 |
| --- | --- | --- |
| A | `*` | 服务器公网 IP |

如果主站走 CDN 或负载均衡，改用 CNAME 指向平台接入域名，并在后台
域名策略里把 CNAME 目标填成同一个域名，方便系统检测解析状态。

注意：泛解析只覆盖一级子域名。`abc.example.com` 可以，
`a.b.example.com` 不行，分站前缀也因此只允许一层。

## 2. 通配符证书

通配符证书只能用 DNS 验证签发。下面以 Let's Encrypt 和 Cloudflare
托管的域名为例；域名不在 Cloudflare 时，把插件换成对应服务商的
certbot 插件即可，步骤相同。

```bash
sudo apt install certbot python3-certbot-dns-cloudflare
sudo mkdir -p /etc/letsencrypt
sudo tee /etc/letsencrypt/cloudflare.ini >/dev/null <<'EOF'
dns_cloudflare_api_token = 在 Cloudflare 创建的 API 令牌（只给该域名 DNS 编辑权限）
EOF
sudo chmod 600 /etc/letsencrypt/cloudflare.ini
sudo certbot certonly --dns-cloudflare \
  --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini \
  -d example.com -d '*.example.com'
```

令牌只放在服务器上，不要写进源码或聊天记录。证书续期由 certbot
自带的定时任务处理，续期后需要让 Nginx 重新加载，在
`/etc/letsencrypt/renewal-hooks/deploy/` 放一个脚本执行
`nginx -t && systemctl reload nginx`。

## 3. 反向代理

Nginx 增加一个通配符站点，证书用上一步签发的，转发规则和主站一致：
`/v1/` 与 `/health` 给 API，`/admin` 给后台，其余给前台。关键是把
原始域名透传给应用，系统靠域名识别是哪个分站。

```nginx
server {
    listen 443 ssl http2;
    server_name *.example.com;

    ssl_certificate     /etc/letsencrypt/live/example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/example.com/privkey.pem;

    client_max_body_size 20m;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host $host;

    location /v1/    { proxy_pass http://127.0.0.1:4000; }
    location = /health { proxy_pass http://127.0.0.1:4000; }
    location /admin  { proxy_pass http://127.0.0.1:3100; }
    location /       { proxy_pass http://127.0.0.1:3000; }
}

server {
    listen 80;
    server_name *.example.com;
    location / { return 308 https://$host$request_uri; }
}
```

改完先 `nginx -t`，通过再 reload。不要覆盖主站和邮箱等已有站点配置。

## 4. 打开系统开关并验证

三件事都确认无误后，在服务器 `.env` 里设置：

```bash
WILDCARD_SSL_READY=true
```

重启 API。之后新开通的分站，域名 SSL 状态会自动记为有效；开关没开
时记为待配置，不会假装已经签发。已开通的分站在后台域名管理里点
「检测 SSL」即可刷新状态。

验证顺序：

1. 随便解析一个不存在的前缀，能打开前台且证书有效，说明泛解析和
   通配符证书通了（页面会提示店铺不存在，这是正常的）。
2. 走一遍自助申请：填站名、前缀、SEO、后台账号，付款后总部确认。
3. 打开 `https://前缀.example.com` 看到分站前台，站名与 SEO 已生效；
   打开 `/admin` 用申请时填的账号密码登录，是分站后台且菜单按套餐显示。

## 5. 自定义域名

分站绑自己的域名时不走泛解析：在域名中心添加域名，按提示加 TXT
验证和 CNAME 指向平台接入域名，验证通过后在反向代理为该域名单独
签发证书（HTTP 验证即可），再设为主域名。套餐需包含自定义域名功能。
