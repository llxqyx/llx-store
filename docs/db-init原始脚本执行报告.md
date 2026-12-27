# LLX Store db-init 原始脚本执行报告

日期：2026-12-26
范围：独立副本 `~/workspace/llx-store-next`，一次性隔离 PostgreSQL 集群。
未连接、未修改生产环境（生产数据库版本未知，标记待确认，见
`docs/PostgreSQL版本一致性报告.md`）；未改动 `scripts/db-init.sql` 本身，
全程以真实 `psql` 执行仓库原始脚本。

## 1. 环境与方法

| 项 | 值 |
|---|---|
| PostgreSQL 服务端 | 16.16（Ubuntu 16.16-0ubuntu0.24.04.1，`postgres --version` 实测） |
| psql 客户端 | 16.16（同上，真实 psql，支持脚本内 `\set` / `\if` / `\gset` 元命令） |
| 选择理由 | 本地可用版本；与 `docker-compose.yml`、CI 的 `postgres:16-alpine` 大版本一致，且为安装文档声明的最低大版本（16+） |
| 隔离方式 | `initdb` 独立数据目录（`/var/tmp` 下一次性目录），仅监听 `127.0.0.1:55441`，以非 root 系统用户 `postgres` 运行，`scram-sha-256` 密码认证，`max_connections=40`、`shared_buffers=64MB`、`fsync=off`（仅测试集群加速，生产不得关闭 fsync） |
| 迁移角色 | `llx`（超级用户，模拟管理员/迁移账号）；目标库 `llx_store` |
| 脚本指纹 | `scripts/db-init.sql` SHA-256 `ce4324f3930bcda1f0843de2cf811b334ee7efae0a01ce0419705ec4f46c15d1` |
| 密码 | 随机合成密码，经 psql `\getenv` 从环境变量读入（推荐形式）；重复执行场景另覆盖 `-v` 直接传变量的文档备用形式。未打印、未写入仓库，清理时随集群一并删除 |
| 迁移 | Prisma 6.19.3（`package-lock.json` 锁定版）`prisma migrate deploy`，41 个迁移，迁移后 public 共 123 张表 |

判定方法：每项断言用 `has_table_privilege` / `has_column_privilege` /
`has_sequence_privilege` / `has_schema_privilege` /
`has_database_privilege` 查**有效权限**（含经 PUBLIC 与成员继承获得的），
并辅以 `pg_roles`、`pg_auth_members`、`pg_default_acl`、`aclexplode`
查直接授权与默认权限；越权场景另以 `llx_app` / `llx_platform` 真实登录
执行语句，确认返回 `permission denied`。

结果汇总：脚本执行与权限断言 **78 项通过、0 失败**；API 启动门禁集成
**8 项通过、0 失败**（第 4 节）；门禁单元测试 9 项、配置测试 4 项通过，
API 源码与测试 typecheck 通过。

## 2. 场景与结果

### S0 负向输入（空库）

- 缺 `llx_app_password` 变量：失败退出，未建任何角色。
- 密码过短（<16 位）、占位值（含「请替换」）：均失败退出，未建角色。
- 旧命令兼容（不传 `llx_platform_password`）：退出码 0，输出 WARNING
  「跳过平台角色创建」，`llx_platform` 不存在，平台路径失败关闭；
  之后补传密码重跑即补齐（S1 实测）。

### S1 空库执行（全新安装第一步）

退出码 0。双角色创建且属性均为
`LOGIN=true, SUPERUSER=false, CREATEDB=false, CREATEROLE=false,
REPLICATION=false, BYPASSRLS=false`；无任何角色成员关系；
`public` 模式 USAGE 有、CREATE 无；数据库 CREATE 无。
默认权限（迁移角色 `llx` 在 public）：表 `SELECT/INSERT/UPDATE/DELETE`、
序列 `USAGE/SELECT` 授给 `llx_app`；`llx_platform` 无任何默认权限条目。

TEMPORARY 说明：`llx_app` 对数据库的 TEMPORARY **直接授权已被撤销**，
但有效权限仍为真，来源是 PostgreSQL 默认授给 PUBLIC 的 TEMPORARY，
`db-init.sql` 明确不处理 PUBLIC 授权。临时表不触及业务数据；如需彻底
关闭，须由管理员另行 `REVOKE TEMPORARY ON DATABASE ... FROM PUBLIC`
（会影响库内所有角色，属生产变更决策，本次未做、启动门禁亦不检查此项，
理由见 `apps/api/src/db-role-gate.ts` 文件头）。

### S2 重复执行（幂等与密码不轮换）

以不同密码变量重复执行（`-v` 形式）：退出码 0，NOTICE 明确「保留现有
密码」；原 `llx_app` / `llx_platform` 密码仍可真实登录，重复执行时传入
的新密码被拒。重复执行不会使运行中的 API 因密码变化断开，符合脚本头
幂等语义。

### S3 默认权限探针

