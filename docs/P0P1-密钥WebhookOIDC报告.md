# P0/P1 密钥拆分、Webhook SSRF/HMAC、OIDC 严格校验报告

日期：2026-12-26
范围：`~/workspace/llx-store-next` 独立副本。未连接、未修改任何生产环境；
未改动 Worker 可靠性逻辑、上传链路与 CI（仅按任务要求把 Worker 的
内部密钥变量改名，见 §1.3）。

## 1. APP_SECRET 拆分

### 1.1 拆分结果

原 `APP_SECRET` 一秘多用（内部鉴权 = 密文加密主密钥派生源 = 存储签名 =
认证哈希），且 Worker 持有它，Worker 泄露即可解密全站卡密/MFA/支付/
供应商/插件密文。现拆为四把互不相同的密钥：

| 环境变量 | 用途 | 持有方 |
|---|---|---|
| `WORKER_INTERNAL_SECRET` | API 内部接口鉴权头 `x-llx-internal-secret` | API + Worker（相同值） |
| `DATA_ENCRYPTION_KEY`（+`DATA_ENCRYPTION_KEY_ID`、`DATA_ENCRYPTION_PREVIOUS_KEYS`） | 数据库密文 envelope 加密密钥环 | 仅 API |
| `STORAGE_SIGNING_KEY` | 本地存储上传令牌 HMAC 签名 | 仅 API |
| `AUTH_HASH_KEY` | IP/邮箱审计哈希、登录挑战码哈希、MFA 恢复码哈希、OIDC state Cookie 签名 | 仅 API |
| `APP_SECRET`（遗留） | 仅解密拆分前的 v1 历史密文、比对历史哈希/恢复码 | 仅 API，过渡期保留 |
| `ALERT_WEBHOOK_SECRET` | 告警 Webhook HMAC 签名（见 §3.3） | 仅 API |

配置校验（`apps/api/src/config.ts` `resolveSplitSecrets`）：

- 生产：四把拆分密钥必须全部显式配置，缺任一拒绝启动；只配
  `APP_SECRET` 不再能启动生产。
- 显式配置的密钥两两必须不同，且不得与 `APP_SECRET`、
  `ALERT_WEBHOOK_SECRET`、`MOCK_PAYMENT_SECRET`、`LISTENER_TOKEN`
  相同，相同拒绝启动。
- 非生产：未配置的拆分密钥由 `APP_SECRET` 经 HKDF 域分离派生
  （本地/CI 沿用单变量启动），启动时打印警告；两者都缺失时报错列明缺项。
- 内部密钥比较改为先 SHA-256 再 `timingSafeEqual`，不泄露长度差异
  （`secret.ts` `internalSecretMatches`，三处内部接口统一使用）。

其它用途切换细节：

- Mock 支付密钥不再回退到主密钥：只能来自 `MOCK_PAYMENT_SECRET`
  或后台加密配置，未配置时明确返回 501 `MOCK_PAYMENT_NOT_CONFIGURED`。
- 会话/审计 IP 哈希改为 `AUTH_HASH_KEY` 的 HMAC；过渡期风险评估会把
  与当前 IP 遗留哈希相同的历史记录视为同一 IP，避免切换后全体用户
  被误判新 IP。MFA 恢复码核销同时比对新旧两种哈希，旧恢复码仍可
  核销一次；新签发只写新哈希。
- 存储上传令牌改用 `STORAGE_SIGNING_KEY` 并加域前缀；令牌有效期
  15 分钟，不做旧令牌兼容（切换瞬间未完成上传需重新获取令牌）。

### 1.2 版本化 AES-GCM envelope（`apps/api/src/secret.ts`）

- 新写入格式 v2：`v2.<keyId>.<iv>.<tag>.<ciphertext>`，AES-256-GCM，
  密钥由 HKDF-SHA256（salt `llx-store-data-encryption`，info
  `v2:<keyId>`）从密钥材料派生；AAD 绑定版本、keyId 与调用方上下文，
  密文不能在不同字段用途间移植，篡改 keyId 段也会认证失败。
- 上下文（purpose）已在全部加解密调用点接线：`mfa-secret`、
  `payment-provider-secret`、`plugin-secret`、`supplier-secret`、
  `card-key`、`delivery-content`、`webhook-secret`。
