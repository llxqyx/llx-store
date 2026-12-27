# Worker 门禁与迁移完整性报告

日期：2026-12-26（Asia/Shanghai）
范围：独立副本 `~/workspace/llx-store-next` 任务 B。**未连接、未修改生产**；
未修改 StoreApplication 相关文件（schema、commercial-center、
20261226050000 迁移、db-init 的该部分均未触碰，仅把当时已存在的
42 个迁移文件纳入 SHA-256 清单）。全部实测在本机一次性隔离
PostgreSQL 16.16 集群（127.0.0.1:55491、独立数据目录、非 root
用户、fsync=off 仅测试加速、合成密码仅经环境变量）完成，测后停止
集群并删除数据目录与测试脚本。

结论：Worker 已复用与 API 完全同口径的数据库角色启动门禁，违规角色
实测无法启动（12/12）；迁移 SHA-256 清单与校验脚本落地，篡改负测
可检出，且清单与隔离库 `_prisma_migrations.checksum` 42/42 一致。
不得据此宣称生产就绪（见 §6 残余）。

## 1. Worker 启动门禁（复用 db-role-gate）

### 1.1 唯一实现抽取

- 门禁判定原在 `apps/api/src/db-role-gate.ts`，本次整体抽取为共享包
  `packages/db-role-gate`（`@llx/db-role-gate`）：判定逻辑、快照 SQL
  （`DATABASE_ROLE_SNAPSHOT_SQL`）、`evaluateDatabaseRoleGate` 均只有
  一份实现，禁止各进程复制。包不绑定 ORM/驱动，调用方注入只读查询
  执行器（`RoleGateQuery`）。
- API 侧 `apps/api/src/db-role-gate.ts` 改为适配层：把 Prisma client
  适配为执行器并保留既有导入路径，`server.ts` 行为不变（另见 §3
  连接串静态校验）。
- Worker 侧新增 `apps/worker/src/worker-db-gate.ts`：以 `pg` 单连接
  （连接超时 5s、查询/语句超时 10s）对两个运行时连接各做一次只读
  目录查询，查完立即断开，不保留连接池、不执行任何业务 SQL；
  Worker 业务路径仍只经内部 API，不直连数据库。
- 根 `package.json` 的 build/typecheck 顺序加入 db-role-gate
  （contracts → db-role-gate → api → worker → storefront → admin）；
  单独构建 api/worker 前须先构建该包，根命令已编排。

### 1.2 触发口径与失败关闭

- 生产（`NODE_ENV=production`）：`APP_DATABASE_URL`（llx_app）与
  `PLATFORM_DATABASE_URL`（llx_platform）必填，缺任一即拒绝启动。
- 非生产：两个都未配置则跳过并打 `worker.db_role_gate_skipped`
  警告（本地开发）；只配一个视为配置错误拒绝；配置两个则同样实查
  （隔离/预发验证走此路径）。
- 门禁在创建 Redis 连接、队列、Worker 与周期调度**之前**执行
  （`main()` 先门禁、后 `startWorkers()`）：违规、连接失败、连接串
  静态校验失败一律抛错，进程以退出码 1 结束，不消费、不调度任何
  任务，无关闭开关。日志事件 `worker.db_role_gate_passed` 只记
  角色/库/服务端版本，不回显连接串与密码。
- 附带行为修正两项（隔离实测发现）：
  1. 周期调度注册失败原为 `process.exitCode=1` 但进程继续运行，
     现随 `main()` 失败一并非零退出（失败关闭）。
  2. Redis 不可达时 SIGTERM 的 `close()` 长期挂起、进程不退出，
     现关机设 10 秒强制退出上限（`worker.shutdown_timeout`）。
- 凭据暴露面说明（须知悉）：生产 Worker 环境自此持有两个运行时
  角色的连接串（与 API 同一对凭据，无新增角色）。门禁连接查完即
  断，但环境变量被攻陷时攻击者可直接以 llx_app/llx_platform 连库。
  缓解：与 API 同等密钥管理、最小环境注入、轮换时 API/Worker 同步
  更新。若要进一步收窄，可改为经 API 内部接口代查（Worker 不持
  库凭据），但会引入 Worker 对 API 的启动耦合，本次按任务口径直连
  实查，未做该改造。

## 2. 迁移 SHA-256 清单与校验脚本