迁移角色新建探针表后：`llx_app` 自动获得表四权（无 TRUNCATE 等）、
序列 `USAGE/SELECT`；`llx_platform` 对新表零权限（无默认权限，
新表不会自动暴露给平台角色）。探针表随后删除。

### S4 迁移后、重跑 db-init 前的权限窗口（实测多授）

41 个迁移全部成功（已完成记录 41 条，public 123 表）。重跑收敛前实测：

- `DomainEvent`：`llx_app` 有 `SELECT/INSERT/UPDATE/DELETE`——默认权限
  先授四权，迁移内子集 GRANT 不撤销多余的 UPDATE/DELETE，
  与脚本头警告一致。此窗口内**不得以 `llx_app` 对外提供服务**。
- `_prisma_migrations`：`llx_app` 已零权限（前向迁移
  `20261226010000_conditional_role_grants` 已撤销），但这不能替代
  db-init 对特殊表的收敛。
- `StoreSubscription` 表级仅 SELECT（迁移自身已收窄）。
- 全表 TRUNCATE 有效权限表数 0（默认权限本就不含 TRUNCATE）。

### S5 迁移后重跑 db-init（收敛终态）

退出码 0，终态矩阵逐项断言通过：

- **特殊表 46 张**（脚本 CASE 例外清单全量）：`llx_app` 有效权限与期望
  集合逐表相等，含 `MfaTotpUse`（SELECT/INSERT/DELETE）、`DomainEvent`
  （SELECT/INSERT）、`StorePlan`（SELECT/INSERT）、`SubscriptionReminder`
  （SELECT）、`StoreSubscription`（表级 SELECT）及 A 类收窄表等；
  不一致数 0。
- **普通表 76 张**：恰为 `SELECT/INSERT/UPDATE/DELETE`，不一致数 0。
- **TRUNCATE / REFERENCES / TRIGGER**：`llx_app` 与 `llx_platform`
  在全部 123 张表上有效权限对数均为 0。
- **`_prisma_migrations` 零授权**：双角色表级权限 0、列级直接授权 0；
  该表无关联序列。public 下当前无任何序列（主键为 cuid），序列口径由
  S3 探针覆盖；`llx_platform` 序列权限为 0。
- **列级授权全景**：`llx_app` 列级直接授权恰为 `StoreSubscription` 的
  `pendingPlanCode/pendingCycle/effectiveAt/autoRenew/updatedAt` 五列
  UPDATE，无其他列级授权；生命周期列（planCode/status/
  currentPeriodEnd 等）不可改。`llx_platform` 列级直接授权恰为
  `User.id`、`User.email` 两列 SELECT；对 `User` 无表级 SELECT，
  `passwordHash` 列不可读。
- **平台矩阵 13 表**：`llx_platform` 有效权限与脚本平台清单逐表相等；
  矩阵外全部表零权限；全表 DELETE 表数 0。
- **PUBLIC 面**：public 表级直接授权 0；`public` 模式 PUBLIC 仅 USAGE
  （PostgreSQL 15+ 默认），无 CREATE 暴露。
- **平台策略**：`TO llx_platform` 的 RLS 策略 8 条存在（迁移后重跑补齐
  路径生效）。

### S6 人为放大后重跑收敛

先人为篡改：授 `llx_app` 对 `Order` 的 TRUNCATE、`DomainEvent` 的
UPDATE/DELETE、`_prisma_migrations` 的 SELECT/UPDATE、
`StoreSubscription.status` 列级 UPDATE；授 `llx_platform` 对
`StoreSubscription` 的 DELETE、`User` 表级 SELECT 与 `passwordHash`
列 SELECT；`ALTER ROLE llx_app BYPASSRLS CREATEDB`；默认权限加授
TRUNCATE。重跑 db-init 后**全部收敛回 S5 终态**（逐项断言通过），
含角色属性与默认权限。

已知边界（与脚本头一致，本次实测确认）：给 `llx_app` 增加角色成员
关系后重跑，脚本输出 WARNING「仍是其他角色的成员」但**不撤销成员
关系**，继承权限不在收敛范围内。此缺口由 API 启动门禁兜底拒绝
（第 4 节实测），生产上仍须人工核对成员关系。

### S7 真实登录越权尝试

以运行时角色真实登录执行，全部被 `permission denied` 拒绝：
`llx_app` TRUNCATE `Order`、DELETE/UPDATE `DomainEvent`、
SELECT `_prisma_migrations`、INSERT `SubscriptionReminder`、
CREATE TABLE；`llx_platform` DELETE `StoreSubscription`、
SELECT `passwordHash`、SELECT * FROM `User`。
正向对照：`llx_platform` SELECT id/email FROM `User` 成功，
`llx_app` SELECT `Tenant` 成功。

## 3. 结论（db-init）

