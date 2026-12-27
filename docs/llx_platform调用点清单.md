# llx_platform 调用点清单

日期：2026-12-26（Asia/Shanghai）
范围：仅独立副本 `~/workspace/llx-store-next`。未连接、未修改任何生产
环境；本清单为静态代码审计，未改任何业务代码。StoreApplication
专项结论见 `docs/StoreApplication专项审计报告.md`。

审计方法：全仓检索 `llx_platform`、`platformPrisma`、
`withPlatformTransaction`、`PLATFORM_DATABASE_URL`、
`platformDatabaseUrl`（排除 node_modules/.next），并追踪间接调用
（`writePlatformAudit(platformPrisma, …)`、把 platformPrisma 作为
参数传入的函数、平台事务内的 `tx.*`、Prisma include 关系），
逐处回读入口路由、鉴权与涉及表。实际运行
`node scripts/check-rls-access.mjs` 通过，但该守卫只识别直接的
`platformPrisma.<model>` 写法，盲区见第 7 节。

## 1. 角色与客户端总览

- `llx_platform` 是独立登录角色：LOGIN、NOSUPERUSER、NOCREATEDB、
  NOCREATEROLE、NOREPLICATION、NOBYPASSRLS，由
  `scripts/db-init.sql` 预建/收敛，密码经部署配置注入不入仓；
  不设默认权限、不授任何表 DELETE（db-init 339–425 行）。
- API 以 `PLATFORM_DATABASE_URL` 建独立 Prisma client
  （`apps/api/src/server.ts` 8–12 行），经 `buildApp`
  （`apps/api/src/app.ts` 49–51、85、414、429 行）只注入两个
  路由模块：`registerJobRoutes` 与 `registerCommercialCenterRoutes`。
  其他全部路由模块只拿到 `prisma`（llx_app）。
- 平台权限由数据库角色区分，不用可自设的 GUC 开关；
  `withPlatformTransaction`（`apps/api/src/db.ts` 48–57 行）只是
  在平台 client 上开事务，本身不做鉴权，鉴权靠调用点先行校验。
- 生产配置强制双运行时账号：`loadConfig`
  （`apps/api/src/config.ts` 143–151 行）在 production 缺
  `APP_DATABASE_URL` 或 `PLATFORM_DATABASE_URL` 时启动失败。
  但**运行时不校验连接串用户名确为 llx_app/llx_platform、也不校验
  两串不同**（仅 `scripts/db-fresh-install.sh` 73–75 行在安装期
  校验平台用户名）；误配为迁移/超级用户时平台 client 将绕过 RLS，
  误配为 llx_app 时 B 类平台策略失败关闭但无 RLS 的平台表仍可
  读写。建议见 8.2。
- 回退路径：未注入时 `platformPrisma` 回退为 `prisma`
  （app.ts 85 行、commercial-center.ts 116 行、jobs.ts 31 行、
  server.ts 8–10 行），注释限定开发/测试假客户端。生产靠
  loadConfig 拦截缺失，但直接以 production 配置调用 buildApp
  而不传 platformPrisma 时会静默回退，建议 buildApp 在
  production 且未注入/与 prisma 同对象时抛错（8.2）。

**关键区分：平台管理员权限（PlatformAdmin）≠ llx_platform
数据库角色。** admin / multitenant / domain-center 等模块的平台
管理员路径仍以 llx_app 执行（例如三处
`writePlatformAudit(prisma, …)`），PlatformAuditLog 因此不是
平台角色独占表（llx_app 经 db-init 默认四权可读写删，见 6 节）。

## 2. 分类口径

