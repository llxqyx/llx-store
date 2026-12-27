# StoreApplication 隔离整改报告（B-U）

日期：2026-12-26（Asia/Shanghai）
范围：仅独立副本 `~/workspace/llx-store-next`。**未连接、未修改任何
生产环境**（生产服务器/数据库/DNS/Nginx/证书/支付/服务均未触碰）；
真实验证在本机一次性隔离 PostgreSQL 16.16 集群完成
（127.0.0.1:55481、独立数据目录、postgres 用户运行、fsync=off 仅
测试加速），测后停止集群并删除数据目录与全部测试产物。
依据：`docs/StoreApplication专项审计报告.md` 第 6 节 B-U 落地方案。
基线：独立副本已校验基线 2d90739c（父任务给定）。

## 1. 结论

审计三项 P1/P2 已全部落地：

1. **B-U RLS 前向迁移** `20261226050000_store_application_rls`：
   StoreApplication 启用 RLS + FORCE，`llx_app` 本人策略
   （`app.current_user_id`，状态收窄），`llx_platform` 平台策略 +
   列级 UPDATE 收窄，REVOKE PUBLIC，无 DELETE 策略/授权。
2. **hostname 竞态条件更新**：全局判定/释放改走 `llx_platform`
   窄 select + 条件 `updateMany`（固定原 hostname + 可释放状态枚举，
   APPROVED 永不释放），释放与平台审计同事务；创建撞唯一键
   （并发抢前缀/同幂等键双提交）映射为回放或 409，不再 500；
   取消与到期扫描同样条件更新。
3. **邀请码明文整改**：创建申请只存 `parentTenantId`，不再写
   邀请码；迁移直接删除 `StoreApplication.inviteCode` 列，存量
   明文随列销毁（升级库实测，见第 5 节）；schema 同步删列。

静态守卫 `scripts/check-rls-access.mjs` 新增 B-U 类登记：裸
`prisma.storeApplication` 即失败，并守迁移四策略、inviteCode 列
删除与代码不写邀请码明文。隔离 PG 矩阵 55/55 通过（第 5 节）。

## 2. 代码改造（commercial-center.ts 逐调用点）

| 调用点 | 改造 |
|---|---|
| SA-02 hostname 占用判定 | 裸 `prisma.storeApplication.findUnique`（整行）→ `platformPrisma` 窄 select（仅 id/status/expiresAt），行内容不回显、只回冲突文案。普通用户触发的平台窄读，文件与模型已在守卫白名单登记 |
| SA-03 释放失效预留 | 裸无条件 `update` → 平台事务内条件 `updateMany`：`where {id, hostname: 原值, OR: [status ∈ EXPIRED/CANCELLED/REJECTED, PENDING_PAYMENT 且 expiresAt ≤ now]}`；可释放判定显式枚举（原 `status !== PENDING_PAYMENT` 会误放 APPROVED，现永不释放）；count≠1 按 409 冲突拒绝；非待付行只改 hostname 不回写 status（防状态回退）；同事务写 `PlatformAuditLog`（`commercial.application_hostname_released`，actor=申请人、target=被释放申请、detail 含 hostname/prefix/previousStatus） |
| SA-04 创建申请 | 删除 `inviteCode: body.inviteCode?.toUpperCase()`，只存 `parentTenantId`；创建事务捕获 P2002：本人幂等行已落库则回放 200，否则统一 409「已被占用或预留」，不泄露占用者、不暴露 500 |
| SA-06 取消申请 | 预读+更新同入 `withUserTransaction`（原预读为裸查询）；更新改条件 `updateMany {id, userId, status: PENDING_PAYMENT, hostname: 原值}`，count≠1 拒绝；非本人 id 在 RLS 下不可见返回 404 |
| SA-07 NEW 订单前置校验 | 裸 `findFirst` → 入用户事务，保留 `where {id, userId}` 双保险 |
| SA-09 到期扫描 | 逐条无条件 `update` → 条件 `updateMany {id, PENDING_PAYMENT, expiresAt ≤ now, hostname: 原值}`，count=1 才过期其订单并计数；重复扫描不重复改写 hostname |
| SA-01/05/08/10/11 | 已在用户/平台事务或平台 client，无需改；确认付款建店的申请更新（status/createdTenantId/reviewedByUserId）在平台列级授权内，隔离库实测通过 |

改后全仓裸 `prisma.storeApplication` 为 0 处（守卫强制）。

## 3. 前向迁移与授权口径

迁移 `apps/api/prisma/migrations/20261226050000_store_application_rls/migration.sql`
（唯一新增，历史迁移未改）：

