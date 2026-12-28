# 示例商城 API 文档

版本：1.2.0

## 1. 通用约定

- API 基础路径：`/v1`
- 请求和响应使用 JSON。
- 金额使用整数最小货币单位，例如人民币分。
- 浏览器会话使用 HttpOnly Cookie；API 客户端可使用 Bearer 令牌。
- Cookie 写操作必须携带 `x-llx-csrf: 1`。
- 创建订单、支付和退款等关键操作应携带 `Idempotency-Key`。
- 开发环境可使用 `x-tenant-slug` 选择店铺；生产环境必须通过已验证域名解析店铺。
- 错误响应包含稳定的错误代码和中文消息。

## 2. 健康与店铺

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | API 健康检查 |
| GET | `/ready` | 数据库/Redis 就绪检查 |
| GET | `/v1/store` | 当前店铺与品牌 |
| GET | `/v1/store/brand` | 当前店铺品牌 |
| GET | `/v1/categories` | 商品分类 |
| GET | `/v1/products` | 商品搜索、筛选、排序、分页 |
| GET | `/v1/products/:slug` | 商品详情 |
| GET | `/v1/payment-methods` | 可用支付方式 |

## 3. 身份与客户

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/auth/register` | 注册全局账号 |
| POST | `/v1/auth/verify-email` | 验证邮箱 |
| POST | `/v1/auth/resend-verification` | 重发验证邮件 |
| POST | `/v1/auth/login` | 登录 |
| POST | `/v1/auth/logout` | 退出 |
| GET | `/v1/auth/me` | 当前用户与店铺客户档案 |
| POST | `/v1/auth/forgot-password` | 忘记密码 |
| POST | `/v1/auth/reset-password` | 重置密码 |
| POST | `/v1/auth/change-password` | 修改密码 |
| GET | `/v1/auth/mfa` | MFA 状态 |
| POST | `/v1/auth/mfa/setup` | 开始 TOTP 设置 |
| POST | `/v1/auth/mfa/confirm` | 确认启用 MFA 并生成恢复码 |
| POST | `/v1/auth/mfa/disable` | 停用 MFA |
| POST | `/v1/auth/mfa/recovery-codes` | 重新生成恢复码 |
| GET | `/v1/auth/providers` | 社交登录方式状态 |
| GET | `/v1/auth/providers/:code/start` | OIDC 登录启动 |
| GET | `/v1/auth/providers/:code/callback` | OIDC 登录回调 |
| GET/POST | `/v1/customer/addresses` | 地址簿 |
| DELETE | `/v1/customer/addresses/:addressId` | 删除地址 |
| GET | `/v1/customer/orders` | 客户订单历史 |
| GET | `/v1/customer/memberships` | 客户会员与权益 |
| GET | `/v1/customer/entitlements/:key` | 单项权益查询 |

## 4. 购物车、订单与支付

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/cart` | 当前购物车 |
| POST | `/v1/cart/items` | 加入购物车 |
| PATCH/DELETE | `/v1/cart/items/:itemId` | 修改/删除购物车商品 |
| POST/DELETE | `/v1/cart/coupon` | 应用/移除优惠券 |
| POST | `/v1/checkout` | 购物车结算创建订单 |
| POST | `/v1/orders` | 直接创建订单 |
| GET | `/v1/orders/:orderNo` | 订单详情与交付信息 |
| POST | `/v1/orders/:orderNo/cancel` | 取消待支付订单 |
| POST | `/v1/orders/:orderNo/payments` | 创建支付 |
| POST | `/v1/payments/mock/complete` | 开发 Mock 支付完成 |
| POST | `/v1/payments/simulated/complete` | 模拟渠道支付完成（仅非生产，支付宝/微信/易支付模拟模式） |
| POST | `/v1/payments/webhooks/:providerConfigId` | 支付/退款 Webhook（签名头 `x-llx-signature`、`x-llx-timestamp`） |
| POST | `/v1/payments/alipay/notify` | 支付宝官方异步通知（RSA2 验签入账，应答纯文本 success/fail） |
| GET | `/v1/payment-methods` | 客户可见支付方式（含 `integrationMode`/`simulated`/`realIntegration`，BLOCKED 网关不展示） |
| GET | `/v1/downloads/:token` | 数字文件限时下载 |

游客订单需要访问令牌。浏览器跳转不是付款成功证明，支付状态以服务端验签和订单状态为准。

### 4.1 扫码支付（码支付）状态机与监听设备

