# LLX Store PostgreSQL 版本一致性报告

日期：2026-12-26
范围：独立副本 `~/workspace/llx-store-next` 的代码、配置、文档与既往
隔离验证记录。**未连接生产环境，生产 PostgreSQL 版本未知，标记待确认**；
本报告不声称生产版本与任何隔离验证版本一致。

## 1. 结论先行

- 仓库声明的最低版本为 **PostgreSQL 16**，本地与 CI 固定 **16**
  （`postgres:16-alpine`）；本次 db-init 原始脚本与启动门禁在本地可用
  版本 **16.16** 上真实执行通过（见 `docs/db-init原始脚本执行报告.md`）。
- 历史隔离验证用过 16.16、17.12、19.0 三个版本，结论分散在多份报告，
  **不存在单一「已验证版本」口径**；19.0 为未来大版本，其通过不能替代
  16/17 的验证，反之亦然。
- 生产版本未知是当前最大缺口：上线/升级决策前必须由运维在生产主机
  只读确认 `SELECT version();` 与 `SHOW server_version;`，再与本报告
  对照；在确认前，任何「生产已按某版本验证」的说法都不成立。

## 2. 仓库内版本口径盘点

| 来源 | 声明 | 性质 |
|---|---|---|
| `docs/INSTALLATION.md` 环境要求 | PostgreSQL 16 或更高版本 | 对外安装口径（最低版本） |
| `docs/开发部署说明.md` | 自备 PostgreSQL 16+、Redis 7 | 开发口径 |
| `docker-compose.yml` | `postgres:16-alpine`（浮动小版本标签） | 本地开发固定大版本 16 |
| `.github/workflows/ci.yml` migrate 任务 | `postgres:16-alpine` 服务容器 | CI 全新库迁移固定大版本 16 |
| `apps/api/prisma/schema.prisma` | `provider = "postgresql"`，无版本钉住 | Prisma 6.19.3（lock 锁定） |
| `scripts/db-init.sql` | 无版本声明；使用 `aclexplode`、默认权限、RLS 策略等 16 可用特性 | 本次 16.16 实测通过 |
| `scripts/README.md` | psql `\getenv` 需 psql 15 及以上 | 客户端最低版本提示 |
| API 启动门禁 `db-role-gate.ts` | 刻意不使用 MAINTAIN 权限类型（PostgreSQL 17 才引入），兼容 16 | 本次实现约束 |

浮动标签风险：`postgres:16-alpine` 会随上游更新漂移小版本，CI 与本地
实际小版本不可复现到补丁级；如需可复现，应钉住如 `postgres:16.16-alpine`
（是否钉住属维护决策，本报告只提示）。

## 3. 历史隔离验证版本（既往报告记载）

| 版本 | 用途 | 出处 |
|---|---|---|
| 16.16 | 备份/恢复隔离演练、真实服务集成准备、CI 等价迁移 | `docs/真实服务集成准备报告.md`、`docs/备份恢复演练报告.md` 等 |
| 17.12 | 真实数据库验证（并发/RLS/最小权限）、备份恢复演练、安全修复验证 | `docs/PostgreSQL真实数据库验证报告.md`、`docs/安全修复总报告.md` |
| 19.0（embedded） | 迁移验证、历史迁移恢复、RLS 隔离回归、db-init 权限修复、最终验收 | `docs/迁移验证报告.md`、`docs/RLS隔离回归报告.md`、`docs/db-init权限修复报告.md` |
| 16.16（本次） | db-init 原始脚本全场景 + API 启动门禁 | `docs/db-init原始脚本执行报告.md` |

注意：上表为各报告自述的隔离环境版本，本次未复核其原始证据；
19.0 在报告日期时为未正式发布大版本（embedded 预览二进制），
其行为差异（如默认权限、目录视图）不能代表 16/17。

## 4. 版本敏感点（与本项目相关）

1. **public 模式默认权限**：PostgreSQL 15 起 public 模式不再默认授
   CREATE 给 PUBLIC；16.16 实测 PUBLIC 仅 USAGE。若生产为 14 及以下，
   `llx_app` 将经 PUBLIC 获得建表能力，db-init 的直接 REVOKE 无法
   消除，启动门禁会因「public 模式有 CREATE」拒绝启动——这是正确的
   失败关闭，但意味着 14 及以下不可直接套用现口径上线。
2. **MAINTAIN 权限类型**：17 引入。门禁与验证查询均避开该类型，
   16 上不会因未知权限类型报错；17+ 上 `_prisma_migrations` 的
   MAINTAIN 不在门禁检查集合内，如生产升至 17+ 建议补查。
3. **psql `\getenv`**：15+ 客户端可用；更旧 psql 须用 `-v` 传变量
   （本次两种形式均实测）。服务端与 psql 客户端大版本不一致时，
   元命令行为以客户端为准，目录查询以服务端为准，混搭需单独验证。
4. **默认权限与 RLS 策略**：`ALTER DEFAULT PRIVILEGES`、FORCE RLS、
   `TO role` 策略在 16–19 语义一致，本次与既往报告结论可互为旁证，
   但补丁级行为（如安全修复）仍以目标版本实测为准。
5. **Prisma 6.19.3** 对 PostgreSQL 的支持范围以 Prisma 官方为准；
   升级数据库大版本前须核对 Prisma 与驱动兼容矩阵，本报告不代为
   断言 19 的受支持性。

## 5. 待确认与建议

待确认（需生产运维只读提供，不得由本报告推测）：

- [ ] 生产 PostgreSQL `server_version` 全文与部署方式（包管理/Docker/
      云托管）、小版本升级策略。
- [ ] 生产 psql 客户端版本（执行 db-init 的机器）。
- [ ] 生产是否已执行过 db-init、双运行时角色属性与成员关系现状
      （可用启动门禁同口径只读查询核对，查询见
      `apps/api/src/db-role-gate.ts`）。

建议：

1. 以 **16 为当前支持基线**对外口径不变；生产若为 17，在隔离环境
   按 17 小版本复跑 db-init 全场景与门禁后再变更口径；19 在正式
   发布且 Prisma 明确支持前不作为支持版本。
2. CI 与 compose 考虑钉住小版本标签，减少浮动漂移。
3. 后续每份数据库验证报告在首部固定记录服务端与 psql 版本
   （本次报告已按此执行），避免再次出现多版本结论混杂。
4. 生产版本确认后，把结论回填本报告第 1 节并注明确认日期与方式；
   在此之前保持「待确认」标记。