| 类 | 含义 | 触发者 | 审查强度 |
|---|---|---|---|
| P1 | 平台管理员只读（`platform.tenants.read`：SUPER_ADMIN/ADMIN/SUPPORT） | 平台管理员 | 中：注意 SUPPORT 可见范围与敏感字段 |
| P2 | 平台管理员写（`platform.tenants.manage`：SUPER_ADMIN/ADMIN，+CSRF，生产默认管理员 MFA 钩子覆盖 `/v1/commercial/platform/*`） | 平台管理员 | 高：事务原子性、审计、条件更新 |
| P3 | 普通用户/租户触发的平台窄读（固定查询、窄 select、结果不回显跨租户行） | 已登录普通用户或租户 OWNER/ADMIN | 最高：逐处证明入参不可控、返回不泄露、有审计 |
| P4 | 内部任务（`x-llx-internal-secret` 与 APP_SECRET 定时安全比较，worker 调用） | 持有内部密钥的 worker | 高：密钥范围、任意 tenantId/载荷注入 |
| P5 | 基础设施与传递（配置、注入、事务助手、通用审计函数） | — | 中：回退与误配 |

「普通租户可触发」指无 PlatformAdmin 身份的已登录用户
（含某店 OWNER/ADMIN）能否经接口间接触发该平台访问。

## 3. P3 普通用户/租户触发的平台窄读（共 2 处）

这是全清单审查重点：平台 client 的全部跨租户能力在这两处被
普通身份触发，安全性完全依赖查询形状固定。

| 编号 | 文件:行 / 函数 | 入口与权限 | 操作与表 | 普通租户可触发 | 评估 |
|---|---|---|---|---|---|
| P3-01 | commercial-center.ts:278，邀请开店上级套餐校验 | `POST /v1/commercial/applications`（231 行）；requireUser + CSRF + 限流 10 次/分钟；须持有有效邀请码 | `platformPrisma.storeSubscription.findUnique({tenantId: parent.id}, select:{planCode})`；表 StoreSubscription | **是**，任意已登录用户持邀请码 | 窄 select 仅 planCode，tenantId 由邀请码服务端解析、不可直接指定；响应不回显 planCode，但错误文案区分邀请码无效/上级套餐不支持下级/下级达上限，泄露上级套餐等级。**无审计记录。** 建议：统一错误文案或接受该泄露并补审计（actor、parentTenantId、结果） |
| P3-02 | commercial-center.ts:687，下级脱敏统计套餐列 | `GET /v1/commercial/my/stores/:tenantId/subtree-stats`（653 行）；祖先店 OWNER/ADMIN，或 platform.tenants.read | `platformPrisma.storeSubscription.findMany({tenantId in 后代集}, select:{tenantId, planCode})`；表 StoreSubscription。后代集由 hierarchyPath 服务端求得（上限 200），逐店聚合计数走各店租户事务 | **是**，祖先店 OWNER/ADMIN | 窄 select、只回店铺级聚合与 planCode，符合「上级仅脱敏统计」；查看行为写 TenantAudit（727 行，含 platformReader 标记），审计失败则不返回数据。保留，建议维持现状并纳入回归 |

除此两处外，普通租户身份不能触发任何 llx_platform 访问：
P1/P2 入口均先 `requirePlatform` 校验（commercial-center.ts
163–165 行），P4 须内部密钥。普通用户在申请开店时对他人过期
StoreApplication 的释放写（commercial-center.ts 306 行）目前走
llx_app 裸更新而非平台 client，专项报告建议改走平台条件更新；
改造后将新增一处 P3 类调用（固定条件更新 + 审计），须登记本清单。

## 4. P1 平台管理员只读

全部位于 commercial-center.ts，权限 `requireUser` +
`requirePlatform(auth, false)`；无 CSRF（GET）；生产默认管理员
MFA 钩子覆盖。**平台读操作一律不写审计**（见 8.3）。