```sql
ALTER TABLE "StoreApplication" DROP COLUMN IF EXISTS "inviteCode";
ALTER TABLE "StoreApplication" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "StoreApplication" FORCE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE "StoreApplication" FROM PUBLIC;

CREATE POLICY "StoreApplication_owner_select" ... FOR SELECT
  USING ("userId" = NULLIF(current_setting('app.current_user_id', true), ''));
CREATE POLICY "StoreApplication_owner_insert" ... FOR INSERT
  WITH CHECK (本人 AND status='PENDING_PAYMENT'
              AND createdTenantId/reviewedByUserId/reviewNote 均 IS NULL);
CREATE POLICY "StoreApplication_owner_update" ... FOR UPDATE
  USING (本人 AND status='PENDING_PAYMENT')
  WITH CHECK (本人 AND status IN ('PENDING_PAYMENT','CANCELLED')
              AND createdTenantId/reviewedByUserId 均 IS NULL);
CREATE POLICY "StoreApplication_platform" ... TO llx_platform
  USING (true) WITH CHECK (true);  -- 角色缺失时跳过+NOTICE，db-init 补齐
```

授权（迁移与 `scripts/db-init.sql` 收敛口径一致）：

| 角色 | 权限 |
|---|---|
| `llx_app` | 表级 SELECT/INSERT/UPDATE（行与状态由本人策略收窄），无 DELETE |
| `llx_platform` | 表级 SELECT + 列级 UPDATE（status/hostname/createdTenantId/reviewedByUserId/updatedAt 五列，平台实际改写范围），无 INSERT/DELETE——平台不能伪造或删除申请、不能改 storeName/prefix/userId 等列 |
| PUBLIC | REVOKE ALL |

db-init 同步：平台清单移除 StoreApplication 表级 UPDATE，改为
独立列级授权块 + 平台策略补齐（迁移时 `llx_platform` 缺失的恢复
路径，与 B 类 5 表同纪律）；文件头口径注释更新。schema 过期注释
（原称 StoreApplication 等无 RLS）已按现分类重写。

部署顺序纪律不变：代码先行 → 迁移 → 重跑 db-init 收敛；生产部署
仍须负责人评审与明确批准，本报告不构成上线批准。回滚：DROP 四
策略 + NO FORCE/DISABLE RLS 可恢复无 RLS，但 inviteCode 列删除
不可逆（明文凭据不应恢复）；回滚须批准+备份+隔离演练。

## 4. hostname 竞态审计（逐场景）

| 场景 | 机制 | 结果 |
|---|---|---|
| 双用户并发抢同一新前缀 | 双方判定均未占用 → 创建撞 hostname 唯一键 → P2002 映射 409 | 仅一 201、一 409，仅一行（API 实测） |
| 双用户并发抢同一过期预留 | 条件 updateMany 固定原 hostname+可释放状态，行锁串行化 | 仅一方 count=1 并写审计，另一方 409；仅一条审计（SQL 双连接 + API 双请求实测） |
| 释放读后状态变 APPROVED（确认建店） | 可释放枚举不含 APPROVED，条件更新 where 不匹配 | count=0，APPROVED 行永不改写（SQL+API 实测） |
| 释放读后被取消/扫描释放 | hostname 已改写，条件更新 hostname 不匹配 | count=0 按冲突拒绝，不重复释放 |
| 释放成功后、创建前被第三方抢占 | 创建撞唯一键 P2002 | 409 统一文案，无半成品行（申请+订单同事务回滚） |
| 同用户同幂等键并发双提交 | P2002 后回读本人幂等行 | 回放 200，不重复建申请（实测回放；并发形态由唯一键+回读保证） |
| 取消 vs 确认付款并发 | 确认事务锁订单行；取消的订单 updateMany 与申请条件更新受本人策略 USING（仅 PENDING）约束 | 已建店行不可取消；先取消则确认被状态校验拒绝（机制分析，单方路径已实测） |
| 扫描 vs 释放/取消并发 | 扫描条件更新固定状态+过期+原 hostname | count=0 跳过不计数、不覆盖并发变更；重复扫描幂等（实测） |
| slug/TenantDomain 并发占用 | 判定后创建撞 hostname 唯一键或 slug 唯一键（建店时） | 申请阶段 409；域名行本身唯一键兜底 |

残余：释放与创建非同一事务（释放后创建失败时前缀短暂空闲，
他人可合法占用，属可接受语义）；前缀占用探测仍为限流
10 次/分钟的固有可用性查询（审计 5.4 结论不变）。

## 5. 真实隔离 PostgreSQL 验证（55/55）

环境：PostgreSQL 16.16 一次性集群，两个隔离库：

