# StoreApplication 专项审计报告

日期：2026-12-26（Asia/Shanghai）
范围：仅独立副本 `~/workspace/llx-store-next`。未连接、未修改任何生产
环境（生产服务器/数据库/DNS/Nginx/证书/支付/服务均未触碰）；本报告为
静态代码审计，未改任何业务代码。配套清单见
`docs/llx_platform调用点清单.md`。

审计方法：全仓检索 `StoreApplication` / `storeApplication`（排除
node_modules/.next），逐处回读路由、鉴权、事务助手、Prisma schema、
迁移 `20261225019000_commercial_center` 与
`20261226040000_tenant_rls_completion`、`scripts/db-init.sql` 授权、
`scripts/check-rls-access.mjs` 静态守卫；并实际运行
`node scripts/check-rls-access.mjs`，结果通过（A 类 34 + B 类 5 模型
无裸访问，105 个含 tenantId 模型全分类）。注意该守卫不覆盖
StoreApplication（无 tenantId，不在 A/B/C 分类内），通过不代表本表
已隔离。

## 1. 结论摘要

1. **分类建议：B 类变体「用户所有权 + 平台」（下称 B-U），不是 A 类、
   也不是 C 类豁免。** 本表无 `tenantId`，所有权键是 `userId`；申请
   发生在租户创建之前，不能套租户 RLS。但绝大多数访问是本人行，
   全局访问只有三处窄需求（hostname 预留判定/释放、总部扫描与列表、
   确认付款建店），完全可以用
   `llx_app` 本人策略 + `llx_platform` 平台策略拆分，不需要像
   `TenantDomain`（C 类）那样整表无 RLS。既有
   `docs/RLS修复实施报告.md` 第 7 节已记录此残余风险并建议「后续按
   B 类用户策略评估」，本报告给出逐调用点落地方案（第 6 节）。
2. **现状：整表无 RLS。** `llx_app` 有全表 SELECT/INSERT/UPDATE，
   `llx_platform` 有全表 SELECT/UPDATE（均无 DELETE）。隔离完全靠
   API 层手写 `where: { userId }` 与平台权限校验。当前代码的过滤
   基本正确，未发现普通用户可直接读到他人申请行内容的接口；但
   数据库层没有任何纵深防御，未来新增一处漏写过滤的裸查询即全表
   暴露，且应用层被攻陷时可改写任意申请状态。
3. **普通用户可间接写他人行一处（设计内，但须收窄）：**
   `POST /v1/commercial/applications` 在前缀被过期/非待付申请占用时，
   以 `llx_app` 裸更新**他人**申请的 `hostname`（改写为
   `<hostname>.released.<id>`）与状态（待付过期置 EXPIRED）。这是
   hostname 预留释放机制，但释放判定与更新不是条件更新，存在
   TOCTOU 与 APPROVED 行被改写的边缘情形（见 5.2）。
4. **裸 `prisma.storeApplication` 访问共 4 处**（298/306/381/517 行），
   其中 381/517 已带 `userId` 过滤、改入用户事务即可；298/306 是
   全局 hostname 判定与释放，必须改走平台 client 窄查询或
   SECURITY DEFINER 函数后才能启用本人 RLS 策略。
5. **行内含上级店铺邀请码明文**（`inviteCode` 字段）。序列化时已
   剔除（`stripSensitiveFields`），接口不回显；但数据库行长期保存
   可用于在上级店铺下开子店的凭据，建议落库前只保存
   `parentTenantId`、不保存邀请码，或保存哈希。
6. **`REJECTED` 状态与 `reviewNote` 为死字段：** 全仓无任何代码把
   申请置为 REJECTED 或写 reviewNote，总部没有拒绝申请的入口；
   `reviewedByUserId` 仅在确认付款建店时写入（语义实为确认人）。
   枚举与字段应补齐总部拒绝流程（含审计）或删除，避免误以为已有
   审核能力。商业模式已确认自助开店、无总部人工审核，倾向删除或
   明确标注保留。
7. **`schema.prisma` 2864 行起的注释已过期：** 仍称
   StorePlan/StoreApplication/PlatformSubscriptionOrder 无 RLS、
   StoreSubscription/SubscriptionReminder 不启用 RLS；后三者已在
   迁移 `20261226040000` 启用 B 类 RLS。注释应随下一次代码变更
   更新，避免后续开发按错误前提借用裸查询。

风险评级：**中**。接口层当前无已知越权读；风险集中在无 RLS 的
纵深缺失、释放他人行的条件更新缺失、邀请码明文落库三点。