| 编号 | 文件:行 | 入口 | 操作与表 | 普通租户可触发 | 备注 |
|---|---|---|---|---|---|
| P1-01 | 1091–1095 | `GET /v1/commercial/platform/overview` | Tenant groupBy status、StoreSubscription groupBy status/planCode、StoreApplication count 待付、PlatformSubscriptionOrder aggregate 已付金额 | 否 | 纯聚合，无行级泄露 |
| P1-02 | 1122 | `GET /v1/commercial/platform/subscriptions` | StoreSubscription findMany take 500，include Tenant(id/name/slug/status/parentTenantId/depth) | 否 | 可按 status/planCode 过滤 |
| P1-03 | 1134 | `GET /v1/commercial/platform/applications` | StoreApplication findMany take 500，include 最新订单，序列化剔除 inviteCode/idempotencyKey/providerTradeId | 否 | SUPPORT 可见全部申请人 userId/店名/hostname/套餐/状态 |
| P1-04 | 1153 | `GET /v1/commercial/platform/subscription-orders` | PlatformSubscriptionOrder findMany take 500，序列化剔除 providerTradeId/idempotencyKey | 否 | 含金额、userId、tenantId |
| P1-05 | 1168、1173、1179 | `GET /v1/commercial/platform/revenue` | PlatformSubscriptionOrder aggregate + groupBy type/planCode | 否 | 纯聚合 |
| P1-06 | 1202、1211 | `GET /v1/commercial/platform/tree` | Tenant findMany take 2000（select 含 **inviteCode**、hierarchyPath、description、avatarUrl）+ StoreSubscription findMany 全量窄列 | 否 | **风险点：关系树向含 SUPPORT 在内的平台读者回显全部店铺邀请码**，邀请码是在任意店铺下开子店的凭据。建议 select 移除 inviteCode（总部确需时另设 manage 权限接口并审计） |
| P1-07 | 1282 | `GET /v1/commercial/platform/reminders` | SubscriptionReminder findMany take 500 | 否 | 含 detail JSON（planCode/周期末） |

## 5. P2 平台管理员写

权限 `requireUser` + CSRF + `requirePlatform(auth, true)`
（platform.tenants.manage）。审计列指 PlatformAuditLog 写入方式。

| 编号 | 文件:行 | 入口 | 操作与表 | 审计 | 普通租户可触发 | 备注 |
|---|---|---|---|---|---|---|
| P2-01 | 211 更新套餐；220 审计 | `PUT /v1/commercial/platform/plans/:code` | StorePlan update（价格/功能/启停）；前置 loadPlan 经 llx_app 读/seed 建档 | writePlatformAudit(platformPrisma) 独立写，**与更新非同一事务** | 否 | 审计失败时套餐已改无记录；建议同事务 |
| P2-02 | 749–941 平台事务（明细见 5.1） | `POST /v1/commercial/platform/subscription-orders/:id/confirm-payment` | 确认付款：建店/续费/升级 + 订单置 PAID | 事务内 PlatformAuditLog + 建店时 AuditLog，**原子** | 否 | 全清单权限最重的一处，幂等与行锁齐备 |
| P2-03 | 957 读、962 更新、969 审计 | `POST /v1/commercial/platform/subscription-orders/:id/refund` | PlatformSubscriptionOrder 退款登记（人工登记，不调用支付渠道） | 独立写，非同事务 | 否 | **读-校验-写无事务/行锁**：并发退款基于同一旧值校验、绝对值覆写，可低记累计退款；建议条件更新或行锁事务 |
| P2-04 | 993–1078 扫描（明细见 5.2） | `POST /v1/commercial/platform/subscriptions/scan` | 过期申请/订单释放、提醒生成、降级生效、宽限/暂停流转 | 扫描末尾独立写汇总审计 | 否 | 无定时调用方，手动触发；take 500/2000 静默截断；中途失败已处理部分不回滚、汇总审计不写 |
| P2-05 | 1238 读、1240 更新、1241 审计 | `POST /v1/commercial/platform/tenants/:tenantId/freeze` | Tenant status→SUSPENDED | 独立写，非同事务 | 否 | 无状态前置条件（已暂停重复冻结亦成功并写审计） |
| P2-06 | 1253、1255 读；1263–1272 平台事务；1273 审计 | `POST /v1/commercial/platform/tenants/:tenantId/restore` | Tenant status→ACTIVE；force 且订阅 SUSPENDED 时同事务订阅→GRACE | 独立写，非同事务 | 否 | 超宽限默认拒绝恢复、force 须显式传参，设计合理 |

### 5.1 P2-02 确认付款事务内 tx.* 明细（commercial-center.ts 749–941）