- 清单：`scripts/migration-sha256-manifest.txt`，42 个
  `migration.sql` 的 SHA-256（sha256sum 兼容格式，含生成说明头）。
- 脚本：`scripts/verify-migration-checksums.mjs`（`npm run
  verify:migrations`，已加入 CI verify job）。校验口径：
  清单有文件缺失、文件有清单无（新增未登记）、哈希不一致
  （改写/篡改）、清单格式错误/重复/路径越界，任一失败 exit 1
  逐条打印。`--write` 重新生成清单，`--root/--manifest` 供隔离
  负测。
- 治理约束：`--write` 只应在新增前向迁移后经代码评审执行；历史
  迁移修正一律新增前向迁移，禁止改写历史文件后用 `--write` 掩盖。
  清单与迁移同仓保存，防误改与漂移；蓄意同时篡改两者不在其防护
  范围，须靠代码评审与发布包签名/异地副本，清单本身不是签名。
- 与数据库对照：隔离全新安装后，清单 42 条与
  `_prisma_migrations.checksum`（已完成迁移）逐条一致
  （manifest=42、db_applied=42、mismatch=0），即清单哈希与 Prisma
  记录的校验和同口径，可用于发布前与目标库只读对照。
- 篡改负测（`apps/api/test/migration-checksums.test.ts`，4 项，
  篡改只在临时副本做）：仓库现状一致；已登记迁移追加注释被检出
  （指出文件与清单/实际哈希）；删除已登记迁移、新增未登记迁移
  均被检出；命令行入口对篡改副本 exit 1。

## 3. 角色边界复核（GUC / SET ROLE）

静态复核（代码 + db-init + 前向迁移）与隔离实测结论：

| 面 | 结论 |
| --- | --- |
| GUC 设置点 | 应用代码 `set_config('app.current_tenant_id'/'app.current_user_id', …, true)` 全部为事务级（`db.ts` 三助手 + commercial-center 三处 + seed），连接归还池不残留；无会话级设置、无 `app.platform` 类平台 GUC 开关 |
| 平台策略 | B 类平台策略 `TO llx_platform`，靠数据库角色区分，不靠可自设 GUC；租户策略为 PUBLIC + GUC 等值，与平台策略 permissive OR |
| GUC 自设（实测） | 同形态探针表：llx_app 无上下文 0 行，自行 `set_config` 为 tenant-b 后读到 B 行。**GUC 不是权限边界**：防漏写过滤与误操作，不防应用层被攻陷/SQL 注入；租户隔离的真实边界是应用层上下文注入正确性 + 静态扫描 |
| SET ROLE（实测） | llx_app 仅在被授予 llx_platform 成员时才能 `SET ROLE llx_platform`（session_user=llx_app、current_user=llx_platform）；撤销成员后被拒。门禁同时查成员关系与 session/current 一致，成员形态下 Worker 拒绝启动 |
| 连接串伪装 | 新增 `validateRuntimeDatabaseUrl`（共享包）：连接前静态校验用户名逐字为期望角色、协议为 postgresql、options 启动参数禁止夹带 `role`/`session_authorization`。补上仅靠实查 current_user 的缺口：超级用户连接串可经 SET SESSION AUTHORIZATION 把 session/current 同时伪装成运行时角色。Worker 与 API（`server.ts` 生产门禁）均已接入 |
| SECURITY DEFINER / PUBLIC 授权 | 静态扫描未发现 SECURITY DEFINER 函数与 `GRANT … TO PUBLIC`（业务面）；db-init 不收敛成员关系与 PUBLIC 授权，靠门禁在启动时拒绝带成员关系的运行时角色 |
| 启动后放大 | 门禁只在启动时实查；运行期被授予成员/放大权限要到重启才被发现。残余风险，见 §6 |

## 4. 隔离实测（违规角色无法启动）

一次性集群全新安装（db-init 预建双角色 → 42 迁移 → 重跑 db-init
收敛；双角色 login=true、super=false、bypassrls=false，RLS+FORCE
105 表）后，以生产模式真实启动 Worker（`node
apps/worker/dist/index.js`，Redis 故意缺席以验证门禁先于队列）：