## 2. 表结构与数据敏感性

定义：`apps/api/prisma/schema.prisma` 2952–2983 行（model
StoreApplication），建表迁移
`apps/api/prisma/migrations/20261225019000_commercial_center/migration.sql`
94–123、205–230、251、267 行。

| 字段 | 说明 | 敏感性 |
|---|---|---|
| `id` | cuid 主键 | 低 |
| `userId` | 申请人，所有权键，外键 User Restrict | 中（关联个人账号） |
| `storeName` / `intro` / `avatarUrl` | 拟开店铺名/介绍/头像 URL（用户任意填写，avatarUrl 仅校验 URL 格式） | 低–中（未公开的经营意向） |
| `prefix` / `hostname`（全局唯一） | 系统二级域名前缀与完整主机名；唯一键即 72 小时预留 | 中（预留占用信息） |
| `planCode` / `billingCycle` | 套餐与周期，外键 StorePlan.code | 低 |
| `parentTenantId` / `inviteCode` | 上级店铺与邀请时所用邀请码**明文** | 高（邀请码是开子店凭据） |
| `status` | PENDING_PAYMENT / APPROVED / REJECTED（死）/ EXPIRED / CANCELLED | 低 |
| `expiresAt` | 预留到期（创建 +72 小时，`APPLICATION_TTL_HOURS`） | 低 |
| `idempotencyKey` | 与 userId 复合唯一 | 中（序列化剔除） |
| `createdTenantId`（唯一） | 建店后回填 | 低 |
| `reviewedByUserId` / `reviewNote` | 确认人 / 审核备注（后者死字段） | 低 |
| `createdAt` / `updatedAt` | 时间戳 | 低 |

索引：`hostname` 唯一、`createdTenantId` 唯一、
`(userId, idempotencyKey)` 唯一、`(status, expiresAt)`、
`(userId, createdAt)`、`(parentTenantId, status)`、`(prefix, status)`。
关联：`orders` → PlatformSubscriptionOrder.applicationId（Restrict）。

授权现状：

| 角色 | 权限 | 出处 |
|---|---|---|
| `llx_app` | SELECT / INSERT / UPDATE 全表，无 DELETE，无 RLS | 迁移 20261225019000 第 251 行；`scripts/db-init.sql` 例外清单（227 行） |
| `llx_platform` | SELECT / UPDATE 全表，无 INSERT / DELETE，无 RLS 策略（表未启用 RLS） | 迁移 20261226040000 第 311–312 行；db-init 平台清单（381 行） |
| PUBLIC | 未见显式 REVOKE（本表不在 20261226040000 的 REVOKE PUBLIC 名单内，依赖默认无授权） | 建议启用 RLS 时一并 REVOKE |

序列化：`serializeApplication`（commercial-center.ts 84–86 行）经
`commercial-service.ts` 425–436 行 `stripSensitiveFields` 递归剔除
`inviteCode`、`idempotencyKey`、`email`、`providerTradeId` 等敏感
字段后返回。本人列表与总部列表均走此序列化；总部列表因此也不回显
邀请码与幂等键。

## 3. 调用点逐项清单

说明：「普通租户可触发」指无 PlatformAdmin 身份的已登录用户
（含某店 OWNER/ADMIN 的普通租户身份）能否经接口触发该访问；
「仅本人行」表示触发者只能影响/看到自己的申请。全部路由注册于
`registerCommercialCenterRoutes`（commercial-center.ts 110–1288 行），
由 `apps/api/src/app.ts` 429 行注入 `prisma`（llx_app）与
`platformPrisma`（llx_platform）。