支付单子状态 `qrState`：`AWAITING_SUBMISSION`（等待提交凭证）→
`USER_SUBMITTED`（客户已提交）→ `VERIFYING`（核验中）→
`CONFIRMED`（已确认到账）/ `REVIEW_REQUIRED`（待人工复核）/
`REJECTED`（已拒绝）/ `EXPIRED`（已过期）。金额、备注、流水号或
过期不一致一律转 `REVIEW_REQUIRED`，不自动确认、不直接拒绝客户。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/orders/:orderNo/payments/:paymentId/qr-proof/asset` | 创建私有截图资产，返回短时上传地址 |
| POST | `/v1/orders/:orderNo/payments/:paymentId/qr-proof/complete` | 截图魔数/扫描/重编码校验完成 |
| POST | `/v1/orders/:orderNo/payments/:paymentId/qr-proof` | 提交流水号/备注与截图资产（不接受外部截图链接） |
| GET | `/v1/listener/device/qr-payments` | 设备签名轮询待核验支付单 |
| POST | `/v1/listener/device/qr-payments/:paymentId/claim` | 设备认领核验（10 分钟） |
| POST | `/v1/listener/device/qr-callbacks` | 设备到账回调（HMAC 签名） |
| GET | `/v1/listener/qr-payments` | 旧共享令牌只读轮询（兼容，不能确认） |
| GET/POST | `/v1/admin/qr-listener-devices` | 设备列表/注册（密钥仅返回一次） |
| POST | `/v1/admin/qr-listener-devices/:deviceId/rotate` | 轮换密钥（旧密钥立即失效） |
| POST | `/v1/admin/qr-listener-devices/:deviceId/revoke` | 撤销设备 |
| GET | `/v1/admin/qr-payments` | 支付管理列表：`category` 八分类（待付款/已提交/核验中/待人工复核/已确认/已拒绝/已过期/重复回调 `DUPLICATE_CALLBACK`）、`q` 搜索、`limit`/`offset` 分页，返回各分类计数与 `allowedActions`（只读财务恒为空）；兼容旧 `state` 参数 |
| GET | `/v1/admin/qr-payments/:paymentId` | 支付单详情：截图元数据、自报/渠道流水、全部回调事件与状态日志（`finance.read`） |
| GET | `/v1/admin/qr-payments/:paymentId/proof` | 换取截图短时签名查看地址（查看留审计，不记录地址） |
| POST | `/v1/admin/qr-payments/:paymentId/review` | 确认 `APPROVE`/拒绝 `REJECT`/人工复核 `MARK_REVIEW`/重新开放 `REOPEN`，要求 `finance.manage`；只读财务 `FINANCE_READONLY`（仅 `finance.read`）一律 403 |
| GET | `/v1/admin/qr-callback-events` | 设备回调事件审计（`outcome`/`paymentId` 过滤、分页，含 `DUPLICATE` 重复回调） |

设备签名头：`x-llx-device-id`、`x-llx-key-id`、`x-llx-timestamp`
（秒，±300 秒窗口）、`x-llx-nonce`（16–128 位随机串，每请求唯一）、
`x-llx-signature`。签名串为 `{timestamp}.{nonce}.{canonicalJson(payload)}`
的 HMAC-SHA256 十六进制；轮询签名 payload 为 `{"action":"poll"}`，
认领为 `{"action":"claim","paymentId":"..."}`。回调 payload 字段：
`eventId`、`eventType=qr_payment.received`、`paymentId`/`orderNo`
（至少一个）、`providerTradeId`（渠道流水号）、`amountMinor`、
`currency`、`reference`（付款备注，须等于订单号或客户提交的流水号）、
`occurredAt`。重试约定：同一 `eventId`、换新 nonce/时间戳重新签名；
服务端返回同一结论的 `duplicate: true` 确认，账务只发生一次。
截图为私有资产，不生成公开链接，管理员查看地址 15 分钟有效。
详细设计与验证见 `docs/支付回调幂等报告.md`。

### 4.2 支付适配器统一接口与退款 8 态（第三阶段）

渠道类型：`MOCK`（测试）、`QR_CODE`（码支付，人工核对到账）、
`EPAY`（易支付）、`ALIPAY`（支付宝）、`WECHAT_PAY`（微信支付），
共用下单/查单/回调验签/退款/查退款接口
（`apps/api/src/payment-adapters.ts`）。

**支付宝官方模式**：网关配置 `integrationMode=REAL` 且配置完整
（`appId`、支付宝公钥 `alipayPublicKey`、`sellerId`、密钥字段中的应用
私钥）才可启用；`environment` 默认 `sandbox` 沙箱，`production` 正式
网关仅生产环境可启用；`product` 为 `page`/`wap`/`precreate`。下单
`out_trade_no` 为 Payment.id，入账只认 `POST /v1/payments/alipay/notify`
异步通知验签。代码已实现但**尚无凭据完成沙箱/正式联调**，详见
`docs/支付宝官方支付接口文档.md` 与 `docs/支付宝沙箱测试报告.md`。
微信支付、易支付适配器真实模式仍 BLOCKED，下单/查单/退款返回
`501 REAL_INTEGRATION_BLOCKED`，生产环境禁止启用。非生产环境可将
网关配置 `integrationMode` 设为 `SIMULATED` 并配置至少 32 字符的
模拟签名密钥（加密存储），走内部 HMAC-SHA256 模拟签名（按渠道域
分离，与各真实渠道签名算法无关）验证下单、查询、回调、退款流程；
响应与支付方式列表均标注 `simulated: true`，不产生真实资金。
模拟异常注入：网关配置 `simulatedScenario` 可设 `create_failed`、
`create_timeout_unknown`、`query_unknown`、`refund_failed`、
`refund_timeout_unknown`、`refund_pending`（仅模拟模式）。

退款状态机 8 态：`CREATED`（已预留额度待提交）→ `SUBMITTING`
（CAS 抢占提交）→ `PROCESSING`（网关已受理）/ `PENDING`
（待回调确认）/ `UNKNOWN`（结果未知，额度占用，待查退款）→
`SUCCEEDED` / `FAILED` / `CANCELLED`（终态）。创建退款先锁支付单
行并按「已成功 + 预留中」核算剩余额度，防并发超额；同
`Idempotency-Key` 回放同一退款单，防重复提交；网关超时记
`UNKNOWN` 不改账务，明确拒绝记 `FAILED` 并释放额度。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/admin/payments/:paymentId/refund` | 发起退款（`finance.manage` + `Idempotency-Key`），返回退款单（含 FAILED/UNKNOWN 状态，不丢单） |
| GET | `/v1/admin/refunds` | 退款列表（`finance.read`，`status`/`paymentId` 过滤） |
| GET | `/v1/admin/refunds/:refundId` | 退款详情与额度核算（已退/预留/剩余） |
| POST | `/v1/admin/refunds/:refundId/sync` | 查退款对账并收敛状态（`finance.manage`） |
| POST | `/v1/admin/refunds/:refundId/cancel` | 取消未提交退款（仅 `CREATED`） |
| POST | `/v1/admin/refunds/:refundId/resolve` | 人工裁定 `SUCCEEDED`/`FAILED`（须填核实说明，留审计） |
| POST | `/v1/admin/payments/:paymentId/query` | 查单对账：本地/网关状态对照与退款核算（只读，异常隔离为 `UNKNOWN`） |
| GET/POST/PATCH | `/v1/admin/payment-providers[/:providerId]` | 网关配置（含 `integration` 集成状态；启用校验拦截 BLOCKED 真实收款） |

