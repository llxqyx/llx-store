# db-init 最小权限修复报告

日期：2026-12-26
范围：仅独立副本 `~/workspace/llx-store-next` 的 `scripts/db-init.sql`
与 `scripts/README.md`。未连接、未修改任何生产数据库、生产服务或
生产配置；实测使用本机 `/tmp` 下一次性隔离 PostgreSQL，测后已清理。

## 1. 结论

`docs/PostgreSQL真实数据库验证报告.md`「发现 2」属实且已修复：
迁移对 `MfaTotpUse` / `AuthAuditArchive` 的限权，此前会被
`db-init.sql` 的全表统一授权放大为四权。修复后 `db-init.sql` 成为
授权收敛的统一口径：普通业务表四权，迁移中明确限权的 10 张特殊表
按例外清单收敛，重跑可撤销多余的表级、列级、视图与默认权限。
隔离实测 34 项全部通过（见第 5 节）。

## 2. 问题根源（三条放大路径）

1. **db-init 全表统一四权**：旧脚本先 `REVOKE ALL ... ON ALL TABLES`
   再对 `public` 下每张业务表统一
   `GRANT SELECT, INSERT, UPDATE, DELETE`，特殊表无例外。重跑即把
   `MfaTotpUse` 的 `UPDATE`、`AuthAuditArchive` 的 `DELETE` 补回去，
   与 `20261226030000_auth_hardening` 的限权意图相悖：运行时账号
   可改写 TOTP 核销记录的 `counter`（削弱防重放）、可删除审计归档。
2. **默认权限先给四权**：`ALTER DEFAULT PRIVILEGES` 无法排除单表。
   全新安装先跑 db-init 预建角色并设置默认权限，迁移随后新建特殊表
   时默认权限已给四权；迁移内的子集 `GRANT`（如只授
   `SELECT/INSERT/DELETE`）不会撤销多余权限。因此即使不重跑
   db-init，特殊表在迁移后、收敛前也带有多余权限——旧文档把迁移后
   重跑写成「建议」，不足以保证最小权限。
3. **前向迁移全表四权**：`20261226010000_conditional_role_grants`
   对全部业务表授四权，放大了此前
   `20261225018000_domain_center`、`20261225019000_commercial_center`
   已限权的域名/商业表（该迁移执行时认证两表尚不存在，故未直接
   放大认证表，但同类问题在域名/商业表上已发生）。

附带发现两个收敛缺口，一并修复：

- **列级授权绕过**：表级 `REVOKE ALL ON ALL TABLES` 不撤销列级
  授权（如 `GRANT UPDATE (counter) ON "MfaTotpUse"`），旧脚本
  「收敛到定义集合」的说法在此情形下不成立。
- **默认权限多授不收敛**：旧脚本只追加默认授权，此前人工多授的
  默认权限（如默认 `TRUNCATE`）重跑不会被清除。

## 3. 权限对照表（llx_app，public 模式）

| 对象 | 迁移限权意图（来源） | 修复前（db-init 重跑后） | 修复后（db-init 重跑后） |
|---|---|---|---|
| `MfaTotpUse` | SELECT/INSERT/DELETE（`20261226030000`） | 四权（含 UPDATE） | **SELECT/INSERT/DELETE** |
| `AuthAuditArchive` | SELECT/INSERT/UPDATE（`20261226030000`） | 四权（含 DELETE） | **SELECT/INSERT/UPDATE** |
| `DomainEvent` | SELECT/INSERT（`20261225018000`） | 四权 | **SELECT/INSERT** |
| `TenantDomain` | SELECT/INSERT/UPDATE（`20261225018000`） | 四权 | **SELECT/INSERT/UPDATE** |
| `DomainPolicy` | SELECT/INSERT/UPDATE（`20261225018000`） | 四权 | **SELECT/INSERT/UPDATE** |
| `StorePlan` | SELECT/INSERT/UPDATE（`20261225019000`） | 四权 | **SELECT/INSERT/UPDATE** |
| `StoreApplication` | SELECT/INSERT/UPDATE（`20261225019000`） | 四权 | **SELECT/INSERT/UPDATE** |
| `StoreSubscription` | SELECT/INSERT/UPDATE（`20261225019000`） | 四权 | **SELECT/INSERT/UPDATE** |
| `PlatformSubscriptionOrder` | SELECT/INSERT/UPDATE（`20261225019000`） | 四权 | **SELECT/INSERT/UPDATE** |
| `SubscriptionReminder` | SELECT/INSERT/UPDATE（`20261225019000`） | 四权 | **SELECT/INSERT/UPDATE** |
| 其余普通业务表 | 四权（各迁移/`20261226010000`） | 四权 | 四权（不变） |
| `_prisma_migrations` 及其序列 | 无授权 | 无授权 | 无授权（不变，含列级清除） |
| 业务序列 | USAGE/SELECT | USAGE/SELECT | USAGE/SELECT（不变） |
| 视图/物化视图等非表对象 | 无授权 | 重跑撤销 | 重跑撤销（不变） |
| 列级直接授权 | 无 | **不撤销（缺口）** | **逐列撤销** |
| 默认权限（迁移角色新建表/序列） | 表四权、序列 USAGE/SELECT | 只追加，多授残留 | **先撤销 llx_app 既有默认授权再重授** |
| 角色属性 | LOGIN、NOSUPERUSER、NOCREATEDB、NOCREATEROLE、NOREPLICATION、NOBYPASSRLS | 同左 | 同左（不变） |
| 数据库/模式 | 仅 CONNECT、public 仅 USAGE | 同左 | 同左（不变） |

