# 租户表 RLS 审计清单（40 张含 tenantId 未启用 RLS 表）

> 审计日期：2026-12-26。范围：独立副本 `llx-store-next` 的
> `apps/api/prisma/schema.prisma`、全部历史迁移与 API/worker 代码路径。
> 本文件只做审计与策略设计：未连接、未修改生产，未修改任何历史迁移，
> 未新增迁移、未改代码。下文 SQL 均为**前向迁移设计稿**，实施须另行
> 批准并先完成第 6 节的代码改造与隔离验证。

## 1. 审计方法与复现结果

方法：解析 `schema.prisma` 全部 model，取含 `tenantId` 字段者；再按
迁移顺序解析全部 `ENABLE ROW LEVEL SECURITY`（含 `DO $$ FOREACH`
循环数组与逐表语句）得到已启用集合；两者作差，并逐表核对代码中的
Prisma 访问器调用（`prisma.<model>` / `tx.<model>`）、鉴权方式与
跨租户/平台/上下文前访问路径。

| 指标 | 结果 |
|---|---|
| Prisma model 总数 | 122 |
| 含 `tenantId` 的 model | 105 |
| 已启用 RLS（且全部 `FORCE`） | 65 |
| **含 `tenantId` 未启用 RLS** | **40**（与真实 PostgreSQL 隔离验证报告发现 3 一致） |
| 其中 `tenantId` 可空 | 3：`JobDeadLetter`、`JobAlert`、`PlatformSubscriptionOrder` |
| 其中 `tenantId` 非空 | 37 |

40 张表的来源迁移集中在后期中心类迁移，未同步 RLS：
`20261224210000_phase1_foundation`（TenantDomain，有意保留，见 C 类）、
`20261224224500_phase10_outbox_dlq_alerts`（JobDeadLetter、JobAlert）、
`20261225010000_business_center`（8 张）、
`20261225011000_next_stage`（9 张）、
`20261225012000_next_stage_more`（3 张）、
`20261225013000_operations_center`（7 张）、
`20261225015000_enterprise_center`（7 张）、
`20261225019000_commercial_center`（3 张）。
即：早期迁移建表时同步写了 RLS 循环，后期中心类迁移只建表与索引，
漏了 RLS 与授权收窄。这与 `docs/SECURITY.md`「新增店铺表必须启用
RLS 并补充跨店铺负向测试」的要求不符，属流程漏项而非设计豁免
（TenantDomain 除外，其豁免有明确记录）。

## 2. 分类定义与汇总

| 类 | 定义 | 数量 |
|---|---|---|
| **A** | 标准租户隔离：`tenantId` 非空，全部访问路径在租户已解析后发生，单租户上下文即可覆盖；套用与现有 65 张表相同的标准策略 | 34 |
| **B** | 特殊策略：存在平台跨租户扫描、可空 `tenantId`、用户（非租户）所有权或多租户成员视图，标准单租户策略会打断合法路径；须按命令/角色拆分策略 | 5 |
| **C** | 维持无 RLS：租户上下文建立**之前**必须按全局键解析，或存在改写 `tenantId` 本身的合法流程；以最小授权 + 应用层过滤 + 审计替代，并写明复审条件 | 1 |

- A（34）：MerchantApplication、ContentPage、Advertisement、
  FinanceLedgerEntry、Warehouse、ApiKey、WebhookEndpoint、UserMessage、
  OrganizationUnit、ProductBrand、WarehouseStock、InventoryMovement、
  DeveloperApp、ApiUsageLog、WebhookDelivery、PluginInstallation、
  ReferralProfile、BrowseHistory、StoreFavorite、FinanceApproval、
  PurchaseOrder、SupplierPayment、SupplierReview、AfterSalesCase、
  FundAccount、FundSplit、CustomerFollowUp、WarehouseZone、
  InventoryBatch、SupplierQuote、AutomationRule、AutomationLog、
  SecurityEvent、MerchantSubOrder。
- B（5）：JobDeadLetter、JobAlert、StoreSubscription、
  PlatformSubscriptionOrder、SubscriptionReminder。
- C（1）：TenantDomain。

## 3. 跨表共性发现（决定实施顺序）