原始脚本在 PostgreSQL 16.16 上按「空库预建 → 迁移 → 重跑收敛」顺序
真实执行通过：空库、重复、迁移后、特殊表、列级、默认权限、迁移表
零授权、TRUNCATE、角色属性均符合脚本头声明的收敛口径；人为放大可
经重跑完全收敛。两个必须遵守的操作约束：

1. 每次迁移后必须重跑 db-init 且重跑前不得以 `llx_app` 对外服务
   （S4 窗口实测存在特殊表多授）。
2. 角色成员关系不在收敛范围内，须人工核对；启动门禁会拒绝带成员
   关系的运行时角色（下节）。

## 4. API 启动门禁（实现与验证）

此前状态：`loadConfig` 只校验生产环境 `APP_DATABASE_URL` /
`PLATFORM_DATABASE_URL` 变量存在，不实查连接的真实角色——连接串误配
迁移/属主账号、迁移后未重跑 db-init、角色被人为放大时 API 仍会启动。

本次实现：

- 新增 `apps/api/src/db-role-gate.ts`：启动时以两个运行时 client 各做
  一次只读目录查询，判定实际 `current_user` 必须分别为 `llx_app` /
  `llx_platform` 且与 `session_user` 一致（防 SET ROLE）；角色须
  LOGIN 且 NOSUPERUSER / NOBYPASSRLS / NOCREATEDB / NOCREATEROLE /
  NOREPLICATION、无任何成员关系；public 模式与数据库无 CREATE；
  全部表无 TRUNCATE/REFERENCES/TRIGGER 有效权限；
  `_prisma_migrations` 零权限（不存在亦拒绝）；`llx_app` 关键限权表
  （DomainEvent / MfaTotpUse / SubscriptionReminder /
  StoreSubscription 含生命周期列 / StorePlan）不得被放大；
  `llx_platform` 无任何 DELETE 且对 `User` 无表级 SELECT。
  判定为纯函数 `evaluateDatabaseRoleGate`，可单测。
- `apps/api/src/server.ts`：生产环境在 `buildApp` 与监听端口**之前**
  执行双角色门禁，违规打印全部违规项并以退出码 1 结束（失败关闭），
  通过则记录角色/库/PostgreSQL 版本。无关闭开关。非生产跳过（本地
  开发常用属主账号连接）。
- 新增 `apps/api/test/db-role-gate.test.ts`：9 项判定单测
  （合规通过、误用账号、超级用户/BYPASSRLS/CREATEROLE、成员继承与
  SET ROLE、TRUNCATE、迁移表权限/缺失、限权表放大、平台 DELETE 与
  User 表级 SELECT）。

隔离集群集成验证 8/8 通过：

1. `llx_app` 带成员关系时门禁拒绝（指出成员角色名）；撤销后合规
   双角色通过。
2. 人为授 TRUNCATE 后门禁拒绝（指出 `Order:TRUNCATE`）；重跑
   db-init 收敛后恢复通过。
3. APP 连接误用迁移账号 `llx` 时门禁拒绝，并列出超级用户、
   BYPASSRLS、CREATE、危险权限、迁移表权限、限权表放大等全部违规。
4. 生产模式真实启动（合规）：日志「数据库角色启动门禁通过：
   llx_app / llx_platform，库 llx_store，PostgreSQL 16.16」并进入
   监听。注：隔离环境无 Redis，`/health` 因全局 Redis 依赖返回
   500，与门禁无关；门禁与监听证据以启动日志为准。
5. 生产模式篡改启动（`llx_platform` 被设 BYPASSRLS）：退出码 1、
   日志「启动门禁未通过……BYPASSRLS」、端口未监听；db-init 收敛后
   门禁恢复通过。

门禁只做安全判定，不代替功能可用性检查（缺授权会在业务路径报错）；
不检查 TEMPORARY 的理由见 S1 说明。门禁查询兼容 PostgreSQL 16
（不使用 17 才引入的 MAINTAIN 权限类型）。

## 5. 局限

- 仅在 PostgreSQL 16.16 实测；生产版本未知（待确认），其他大版本
  结论见版本一致性报告，不得直接外推为生产已验证。
- 测试集群 `fsync=off`、空业务数据；权限结论与数据量无关，但不构成
  性能/耐久证据。
- public 下无序列，序列授权仅由探针表覆盖；未来若引入 serial/identity
  列，默认权限与收敛口径已在脚本中定义，仍建议在引入时复验。
- worker 进程未接入同一门禁（本次任务范围为 API）；如 worker 以
  运行时角色连接生产库，建议后续复用 `db-role-gate.ts` 同步接入。

## 6. 清理记录

验证后已停止隔离集群并删除全部产物：数据目录、socket、合成密码文件、
验证脚本与日志、临时门禁检查文件均已删除；复查确认端口 55441/55442
无监听、无隔离集群/API 进程残留。本机 apt 安装的 PostgreSQL 16.16
软件包保留（系统级工具，非集群产物；如需移除另行决定）。仓库内仅
保留门禁代码、单测与本报告、版本一致性报告。