不授予 `TRUNCATE`/`REFERENCES`/`TRIGGER`、建表/建模式等权限，
修复前后一致。

### 代码用法核对（收紧不误伤运行时）

- `MfaTotpUse`：`apps/api/src/routes/auth.ts` 的 `claimTotpCode`
  只 `create` 核销行（唯一约束裁决防重放）；`auth-audit-retention.ts`
  只 `deleteMany` 清理 7 天前核销行。无任何 `update`，撤销
  `UPDATE` 不影响功能，且堵住改 `counter` 重放。
- `AuthAuditArchive`：`auth-audit-retention.ts` 以 `upsert` 累加
  `count`（需 INSERT+UPDATE），无删除路径。撤销 `DELETE` 不影响功能。
- `DomainEvent`：代码仅 `create` 与 `findMany`（追加式审计）。
- `TenantDomain`/`DomainPolicy`/商业五表：全仓无
  `delete`/`deleteMany` 调用；`DomainPolicy`、`StoreSubscription`
  的 `upsert` 需要 UPDATE，已保留。

### Tenant 未收紧（有意保留，待决策）

`infrastructure/postgres/roles.sql` 曾把 `Tenant` 限为
SELECT/INSERT/UPDATE，但该文件已被 `scripts/README.md` 标注为
落后于当前迁移的早期示例、不得叠加执行；且当前代码
`apps/api/src/routes/admin.ts` 分店申请失败回滚时调用
`prisma.tenant.delete`。本次不收紧 `Tenant`（保持四权），避免
回滚清理静默失败留下占用 slug 的孤儿租户。若要落实「租户不可删」，
应先把该回滚改为单事务创建，再把 `Tenant` 加入例外清单。

## 4. 修复内容

`scripts/db-init.sql`：

1. 业务表授权循环改为硬编码 `CASE` 例外清单（上表 10 张特殊表），
   其余表仍四权；权限字符串只来自脚本内常量，无外部输入拼接。
2. 新增列级授权收敛：遍历 `public` 下确有 `llx_app` 列级授权的列
   （`aclexplode(attacl)` 过滤），逐列 `REVOKE ALL PRIVILEGES (列)`。
3. 默认权限先 `REVOKE ALL PRIVILEGES ON TABLES/SEQUENCES FROM
   llx_app` 再按最小集合重授，清除既有默认多授。
4. 文件头口径更新：迁移后重跑由「建议」改为**必须**，并写明
   默认权限窗口（迁移后、重跑前特殊表与 `_prisma_migrations`
   可能带多余权限，此间不得以 `llx_app` 对外提供服务）；
   今后迁移新增限权表时必须同步更新例外清单，且迁移自身应
   `REVOKE` 多余权限（子集 `GRANT` 无法撤销默认四权）。

`scripts/README.md`：同步最小权限清单、特殊表例外、迁移后必须
重跑的要求，并新增特殊表验证查询（`MfaTotpUse` 的 UPDATE 应为 f、
`AuthAuditArchive` 的 DELETE 应为 f、`DomainEvent` 仅
SELECT/INSERT 为 t）。