1. **代码大多未走租户事务，直接启用 RLS 会打断功能。**
   现有机制是 `withTenantTransaction`（`apps/api/src/db.ts`）在事务内
   `set_config('app.current_tenant_id', tenantId, true)`。但这 40 张表
   的访问绝大多数是裸 `prisma.<model>` 调用（如
   `business-center.ts` 全文件 0 处 `withTenantTransaction`），另有裸
   `prisma.$transaction` 未设 GUC（如 enterprise-center 的调拨审批、
   盘点、run-due）。无上下文时标准策略使 SELECT 返回 0 行、INSERT
   违反 WITH CHECK（42501）。**必须先改代码、后上迁移**，顺序不可反。
2. **运行时授权过宽，RLS 是唯一行级屏障。**
   `scripts/db-init.sql` 与前向迁移
   `20261226010000_conditional_role_grants` 对 public 下全部业务表
   授予 `llx_app` 的 SELECT/INSERT/UPDATE/DELETE。无 RLS 的 40 张表
   目前靠每条查询手写 `tenantId` 过滤；漏一处即跨租户读写删。
   前向迁移应同时按第 4 节逐表收窄授权（多数表无 DELETE 路径，
   追加式表连 UPDATE 都不应授予）。
3. **GUC 不是权限边界。** `app.current_tenant_id` /
   `app.current_user_id` 由同一运行时角色自行设置，防的是漏写过滤与
   误操作，不防应用层被攻陷。因此 B 类的平台路径**不得**用
   `app.is_platform='true'` 之类 GUC 开关实现（同角色可自设），必须
   用独立数据库角色（见 5.1）。
4. **租户管理员可读并处理平台级（`tenantId IS NULL`）任务记录。**
   `routes/jobs.ts` 的列表、死信重试、告警确认均以
   `OR: [{ tenantId: tenant.id }, { tenantId: null }]` 查询，任一店铺
   管理员能看到并重试/确认平台死信与告警（payload/detail 可能含
   其他租户或平台内部信息）。这是现存越权面，B 类策略与代码改造
   必须一并关闭：租户只见本店行，NULL 行只归平台角色。
5. **A 类 34 张表在 Prisma schema 中均无 Tenant 关系/外键**，
   `tenantId` 及 warehouseId/productId/orderId 等引用均为裸字符串。
   RLS 只保证行归属，不保证引用指向本租户对象；现有代码多处已手写
   `where: { id, tenantId }` 校验，须保留。后续如补复合外键
   （如 `(tenantId, warehouseId)` 引用 Warehouse 的
   `(tenantId, id)` 唯一键），另行设计，不在本清单范围。
6. **索引条件良好。** A 类每张表都有以 `tenantId` 为首列的索引或
   唯一键，标准策略的等值谓词可走索引，无需为 RLS 新增索引。
7. **ApiKey 不需要上下文前豁免。** `next-center.ts` 的 `openApi`
   先以 Host 解析租户，再按 `keyHash` 查键并校验
   `key.tenantId === tenant.id`。租户上下文在查键前已知，标准策略
   下他店密钥不可见、结果同为 401，故归 A 类；前提是把查键、
   更新 `lastUsedAt`、写 ApiUsageLog 放进同一租户事务。若将来
   推出无 Host 的平台级 API Key 入口，须重新分类为 B。

## 4. A 类（34 张）：逐表清单与策略

统一策略（与现有 65 张表一致，策略名 `<Table>_tenant_isolation`，
不写 `TO` 子句即对所有非 BYPASSRLS 角色生效，含表所有者因
`FORCE` 受约束；种子/数据修复须在事务内设租户上下文）：

```sql
ALTER TABLE "<Table>" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "<Table>" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "<Table>_tenant_isolation" ON "<Table>";
CREATE POLICY "<Table>_tenant_isolation" ON "<Table>"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
```

授权按实际代码路径收窄（S=SELECT、I=INSERT、U=UPDATE、D=DELETE；
未列出的权限在前向迁移中 `REVOKE`）。下表「代码前置」均为同一
动作的逐表落点：将该表全部 `prisma.<model>` / 裸 `$transaction`
调用改为 `withTenantTransaction(prisma, tenant.id, tx => …)`，
并保留手写 `tenantId` 过滤（双保险）。聚合列表接口（如各
center 的总览 `Promise.all`）改为单租户事务内顺序查询。

