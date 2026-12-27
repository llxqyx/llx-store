# RLS 修复实施报告（40 张含 tenantId 表）

日期：2026-12-26（Asia/Shanghai）
范围：仅独立副本 `~/workspace/llx-store-next`。未连接、未修改任何生产
环境（生产服务器/数据库/DNS/Nginx/证书/支付/服务均未触碰）；实测使用
本机一次性隔离 PostgreSQL，测后清理。依据：
`docs/租户表RLS审计清单.md` 与 `docs/db-init权限修复报告.md`，
实施顺序严格按审计第 7 节：静态守卫 → 代码改造 → 角色/client →
前向迁移 → 隔离验证（见 `docs/RLS隔离回归报告.md`）。

## 1. 结论

40 张表已全部处置：A 类 34 表启用标准租户 RLS（ENABLE + FORCE +
USING/WITH CHECK），B 类 5 表按 `llx_app`/`llx_platform` 数据库角色
拆分策略，C 类 `TenantDomain` 维持无 RLS 并收回 DELETE。含 tenantId
模型共 105 个，其中 104 张启用并强制 RLS（既有 65 + 新增 39），
仅 TenantDomain 为有记录的豁免。代码侧裸 `prisma.<A/B类模型>` 访问
清零，平台 client 使用点全部登记并有静态扫描守卫。真实隔离
PostgreSQL 回归 84/84 通过；API 全量测试 35 文件/204 用例通过。

## 2. 代码改造（先于迁移）

事务助手（`apps/api/src/db.ts`）：

- `withTenantTransaction`：事务级 `app.current_tenant_id`（可附带
  `app.current_user_id`），GUC 为事务级，连接归还连接池不残留；
- `withUserTransaction`：事务级 `app.current_user_id`，供用户所有权
  策略（PlatformSubscriptionOrder、TenantMember 本人读、成员订阅视图）；
- `withPlatformTransaction`：必须传入 llx_platform 独立 client。

A 类访问改入租户事务（保留手写 tenantId 过滤，双保险）：

| 文件 | 改造 |
|---|---|
| `routes/business-center.ts` | 公开内容/商家申请/站内信/总览/create 工厂（handler 接收 tx）/审核/启停全部入租户事务；总览由 Promise.all 并行裸查改为单租户事务顺序查 |
| `routes/next-center.ts` | 总览/create 工厂/库存调整/开发者应用/财务审批/插件启停/浏览历史/店铺收藏入租户事务；Webhook 重投改为事务内读、事务外投递、事务内回写（不占用事务做外部请求）；openApi 查键+lastUsedAt+使用日志同一租户事务，他店密钥不可见同为 401；开放库存入租户事务 |
| `routes/operations-center.ts` | 总览/create 工厂（采购/供应商付款/分账重算等）/对账/售后处理入租户事务；分账过账、退款冲正、采购入库退货原已在租户事务内，未改语义 |
| `routes/enterprise-center.ts` | 总览（含 ApiKey/Webhook 计数）/create 工厂/批次锁定/自动化运行/调拨审批/到期运行/财务月报/补货/盘点（读+应用合并单事务）/供应商洞察/BI/自动化扫描入租户事务；裸 `$transaction` 全部消除 |

顺带修复两个既有缺陷（隔离回归发现）：

- 调拨审批出入库流水同 `reference` 撞 `@@unique([tenantId, reference])`
  必然冲突，改为 `<id>:out` / `<id>:in`；
- 调拨审批在事务内调用 `writeTenantAudit(tx)`（会对 TransactionClient
  再开事务），改为事务内直接写 AuditLog。

B 类与 jobs：

- `routes/jobs.ts` 删除三处 `OR: [{tenantId}, {tenantId: null}]`，
  租户管理员只见本店死信/告警，平台 NULL 行不可见、不可重试/确认
  （关闭审计发现 4 的越权面）；列表/重试/确认入租户事务且原子化。
- `outbox-service.ts` 死信/告警写入统一改走平台 client（内部任务
  可能产生 NULL 平台行）；调用点均已通过内部密钥校验。
