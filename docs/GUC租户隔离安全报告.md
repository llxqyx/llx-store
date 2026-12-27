# GUC 租户隔离安全评估报告

日期：2026-12-26（Asia/Shanghai）
范围：独立副本 `~/workspace/llx-store-next`。**未连接、未修改生产**；
实测在本机一次性隔离 PostgreSQL 集群完成（见 §5），测后已停止并
删除数据目录。本报告不掩盖局限：GUC 隔离的真实边界在 §2 明示，
不得引用本报告宣称「数据库级租户隔离已防住应用层攻陷」。

## 1. 机制现状（代码证据）

- 租户/用户上下文由事务级 GUC 注入：`apps/api/src/db.ts` 的
  `withTenantTransaction` / `withUserTransaction` 在事务内
  `set_config('app.current_tenant_id' | 'app.current_user_id', …, true)`
  （is_local=true），另有 commercial-center 三处同形态设置与 seed；
  应用代码共 10 处设置点，全部事务级，无会话级设置，
  无 `app.is_platform` 类平台开关 GUC。
- 策略形态：含 tenantId 的 105 张表（Prisma model 122 个）中
  104 张启用并强制 RLS（FORCE），策略以
  `"tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')`
  为 USING 与 WITH CHECK；无上下文/空上下文时 SELECT 0 行、
  INSERT 被 WITH CHECK 拒绝（失败关闭）。唯一无 RLS 的 tenantId 表
  为 C 类 `TenantDomain`（Host 解析在租户上下文之前，见 §4）。
- B 类 5 表（JobDeadLetter / JobAlert / StoreSubscription /
  PlatformSubscriptionOrder / SubscriptionReminder）与
  StoreApplication（B-U）按数据库角色拆分策略：
  `TO llx_platform` 的平台策略靠独立角色区分，不靠可自设 GUC。
- 静态守卫：`node scripts/check-rls-access.mjs` 本轮复跑通过
  （A 类 34 + B 类 5 + B-U 1 无裸访问，105 个 tenantId 模型全分类，
  平台 client 使用点均登记）。平台 client 仅出现在
  server.ts / db.ts / routes/jobs.ts / routes/commercial-center.ts /
  outbox-service.ts / app.ts。
- 运行时角色收敛：llx_app / llx_platform 均 NOSUPERUSER /
  NOBYPASSRLS / NOCREATEDB / NOCREATEROLE / NOREPLICATION，
  启动门禁与运行时周期监控复查（见 Worker 凭据与权限监控报告）。

## 2. 核心局限：GUC 不是权限边界（不掩盖）

**`app.current_tenant_id` 由与业务查询相同的运行时角色 llx_app
自行设置。** 任何能以 llx_app 执行任意 SQL 的主体——应用层被攻陷、
SQL 注入、连接串泄露、内部人员拿到运行时凭据——都可自行
`set_config('app.current_tenant_id', '<任意租户>', false)` 后
读写该租户在 llx_app 授权范围内的全部数据。本轮隔离实测复现
（§5）：无上下文 0 行，自设 tenant-b 后读到 B 行。

因此 GUC+RLS 在本系统中的准确定位是：

| 防什么 | 不防什么 |
|---|---|
| 漏写 tenantId 过滤的查询（默认 0 行而非全表） | 应用层被攻陷 / RCE 后以 llx_app 直连 |
| 误操作跨租户 UPDATE/DELETE（0 行或 42501） | SQL 注入点（注入者可先设 GUC 再查） |
| 连接池串户（事务级 GUC 提交/回滚后不残留，实测） | llx_app / llx_platform 连接串泄露 |
| 租户路径误用平台数据（平台行对 llx_app 不可见） | 能执行 GRANT/ALTER ROLE 的 DBA 账号被攻陷 |
| 新表漏加过滤时的默认拒绝（RLS 已启用前提下） | TenantDomain 的 SQL 级改归属（§4） |

租户隔离的**真实边界**是三层叠加，缺一不可：
1. 应用层上下文注入正确性（Host 解析 → 租户判定 → 事务注入），
   靠代码评审 + API 级跨租户回归（历史 88/88）守住；
2. 静态扫描守卫（裸访问清零、平台 client 白名单）防回退；
3. 数据库角色与授权收窄（llx_app 无 TRUNCATE/属主/成员等，
   llx_platform 无 DELETE、User 仅列级 SELECT），
   把「被攻陷后能做什么」压到最小集合。