单事务、订单行 `SELECT … FOR UPDATE`（751 行 `$queryRaw`）
串行化；已 PAID/PARTIALLY_REFUNDED 回放成功不重复建店
（decidePaymentConfirmation）。

| 行 | 操作 | 表 | 说明 |
|---|---|---|---|
| 752 | platformSubscriptionOrder.findUnique include application、user(id/email) | PlatformSubscriptionOrder、StoreApplication、User 两列 | User 列级授权 id/email 即为此处 |
| 773 | tenant.findUnique（上级） | Tenant | NEW 且有 parentTenantId 时 |
| 778 | tenant.findUnique（邀请码撞码检查） | Tenant | 生成新店邀请码，最多试 5 次 |
| 782 | tenant.create | Tenant | slug=申请 prefix |
| 799 | tenant.update hierarchyPath | Tenant | |
| 801 | `$executeRaw set_config app.current_tenant_id` | — | 为 TenantMember/TenantBrand/AuditLog 的平台窄策略设租户上下文 |
| 803 | tenantMember.create（OWNER） | TenantMember | 平台窄策略（tenantId 等值）放行 |
| 813 | tenantBrand.create | TenantBrand | 同上 |
| 821 | tenantDomain.create（SYSTEM_SUBDOMAIN 主域名） | TenantDomain | 无 RLS 表，平台授权 S/I/U |
| 834 | storeSubscription.create | StoreSubscription | B 类平台策略 |
| 844 | storeApplication.update（APPROVED/createdTenantId/reviewedByUserId） | StoreApplication | 见专项报告 SA-08 |
| 848 | auditLog.create（commercial.store_created） | AuditLog | 平台窄策略放行 |
| 863、866、891 | RENEW：storeSubscription.findUnique/upsert；tenant.updateMany 恢复到期暂停店 | StoreSubscription、Tenant | 手动冻结（订阅 ACTIVE）不被续费解冻 |
| 900、902 | UPGRADE：storeSubscription.findUnique/update | StoreSubscription | 周期末不变 |
| 914 | platformSubscriptionOrder.update（PAID/provider/meta） | PlatformSubscriptionOrder | provider 缺省 MANUAL_PLATFORM_CONFIRMATION |
| 929 | platformAuditLog.create | PlatformAuditLog | 与业务同事务 |

### 5.2 P2-04 到期扫描明细（commercial-center.ts 979–1085）

| 行 | 操作 | 表 | 事务性 |
|---|---|---|---|
| 993 | storeApplication.findMany 过期未付 take 500 | StoreApplication | 读 |
| 998–1008 | 逐条平台事务：platformSubscriptionOrder.updateMany 置 EXPIRED + storeApplication.update 置 EXPIRED 并释放 hostname | PlatformSubscriptionOrder、StoreApplication | 逐条原子 |
| 1010 | platformSubscriptionOrder.updateMany 过期订单 | PlatformSubscriptionOrder | 单语句 |
| 1016 | storeSubscription.findMany ACTIVE/GRACE take 2000 | StoreSubscription | 读 |
| 1024 | subscriptionReminder.createMany skipDuplicates | SubscriptionReminder | 单语句，去重键防重 |
| 1040 | storeSubscription.update 降级排期生效 | StoreSubscription | 单语句 |
| 1055 | storeSubscription.update 进入宽限 | StoreSubscription | 单语句 |
| 1061–1076 | 平台事务：storeSubscription.update 置 SUSPENDED + tenant.updateMany 置 SUSPENDED | StoreSubscription、Tenant | 原子 |
| 1078 | writePlatformAudit 汇总 | PlatformAuditLog | 独立写，扫描中途抛错则不写 |

## 6. P4 内部任务与 P5 基础设施

### 6.1 P4 内部任务（jobs.ts → outbox-service.ts）

鉴权：`assertInternal`（jobs.ts 18–25 行）以 timingSafeEqual
比较 `x-llx-internal-secret` 与 `config.appSecret`；worker
（apps/worker/src/index.ts 27–31、70、115–119 行）以同一
APP_SECRET 调用。普通租户无密钥不可触发；密钥与会话 IP 哈希等
用途共用 APP_SECRET，无独立轮换范围。