- 历史 v1 格式 `v1.<iv>.<tag>.<ciphertext>` 仅解密，派生算法与拆分前
  逐字一致（`sha256("llx-store-secret:" + APP_SECRET)`），需配置遗留
  `APP_SECRET`；新写入永不产生 v1。
- 轮换：新密钥设为 `DATA_ENCRYPTION_KEY` + 新 `DATA_ENCRYPTION_KEY_ID`，
  旧密钥移入 `DATA_ENCRYPTION_PREVIOUS_KEYS`（格式
  `keyId=密钥;keyId2=密钥2`，密钥本身不得含分号）；新写入用新密钥，
  旧密文可读。提供 `needsReencryption` / `reencryptSecret` 供批量
  重加密（批量任务本身未实现，见 §6）。
- keyId 格式 `[A-Za-z0-9][A-Za-z0-9_-]{0,31}`；密钥环内材料重复、
  与遗留密钥相同均拒绝。

### 1.3 Worker 不持数据密钥

`apps/worker/src/index.ts` 仅做变量改名：`APP_SECRET` →
`WORKER_INTERNAL_SECRET`（配置项与内部请求头两处），可靠性/调度/
门禁逻辑未动。Worker 源码不再引用 `DATA_ENCRYPTION_KEY` /
`STORAGE_SIGNING_KEY` / `AUTH_HASH_KEY`，有测试断言锁定。
`apps/worker/.env.example` 同步更新并注明切勿注入其它密钥。

### 1.4 存量升级步骤（供后续部署审批时执行，本次未部署）

1. 生成四把互不相同的新密钥（各 ≥32 字符随机串）。
2. API 环境：填四把拆分密钥，保留原 `APP_SECRET`（遗留解密）；
   Worker 环境：只填 `WORKER_INTERNAL_SECRET`（与 API 相同），
   删除 `APP_SECRET`。
3. 重启 API 与 Worker；验证内部任务、后台登录、卡密/插件解密正常。
4. 历史密文全部重加密为 v2、旧恢复码轮换后，移除 API 的
   `APP_SECRET`。在此之前移除会导致 v1 密文无法解密（明确报错，
   不会静默损坏）。

## 2. 出站 HTTP SSRF 防护（新增 `apps/api/src/outbound-http.ts`）

所有由租户/插件配置决定目标地址的请求统一经此客户端发出：

- 仅 https（策略显式允许时才放行 http，仅限非生产本地联调）；
  URL 不得含凭据/fragment；主机名拒绝 localhost、`.local`、
  `.internal` 等后缀、云元数据主机名与单标签主机名。
- DNS 解析全部地址逐一校验：任一为私有/保留/回环/链路本地
  （含 169.254.169.254）/CGNAT/组播/文档保留段即整体拒绝，
  覆盖 IPv4、IPv6、IPv4 映射与 NAT64 内嵌地址。
- 连接钉住已校验 IP（自定义 lookup），TLS SNI/证书校验仍用原
  主机名，消除校验后重解析的 DNS rebinding 窗口。
- 不跟随重定向（3xx 原样返回，调用方按失败处理）；请求/响应体积
  与总超时有上限。
- `agent: false`：禁用全局 Agent 与 `NODE_USE_ENV_PROXY` 环境代理。
  实测发现环境代理会绕过 IP 钉住（代理侧重新解析），此项为关键修复。

## 3. Webhook

### 3.1 租户 Webhook 投递（`apps/api/src/webhook-delivery.ts`）

此前投递为裸 `fetch(endpoint.url)`：无 SSRF 防护、无签名、跟随重定向。
现改为：

- 经 §2 安全客户端投递；生产策略 https + 公网地址 + 仅 443 端口。
  非生产可临时开启 `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` 联调内网
  接收端，生产开启会被拒绝启动。
- HMAC 签名头：`x-llx-timestamp: <unix秒>`、
  `x-llx-signature: t=<unix秒>,v1=<hex>`，其中
  `v1 = HMAC-SHA256(端点密钥, "<unix秒>.<原始请求体>")`；
  另带 `x-llx-event`、`x-llx-delivery-id`（接收方应按此幂等去重，
  并校验时间戳偏差建议 ±300 秒）。`verifyWebhookSignature` 为
  接收方验签参考实现。