若威胁模型要求「应用层被攻陷也不能跨租户」，当前架构不满足，
需要的是每租户独立数据库角色/独立库或中间层代理（如按租户
签发短期凭据的连接代理），这不在本轮范围，须单独立项评估
成本（连接数、迁移、连接池）后再决策。**在完成前，对外口径
不得把 RLS 描述为防攻陷的隔离墙。**

## 3. 其他已确认边界与残余风险

- **会话级 GUC 残留**：若代码误用 `set_config(…, false)`，
  同一池连接会残留租户上下文（实测）。现代码全部事务级，
  但无自动守卫禁止新增会话级设置——建议把
  `set_config('app.` 的新增点纳入静态扫描白名单（只允许
  db.ts 助手与已登记三处），列为 P2 改进。
- **引用完整性**：A 类表多为裸字符串引用（无复合外键），
  RLS 只保证行归属，不保证 warehouseId/orderId 等指向本租户
  对象；现靠手写 `where: { id, tenantId }`，漏写即可能引用
  他店对象（读不到他店行，但可造成悬空/错挂引用）。复合外键
  改造为 P2。
- **策略 permissive OR**：同一表多条 permissive 策略取并集，
  新增策略时若误写 `USING (true)` 将静默放宽。运行时监控
  查 RLS 启用/强制状态，但**不查策略表达式本身**；策略漂移
  靠迁移清单 SHA-256 与代码评审。建议监控扩展策略清单哈希
  比对（P2）。
- **current_user_id 同理**：用户所有权策略（PlatformSubscriptionOrder、
  StoreApplication、TenantMember 本人读）同样可被 llx_app 自设，
  定位与 tenant GUC 一致。
- **时序/存在性侧信道**：唯一键冲突（如 idempotencyKey 全局唯一）
  可能泄露「键已被他人占用」；现代码映射为通用冲突文案，
  保持即可，新增全局唯一键时须复核。
- **连接池与 prepared statement**：Prisma 事务内 GUC 与查询同
  连接，实测单连接池 A/B/A 不串户（历史报告）。若将来引入
  PgBouncer transaction 模式，须复验 GUC 事务级语义与
  prepared statement 兼容性，不得直接切换。

## 4. TenantDomain（C 类）专项

无 RLS 是有意设计（Host 解析、全局唯一占用扫描、平台跨店管理、
转移改写 tenantId 本身），替代控制为应用层归属判定 +
DELETE 已收回 + 令牌哈希不回显。残余：llx_app 在 SQL 级可直接
UPDATE TenantDomain.tenantId（数据库不拦），与 §2 同属
「防误操作不防攻陷」口径。升级路径：拆只读解析角色
llx_resolver（列级 SELECT）后重分类为 B 类，列为 P2。

## 5. 本轮隔离实测（GUC 探针部分）

一次性集群（embedded PostgreSQL 19.0 二进制、127.0.0.1:55499、
独立数据目录、非 root 运行、fsync=off 仅测试加速），
合成双租户 Order 表（RLS+FORCE+标准策略）：

| 场景 | 结果 |
|---|---|
| 无上下文 SELECT | 0 行 |
| 事务内 GUC=tenant-a | 仅 A 行 |
| 提交后下一查询 | 0 行（事务级不残留） |
| **llx_app 自设 GUC=tenant-b（会话级）** | **读到 B 行（局限复现）** |
| 会话级 GUC 残留 | 同连接后续查询仍带上下文（误用形态演示） |

注：19.0 为本机可得的隔离二进制，与生产/CI 的 PostgreSQL 16
存在版本差；GUC/RLS 语义在两版本一致，但正式采用前应在与
生产同版本的隔离库复演（与历史报告口径一致）。完整监控矩阵
见 Worker 凭据与权限监控报告 §4。

## 6. 结论

GUC+RLS 作为「防漏写、防误操作、防串户」的纵深一层是有效且
已实测的；作为「防应用层攻陷」的隔离墙则不成立，且本报告
已明示。当前可接受的前提是：应用层上下文注入与静态守卫持续
有效、运行时凭据按密钥管理、权限漂移有周期监控告警。
P0/P1 级 GUC 相关新问题未发现；P2 改进三项（GUC 设置点
白名单扫描、策略表达式漂移监控、llx_resolver 拆分）见
完整安全审计报告。