| 编号 | 文件:行 / 函数 | 入口 | 操作与表 | 普通租户可触发 | 备注 |
|---|---|---|---|---|---|
| P4-01 | jobs.ts:76 传参 → outbox-service.ts:119 failOutboxEvent；149 jobDeadLetter.findFirst、153 create、166 createJobAlert | `POST /internal/outbox/:eventId/fail` | JobDeadLetter（查重+创建）、JobAlert 创建；事件本身经 llx_app 租户事务更新 | 否 | 仅 attempts 达上限（5）进死信时写平台表；tenantId 由内部调用方提供，事件归属经租户事务核对 |
| P4-02 | jobs.ts:93 传参 → outbox-service.ts:178 recordJobFailure；194 jobDeadLetter.create、206 createJobAlert | `POST /internal/jobs/fail` | JobDeadLetter（deadLetter=true 时）、JobAlert 创建 | 否 | **tenantId 可空/任意、payload 任意 JSON**：持密钥者可写 NULL 平台行或任意租户行；租户管理员在 `/v1/admin/jobs` 只能看到本店行（含 payload），平台 NULL 行对租户不可见（jobs.ts 96–131 行租户事务过滤） |
| P4-03 | outbox-service.ts:11 createJobAlert；23 jobAlert.create | 内部函数（P4-01/02 调用） | JobAlert 创建；配置 alertWebhookUrl 时外发 webhook（仅告警摘要） | 否 | webhook 地址来自配置非请求入参，无 SSRF 面 |

未使用平台 client 的内部/租户任务入口（对照）：outbox claim/
process/complete 走 llx_app 租户事务；`/v1/admin/jobs` 列表、
死信重试、告警确认走 llx_app 租户事务且只见本店行，租户
settings.manage 权限。平台 NULL 死信/告警目前**没有任何总部
处理入口**（不可见、不可重试/确认），属功能缺口而非越权。

### 6.2 P5 基础设施与传递

| 编号 | 文件:行 | 内容 |
|---|---|---|
| P5-01 | config.ts:15–17、70、143–151 | PLATFORM_DATABASE_URL 定义、production 必填校验（不校验用户名/与 app 串相异，见 8.2） |
| P5-02 | server.ts:8–12、18 | 建平台 client、注入 buildApp、关停断开；无平台串时回退 prisma |
| P5-03 | app.ts:49–51、85、414、429 | BuildAppOptions.platformPrisma 可选、回退 prisma、仅注入 jobs 与 commercial-center 两模块 |
| P5-04 | db.ts:48–57 withPlatformTransaction | 平台事务助手，无鉴权逻辑，靠调用点 |
| P5-05 | auth.ts:348–365 writePlatformAudit | 通用函数，客户端由调用方决定：commercial-center 五处传 platformPrisma（220、969、1078、1241、1273 行）；admin.ts（151、177、220）、multitenant.ts（326、588、696、737）、domain-center.ts（194、637）传 prisma（llx_app）。即 PlatformAuditLog 可由 llx_app 写入，且 db-init 默认四权下 llx_app 对该表有 SELECT/INSERT/UPDATE/DELETE——审计表可被租户角色改删，建议收窄（8.4） |
| P5-06 | commercial-center.ts:110–117、jobs.ts:27–32 | 路由注册函数签名 platformPrisma 默认值 = prisma（回退） |
| P5-07 | scripts/db-init.sql 339–425、迁移 20261226040000 247–335 | llx_platform 角色收敛、平台策略与最小授权（授权矩阵见第 7 节） |
| P5-08 | scripts/check-rls-access.mjs 39–48 | 平台 client 白名单登记：commercial-center 允许 storeSubscription/platformSubscriptionOrder/subscriptionReminder/tenant/storeApplication/storePlan；jobs 允许空集（仅传参）；outbox-service 允许 jobDeadLetter/jobAlert |