| # | 表 | 敏感度 | 访问路径证据 | 授权 | 备注 |
|---|---|---|---|---|---|
| A1 | MerchantApplication | 中（联系人/资质） | business-center：登录用户提交、本店管理员审核 | S/I/U | 提交者非本店成员也可写，但租户由 Host 解析，上下文已知 |
| A2 | ContentPage | 低 | business-center：公开读已发布页、管理员 upsert | S/I/U | 公开读仍在已解析租户内 |
| A3 | Advertisement | 低 | business-center：公开读、管理员建/启停 | S/I/U | 含通用 toggle 更新 |
| A4 | FinanceLedgerEntry | **高（账本）** | business/operations/enterprise：建、查、对账、月报；分账过账/冲正在租户事务内 | **S/I** | 追加式：冲正靠新流水，不授予 U/D |
| A5 | Warehouse | 中（地址/负责人） | business 建/启停；operations/enterprise 校验归属 | S/I/U | |
| A6 | ApiKey | **高（keyHash/scopes）** | business 建/列/启停（列表已 select 排除 keyHash）；next-center openApi 按哈希校验 | S/I/U | 见发现 7；不授予 D，撤销靠 active=false |
| A7 | WebhookEndpoint | **高（encryptedSecret/URL）** | business 建/列/启停（列表排除密钥）；next-center 重投时校验 | S/I/U | |
| A8 | UserMessage | 中（站内信内容） | business：本人消息（userId/email 过滤）、管理员发送 | S/I/U | RLS 只到租户层，本人过滤保留 |
| A9 | OrganizationUnit | 中（组织/权限串） | next-center 管理员建/列 | S/I | 无更新路径 |
| A10 | ProductBrand | 低 | next-center 管理员 upsert/列 | S/I/U | |
| A11 | WarehouseStock | 中（库存量） | next/operations/enterprise：调整、入库、退货、调拨、盘点、补货 | S/I/U | 多处裸调用与裸事务须改租户事务 |
| A12 | InventoryMovement | 中 | 同上：流水创建；调拨审批更新待审批行状态 | S/I/U | U 仅因 TRANSFER_PENDING→APPROVED；理想拆分状态表后收为 S/I |
| A13 | DeveloperApp | 中 | next-center 管理员建/列/改状态 | S/I/U | |
| A14 | ApiUsageLog | 中（路径/状态码） | next-center openApi 写入、管理员列 | **S/I** | 追加式日志 |
| A15 | WebhookDelivery | **高（payload）** | next-center 管理员列/手动重投 | S/I/U | 现无全局重试扫描；将来加 worker 扫描须按 Outbox 模式逐租户 claim（`outbox-service.ts` 先例），不得全局扫表 |
| A16 | PluginInstallation | 中（权限串） | next-center 管理员 upsert/列/启停 | S/I/U | |
| A17 | ReferralProfile | 中（佣金汇总） | next-center 管理员 upsert/列 | S/I/U | `code` 为 `(tenantId, code)` 唯一；将来公开推荐码解析须带租户上下文，禁止全局按 code 查 |
| A18 | BrowseHistory | 中（行为记录） | next-center 本人 upsert/列 | S/I/U | 本人过滤保留 |
| A19 | StoreFavorite | 低 | next-center 本人收藏切换（含 delete） | S/I/D | `storeTenantId` 是被收藏的他店，策略只认 `tenantId`（收藏行归属店），禁止把 storeTenantId 写进策略；本表是 A 类唯一需 D 者 |
| A20 | FinanceApproval | **高（金额/审批）** | next-center 管理员建/列/审批 | S/I/U | |
| A21 | PurchaseOrder | **高（采购金额）** | operations 建/查/入库退货（事务内）；enterprise 汇总 | S/I/U | |
| A22 | SupplierPayment | **高（付款）** | operations 建/汇总校验；enterprise 列 | **S/I** | 追加式付款记录 |
| A23 | SupplierReview | 低 | operations/enterprise 建/列/评分 | S/I | |
| A24 | AfterSalesCase | 中（客户邮箱/金额） | operations 管理员建/列/处理 | S/I/U | |
| A25 | FundAccount | **高（资金余额）** | operations upsert/分账增减/对账 | S/I/U | 余额变更与 A4 流水须同租户事务（现已如此） |
| A26 | FundSplit | **高（分账金额）** | operations 建/重算/过账/冲正 | S/I/U | platform/branch/merchant 金额列不改变行归属，策略只认 tenantId |
| A27 | CustomerFollowUp | 中（客户邮箱/备注） | operations 管理员建/列 | S/I | 无更新路径 |
| A28 | WarehouseZone | 低 | enterprise 管理员 upsert/列（建前校验仓库归属） | S/I/U | |
| A29 | InventoryBatch | 中 | enterprise upsert/列/锁定 | S/I/U | 锁定路径现为裸调用，须改租户事务并校验行归属（已有 tenantId 过滤） |
| A30 | SupplierQuote | 中（成本价） | enterprise 建/列/比价 | S/I | 成本价属商业敏感，不授予 U/D |
| A31 | AutomationRule | 中 | enterprise 管理员 upsert/列/手动运行/run-due | S/I/U | run-due 现为本店管理员触发；将来定时调度须逐租户迭代（同 A15） |
| A32 | AutomationLog | 低 | enterprise 写入/列 | **S/I** | `ruleId='system-scan'` 为哨兵值，不影响策略 |
| A33 | SecurityEvent | 中（IP/UA） | enterprise 管理员建/列 | **S/I** | 现为人工登记；将来自动采集若发生在租户解析前，须改走平台角色写入并重新分类 |
| A34 | MerchantSubOrder | 中（子单金额） | enterprise 拆单 upsert/列 | S/I/U | 拆单前已在租户事务内校验订单归属，upsert 本身须一并入事务 |