- 端点无签名密钥时失败关闭，拒绝无签名投递（存量无密钥端点须
  补设密钥或重建，见 §3.2 的 PATCH 接口）。

### 3.2 端点管理

- 创建时同步校验 URL（协议/主机名/IP 字面量/端口），内网地址
  返回 400 `WEBHOOK_URL_BLOCKED`。
- 签名密钥未提供时自动生成 `whsec_…` 并只在创建响应回显一次
  （后台页面同步展示）；提供时至少 16 位。创建/更新响应永不包含
  加密后的密钥（此前通用创建接口会回显 `encryptedSecret` 密文，
  已修复）。
- 新增 `PATCH /v1/admin/business-center/webhooks/:id`：可改
  名称/URL/事件/启停/签名密钥，URL 同样过 SSRF 校验。

### 3.3 告警 Webhook

运维在环境变量配置的 `ALERT_WEBHOOK_URL` 属可信输入，允许内网
接收端，但同样经安全客户端（超时/体积/不重定向），生产要求 https；
配置 `ALERT_WEBHOOK_SECRET` 后带与 §3.1 相同格式的 HMAC 签名头。
投递失败写结构化日志（此前静默吞掉），告警本身仍落库。

## 4. OIDC 严格校验（新增 `apps/api/src/oidc.ts`）

此前实现：授权/令牌/userinfo 端点由租户插件配置任意填写，只信
userinfo 返回的 `email_verified`，不验 id_token。租户管理员可指向
自建 IdP 伪造任意已验证邮箱接管他人账户，并把带 `client_secret`
的请求打到内网（SSRF）。现改为失败关闭的严格流程：

- `GOOGLE_OIDC`：issuer 固定 `https://accounts.google.com`，
  配置中的端点字段一律忽略。
- `LLX_ID`：issuer 必须在运维白名单 `OIDC_ALLOWED_ISSUERS` 内；
  生产未配置白名单即禁用 LLX ID（501）。issuer 须为 https 公网地址。
- authorization/token/userinfo/jwks 端点只取自 issuer 发现文档
  （`/.well-known/openid-configuration`），校验发现文档 issuer 与
  配置一致、支持 code 流程/PKCE S256/受支持签名算法；端点须为
  https 公网 443，经 §2 安全客户端访问（发现/JWKS 有 10 分钟
  进程内缓存，JWKS 未知 kid 时强制刷新一次）。
- id_token 必须验签：仅 RS256/PS256/ES256，拒绝 `none` 与 HS*；
  校验 iss、aud、azp、exp、iat、nbf（±60 秒时钟偏差）、nonce、sub。
- 授权请求固定 scope `openid email profile`，带 state + nonce +
  PKCE S256；state/nonce/verifier 放在 HMAC 签名（`AUTH_HASH_KEY`
  域分离派生）的 HttpOnly Cookie 中，绑定租户与插件、10 分钟过期、
  路径限定 `/v1/auth/providers`，回调无论成败都清除。伪造/过期/
  跨租户重放一律拒绝（防登录 CSRF）。
- userinfo 仅在 id_token 缺邮箱时补充，且 sub 必须与 id_token 一致。
  首次绑定仍要求 `email_verified === true`（声明来自已验签
  id_token 或 sub 一致的 userinfo）。
- 回调地址生产必须 https（非生产允许 `http://localhost` 联调）；
  启用 OIDC 插件时保存前即校验 issuer/clientId/redirectUri，
  不合格拒绝保存。`GET /v1/auth/providers` 的 `configured` 按同一
  严格口径计算。
- QQ/Telegram 登录维持 501 未实现（无官方资料，不虚构协议）。

兼容性影响：存量插件配置中的 `authorizationEndpoint` /
`tokenEndpoint` / `userinfoEndpoint` / `scope` 字段被忽略；
Google 插件只需保留 clientId/clientSecret/redirectUri 即可继续工作；
LLX ID 插件须由运维先配置白名单，否则生产禁用。

## 5. 测试

新增 `apps/api/test/secret-webhook-oidc.test.ts`（27 例）与测试辅助
`apps/api/test/helpers/test-config.ts`；既有测试的配置字面量/加密
调用同步迁移，`auth-hardening` 的 OAuth 用例改为严格流程假提供方
（发现文档 + JWKS + RS256 签名 id_token + 签名 state）。

