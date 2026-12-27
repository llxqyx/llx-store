# LLX Store PostgreSQL 真实数据库验证报告

日期：2026-12-26（Asia/Shanghai）
范围：独立副本 `~/workspace/llx-store-next`；未连接、未修改任何生产环境（未访问生产服务器、生产数据库与生产域名，生产主机名仅用于验证备份脚本的拒绝逻辑，不发起连接）。

## 验证环境

| 项目 | 实际值 |
|---|---|
| 数据库 | 真实 PostgreSQL 17.12（官方二进制，`postgres (PostgreSQL) 17.12`），非 pg-mem / WASM 模拟 |
| 部署方式 | 本机隔离集群：`initdb` 独立数据目录，仅监听 `127.0.0.1:55433`，以非 root 系统用户运行（PostgreSQL 拒绝以 root 运行），`max_connections=40`、`shared_buffers=64MB`、`fsync=off`（仅测试集群加速，生产不得关闭 fsync） |
| 迁移工具 | 仓库内 Prisma（`prisma migrate deploy`，schema 为 `apps/api/prisma/schema.prisma`） |
| 客户端 | `pg` 驱动多连接并发 + `psql`/`pg_dump`/`pg_restore` 17.12 |
| 迁移总数 | 40 个迁移目录（验证时点），迁移完成后 public 表 123 张 |
| 结论 | 37 项检查 35 项通过；2 项未通过为同一根源：跳过 `scripts/db-init.sql` 直接迁移时全新库失败（见「发现 1」） |

## 1. 空库全部迁移与重复迁移

| 场景 | 结果 | 实际数据 |
|---|---|---|
| 空库、预建 `llx_app`（文档流程：先 `db-init.sql` 再迁移） | 通过 | `migrate deploy` exit=0，耗时约 5.4s，已完成迁移 40/40，public 表 123 张 |
| 空库、无 `llx_app` 角色直接迁移 | **失败** | 在 `20261225011000_next_stage` 处报 `role "llx_app" does not exist`（SQLSTATE 42704），此前完成 28 个迁移、87 张表后中断 |
| 主库重复 `migrate deploy` | 通过 | exit=0，`No pending migrations`，耗时约 4.0s，不重跑已应用迁移 |
| 失败库重复 `migrate deploy` | 被阻断（预期行为） | Prisma 报告存在 failed migration 并拒绝继续，须人工 `migrate resolve` 处理后才能再迁移 |
| `db-init.sql` 重跑 | 通过 | exit=0，权限收敛且不修改既有 `llx_app` 密码 |

### 发现 1：无角色全新安装仍会失败，与既有迁移报告不一致

`20261225011000_next_stage`、`20261225012000_next_stage_more`、`20261225013000_operations_center` 三个迁移末尾仍是无条件 `GRANT ... TO llx_app`，角色不存在即报错。这与 `docs/迁移验证报告.md` 中「四个迁移已改为条件授权、无角色全新库成功」的结论不一致——当前副本文件并非该状态（本次实测为准）。

当前可行的全新安装顺序只有 `scripts/db-init.sql` 文件头写明的流程：先预建 `llx_app`，再跑迁移；跳过第一步会在第 29 个迁移处失败并留下 failed migration 记录，后续迁移被 Prisma 阻断。修复方向二选一：把三个迁移改为条件授权（但已在生产应用的迁移改文件会产生校验和不一致风险，须按迁移报告的流程处理），或在安装文档与自动化脚本中强制 db-init 前置并在迁移前做角色存在性检查、提前报错。

## 2. 认证迁移升级

方法：隔离库先逐个应用认证相关迁移之前的 37 个迁移，写入存量 `User` 与 `AuthToken`（`PASSWORD_RESET`），再应用 `20261226010000_conditional_role_grants`、`20261226020000_login_risk_step_up`、`20261226030000_auth_hardening`。

| 检查 | 结果 |
|---|---|
| 前置迁移 | 37/37 应用成功 |
| 存量数据 | User 1 条、AuthToken 1 条均保留 |
| 枚举 | `AuthTokenPurpose` 由 `EMAIL_VERIFICATION,PASSWORD_RESET` 扩展为含 `LOGIN_CHALLENGE`，新值可正常写入 |
| 新索引 | `Session_userId_createdAt_idx`、`PlatformAuditLog_action_targetId_createdAt_idx` 均存在（2/2） |