| 编号 | 文件:行 / 函数 | 入口 | 权限 | 客户端与操作 | 涉及表 | 普通租户可触发 |
|---|---|---|---|---|---|---|
| SA-01 | commercial-center.ts:253，申请幂等回放 | `POST /v1/commercial/applications`（231 行，限流 10 次/分钟） | `requireUser` + CSRF | `withUserTransaction` 内 `tx.storeApplication.findUnique({userId_idempotencyKey})`，include 最新 orders | StoreApplication、PlatformSubscriptionOrder | 是，仅本人行；同 key 不同内容经 `decideApplicationReplay` 冲突拒绝 |
| SA-02 | commercial-center.ts:298，前缀占用判定 | 同 SA-01 | 同 SA-01 | **裸** `prisma.storeApplication.findUnique({hostname})`，整行载入服务端，仅用于占用/可释放判定，不回显行内容；冲突文案只说前缀被占用/预留 | StoreApplication（全局任意行） | 是，跨用户读（服务端内）；可借冲突响应探测某前缀是否被预留（域名可用性探测，限流 10 次/分钟） |
| SA-03 | commercial-center.ts:306，释放失效预留 | 同 SA-01 | 同 SA-01 | **裸** `prisma.storeApplication.update({id})`：改写他人行 hostname 为失效名，待付过期同时置 EXPIRED | StoreApplication（他人行） | **是，间接写他人行**（设计内释放）；无条件更新，见 5.2 |
| SA-04 | commercial-center.ts:317，创建申请 | 同 SA-01 | 同 SA-01 | `withUserTransaction` 内 `tx.storeApplication.create`（status=PENDING_PAYMENT，72 小时到期）+ 同事务建 PlatformSubscriptionOrder（334 行） | StoreApplication、PlatformSubscriptionOrder | 是，仅本人行；hostname/幂等唯一键兜底并发 |
| SA-05 | commercial-center.ts:362，我的申请 | `GET /v1/commercial/my/applications`（359 行） | `requireUser` | `withUserTransaction` 内 `findMany({userId})` take 100，include 最新订单，序列化剔除敏感字段 | StoreApplication、PlatformSubscriptionOrder | 是，仅本人行 |
| SA-06 | commercial-center.ts:381 预读 + 391 更新，取消申请 | `POST /v1/commercial/my/applications/:id/cancel`（377 行） | `requireUser` + CSRF | 预读为**裸** `findFirst({id, userId})`（已带本人过滤）；更新在 `withUserTransaction` 内：订单 updateMany 置 CANCELLED + 申请置 CANCELLED 并改写 hostname 释放预留 | StoreApplication、PlatformSubscriptionOrder | 是，仅本人行；非本人 id 返回 404 不泄露存在性 |
| SA-07 | commercial-center.ts:517，NEW 订阅订单前置校验 | `POST /v1/commercial/subscription-orders`（489 行）type=NEW | `requireUser` + CSRF + 幂等键 | **裸** `findFirst({id, userId})`（已带本人过滤），校验 PENDING_PAYMENT 且未过期；后续订单查询/创建在用户事务内 | StoreApplication、PlatformSubscriptionOrder | 是，仅本人行 |
| SA-08 | commercial-center.ts:752 include + 844 更新 + 848 审计目标，确认付款建店 | `POST /v1/commercial/platform/subscription-orders/:id/confirm-payment`（735 行） | `requireUser` + CSRF + `platform.tenants.manage`（SUPER_ADMIN/ADMIN）；生产默认管理员 MFA 前置钩子覆盖 `/v1/commercial/platform/*`（app.ts 431–462 行） | `withPlatformTransaction` 单事务：订单 include application 与 user(id/email)，行锁串行化；NEW 时按申请字段建 Tenant/TenantMember(OWNER)/TenantBrand/TenantDomain/StoreSubscription，回填申请 APPROVED + createdTenantId + reviewedByUserId，写 AuditLog（targetType=StoreApplication）与 PlatformAuditLog | StoreApplication 及 Tenant、TenantMember、TenantBrand、TenantDomain、StoreSubscription、PlatformSubscriptionOrder、AuditLog、PlatformAuditLog、User(id/email) | 否 |
| SA-09 | commercial-center.ts:993 扫描 + 1003 更新，到期释放 | `POST /v1/commercial/platform/subscriptions/scan`（979 行） | `requireUser` + CSRF + `platform.tenants.manage` | `platformPrisma.findMany({status=PENDING_PAYMENT, expiresAt<=now})` take 500；逐条平台事务：订单置 EXPIRED + 申请置 EXPIRED 并改写 hostname | StoreApplication、PlatformSubscriptionOrder | 否；无定时调用方，靠总部手动触发，超 500 条静默截断待下次扫描 |
| SA-10 | commercial-center.ts:1094，总览计数 | `GET /v1/commercial/platform/overview`（1087 行） | `requireUser` + `platform.tenants.read`（含 SUPPORT） | `platformPrisma.count({status=PENDING_PAYMENT})` | StoreApplication（聚合） | 否 |
| SA-11 | commercial-center.ts:1134，总部申请列表 | `GET /v1/commercial/platform/applications`（1131 行） | `requireUser` + `platform.tenants.read`（含 SUPPORT） | `platformPrisma.findMany` take 500，include 最新订单，序列化剔除 inviteCode/idempotencyKey/providerTradeId | StoreApplication、PlatformSubscriptionOrder | 否；SUPPORT 可见全部申请人 userId、店名、hostname、套餐、状态 |
| SA-12 | 关系与支撑代码 | — | — | schema 关系（Tenant.storeApplications / createdFromApplication、User.storeApplications、StorePlan.applications）；`apps/api/test/helpers/fake-prisma.ts` 45、82–87 行唯一键与关系模拟；`scripts/perf-security-check.mts` 301–345 行并发开店检查直接读假表；管理端 `apps/admin/app/components/commercial-center.tsx` 287 行调用 POST applications、190 行调用 platform/overview（无 my/applications 与 platform/applications 的前端入口） | — | — |