测试侧：config.test.ts、security.test.ts、auth-hardening.test.ts
以 llx_platform 连接串构造配置；其余测试以假客户端注入，
platformPrisma 与 prisma 为同一假对象，不验证角色隔离
（角色隔离由隔离 PostgreSQL 回归覆盖，见既有 RLS 报告）。

## 7. 授权矩阵与实际使用对照

授权出处：迁移 20261226040000 第 288–319 行与 db-init 平台清单
（371–393 行）一致。B 类 5 表另有 `TO llx_platform USING(true)`
策略；TenantMember/TenantBrand/AuditLog 为带 tenantId 等值条件
的窄策略；其余为无 RLS 平台表靠授权收窄。

| 表 | llx_platform 授权 | 实际使用 | 对照结论 |
|---|---|---|---|
| JobDeadLetter | S/I/U | findFirst、create（P4-01/02） | UPDATE 未用（重试走 llx_app 租户事务），可撤销 |
| JobAlert | S/I/U | create（P4-03） | UPDATE 未用（确认走 llx_app），可撤销 |
| StoreSubscription | S/I/U | P3 两处读、P1 读、P2-02 建/改、P2-04 扫描改、P2-06 读/改 | 全用，保留 |
| PlatformSubscriptionOrder | S/U | P1 读、P2-02 读/改、P2-03 读/改、P2-04 改 | 无 INSERT 正确（订单由用户创建） |
| SubscriptionReminder | S/I/U | createMany、findMany（P2-04/P1-07） | UPDATE 未用，可撤销 |
| TenantMember | S/I（窄策略） | create（P2-02） | SELECT 是否为 Prisma create RETURNING 所需，隔离库实测后决定 |
| TenantBrand | S/I（窄策略） | create（P2-02） | 同上 |
| AuditLog | S/I（窄策略） | create（P2-02） | 同上 |
| Tenant | S/I/U | P1 聚合/树、P2-02 建/改、P2-04 改、P2-05/06 读/改 | 全用，保留 |
| TenantDomain | S/I/U | create（P2-02） | SELECT/UPDATE 未用；SELECT 同 RETURNING 问题，UPDATE 可撤销 |
| StoreApplication | S/U | P1-03 读、P1-01 计数、P2-02 改、P2-04 读/改 | 无 INSERT 正确；专项报告建议 UPDATE 列级收窄 |
| StorePlan | S/I/U | update（P2-01） | INSERT 未用（seed 建档走 llx_app），可撤销；SELECT 为 update RETURNING 所需保留 |
| PlatformAuditLog | S/I | create（P2 各处） | SELECT 未用，同 RETURNING 实测后决定 |
| User | SELECT(id, email) 列级 | include user（P2-02） | 最小化典范，保留 |

llx_app 侧对照（与平台面相关者）：StorePlan S/I（更新已移交
平台）、PlatformSubscriptionOrder S/I/U + 本人 RLS 策略、
StoreSubscription S + 五列 UPDATE + 租户/成员策略、
SubscriptionReminder 仅 S、JobDeadLetter/JobAlert S/I/U +
本店策略、StoreApplication S/I/U 无 RLS（专项报告）、
PlatformAuditLog 默认四权（含 DELETE，见 P5-05）。

## 8. 问题与建议

### 8.1 静态守卫盲区（check-rls-access.mjs）

守卫只匹配单行 `platformPrisma.<model>`，以下真实平台访问
不在其视野，新增同类写法不会被拦截：

1. 平台事务内 `tx.*`（P2-02 全部建店写、P2-04/P2-06 事务写）——
   tx 与租户/用户事务的 tx 同名，无法靠正则区分；
2. `writePlatformAudit(platformPrisma, …)` 间接写
   PlatformAuditLog（白名单甚至未登记 platformAuditLog 模型）；
3. 把 platformPrisma 作为参数传递（jobs.ts 白名单为空集却合法
   传参两处）、别名/解构赋值；
4. `platformPrisma.$transaction` / `$disconnect`（`$` 不匹配
   `\w+`）、`$queryRaw`/`$executeRaw` 原始 SQL；
