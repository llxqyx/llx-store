# 分站泛域名与自动 SSL 配置

分站域名形如 `abc.llxqy.icu`。用户在客户中心填好站名、前缀、套餐、
SEO 和后台账号，付款确认后系统自动建店、分配这个域名、写入站名与
SEO，并把管理员账号设为店主。要让新分站域名一开通就能打开，还差
服务器侧三件事：泛解析、通配符证书、反向代理按域名转发。这三件
配好一次，之后每个新分站都不用再单独申请证书。

## 1. 泛解析

在域名服务商处给 `llxqy.icu` 加一条记录：

| 类型 | 主机记录 | 记录值 |
| --- | --- | --- |
| A | `*` | 服务器公网 IP |

如果主站走 CDN 或负载均衡，改用 CNAME 指向平台接入域名，并在后台
域名策略里把 CNAME 目标填成同一个域名，方便系统检测解析状态。

注意：泛解析只覆盖一级子域名。`abc.llxqy.icu` 可以，
`a.b.llxqy.icu` 不行，分站前缀也因此只允许一层。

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
  -d llxqy.icu -d '*.llxqy.icu'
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
    server_name *.llxqy.icu;

    ssl_certificate     /etc/letsencrypt/live/llxqy.icu/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/llxqy.icu/privkey.pem;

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
    server_name *.llxqy.icu;
    location / { return 308 https://$host$request_uri; }
}
```

改完先 `nginx -t`，通过再 reload。不要覆盖主站和邮箱等已有站点配置。

## 4. 配置证书路径并验证（以实际状态为准）

三件事都确认无误后，在服务器 `.env` 里设置反向代理实际安装的证书
文件路径，重启 API：

```bash
WILDCARD_SSL_CERT_PATH=/etc/letsencrypt/live/llxqy.icu/fullchain.pem
# 可选：运维声明泛证书已就绪（只是提示，不作为生效依据）
WILDCARD_SSL_READY=true
```

客户申请分站付款确认开通时，系统会自动实测 SSL：先做 TLS 实测
（以服务器实际返回的证书为准），连不上时解析证书文件核对 SAN
覆盖、有效期与签发者。泛证书真实覆盖该分站域名才记为有效；
未部署、未覆盖、自签或已过期都如实记为待配置/异常并写明原因，
单独打开 `WILDCARD_SSL_READY` 不会把状态记为已生效，不虚报。
商家域名（`*.llxqy.online`）同理；两个后缀共用一个证书文件路径时，
证书 SAN 需同时覆盖两个通配符，否则未覆盖的一侧如实记待配置。
已开通的分站在后台域名管理里点「检测 SSL」即可按实际状态刷新；
后台域名后缀池的「生成配置并检测解析」会同时给出泛解析与泛域名
证书实际状态。

验证顺序：

1. 随便解析一个不存在的前缀，能打开前台且证书有效，说明泛解析和
   通配符证书通了（页面会提示店铺不存在，这是正常的）。
2. 走一遍自助申请：填站名、前缀、SEO、后台账号，付款后总部确认。
3. 打开 `https://前缀.llxqy.icu` 看到分站前台，站名与 SEO 已生效；
   打开 `/admin` 用申请时填的账号密码登录，是分站后台且菜单按套餐显示。

## 5. 自定义域名

分站绑自己的域名时不走泛解析：在域名中心添加域名，按提示加 TXT
验证和 CNAME 指向平台接入域名，验证通过后在反向代理为该域名单独
签发证书（HTTP 验证即可），再设为主域名。套餐需包含自定义域名功能。