未发现其他生产代码路径读写本表：worker、storefront、domain-center、
admin/multitenant 等均不访问 StoreApplication（全仓检索确认）。
上级店铺成员没有任何查看下级申请的入口，符合「上级仅脱敏统计、
不可操作下级」的商业模式边界，应保持。

## 4. 权限模型核对

- `requireUser`（auth.ts 145–177 行）：Bearer 或 Cookie 会话，
  校验未撤销/未过期/用户 ACTIVE；PlatformAdmin 身份随会话载入，
  非 ACTIVE 的平台管理员降为普通用户。
- `requirePlatform`（commercial-center.ts 163–165 行）→
  `requirePlatformPermission`（auth.ts 314–322 行）：读 =
  `platform.tenants.read`（SUPER_ADMIN/ADMIN/SUPPORT），写 =
  `platform.tenants.manage`（SUPER_ADMIN/ADMIN）。SUPPORT 不能
  确认付款、扫描、冻结，但能读全部申请列表与总览。
- 写接口均 `assertCsrf`（Cookie 会话须带 `x-llx-csrf: 1`；
  Bearer 不要求）。申请创建另有限流 10 次/分钟。
- 管理员 MFA：app.ts preHandler 对 `/v1/commercial/platform/*`
  在 `requireAdminMfa`（生产默认开）时要求平台管理员已启用
  TOTP 或 Passkey；普通用户路径（申请/取消/我的申请）不在此列。
- 邀请开店的前置校验（commercial-center.ts 269–291 行）：邀请码
  查 Tenant（裸 `prisma.tenant`，Tenant 无 RLS），上级订阅
  planCode 经平台 client 窄 select（见 llx_platform 清单 P3-01）；
  校验上级套餐 subStores 特性与下级数量上限后才允许创建申请。
  邀请码持有者可从错误文案区分「邀请码无效/上级未启用」、
  「上级套餐不支持下级」、「下级数量达上限」，即泄露上级套餐
  等级信息；该读无审计记录。

## 5. 问题与风险细节

### 5.1 无 RLS，隔离只靠应用层

`llx_app` 全表 SELECT/INSERT/UPDATE 且无策略。SA-02/SA-03 的全局
访问证明裸查询在本表是「合法写法」，静态守卫
`check-rls-access.mjs` 的 A/B 模型清单不含 storeApplication，
未来任何文件新增裸 `prisma.storeApplication.findMany()` 都不会被
守卫拦截。若该查询漏写 userId 过滤，即可枚举全部申请（含邀请码
明文列，序列化剔除只保护走了 serializeApplication 的出口）。
数据库层被直接以 llx_app 连接时，可改写任意申请的 status /
createdTenantId / hostname（例如把自己申请置 APPROVED 并指向
他人租户，确认付款时 SA-08 见 createdTenantId 已存在会跳过建店
直接把订单置 PAID——但仍需平台管理员确认动作配合，普通用户
无法自助完成）。

### 5.2 释放他人预留的条件更新缺失（SA-03）

释放逻辑：读到 reservedApp 后，若 `status !== PENDING_PAYMENT`
或已过期即视为可释放，随后按 id 无条件 update。问题：

1. **APPROVED 行边缘情形：** 已建店申请 hostname 与 TenantDomain
   相同，通常先被 domainTaken 拦截；但若该域名后来解绑/删除
   （TenantDomain 无删除路径、靠状态字段，hostname 行仍在，
   domainTaken 仍命中），当前实际不可达。仍属逻辑脆弱：判定
   应显式只允许 EXPIRED/CANCELLED/REJECTED 或「PENDING_PAYMENT
   且已过期」，永不改写 APPROVED 行。