## 3. 角色最小权限（llx_app）

角色属性：`super=false createdb=false createrole=false replication=false bypassrls=false login=true`。
表授权集合：public 下 122 张业务表各有且仅有 `SELECT/INSERT/UPDATE/DELETE`（各 122 条），`_prisma_migrations` 无授权。

以下越权尝试全部被拒绝（SQLSTATE 42501）：

| 尝试 | 结果 |
|---|---|
| `CREATE TABLE` | permission denied for schema public |
| `DROP TABLE "Tenant"` | must be owner of table |
| `TRUNCATE "Tenant"` | permission denied for table |
| `ALTER TABLE` 加列 | must be owner of table |
| 读 `_prisma_migrations` | permission denied |
| `CREATE DATABASE` / `CREATE ROLE` | permission denied |
| `GRANT SELECT ON "Tenant" TO PUBLIC` 转授 | PostgreSQL 返回 WARNING `no privileges were granted`，ACL 未发生变化（无 grant option，等效拒绝） |
| 正常读业务表 | 通过（Tenant 2 行） |

### 发现 2：db-init 全表统一授权放大了认证表的最小权限

`20261226030000_auth_hardening` 只给 `MfaTotpUse` 授 `SELECT/INSERT/DELETE`、给 `AuthAuditArchive` 授 `SELECT/INSERT/UPDATE`；但 `db-init.sql` 对全部业务表统一授四项权限并在重跑时收敛到该集合，实测两表最终均为 `DELETE,INSERT,SELECT,UPDATE`。即 TOTP 核销记录可被运行时账号 UPDATE，弱于迁移意图。建议 db-init 对这两表做例外收敛，或明确接受该放宽并记录。

## 4. 事务回滚

| 场景 | 结果 |
|---|---|
| 事务内建租户+绑域名后触发唯一冲突并整体回滚 | 残留 Tenant=0、Domain=0 |
| Savepoint 部分回滚 | Tenant 保留 1、Domain 撤销（0） |

## 5. 并发开店域名唯一

| 场景 | 结果 |
|---|---|
| 20 并发同域名 `race.llxqy.icu` 开店（各建不同 slug 租户+同域名，单事务） | 成功 1，唯一冲突 23505 共 19，域名行=1，残留租户=1（失败事务整体回滚，无孤儿租户） |
| 20 并发同 slug 开店 | 成功 1，冲突 19 |

结论：域名与 slug 的全局唯一由数据库唯一约束裁决，并发下不重不漏。

## 6. 并发下单库存

库存语义经核对：`stock` 为总量（含预留），可用 = `stock - reservedStock`，约束 `reservedStock <= stock`；应用代码 `cart.ts` 的扣减 SQL 与此一致，本次按应用同款 SQL 验证：

```sql
UPDATE "Product" SET "reservedStock" = "reservedStock" + 1
WHERE id = ? AND "tenantId" = ? AND stock - "reservedStock" >= 1
```

| 场景 | 结果 |
|---|---|
| 30 并发下单、库存 10（扣预留+建订单+库存流水同事务） | 成功 10，售罄拒绝 20，最终 stock=10、reserved=10、可用=0，订单 10 条，库存流水 10 条，耗时约 490ms，不超卖 |
| 10 并发同 `idempotencyKey` 下单 | 成功 1，冲突 9，只成一单 |

注：首轮误用「stock-1 且 reserved+1」的双扣写法时，5 单后被 `Product_reserved_stock_range` 检查约束以 23514 拒绝——约束本身有效拦截了错误库存模型，未出现负库存。

## 7. 支付回调幂等

20 次并发重复回调（同 `tenantId+provider+eventId`，`INSERT ... ON CONFLICT DO NOTHING` 后才建 Payment 并置订单 PAID）：实际处理 1 次，重复忽略 19 次，`WebhookEvent` 1 行，`Payment` 1 行，订单状态 `PAID`。回调幂等由唯一约束裁决，并发重复通知不会重复入账。