退款回调 `eventType` 为 `refund.succeeded`/`refund.failed`/
`refund.processing`，payload 另带 `refundId`/`providerRefundId`，
与支付回调共用验签、幂等与拒绝审计。详细设计与验证见
`docs/第三阶段支付退款报告.md`。

## 5. 管理后台

主要接口包括：

- 成员：`GET/POST /v1/admin/members`、`PATCH /v1/admin/members/:memberId`
- 商品：`GET/POST /v1/admin/products`、`PATCH /v1/admin/products/:productId`
- 分类与优惠券：`/v1/admin/categories`、`/v1/admin/coupons`
- 订单：`GET /v1/admin/orders`、状态更新、过期处理、履约触发
- 支付：支付网关配置、支付日志、退款
- 履约：履约队列、人工交付、重试、发货、卡密导入、数字资产
- 供应商：供应商配置、商品同步、供应商订单
- 会员：会员计划、赠送会员
- 插件：插件配置、启停、日志、测试通知
- 品牌与域名：品牌保存、域名添加和 DNS 验证
- 店铺管理：`GET/POST /v1/platform/tenants`（列表含全部状态店铺与 `access` 切换判定）
- 切换店铺校验：`GET /v1/admin/store-switch-check?slug=`。仅 ACTIVE 店铺成员
  可切换进入经营后台；PENDING（待开通）/SUSPENDED（已停用）返回只读判定与
  明确提示（成员只读查看订阅与申请状态，总部在平台店铺管理审核处理）；
  总部非成员不可切换进入下级后台；非成员非总部通用 404，不泄露店铺存在性。
  `GET /v1/admin/me` 在切换目标为待开通/已停用店铺时返回 `unavailableStore`
  提示且不下发经营权限，经营接口仍拒绝该店铺上下文。

所有管理接口都要求登录、店铺成员权限或平台权限，并记录敏感操作审计日志。

## 6. 分销与结算

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/catalog/central` | 商品库 |
| POST | `/v1/admin/catalog/central` | 平台维护商品库 |
| POST | `/v1/reseller/listings` | 分销选品并生成本地商品 |
| GET | `/v1/reseller/orders` | 分销订单 |
| GET | `/v1/reseller/settlement` | 结算汇总、账本和提现记录 |
| POST | `/v1/reseller/withdrawals` | 申请提现 |
| PATCH | `/v1/admin/withdrawals/:withdrawalId` | 平台审核提现 |

## 7. 未配置集成

未取得官方资料时，以下调用会返回明确的未配置错误，而不是模拟成功：

- 真实微信支付、易支付适配器（真实联调 BLOCKED，见 4.2）；支付宝官方模式已实现但未联调，配置不完整时明确拒绝启用
- 真实供应商
- S+T API
- QQ/Telegram 登录
- 未配置的 Google/LLX ID OIDC
- 未配置 Bot Token 的真实 Telegram 通知