## 5. B 类（5 张）：特殊策略设计

### 5.1 共同前提：独立平台角色

新增运行时角色 `llx_platform`（LOGIN、NOSUPERUSER、NOBYPASSRLS，
密码经部署配置注入，不入仓），API 侧新增独立 Prisma client，
**仅**供已通过平台权限校验（`requirePlatform` /
`requirePlatformPermission`）或内部任务密钥校验的路径使用。
B 类表启用并强制 RLS，策略按角色拆分：`TO llx_app` 的策略只放行
本租户/本用户行，`TO llx_platform` 的策略放行平台所需的行与命令。
其余角色无策略即默认拒绝。平台 client 的使用点须在代码评审中
逐一登记，禁止租户路径借用。

### 5.2 JobDeadLetter / JobAlert（可空 tenantId）

现状：`outbox-service.ts` 写入（租户行或 NULL 平台行），
`routes/jobs.ts` 租户管理员读/重试/确认，且含 NULL 行（发现 4）。

设计：
- `llx_app`：SELECT/UPDATE 仅 `tenantId = 当前租户`；INSERT 仅
  `tenantId = 当前租户`（租户上下文内的失败记录）；不授予 DELETE。
- `llx_platform`：SELECT/INSERT/UPDATE 全部行（含 NULL 行的写入、
  平台侧重试/确认）；不授予 DELETE（清理走保留期作业另行授权）。
- 代码：jobs.ts 删除三处 `OR tenantId:null`，租户路径入租户事务；
  `recordJobFailure` / `createJobAlert` 的 NULL 行写入改走平台
  client，租户行写入可走租户事务或平台 client（二选一并登记，
  推荐平台 client 统一内部任务写入，租户 client 只读/处理本店行）。

```sql
CREATE POLICY "JobDeadLetter_tenant" ON "JobDeadLetter" TO llx_app
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
CREATE POLICY "JobDeadLetter_platform" ON "JobDeadLetter" TO llx_platform
  USING (true) WITH CHECK (true);
-- JobAlert 同构。两表均 REVOKE DELETE FROM llx_app, llx_platform。
```

### 5.3 StoreSubscription（平台生命周期 + 多店成员视图）