- `routes/commercial-center.ts`：
  - 用户路径：申请开店（含 orders 关系回放）、取消申请、我的申请、
    我的订阅订单、订阅订单创建/幂等回放改入用户事务；他人幂等键在
    用户策略下不可见，创建撞全局唯一键统一映射为通用冲突文案，
    不泄露订单存在性；
  - 我的店铺：成员关系与多店订阅在同一用户事务内读（成员视图策略）；
  - 降级排期/取消排期/autoRenew：租户事务 + 列级授权双重约束；
  - 跨租户窄读（邀请时上级 planCode、下级统计 planCode）改走平台
    client 窄 select，下级统计保留审计写入；
  - 总部路径（确认付款、退款登记、到期扫描、总览、订阅/申请/订单
    列表、收入、关系树、冻结/恢复、提醒列表、套餐更新）改走平台
    client，平台审计随之改走平台 client；
  - 确认付款保持单事务原子性：平台事务内先设当前租户 GUC，
    TenantMember/TenantBrand/AuditLog 以带 tenantId 等值条件的
    平台窄策略放行（见第 4 节事务边界解法），NEW 建店/RENEW/UPGRADE
    与幂等回放语义不变。

## 3. llx_platform 角色设计（可行，已实施）

- 独立登录角色：LOGIN、NOSUPERUSER、NOCREATEDB、NOCREATEROLE、
  NOREPLICATION、NOBYPASSRLS，密码经部署配置注入，不入仓；
- API 新增独立 Prisma client（`PLATFORM_DATABASE_URL`），生产环境
  `loadConfig` 强制要求 `APP_DATABASE_URL` 与
  `PLATFORM_DATABASE_URL` 同时设置，缺失即启动失败，不回退到
  迁移账号；开发/测试未注入时回退租户 client（假客户端场景）；
- 平台权限由数据库角色区分，不使用可自设的 GUC 开关
  （`app.is_platform` 类方案明确不用）；
- 平台 client 使用点登记在 `scripts/check-rls-access.mjs` 白名单
  （commercial-center / jobs / outbox-service 及允许模型清单），
  未登记文件或模型使用即静态扫描失败；
- 平台角色最小授权：B 类 5 表、Tenant/TenantDomain/
  StoreApplication/StorePlan/PlatformAuditLog、
  TenantMember/TenantBrand/AuditLog 窄授权、User 仅 id/email 两列；
  不设默认权限、不授予 DELETE、无 A 类业务表授权
  （实测平台角色读 Warehouse 被拒）。

## 4. 前向迁移 `20261226040000_tenant_rls_completion`

未修改任何历史迁移。迁移幂等（DROP POLICY IF EXISTS 后建），
角色缺失时授权/平台段条件跳过并 NOTICE，之后重跑 db-init 补齐。

- A 类 34 表：`ENABLE` + `FORCE ROW LEVEL SECURITY`，策略
  `<Table>_tenant_isolation`，USING 与 WITH CHECK 均为
  `"tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')`；
  授权按代码路径逐表收窄（先 REVOKE 再 GRANT）：追加式表
  （FinanceLedgerEntry/ApiUsageLog/SupplierPayment/AutomationLog/
  SecurityEvent）与无更新路径表（OrganizationUnit/SupplierReview/
  CustomerFollowUp/SupplierQuote）只授 SELECT/INSERT；
  StoreFavorite 授 SELECT/INSERT/DELETE（唯一需 DELETE 者）；
  其余授 SELECT/INSERT/UPDATE；同时撤销 PUBLIC 权限。
- B 类 5 表：ENABLE + FORCE，租户/用户侧策略与平台侧
  `TO llx_platform` 策略拆分：
  - JobDeadLetter/JobAlert：租户仅本店行，平台全部行（含 NULL）；
    两角色均无 DELETE；
  - StoreSubscription：SELECT 本租户行或本人 ACTIVE 成员店铺行
    （EXISTS 子查询与 TenantMember 自身 RLS 的交互已实测成立）；
    UPDATE 仅本租户行且 llx_app 只有
    pendingPlanCode/pendingCycle/effectiveAt/autoRenew/updatedAt
    列级 UPDATE（updatedAt 为 Prisma 自动写入列），
    planCode/status/currentPeriodEnd 等生命周期列租户侧不可改；
    平台 SELECT/INSERT/UPDATE；
  - PlatformSubscriptionOrder：`userId = app.current_user_id`
    所有权策略；平台 SELECT/UPDATE（不授 INSERT，订单均由用户创建）；
  - SubscriptionReminder：租户仅 SELECT 本店行，平台
    SELECT/INSERT/UPDATE。
- 确认付款事务边界（审计 5.4 头号评审点）：给 TenantMember/
  TenantBrand/AuditLog 加 `TO llx_platform` 且带 tenantId 等值条件
  的窄策略，事务内先设当前租户 GUC；无条件 `true` 策略不扩散到
  租户业务表。跨 client 拆事务方案未采用，原子性不回退。