2. **TOCTOU：** 读与更新之间申请状态可能变化（如总部扫描已释放、
   或确认付款已建店——后者受订单过期校验约束，过期申请的订单
   同步过期，确认会被拒绝）。更新应带条件
   `where: { id, status: <读到的状态>, hostname: <原 hostname> }`
   或 updateMany 条件更新并检查 count，失败则按冲突处理。
3. **无审计：** 释放他人预留不写任何审计；创建/取消申请也不写
   审计（仅建店写 AuditLog、确认写 PlatformAuditLog）。前缀
   争议时无据可查。

### 5.3 邀请码明文与 avatarUrl

`inviteCode` 明文落库且永久保留（建店后不清除）。邀请码同时是
Tenant.inviteCode 本身，泄露任一申请行即得到上级店铺的开子店
凭据。建议：创建申请时只存 parentTenantId，不存邀请码；确需
留痕则存哈希。`avatarUrl` 为用户任意 URL，建店后成为
Tenant.avatarUrl 与 TenantBrand.logoUrl；服务端未见抓取该 URL
的代码（无 SSRF 面），前端展示时须按不可信外链处理。

### 5.4 枚举与探测

前缀占用冲突文案区分「已被占用」（slug/域名）与「已被预留」
（申请中），普通用户以 10 次/分钟可探测前缀占用状态。这是
二级域名分配的固有可用性查询，风险低；若要收窄可统一文案，
但会降低正常用户体验，建议保留并维持限流（限流键为 IP，
多账号同 IP 共享额度、单账号多 IP 可绕过，属可接受残余）。

### 5.5 死状态与过期注释

见结论 6、7。另：SA-09 扫描 take 500、订阅扫描 take 2000，
超量时静默截断且无「还有更多」标记；扫描无定时任务调用，
过期预留实际靠 SA-03 的惰性释放与总部手动扫描，72 小时 TTL
不是硬保证，文档/客服口径不应承诺到期自动释放。

## 6. 分类策略建议（B-U 落地案）

目标：启用 RLS + FORCE，`llx_app` 只能碰本人行，`llx_platform`
保留总部全量 SELECT/UPDATE，不授 INSERT/DELETE 给平台，
不给任何角色 DELETE。分四步，前两步是代码前置条件（与
20261226040000 迁移的既有纪律一致：代码先行、迁移后行、
隔离库验证、禁止改历史迁移、只加前向迁移）。

### 6.1 代码前置改造（小改动，逐项对应调用点）

| 调用点 | 改造 |
|---|---|
| SA-06 预读（381）、SA-07（517） | 改入 `withUserTransaction(prisma, auth.user.id, …)`，保留 `where: {id, userId}` 手写过滤双保险 |
| SA-02 占用判定（298） | 改走平台 client 窄 select：`platformPrisma.storeApplication.findUnique({where:{hostname}, select:{id:true,status:true,expiresAt:true}})`；服务端固定查询、入参为校验后 hostname、只回冲突文案。此为「普通用户触发的平台窄读」，登记进 llx_platform 清单 P3 类并纳入静态守卫白名单（commercial-center 已登记 storeApplication 模型）。备选：SECURITY DEFINER 函数 `llx_reserve_hostname(...)` 封装判定+释放，长期更优，可避免平台 client 触发面扩大 |
| SA-03 释放更新（306） | 随 SA-02 改走平台 client 条件更新：`updateMany({where:{id, hostname:原值, OR:[{status:{in:[EXPIRED,CANCELLED,REJECTED]}},{status:PENDING_PAYMENT, expiresAt:{lte:now}}]}, data:{…}})`，count=0 按冲突拒绝；APPROVED 永不释放；写 PlatformAuditLog 记录释放（actor=申请人、target=被释放申请 id、前缀） |
| SA-01/04/05/06 更新 | 已在用户事务内，无需改；确认 INSERT 数据 userId 恒为 auth.user.id（现状是） |
| SA-08/09/10/11 | 已走平台 client，无需改；SA-08 的 include application 在平台策略下放行 |
| 序列化 | 保持 stripSensitiveFields；同时停止落库邀请码明文（创建时不再写 inviteCode，或写哈希），存量行上线前清理该列 |

### 6.2 RLS 策略（前向迁移草案口径）