5. Prisma include 关系带出的表（application、user、orders、
   tenant），白名单只登记根模型。

建议：守卫升级为 AST 检查或至少补三条规则——
`withPlatformTransaction` 调用点登记表（含事务内模型清单）、
`writePlatformAudit` 第一参数登记、禁止 platformPrisma 出现在
登记文件之外的任何位置（含传参）。本清单第 3–6 节可直接作为
登记表初稿。

### 8.2 配置与回退收紧

1. loadConfig 在 production 校验 APP/PLATFORM 连接串用户名
   分别为 llx_app/llx_platform、两串不相同、目标库一致
   （解析 URL，不记录密码）；与 db-fresh-install 安装期校验对齐。
2. buildApp 在 production 且 platformPrisma 未注入或与 prisma
   为同一对象时抛错，消除静默回退；开发/测试回退保留但打
   warn 日志。
3. 启动自检（可选）：以平台 client 执行
   `SELECT current_user` 断言为 llx_platform，失败拒绝启动；
   避免误配超级用户长期潜伏。

### 8.3 审计完整性

1. P1 平台读无审计：SUPPORT 可批量读申请/订单/关系树而无痕。
   至少对 applications、subscription-orders、tree 三个行级
   列表写 PlatformAuditLog（actor、接口、条数），聚合类可免。
2. P2-01/03/05/06 审计与业务写非同事务，审计失败即无痕变更；
   改为平台事务内同写（P2-02 已是范例）。
3. P3-01 邀请校验无审计（见第 3 节）；P3-02 已有审计，保持。
4. P2-04 扫描中途失败无汇总审计；建议逐段记录或 finally 写
   部分汇总。

### 8.4 最小授权收尾

1. 撤销第 7 节标注未用的 UPDATE/INSERT（JobDeadLetter、
   JobAlert、SubscriptionReminder 的 UPDATE；TenantDomain
   UPDATE；StorePlan INSERT），SELECT 类先在隔离库验证 Prisma
   RETURNING 依赖再决定；同步迁移（前向）与 db-init 清单。
2. PlatformAuditLog 对 llx_app 收窄为仅 INSERT（admin/
   multitenant/domain-center 的审计写需要 INSERT；读审计走
   平台权限接口时应改走平台 client 或单独只读授权），撤销
   UPDATE/DELETE，防租户角色改删审计。
3. P1-06 关系树移除 inviteCode 列（或提升至 manage 权限 +
   审计）。

### 8.5 并发与功能缺口（与平台写相关）

1. P2-03 退款登记改行锁事务或条件更新，防并发低记。
2. 平台 NULL 死信/告警无总部处理入口（P4 备注）：补平台读/
   确认接口时走 llx_platform 并登记 P1/P2，不得放宽租户侧
   NULL 行可见性。
3. P2-04 扫描截断（500/2000）应返回 hasMore 标记；如接定时
   任务，调用方须走内部密钥或平台身份并登记 P4/P2。

## 9. 分类策略建议汇总

| 类 | 策略 |
|---|---|
| P1 平台读 | 保留平台 client；行级列表补审计；tree 去 inviteCode；SUPPORT 可见范围经负责人确认（申请/订单含 userId 与金额） |
| P2 平台写 | 保留；审计同事务化；退款加锁；扫描截断标记 |
| P3 普通触发窄读 | 逐处登记、固定查询形状、窄 select、补审计；新增 P3 须专项评审，禁止把用户入参直接作跨租户过滤键；StoreApplication 释放改造新增的 P3 条件更新按此登记 |
| P4 内部任务 | 保留；APP_SECRET 与内部任务密钥分离轮换列入计划；payload 入库前脱敏/限长已在 error 字段做（2000 字），payload 本身无限制建议加大小上限 |
| P5 基础设施 | 配置用户名校验、production 回退抛错、守卫 AST 化 |

本次处置：仅新增本清单与 StoreApplication 专项报告，未改业务
代码、迁移、db-init 或守卫脚本；以上建议实施须走独立副本 +
隔离库验证 + 负责人评审，生产部署另行明确批准。
