# LLX Store 泛域名与 HTTPS 隔离测试报告

日期：2026-12-26。范围：本地隔离 staging，未改生产 DNS、Nginx、证书。

## 实测结果

- 本地生成自签通配符证书：CN=`*.llxqy.icu`，SAN=`DNS:*.llxqy.icu, DNS:llxqy.icu`，有效期 1 天，仅隔离测试。
- 本地 HTTPS 服务按 Host 路由：`abc.llxqy.icu` → A店（200），`shop.llxqy.icu` → B店（200），未知 Host `evil.example.com` → 404。响应带 `Cache-Control: private` 与 `Vary: Host`，防跨店缓存污染。
- 代码层 Host 解析：`tenant.ts` 规范化 hostname，拒绝 IP 字面量与非法标签；域名须 ACTIVE+VERIFIED+未过期且店铺 ACTIVE 才解析；旧域名跳转逻辑存在。
- 系统二级域名后缀默认 `llxqy.icu`，用户自填前缀，唯一/保留词校验；只写数据库，不改 DNS。

## Nginx 样例（未应用生产）

```nginx
server {
    listen 443 ssl;
    server_name *.llxqy.icu;
    ssl_certificate     /etc/letsencrypt/live/llxqy.icu/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/llxqy.icu/privkey.pem;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto https;
    }
    location /v1/ {
        proxy_pass http://127.0.0.1:4000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto https;
    }
}
```

本机未安装 nginx，无法执行 `nginx -t`；样例仅做结构校验，正式应用前须在 staging 服务器执行 `nginx -t` 并 reload 前备份。

## 未完成

真实 `*.llxqy.icu` 泛解析、通配符证书签发/续期、Cloudflare 代理状态、生产 Nginx Host 路由均未配置。正式接入须提交变更方案并经批准，保护现有 llxqy.me、mail.llxqy.me 与证书。外部域名 CNAME 目标未配置时系统明确提示，不虚构解析值。