| # | 场景 | 结果 |
| --- | --- | --- |
| 1 | 全新安装 | 通过 |
| 2 | 合规双角色 | `worker.db_role_gate_passed`（llx_app/llx_platform、库 llx_store、PG 16.16），随后才尝试连 Redis；SIGTERM 后强制退出上限生效 |
| 3 | 生产缺 PLATFORM_DATABASE_URL | exit 1，未启动 |
| 4 | APP 连接串用户名冒充（迁移账号 llx） | 连接前静态校验 exit 1，未启动 |
| 5 | options 夹带 `role=llx_platform` | 连接前静态校验 exit 1，未启动 |
| 6 | llx_platform 被设 BYPASSRLS | exit 1（指出 BYPASSRLS），门禁未通过、未启动 |
| 7 | llx_app 为 llx_platform 成员 | SET ROLE 实测成功（证明边界）；Worker exit 1（指出成员关系），未启动；撤销后 SET ROLE 被拒 |
| 8 | llx_app 被授 Order TRUNCATE | exit 1（指出 Order:TRUNCATE），未启动 |
| 9 | GUC 自设探针 | 无上下文 0 行；自设 tenant-b 读到 B 行（§3） |
| 10 | 清单 vs `_prisma_migrations.checksum` | 42/42 一致 |

合计 12/12 通过（含 SET ROLE 撤销前后两项）。

## 5. 自动化测试与构建

- 针对性单测：`db-role-gate.test.ts` 11 项（原 9 项判定 + 新增
  用户名冒充、options 夹带 2 项）、`migration-checksums.test.ts`
  4 项，合计 15/15 通过。
- 全量：`npm test` 37 文件 / 220 用例全部通过；
  `node scripts/check-rls-access.mjs` 通过（A 34 + B 5 + B-U 1）；
  `npm run verify:migrations` 通过（42 个迁移与清单一致）。
- 构建：contracts、db-role-gate、api、worker 构建与 typecheck
  通过。storefront/admin typecheck 在当前 node_modules 下因
  `next/navigation` 类型缺失失败（并行 npm install 期间目录冲突
  所致，与本次改动文件无关），整合时须在干净 `npm ci` 后复跑
  根 typecheck/build 确认。
- 依赖：Worker 新增 `pg`（lock 8.23.1）与 `@types/pg`；
  api/worker 新增 workspace 依赖 `@llx/db-role-gate`；
  `package-lock.json` 已更新。

## 6. 残余与后续

- Worker 环境持有双运行时库凭据（§1.2），密钥管理须与 API 同级；
  如需消除，另行评估 API 代查方案。
- 门禁为启动时点检查：运行期角色放大/成员授予不实时发现，建议
  后续加周期复查或权限变更审计告警；db-init 仍不收敛成员关系，
  靠门禁拒绝启动兜底。
- GUC 非权限边界（§3）：应用层被攻陷时 llx_app 可跨租户读写其
  授权表，平台表靠角色与列授权收窄；该边界口径不变。
- 清单防误改不防同仓蓄意双改（§2）；发布流程应把
  `verify:migrations` 设为必过门禁，并与目标库
  `_prisma_migrations.checksum` 只读对照后再迁移。
- 本次未做：生产部署与生产配置变更、真实 Redis 下 Worker 全链路
  消费验证（隔离环境无 Redis，合规路径只验证到门禁通过与队列
  创建前顺序）、GitHub CI 实际运行。
- 整合注意：若其他任务再新增迁移，合并后须经评审重跑
  `node scripts/verify-migration-checksums.mjs --write` 并复跑
  `npm run verify:migrations`；清单计数以合并后为准。

## 7. 变更文件清单

- 新增：`packages/db-role-gate/{package.json,tsconfig.json,src/index.ts}`、
  `apps/worker/src/worker-db-gate.ts`、
  `scripts/verify-migration-checksums.mjs`、
  `scripts/migration-sha256-manifest.txt`、
  `apps/api/test/migration-checksums.test.ts`、本报告。
- 修改：`apps/api/src/db-role-gate.ts`（适配层）、
  `apps/api/src/server.ts`（连接串静态校验）、
  `apps/worker/src/index.ts`（门禁先行、调度失败退出、关机上限）、
  `apps/worker/.env.example`、`apps/api/package.json`、
  `apps/worker/package.json`、根 `package.json`/`package-lock.json`、
  `.github/workflows/ci.yml`（清单校验步骤）、
  `apps/api/test/db-role-gate.test.ts`、`scripts/README.md`、
  `docs/开发部署说明.md`（构建顺序）。
- 清理：隔离集群与数据目录、合成密码文件、测试脚本、构建产物
  （dist）已删除；端口 55491 无监听复查见交付说明。