未修改任何已应用迁移文件（避免校验和不一致）；未修改
`infrastructure/postgres/roles.sql`（非权威示例，其认证两表限权
与本修复一致，但表清单仍落后，继续按 README 口径不要叠加执行）。

## 5. 隔离实测

环境：本机嵌入式 PostgreSQL 19.0（一次性数据目录 `/tmp`，测后
删除），以迁移角色 `llx` 执行；因本机无 `psql` 客户端，脚本的
psql 元命令层（变量定义分支）由测试脚手架等价展开后执行，
DO 块本体为脚本原文。未改动的元命令层不在本次实测覆盖内。

流程与结果（34/34 通过）：

1. 空库先跑 db-init 预建 `llx_app`：角色属性为
   login=true、super/createdb/createrole/replication/bypassrls
   均为 false。
2. 模拟迁移建表（普通表、10 张特殊表、`_prisma_migrations`、
   序列、视图），并按迁移方式做子集 GRANT：重跑前实测
   `MfaTotpUse` 带 UPDATE、`AuthAuditArchive` 带 DELETE，
   复现默认权限放大。
3. 注入多余权限：`Product` 的 TRUNCATE、`MfaTotpUse.counter`
   列级 UPDATE、`_prisma_migrations` 全部权限、视图 SELECT、
   默认 TRUNCATE。
4. 连续重跑 db-init 两次（收敛 + 幂等）：13 个对象权限矩阵与
   第 3 节对照表逐项一致；视图授权、列级授权清零；序列仅
   USAGE/SELECT；默认权限集合仅表四权 + 序列 USAGE/SELECT，
   无 TRUNCATE 残留。
5. 以 `llx_app` 实际登录操作：核销行 INSERT/DELETE 成功、
   UPDATE 被拒（42501）；归档 INSERT/UPDATE 成功、DELETE 被拒；
   `DomainEvent` INSERT 成功、UPDATE/DELETE 被拒；
   `TenantDomain` DELETE 被拒；普通表 INSERT（含序列）成功、
   TRUNCATE 与建表被拒；读 `_prisma_migrations` 被拒。

局限：实测表集为覆盖全部特殊表与代表性普通表的子集，未重跑
全量 122 表 Prisma 迁移（全量迁移与角色最小权限的基线见
`docs/PostgreSQL真实数据库验证报告.md`）；PostgreSQL 版本为
嵌入式 19.0，与生产版本可能不同，正式采用前应在与生产同版本的
隔离库按 README 验证查询复核一次。

## 6. 残留与边界

- **默认权限窗口仍存在**：PostgreSQL 无法从默认权限排除单表，
  每次迁移后、重跑 db-init 前，特殊表与 `_prisma_migrations`
  可能暂时带四权。靠流程保证：迁移后必须重跑 db-init 并核对，
  重跑前不以 `llx_app` 对外服务。已写入脚本头与 README。
- **存量数据库**：本次只改独立副本脚本。已部署库要收敛，须在
  备份与批准后由管理员重跑新版 db-init（幂等、不改密码）；
  本次未对任何存量/生产库执行。若希望升级时自动收敛而非人工
  重跑，可另加前向迁移（角色与表存在时条件执行
  `REVOKE UPDATE ON "MfaTotpUse"`、
  `REVOKE DELETE ON "AuthAuditArchive"` 等例外清单对应撤销），
  本次未新增迁移，以免与并行迁移编号冲突，需统一排期。
- **脚本不处理项（与修复前一致，已在脚本/README 声明）**：
  `PUBLIC` 的授权（如数据库 TEMPORARY、函数 EXECUTE 的默认
  公开授权）、`llx_app` 的角色成员关系（仅警告，成员权限可能
  经 INHERIT 放大，须人工核对）、`public` 以外模式、函数/类型
  等其他对象类别的直接授权。执行后应按 README 查询人工核对。
- **未来限权表**：新增时同步更新 db-init 例外清单与本报告对照表，
  并在该迁移内显式 `REVOKE` 多余权限；只写子集 `GRANT` 会重蹈
  本次问题。

## 7. 变更文件

- `scripts/db-init.sql`：特殊表例外清单、列级收敛、默认权限收敛、
  文件头口径。
- `scripts/README.md`：最小权限清单与验证查询同步。
- `docs/db-init权限修复报告.md`：本报告。