现状（`commercial-center.ts`）：店主/管理员读本店订阅、排期降级、
改 autoRenew；「我的店铺」按成员关系批量读多店订阅；上级读下级
`planCode` 做脱敏统计；邀请开店时读上级订阅套餐特性；总部跨店
扫描到期/宽限/暂停、总览 groupBy、订阅列表、关系树、确认付款
时创建/续费/升级。

设计：
- `llx_app` SELECT：本租户行，或本人为 ACTIVE 成员的店铺行
  （支撑「我的店铺」，复用 `TenantMember_self_read` 的
  `app.current_user_id` 先例）：
  `"tenantId" = 当前租户 OR EXISTS (SELECT 1 FROM "TenantMember" m
  WHERE m."tenantId" = "StoreSubscription"."tenantId"
  AND m."userId" = NULLIF(current_setting('app.current_user_id', true), '')
  AND m.status = 'ACTIVE')`。
  实施时须在隔离库验证该 EXISTS 与 TenantMember 自身 RLS 的交互
  （子查询受 TenantMember 策略约束，设了 current_user_id 时可读
  本人成员行，预期成立，但必须实测，不得假设）。
- `llx_app` UPDATE：仅本租户行，且**列级授权**只给
  `pendingPlanCode/pendingCycle/effectiveAt/autoRenew`
  （降级排期与自动续费标记的实际写入列），不给
  `planCode/status/currentPeriodEnd` 等生命周期列——RLS 管行不管
  列，防租户路径误写/被注入改套餐靠列授权。不授予 INSERT/DELETE。
- `llx_platform`：SELECT/INSERT/UPDATE 全部行（扫描、总览、
  确认付款建订阅/续费/升级、强制恢复）。不授予 DELETE。
- 代码改造点：总部扫描/总览/列表/关系树/确认付款改平台 client；
  上级读下级 planCode 与邀请时读上级套餐特性，属跨租户读，
  改走平台 client 的窄 select 并保留现有审计
  （subtree-stats 已写审计）；或取消 planCode 暴露。二选一须在
  实施方案中定版，禁止以放宽 llx_app 策略代替。

### 5.4 PlatformSubscriptionOrder（用户所有权 + 租户可空）

现状：NEW 订单在租户创建前产生（`tenantId` 为 NULL，靠
`userId`/`applicationId` 归属），RENEW/UPGRADE 带 tenantId；
用户读本人订单、取消申请时批量取消待付款订单、按全局
`idempotencyKey` 回放；总部确认付款（行锁 + 建店/续费）、登记
退款、过期扫描、收入聚合。

设计：
- `llx_app`：以 `userId = app.current_user_id` 为所有权策略
  （SELECT/INSERT/UPDATE 的 USING 与 WITH CHECK 同式），事务内
  设 current_user_id。`tenantId` 不进策略（可空且非所有权键）。
  不授予 DELETE。
- `llx_platform`：SELECT/UPDATE 全部行（确认、退款、过期、
  聚合）；INSERT 不需要（订单均由用户路径创建）。
- 注意：`idempotencyKey` 全局唯一，他人键在用户策略下不可见，
  回放查询返回空后插入会撞唯一键；代码须把唯一冲突映射为
  通用冲突错误（现代码已对「键被他人占用」抛 conflict，改造后
  保持对外文案一致，不泄露订单存在性细节）。
- 确认付款事务同时写 StoreSubscription/TenantDomain/AuditLog
  等多表，改平台 client 后须逐表核对各表策略对 llx_platform 的
  放行范围（AuditLog 等 A/既有 RLS 表无平台策略，平台 client
  写入会被拒；设计上确认付款事务内按新租户设
  current_tenant_id 并以 llx_app 执行租户内写入、平台订单本身
  以 llx_platform 更新，跨 client 无法同事务——这是实施时必须
  先解决的事务边界问题，备选是给相关表加 `TO llx_platform`
  且带 tenantId 等值条件的策略，禁止无条件 true 扩散到租户
  业务表）。此项列为 B 类实施的头号设计评审点。

### 5.5 SubscriptionReminder（平台生成/读取，租户只读预留）