- **全新安装库**：db-init 预建 llx_app/llx_platform → Prisma
  `migrate deploy` 全部迁移（含 20261226050000）→ 重跑 db-init；
- **升级库**：手动应用至 20261226040000 → db-init → 种入含
  `inviteCode='SECRETINV1'`、parentTenantId 的存量申请 → 应用
  20261226050000 → 重跑 db-init。结果：inviteCode 列数 0，
  存量行 id/parentTenantId/status/hostname 完整保留。

矩阵（Prisma 双 client + Fastify inject，种子为双用户/上级店/
各状态申请；伪造类均实测 42501）：

| 类别 | 项数 | 覆盖 |
|---|---|---|
| 目录与授权 | 4 | RLS+FORCE、四策略齐全、授权口径（app S/I/U 无 D、platform SELECT+列 UPDATE 无 I/D、PUBLIC 无）、inviteCode 列不存在 |
| 本人/跨用户/伪造状态（llx_app） | 14 | 无上下文 0 行/INSERT 拒；本人仅本人行；跨用户读空、UPDATE 0 行；本人 INSERT PENDING 成功（RETURNING）；伪造他人 userId、status=APPROVED、createdTenantId INSERT 均 42501；本人 UPDATE 置 APPROVED/回填 createdTenantId 均 42501；本人取消成功、已取消不可再改；DELETE 拒 |
| 平台（llx_platform） | 5 | 全行可见；列级 UPDATE status 成功；UPDATE storeName、INSERT、DELETE 均 42501 |
| hostname 并发（SQL） | 2 | 双 platform 连接条件释放仅一成功（0,1）；APPROVED 条件更新 count=0 |
| API 本人/跨用户/平台 | 16 | 邀请码申请 201 且只存 parentTenantId、响应无 inviteCode；他人未过期预留 409；我的申请仅本人；跨用户取消/NEW 订单 404；释放他人过期预留 201+旧行 EXPIRED+审计落库；APPROVED 前缀 409 且行未改；CANCELLED 遗留释放 201 且状态不回退；平台列表 200 全量不回显 inviteCode、普通用户 403；确认付款建店 200+APPROVED 回填+回放 alreadyConfirmed；本人取消 200 |
| API hostname 并发 | 5 | 并发抢新前缀 {201,409} 仅一行；并发抢过期预留 {201,409} 仅一有效预留、审计仅一条 |
| 扫描与回放 | 4 | 到期扫描置 EXPIRED+释放 hostname+订单过期；重复扫描不重复改写；幂等回放 200 |
| 升级库存量清理 | 5 | 见上（列销毁+行保留+db-init 收敛） |

合计 55/55 通过，0 失败。

自动化回归：`node scripts/check-rls-access.mjs` 通过
（A 类 34 + B 类 5 + B-U 类 1 无裸访问，105 个含 tenantId 模型
全分类）；API typecheck 通过；API 全量测试 37 文件/220 用例
通过（其中 rls-static 新增 B-U 迁移/邀请码断言，commercial
19 用例）；Prisma schema validate 通过（1 条既有 SetNull 警告，
与本次无关）。

## 6. 变更文件清单

- `apps/api/src/routes/commercial-center.ts`（第 2 节逐项）
- `apps/api/prisma/schema.prisma`（删 inviteCode 列、分类注释）
- `apps/api/prisma/migrations/20261226050000_store_application_rls/migration.sql`（新增）
- `scripts/db-init.sql`（平台列级授权+策略补齐、口径注释）
- `scripts/check-rls-access.mjs`（B-U 登记与守卫）
- `apps/api/test/rls-static.test.ts`（B-U 断言）
- `scripts/perf-security-check.mts`（种子去 inviteCode 字段）
- 本报告

未改：历史迁移、生产任何配置、REJECTED/reviewNote 死字段
（审计 P3，商业模式自助开店无总部拒绝流程，保留待负责人决定
删除或补流程）、扫描 take 500 截断标记（P3）。

## 7. 残余风险与边界

- GUC 不是权限边界：llx_app 可自设 `app.current_user_id`，
  本人策略防漏写过滤与误操作，不防应用层被攻陷；平台区分靠
  数据库角色，平台 client 借用靠静态守卫白名单+评审（与 A/B
  类既有边界一致）。
- hostname 判定为普通用户触发的平台窄读：入参为校验后
  hostname、只取三列、只回冲突文案、释放有审计；长期可评估
  SECURITY DEFINER 函数进一步收窄（审计 6.1 备选）。
- 本次为隔离库验证（PG 16.16），不证明生产版本/数据形态；
  上线前须按既有门禁在与生产同版本隔离库复演并经负责人批准，
  生产部署不在本次授权内。