- C 类 TenantDomain：维持无 RLS（Host 解析在上下文之前、全局唯一
  扫描、平台跨店管理、转移改写 tenantId），迁移仅
  `REVOKE DELETE ... FROM llx_app, llx_platform`；替代控制为
  应用层 tenantId 过滤/归属判定、序列化不回显验证令牌、域名事件
  与审计。复审条件不变：拆分 llx_resolver 只读解析角色后可重分类为 B。
- StorePlan：套餐更新已改走平台 client，llx_app 收窄为
  SELECT/INSERT（读与 seed 建档）。
- 回滚脚本 `scripts/db-rls-rollback.sql`：DROP POLICY +
  NO FORCE/DISABLE RLS + 恢复 llx_app 授权；隔离演练
  104 → 65 → 104 表通过（见回归报告）。回滚后隔离回到应用层
  过滤，仅作故障处置，须经批准。

## 5. db-init 与全新安装一键脚本

- `scripts/db-init.sql` 升级为双角色收敛口径：预建/收紧 llx_app 与
  llx_platform；llx_app 例外清单扩至 A/B 全部限权表（含
  StoreSubscription 表级 SELECT + 列级 UPDATE 重授，列级收敛后
  按最小集合恢复）；llx_platform 撤销全部直接授权后按平台最小
  清单重授，并在 B 类表已存在时补齐平台策略（迁移时角色缺失的
  恢复路径）；不给平台角色设默认权限。
  - 兼容旧命令：未传 `llx_platform_password` 且角色不存在时警告
    跳过（平台路径失败关闭），补传重跑即补齐；已存在则照常收敛。
  - 修复密码打印：`set_config` 返回值原会被 psql 打印到终端/日志，
    改用 `\gset` 吞掉返回值，实测输出不再含密码。
- `scripts/db-fresh-install.sh`（`npm run db:fresh-install`）：
  前置检查（必填变量、密码强度/占位值、双密码不得相同、连接串
  可解析、目标库一致、运行时用户名必须为 llx_app/llx_platform、
  生产主机拒绝名单无覆盖开关、管理员可连接、迁移角色存在）→
  db-init 预建双角色 → 角色存在性复检（缺失禁止迁移，避免历史
  迁移无条件 GRANT 留下 failed migration）→ Prisma 迁移 →
  重跑 db-init 收敛 → 角色属性/RLS 覆盖/列授权验证输出。
  密码只经环境变量与 psql `\getenv` 注入，不进进程参数与日志。

## 6. 静态扫描守卫

`scripts/check-rls-access.mjs`（`npm run check:rls`，并有
`apps/api/test/rls-static.test.ts` 纳入测试集）：

1. A/B 类模型禁止裸 `prisma.<model>`；
2. platformPrisma 只允许登记文件与登记模型；
3. jobs 租户路径禁止 `tenantId: null` 平台行暴露；
4. center 类路由禁止裸 `prisma.$transaction`；
5. schema 每个含 tenantId 模型必须已分类（A/B/C/历史已启用），
   新增未分类模型即失败；
6. 前向迁移必须含 A 类逐表、B 类策略、C 类 REVOKE DELETE 与 FORCE。

当前结果：通过（A 34 + B 5 无裸访问，105 个 tenantId 模型全分类）。

## 7. 残余风险与边界

- GUC 不是权限边界：防漏写过滤与误操作，不防应用层被攻陷；
  平台路径已用独立角色区分，但平台 client 若被租户路径借用仍可
  跨租户，靠白名单静态扫描 + 代码评审守住。
- RLS 不解决裸字符串引用的跨租户指向（A 类表无 Tenant 外键），
  现有手写 `where: { id, tenantId }` 校验保留；复合外键另行设计。
- 全局唯一键存在性：ApiKey.keyHash、幂等键等在策略下不可见，
  冲突文案已收敛为通用冲突，不回显他租户行内容。
- A15 WebhookDelivery/A31 AutomationRule 将来若加全局调度扫描、
  A33 SecurityEvent 若加上下文前自动采集、A6 ApiKey 若加无 Host
  入口，须先重新分类为 B 再开发，禁止放宽策略或借用平台 client。
- StoreApplication 仍无 RLS（用户所有权 + 全局 hostname 预留，
  本轮不在 40 表范围内）：释放过期预留会改写他人申请的 hostname/
  状态，靠应用层逻辑；建议后续按 B 类用户策略评估。
- 本轮未部署生产：正式上线仍须 staging 复演、备份/回滚方案与
  明确批准，并配置生产 `PLATFORM_DATABASE_URL` 与 llx_platform
  密码注入；未完成事项清单第 3 项不因此关闭。