```sql
ALTER TABLE "StoreApplication" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "StoreApplication" FORCE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE "StoreApplication" FROM PUBLIC;

-- llx_app 本人策略：按命令拆分，收窄可写状态
CREATE POLICY "StoreApplication_owner_select" ON "StoreApplication"
  FOR SELECT
  USING ("userId" = NULLIF(current_setting('app.current_user_id', true), ''));
CREATE POLICY "StoreApplication_owner_insert" ON "StoreApplication"
  FOR INSERT
  WITH CHECK (
    "userId" = NULLIF(current_setting('app.current_user_id', true), '')
    AND "status" = 'PENDING_PAYMENT'
    AND "createdTenantId" IS NULL
    AND "reviewedByUserId" IS NULL
  );
CREATE POLICY "StoreApplication_owner_update" ON "StoreApplication"
  FOR UPDATE
  USING (
    "userId" = NULLIF(current_setting('app.current_user_id', true), '')
    AND "status" = 'PENDING_PAYMENT'
  )
  WITH CHECK (
    "userId" = NULLIF(current_setting('app.current_user_id', true), '')
    AND "status" IN ('PENDING_PAYMENT', 'CANCELLED')
    AND "createdTenantId" IS NULL
  );
-- 无 DELETE 策略：任何角色经 RLS 均不可删（授权层亦不授 DELETE）

CREATE POLICY "StoreApplication_platform" ON "StoreApplication"
  TO llx_platform USING (true) WITH CHECK (true);
```

说明：

- 本人 UPDATE 策略把租户侧可达状态限制在「待付→取消」，本人
  无法自置 APPROVED/EXPIRED 或回填 createdTenantId；释放过期
  预留已移交平台 client（6.1），不依赖本人更新他人行。
- Prisma `create`/`update` 的 RETURNING 依赖 SELECT 策略放行
  本人行，已由 owner_select 覆盖；隔离库须实测。
- 平台策略 `USING(true)` 与 B 类 5 表同构；平台授权维持
  SELECT/UPDATE，可进一步列级收窄 UPDATE 到
  `status/hostname/createdTenantId/reviewedByUserId/updatedAt`
  （平台实际只改这五列），隔离库验证 Prisma 更新语句后实施。
- `llx_app` 授权维持 SELECT/INSERT/UPDATE（策略收窄行与状态），
  同步更新 `scripts/db-init.sql` 例外清单注释与平台策略补齐段
  （db-init 是授权收敛口径，迁移时 llx_platform 缺失靠重跑补齐）。
- 静态守卫：把 `storeApplication` 加入
  `scripts/check-rls-access.mjs` 的受守卫模型（裸
  `prisma.storeApplication` 即失败），并在分类完整性检查中登记
  B-U 类，避免回退。

### 6.3 验证清单（隔离 PostgreSQL，非生产）

1. llx_app 无 current_user_id：SELECT 0 行、INSERT/UPDATE 被拒。
2. llx_app 本人上下文：只能读/取消本人申请；读他人 id 为空；
   INSERT 他人 userId、INSERT 时 status=APPROVED、UPDATE 置
   APPROVED/回填 createdTenantId 均被 WITH CHECK 拒绝。
3. 普通用户申请占用他人未过期预留：冲突拒绝且他人行不变；
   占用他人已过期预留：平台条件更新释放成功并有审计；
   并发双请求抢同一过期前缀：仅一成功，另一冲突。
4. llx_platform：总部列表/计数/扫描/确认建店全流程可用；
   INSERT/DELETE 被授权拒绝。
5. 连接池：用户事务 GUC 事务级不残留（沿用既有回归方法）。
6. 回归：commercial 单元测试、perf-security 并发开店检查、
   check-rls-access 守卫全绿。

### 6.4 不建议的方案

- **套 A 类租户策略**（以 parentTenantId 为键）：申请人在建店前
  不是任何租户成员，上级店铺也不应看到下级申请，语义错误。
- **维持 C 类无 RLS 仅靠应用层**：全局需求只有 hostname 一处
  窄判定，不构成整表豁免理由；与 TenantDomain 的 Host 解析
  前置需求性质不同。
- **给 llx_app 加 `app.is_platform` 类 GUC 开关**：GUC 可自设，
  既有架构已明确禁用，平台区分只认数据库角色。

## 7. 本次审计的处置

- 仅新增本报告与 `docs/llx_platform调用点清单.md`，未改业务
  代码、迁移、db-init 或守卫脚本；第 6 节为待批准的实施方案，
  实施须走独立副本 + 隔离库验证 + 负责人评审，生产部署另行
  明确批准。
- 建议优先级：P1 释放条件更新 + 审计（SA-03）与停止邀请码
  明文落库；P2 B-U RLS 前向迁移与守卫登记；P3 清理 REJECTED/
  reviewNote 死字段与 schema 过期注释、扫描截断标记。
