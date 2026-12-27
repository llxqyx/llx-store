# 示例商城 配置指南

## 1. 配置原则

- 真实密钥不得提交到源码仓库。
- 开发、测试和生产环境必须使用不同的数据库、Redis、拆分密钥和第三方凭据。
- 原 `APP_SECRET` 已拆分为 `WORKER_INTERNAL_SECRET` / `DATA_ENCRYPTION_KEY` /
  `STORAGE_SIGNING_KEY` / `AUTH_HASH_KEY` 四把互不相同的密钥；`APP_SECRET`
  仅作遗留历史密文解密。详见 `docs/P0P1-密钥WebhookOIDC报告.md`。
- 生产环境必须使用 HTTPS、Secure Cookie、已验证域名和受 RLS 约束的数据库运行时账号。

## 2. API 环境变量

| 变量 | 说明 | 生产要求 |
|---|---|---|
| `NODE_ENV` | `development` / `test` / `production` | 必须为 `production` |
| `DATABASE_URL` | 迁移和种子使用的数据库连接 | 使用迁移账号，强密码 |
| `APP_DATABASE_URL` | API 运行时数据库连接 | 使用非超级用户 `llx_app` |
| `REDIS_URL` | Redis 连接（多实例共享限流计数） | 生产必填；无 Redis 客户端生产拒绝启动 |
| `API_HOST` | API 监听地址 | 建议仅监听内网或反向代理后 |
| `API_PORT` | API 端口 | 默认 4000 |
| `WORKER_INTERNAL_SECRET` | API 内部接口鉴权（API 与 Worker 相同值，Worker 只持此密钥） | 生产必填，至少 32 字符 |
| `DATA_ENCRYPTION_KEY` / `DATA_ENCRYPTION_KEY_ID` / `DATA_ENCRYPTION_PREVIOUS_KEYS` | 数据库密文 envelope 加密密钥环（仅 API） | 生产必填，至少 32 字符 |
| `STORAGE_SIGNING_KEY` | 本地存储上传令牌签名（仅 API） | 生产必填，至少 32 字符 |
| `AUTH_HASH_KEY` | 认证哈希/OIDC state 签名（仅 API） | 生产必填，至少 32 字符 |
| `APP_SECRET` | 遗留变量，仅解密拆分前 v1 历史密文 | 全新安装不设置；存量升级过渡期保留 |
| `ALERT_WEBHOOK_SECRET` | 告警 Webhook HMAC 签名密钥 | 建议设置，至少 32 字符 |
| `OIDC_ALLOWED_ISSUERS` | LLX ID issuer 白名单（逗号分隔 https） | 生产未设置则 LLX ID 登录禁用 |
| `CORS_ORIGINS` | 允许的前台/后台来源，逗号分隔 | 只填写真实 HTTPS 域名 |
| `ALLOW_DEV_TENANT_HEADER` | 开发店铺 Header | 生产必须为 `false` |
| `EXPOSE_DEV_AUTH_TOKENS` | 返回开发验证/重置令牌 | 生产必须为 `false` |
| `MOCK_PAYMENT_SECRET` | Mock 支付密钥 | 生产不得设置 |
| `SESSION_TTL_DAYS` | 会话有效天数 | 1–90 |
| `COOKIE_SECURE` | Cookie Secure 属性 | 生产默认启用 |
| `TRUST_PROXY` | 是否信任反向代理转发头 | 生产不得单独设为 `true`，必须配合 `TRUSTED_PROXIES` |
| `TRUSTED_PROXIES` | 可信反向代理 IP/CIDR 名单（逗号分隔） | 仅名单内代理的 `X-Forwarded-For/Host` 被采信；禁止 `/0`；直连部署留空 |
| `AUTH_AUDIT_RETENTION_DAYS` | 登录失败/风险审计在线保留天数 | 默认 180（30–3650）；超期聚合归档后清理 |
| `LOG_LEVEL` | 日志等级 | 建议 `info` |

## 3. 前台与后台环境变量

店铺前台：

```dotenv
NEXT_PUBLIC_API_URL=http://localhost:4000
NEXT_PUBLIC_TENANT_SLUG=demo
```

管理后台：

```dotenv
NEXT_PUBLIC_API_URL=http://localhost:4000
NEXT_PUBLIC_TENANT_SLUG=demo
```

生产环境应通过已验证域名解析店铺，不应依赖客户端店铺 slug 作为授权依据。

## 4. 数据库账号

- 迁移账号：负责执行 Prisma 迁移和种子，权限较高。
- 运行时账号：建议使用 `llx_app`，非超级用户、不能绕过 RLS，只拥有业务表读写权限。
- 参考 `infrastructure/postgres/roles.sql` 创建和授权运行时账号。
- 每次新增店铺表后，都必须同步 RLS 策略和运行时账号授权。

## 5. 店铺与域名

- 店铺模式：`INDEPENDENT`、`RESELLER`、`WHITE_LABEL`。
- 自定义域名必须添加 DNS TXT 验证记录并通过验证。
- 未验证域名不得作为生产店铺解析依据。
- 域名、TLS 证书和反向代理路由需要单独规划，不能直接修改现有生产 Nginx。

## 6. 第三方集成配置

以下集成在取得官方资料前保持停用：

- 易支付：需要具体服务商文档、签名规则、回调格式和测试凭据。
- 供应商：需要接口文档、鉴权、商品字段、下单/查单规则和测试环境。
- Telegram：需要 Bot Token、Chat ID 和通知对象规则。
- S+T API：需要官方文档、仓库、Bot/API 地址或示例。
- Google/QQ/Telegram/LLX ID 登录：需要应用配置、回调域名和审核资料。
- 邮件：需要 SMTP 或邮件服务商、发件域名和 SPF/DKIM/DMARC 配置。

不得把第三方密钥写入前端环境变量或源码。