## 8. 账本与退款

| 场景 | 结果 |
|---|---|
| 重复入账（同 `FinanceLedgerEntry.businessKey`） | 23505 拒绝 |
| 10 并发部分退款（各 1000 分，支付 5000 分，守卫 `refundedMinor + 1000 <= amountMinor`，退款+账本冲正同事务） | 成功 5，超额拒绝 5，`refundedMinor=5000`，Refund 5 行，账本 6 行（入账 5000 − 5×1000），账本合计=0 |
| 同退款 `idempotencyKey` 重复提交 | 23505 拒绝 |

## 9. RLS 跨租户隔离（llx_app 非超级用户）

| 场景 | 结果 |
|---|---|
| 无租户上下文查 Product | 可见 0 行 |
| 上下文=租户 A 查 Product / 租户 B 订单 | 只见 A 的 `p_a`，B 订单可见 0 |
| 跨租户 UPDATE / DELETE 租户 B 商品 | 影响 0 行，B 库存未变（仍 5） |
| 跨租户 INSERT（A 上下文写 B 的 tenantId） | 42501，违反 RLS WITH CHECK |
| 覆盖统计 | public 表 123 张，启用 RLS 65 张且全部 FORCE |

### 发现 3：40 张含 tenantId 的表未启用 RLS，隔离依赖应用层过滤

未启用 RLS 的含 `tenantId` 表共 40 张，包括 `FinanceLedgerEntry`、`TenantDomain`、`ApiKey`、`Warehouse`、`WarehouseStock`、`PurchaseOrder`、`MerchantApplication`、`WebhookEndpoint`、`WebhookDelivery`、`FundAccount`、`FundSplit` 等（完整名单见验证输出）。实测以 `llx_app` 且不设租户上下文可直接读到全部租户的 `FinanceLedgerEntry`（6 行）与 `TenantDomain`（1 行）。其中 `TenantDomain` 需按 Host 解析租户、无 RLS 有其理由；但账本、API Key、仓库库存、资金账户等表的跨租户隔离目前完全依赖应用层每条查询都带 tenantId 过滤，漏一处即串户。建议：对账本/资金/API Key 类表补 RLS，或至少在代码评审清单中把这 40 张表列为「必须显式 tenantId 过滤」并加自动化检查。

## 10. 连接池与限流

| 场景 | 结果 |
|---|---|
| 角色连接上限 `ALTER ROLE llx_app CONNECTION LIMIT 5` 后开 8 连接 | 前 5 成功，第 6 个被拒：`too many connections for role "llx_app"` |
| `pg` Pool `max=3` 跑 6×`pg_sleep(0.3)` | 总耗时约 621ms（两批排队），池上限生效 |
| Prisma `connection_limit=2&pool_timeout=10` 跑 4×`pg_sleep(0.3)` | 总耗时约 1018ms（含引擎启动），排队生效 |
| `statement_timeout=200ms` 跑 `pg_sleep(2)` | 57014 熔断 |

注：生产若要启用角色连接上限，须评估 API+Worker 多实例总连接数，避免误杀正常实例；本次仅验证机制可用，未改任何生产配置。

## 结论与待办

1. 按文档流程（db-init 预建角色 → 迁移）全新安装、重复迁移、认证迁移升级均通过；跳过 db-init 直接迁移会失败并留下 failed migration，须修复迁移条件授权或强制前置检查（发现 1），且与既有迁移报告的结论对齐。
2. 并发开店域名/slug 唯一、并发下单不超卖、回调幂等、账本防重复入账、并发退款不超额、事务回滚、RLS（已启用表）跨租户隔离、角色最小权限、连接池限流均由真实 PostgreSQL 约束与机制裁决并通过。
3. 待办：db-init 对 `MfaTotpUse`/`AuthAuditArchive` 的授权放大（发现 2）；40 张无 RLS 租户表的隔离策略（发现 3）。
4. 本次验证数据均为隔离集群内的合成数据，验证后集群与全部测试产物已清理（见备份报告末尾的清理记录）。