现状：总部到期扫描批量 `createMany` 生成（skipDuplicates 靠
`dedupeKey` 全局唯一），总部列表读取；无租户侧读取路径，
提醒实际发送未接入。

设计：
- `llx_platform`：SELECT/INSERT/UPDATE 全部行（生成、列表、
  将来发送状态回写）。
- `llx_app`：仅 SELECT 本租户行（为店铺后台展示预留），
  不授予 INSERT/UPDATE/DELETE，防止租户伪造/篡改提醒。
- 扫描生成时逐订阅的 tenantId 已知，也可逐租户事务插入；
  但扫描本身依赖 StoreSubscription 平台读，统一走平台
  client 更简单，dedupe 语义不变。

## 6. C 类（1 张）：TenantDomain 维持无 RLS

理由（与 phase1 迁移注释、DOMAIN_CENTER.md 既有决策一致）：
1. Host 解析发生在租户上下文建立之前：`tenant.ts` 按全局唯一
   `hostname` 查域名定租户，标准策略下无上下文即查不到任何行，
   全站无法解析店铺。
2. 全局唯一性与占用扫描：系统域名分配需扫描同后缀全部
   hostname，申请/分配需查 hostname 是否被占，均为跨租户读。
3. 平台跨店管理：总部域名列表/统计/审核/冻结按平台权限跨店
   读写（`domain-center.ts` scope=platform）。
4. 转移流程合法改写 `tenantId` 本身（原店→目标店），单租户
   WITH CHECK 必然拦截。

替代控制（维持现状并收窄）：
- 应用层：租户路径全部带 `tenantId` 过滤或先 `loadDomain` 做
  归属/平台权限判定；序列化永不回显
  `verificationToken/verificationTokenHash`（已实现，须有回归
  测试守住）；域名变更写 DomainEvent（已启用 RLS）与审计。
- 授权收窄：前向迁移 `REVOKE DELETE ON "TenantDomain" FROM
  llx_app`（代码无删除路径，解绑靠状态字段）；其余 S/I/U 保留。
- 复审/升级条件：拆分只读解析角色 `llx_resolver`（列级 SELECT
  仅 hostname/tenantId/domainStatus/verificationStatus/
  expiresAt/redirectToDomainId/redirectStatusCode）并让
  `resolveTenant` 走独立 client 后，本表可重新分类为 B：
  llx_resolver 按 hostname 读、llx_app 本租户读写、llx_platform
  跨店管理与转移。在此之前维持 C，并在每次域名功能变更时
  复核本条。

## 7. 实施顺序（设计，未授权执行）

1. **静态守卫先行**：新增检查脚本/CI 规则，禁止对 A 类模型使用
   裸 `prisma.<model>`（白名单仅平台 client 文件），防止改完
   又漏；同时把 40 张表名单固化为守卫清单，新增含 tenantId
   模型未分类即 CI 失败。
2. **代码改造（A 类）**：逐 center 把访问改入
   `withTenantTransaction`，保留手写 tenantId 过滤；jobs.ts
   删除 NULL 行租户可见性。此时无 RLS，行为应与现网一致，
   全量测试须绿。
3. **角色与 client（B 类）**：db-init/部署配置新增 llx_platform
   （及可选 llx_resolver），API 新增平台 client 并登记使用点；
   解决 5.4 的确认付款事务边界设计评审。
4. **前向迁移**（新时间戳，禁止改历史迁移）：A 类标准策略 +
   逐表授权收窄；B 类按角色策略 + 列授权；C 类仅 REVOKE
   DELETE。迁移须幂等（DROP POLICY IF EXISTS 后建），角色
   不存在时跳过授权段（沿用 conditional grants 先例），并在
   迁移头注明代码前置条件。
5. **隔离验证**（真实 PostgreSQL，非超级用户 llx_app /
   llx_platform 分别连接）：见第 8 节矩阵；全绿后才谈 staging。
6. **上线门禁**：staging 复演 + 备份/回滚方案 + 明确批准，
   与未完成事项清单第 3 项（授权收窄并复验 RLS）合并验收。
   回滚为前向迁移的逆操作（DROP POLICY + DISABLE RLS +
   恢复授权），须预先写好并在隔离库演练。