覆盖要点：v2 往返/AAD 上下文/keyId 篡改/v1 兼容与重加密/密钥轮换；
生产缺密钥与密钥相同拒绝启动、非生产派生、Worker 源码不持数据密钥
断言；SSRF 地址表（含映射/NAT64）、URL 校验、DNS 混合解析拒绝、
真实本机连接的 IP 钉住/Host 保持/3xx 不跟随/响应超限；
Webhook 签名往返/篡改/过期、投递策略与无密钥失败关闭、路由级
内网 URL 拒绝与自动生成密钥不回显密文；OIDC id_token 验签与
aud/nonce/过期/alg 拒绝、issuer 白名单策略、state 签名、
start 忽略租户端点、callback 伪造 state 拒绝、生产 LLX ID 无
白名单禁用。

结果（2026-12-26 本机隔离运行）：

- `apps/api` 全量：41 文件 / 290 测试全部通过。
- `apps/api` 源码类型检查通过；测试类型检查仅剩并行 Worker 任务
  新增的 `test/worker-monitor-reliability.test.ts` 一处 rootDir
  错误（非本任务文件，未改动）。
- `apps/worker`、`apps/admin` 类型检查通过。

## 6. 残余风险与后续事项

1. 历史 v1 密文批量重加密任务未实现（已提供 `reencryptSecret` /
   `needsReencryption`）；完成前 API 必须保留遗留 `APP_SECRET`。
2. 租户 Webhook 生产仅允许 443 端口：使用 8443 等端口的接收方
   需改到 443 或后续评估端口白名单放宽。
3. 存量无签名密钥的 Webhook 端点投递将失败关闭，需管理员经
   PATCH 补设密钥或重建；上线前应盘点。
4. 告警 Webhook 未配置 `ALERT_WEBHOOK_SECRET` 时不签名（兼容
   存量），建议运维补配并在接收方验签。
5. 内部接口仍为单一共享密钥鉴权（已与数据密钥分离）；来源 IP
   限制/独立限流未在本任务内实现，依赖内网部署边界。
6. OIDC 发现/JWKS 缓存为进程内，多实例各自缓存，无一致性问题；
   LLX ID 真实 IdP 尚未联调（无官方资料与白名单配置）。
7. 供应商密钥目前只有加密写入、无解密使用点，上下文已预留
   `supplier-secret`；后续接入时解密须带同一上下文。
8. 其它历史文档（`docs/安全配置说明.md`、`docs/搭建教程.md` 等）
   仍有 `APP_SECRET` 旧口径描述，本次只同步了
   `docs/CONFIGURATION.md` 与三份 `.env.example`，其余待文档清理。

## 7. 变更文件清单

新增：`apps/api/src/outbound-http.ts`、`apps/api/src/webhook-delivery.ts`、
`apps/api/src/oidc.ts`、`apps/api/test/secret-webhook-oidc.test.ts`、
`apps/api/test/helpers/test-config.ts`、本报告。

修改（源码）：`apps/api/src/secret.ts`（重写）、`config.ts`、
`auth.ts`、`login-risk-service.ts`、`mfa.ts`、`plugin-service.ts`、
`storage-service.ts`（仅签名密钥）、`outbox-service.ts`（告警投递）、
`fulfillment-service.ts`、`notification-service.ts`、`refund-service.ts`、
`payment/mock.ts`、`app.ts`、`server.ts`（派生警告）、
`routes/auth.ts`、`routes/payment.ts`、`routes/membership-plugin.ts`、
`routes/business-center.ts`、`routes/next-center.ts`、
`routes/fulfillment.ts`、`routes/jobs.ts`、
`apps/worker/src/index.ts`（仅密钥改名）、
`apps/admin/app/components/admin-console.tsx`（Webhook 密钥展示）。

修改（配置/文档/测试）：`.env.example`、`apps/api/.env.example`、
`apps/worker/.env.example`、`docs/CONFIGURATION.md`，以及
`apps/api/test/` 下 config/security/auth-hardening/auth-risk/
payment/payment-webhook-audit/membership 相关与配置字面量所在测试、
`scripts/perf-security-check.mts`。

未改动：Worker 可靠性/调度/门禁逻辑、上传链路、CI 工作流、
数据库 schema 与迁移、生产环境任何配置。