## 8. 验证矩阵（实施时逐项实测）

| # | 场景 | 期望 |
|---|---|---|
| V1 | llx_app 无租户上下文查 A 类表 | 0 行；INSERT 报 42501 |
| V2 | 租户 A 上下文查/改/删租户 B 的 A 类行 | 不可见/0 行受影响；INSERT tenantId=B 报 42501 |
| V3 | A 类 upsert 撞他租户唯一键（如 ApiKey.keyHash、ContentPage slug） | 行为明确且不泄露他租户行内容 |
| V4 | 追加式表（A4/A14/A22/A32/A33）以 llx_app UPDATE/DELETE | 权限拒绝（42501） |
| V5 | 租户管理员查 jobs 列表 | 只见本店死信/告警，NULL 平台行不可见、不可重试/确认 |
| V6 | llx_platform 查/写 B 类表；llx_app 查 B 类他租户/他人行 | 平台放行；租户/用户仅本行 |
| V7 | 店主改本店订阅 pendingPlanCode/autoRenew；试图改 planCode/status | 前者成功；后者列权限拒绝 |
| V8 | 「我的店铺」多店订阅列表；上级查下级统计 | 本人成员店铺可见；下级明细不可见（planCode 按 5.3 定版方案） |
| V9 | 用户查/取消他人 PlatformSubscriptionOrder；幂等键回放 | 不可见；回放语义与现网一致 |
| V10 | 确认付款全流程（NEW 建店/RENEW/UPGRADE） | 事务原子性不回退，无重复建店 |
| V11 | Host 解析、域名申请/审核/转移（C 类） | 行为与现网一致；llx_app DELETE TenantDomain 被拒 |
| V12 | 既有 65 张 RLS 表回归 + 全量自动化测试 | 无回归 |

## 9. 残余风险与说明

- 本审计为静态代码/迁移审计，未连真实库复测行数与策略状态；
  40 张名单与真实 PostgreSQL 隔离验证报告（发现 3）一致，
  实施前应在隔离库以 `pg_class.relrowsecurity/relforcerowsecurity`
  与 `pg_policies` 再核一遍。
- RLS 不解决：裸字符串引用的跨租户指向（发现 5）、租户内
  越权（靠应用层权限，如 settings.manage 与本人过滤）、
  全局唯一键的存在性泄露（V3/V9 只能收敛文案）。
- A15/A31 将来若加全局调度扫描、A33 若加上下文前自动采集、
  A6 若加无 Host 入口，相关表须先重新分类为 B 再开发，
  禁止以放宽策略或平台 client 借用绕过。

## 10. 商家中心新增表（迁移 20261227010000，第 52 个迁移）

商家是平台店铺内入驻经营者，隶属单个租户（商家≠分站：无独立租户/
域名/套餐/后台）。四张新表按 A 类同构处理：FORCE RLS + 租户隔离策略
（`tenantId = app.current_tenant_id`，无上下文默认拒绝），llx_app 授权
收窄为 SELECT/INSERT/UPDATE（无 DELETE），已登记
`scripts/check-rls-access.mjs` 的 MERCHANT_MODELS 与 `scripts/db-init.sql`
例外清单；全部访问经租户事务，禁止裸 `prisma.merchant*` 访问。

| 表 | 分类 | 授权（llx_app） | 说明 |
|---|---|---|---|
| Merchant | A | SELECT/INSERT/UPDATE | 商家实体；同店同账号唯一，冻结不删除 |
| MerchantSettlement | A | SELECT/INSERT/UPDATE | 结算佣金流水；一单一商家唯一，审核后不可改 |
| MerchantWithdrawal | A | SELECT/INSERT/UPDATE | 提现申请；收款账号加密存储、只回显末四位 |
| MerchantOrderNote | A | SELECT/INSERT/UPDATE | 商家发货备注；一商家一订单一条 |

租户内商家间隔离靠应用层 merchantId 收窄（工作台全部查询同时带
tenantId + merchantId，他人商家数据返回 404），RLS 只负责租户边界。
Product.merchantId / OrderItem.merchantId 为归属列（复合外键指向
Merchant(tenantId,id)），两表原有 RLS 策略不变。
