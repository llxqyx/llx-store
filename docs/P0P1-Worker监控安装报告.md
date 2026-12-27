# P0/P1 Worker 监控与干净安装报告

日期：2026-12-26（Asia/Shanghai）
范围：独立副本 `~/workspace/llx-store-next`。**未连接、未修改生产**；
未改密钥拆分 / Webhook / OIDC / 上传（同批并发任务范围，本轮仅在
隔离实测中适配其已落地的 `WORKER_INTERNAL_SECRET` 环境变量名）。
结论：`llx_monitor` 受限角色与 Worker 凭据收敛、Worker 可靠性
（日志限流/重试终局告警/stalled/死信治理）、干净安装
pretest/pretypecheck、RLS 策略监控指纹四项均已实现并经单测 +
隔离 PostgreSQL + 隔离 Valkey 实测。**不构成生产就绪结论**，
生产启用须另行审批并按 §6 顺序操作。

## 1. llx_monitor 受限角色与 Worker 凭据收敛

此前 Worker 持有 `llx_app` + `llx_platform` 双业务凭据（方案 A），
环境泄露 ≈ 业务数据泄露。本轮落地既有评估的方案 B
（见 `docs/Worker凭据与权限监控报告.md` §2）：

- `packages/db-role-gate`：快照 SQL 参数化被查角色
  （`buildDatabaseRoleSnapshotSql(checkedRole)`，白名单
  `llx_app`/`llx_platform`/`llx_monitor`，字面量入 SQL 无注入面）。
  快照新增 `checkedRole`/`checkedRoleExists`；判定区分连接角色与
  被查角色：经 `llx_monitor` 查询时要求 session/current 均为真实
  `llx_monitor`（防 SET ROLE 冒充）、快照标明被查角色；自查
  `llx_monitor` 时要求零业务表/列/序列授权
  （`anyTablePrivileges`/`anySequencePrivileges`，SELECT 排除扩展
  成员表如 `spatial_ref_sys` 的 PUBLIC SELECT，避免误报）。
  API 自查口径不变（连接角色 = 被查角色）。
- `scripts/db-init.sql`：新增 `llx_monitor` 预建与收敛
  （`llx_monitor_password` psql 变量，强度/占位校验同其他角色；
  未传且角色不存在时警告跳过兼容旧命令）。收敛为：LOGIN +
  NOSUPERUSER/NOCREATEDB/NOCREATEROLE/NOREPLICATION/NOBYPASSRLS、
  仅 CONNECT + public USAGE、撤销全部表/序列/函数/列直接授权与
  CREATE、撤销迁移角色默认权限中对监控角色的授权；成员关系
  （双向）警告且门禁自查失败关闭，须人工移除。重复执行幂等、
  不改已有密码。
- Worker（`apps/worker/src/worker-db-gate.ts`）：生产只配
  `MONITOR_DATABASE_URL`，单连接依次实查 llx_app、llx_platform、
  llx_monitor 自身；**生产若仍注入 APP/PLATFORM 连接串直接拒绝
  启动**，强制移除业务凭据，不留「配了不用」的暴露面。非生产：
  配 MONITOR 走监控形态，只配旧双连接串走 legacy 并告警，只配
  一个拒绝，都不配跳过。周期监控同形态三目标（每轮单连接查完
  即断）。启动日志 `worker.db_role_gate_passed` 含 mode、连接/
  被查角色、RLS 指纹与策略数。
- `scripts/db-fresh-install.sh`：`MONITOR_DATABASE_URL` +
  `LLX_MONITOR_PASSWORD` 改为必填（含用户名、三密码互不相同、
  目标库一致、非生产主机校验），预建/验证三角色并输出
  `monitor_table_privileges` 计数（应为 0）。
- `.env.example`、`apps/worker/.env.example`、`scripts/README.md`
  同步口径。

诚实边界：Worker 仍持 Redis 凭据与内部鉴权秘密（密钥拆分由
同批任务处理）；`llx_monitor` 泄露后只能看权限目录、读不到业务
数据，但监控进程本身被攻陷时仍可谎报（同进程监控固有边界，
见既有报告 §4.2）。成员关系与 PUBLIC 授权不在 db-init 收敛
范围，靠门禁/监控检出后人工处置。

## 2. Worker 可靠性

新增 `apps/worker/src/reliability.ts`（纯逻辑可单测）并接入
`apps/worker/src/index.ts`，针对
`docs/Redis-Worker全链路报告.md` §6 的日志风暴、系统任务无
attempts、stalled 不可配、死信镜像无治理四项：

- **日志限流**：`RateLimitedLogger` 同 key（事件+队列+任务名等
  低基数）窗口内只打一条，抑制数在下一条以
  `suppressedSinceLast` 附带；key 表有界（256）。Redis/队列/
  Worker 的 `error`、重连、任务失败/重试、stalled、告警落库
  失败、死信积压均走限流结构化日志，不再逐连接打印原始堆栈。
  Redis 重连改为 capped 指数退避（500ms→30s，永不放弃）。
  窗口由 `WORKER_LOG_RATE_LIMIT_WINDOW_MS` 配置（默认 60s）。
  完成日志不做限流（量随吞吐，保留逐任务追溯）。
- **重试与终局告警**：系统调度任务（maintenance/outbox.publish）
  设 `attempts=3` + 指数退避（5s 起）；`failed` 事件非终局只记
  `job.retry_scheduled` 限流日志，**不落 JobAlert、不进死信**，
  终局才落数据库死信（`deadLetter=true`，CRITICAL 告警）并镜像
  `llx-dead-letter`（按任务名去重）。周期性信号经
  `AlertCooldown`（15 分钟）去重，调度任务每周期终局失败不刷屏。
  Outbox 事件显式 `attempts=1`：重试节奏与死信由 API 侧
  attempts/availableAt 统一控制，队列层重试会重复递增 API 侧
  attempts，口径在代码注释固化。
- **stalled**：`WORKER_LOCK_DURATION_MS`（默认 30s）、
  `WORKER_STALLED_INTERVAL_MS`（默认 15s，BullMQ 默认 30s）、
  `WORKER_MAX_STALLED_COUNT`（默认 1）可配，最坏恢复约
  lock+interval（默认约 45s，原约 60s）。监听 `stalled` 事件：
  限流日志 + 冷却告警落 JobAlert。调小恢复更快但长任务误判
  并发重复执行风险上升，处理须保持幂等（at-least-once）。
- **死信治理**：Outbox 正式死信镜像不变；fail 回调本身失败
  （API 中断）且事件 attempts 已达 API 侧上限（5）时先镜像留痕
  （与正式死信同 jobId 去重），未达上限不提前镜像，避免事件
  最终成功却留误导镜像。镜像失败只记限流日志、不掩盖原始错误。
  新增积压巡检：`llx-dead-letter` waiting 达
  `WORKER_DLQ_ALERT_THRESHOLD`（默认 100）时限流日志 + 冷却
  告警；检查周期 `WORKER_DLQ_CHECK_INTERVAL_MS`（默认 60s）。
  权威处理面仍是后台 JobDeadLetter，镜像保留期清理仍需运维
  治理（未做自动删除，避免误删未处理死信证据）。
- **内部 API 超时**：`API_INTERNAL_TIMEOUT_MS`（默认 30s），
  API 挂起不再占满并发触发 stalled 重投；错误响应摘要截断。
- **配置错误结构化**：Zod 校验失败输出 `worker.config_invalid`
  JSON（只报字段与原因，不回显配置值）后 exit 1，替代裸堆栈。

## 3. 干净安装 pretest / pretypecheck

根 `package.json` 新增：

```json
"pretest": "npm --workspace @llx/contracts run build && npm --workspace @llx/db-role-gate run build",
"pretypecheck": "同上"
```

解决干净状态（无 `dist/`）直接 `npm test` / `npm run typecheck`
因前置包入口指向 `dist/` 而失败的问题（见
`docs/干净安装构建报告.md`）。根 `test` 串联 API Vitest 与
Worker node:test（`apps/worker/test/reliability.test.ts`，
tsx 运行，无需 dist）。CI 的 `npm run typecheck` / `npm test`
自动受益，无需改 workflow。

实测（删除 contracts/db-role-gate/api/worker 全部 `dist` 后）：

- `npm test`：pretest 自动构建前置包，API 41 文件 / 285 用例 +
  Worker 5 用例全部通过（约 30s）。
- `npm run typecheck`：pretypecheck 自动构建，六 workspace
  全部通过（约 63s）。
- 本轮开始时已先 `npm ci`（266 包，约 23s）验证干净安装；
  未重跑根 build 与 Next 构建（与本轮改动无关面）。

## 4. RLS 策略监控指纹

此前监控只查 RLS 开关，不查 policy 内容，`USING (true)` 类误改
靠评审（完整安全审计 P2-4）。本轮快照新增：

- `rlsPolicyFingerprint`：public 下全部策略（表/名/宽容性/命令/
  角色/USING 与 WITH CHECK 的 `pg_get_expr` 规范化表达式）+
  相关表（已启用 RLS 或含 tenantId）RLS 开关，排序后 MD5。
  策略增删改、角色变更、RLS 开关变更均改变指纹；同一策略跨
  连接结果一致。`rlsPolicyCount` 为策略总数。
- `permissiveTrueWritePolicies`：含 tenantId 表上 PUBLIC/llx_app
  的宽容 true 写策略（ALL/INSERT/UPDATE/DELETE）单独违规。
  平台角色 B 类 `USING (true) TO llx_platform` 与
  StorageAsset 的 SELECT true 策略不误报（后者由指纹覆盖）。
- 判定：`evaluateDatabaseRoleGate(..., {expectedRlsPolicyFingerprint})`
  钉扎比对；`DatabaseRoleMonitor` 未钉扎时以首轮指纹为进程内
  基线，运行期漂移即违规告警（基线不自动更新，恢复原策略后
  自动恢复；确认合法迁移后重启重置基线或钉扎新指纹）。
  同一数据库多目标只在一个目标判定（`checkRlsFingerprint`，
  API/Worker 均设在 llx_app 目标），避免重复告警。监控要求
  快照指纹等新字段齐全，缺失记检查失败不静默放行。指纹进入
  监控状态、告警与 Worker 启动日志（非秘密，可入日志）。
- 配置：`DB_ROLE_MONITOR_RLS_FINGERPRINT`（32 位 MD5，可选）
  API 与 Worker 均可配；钉扎值取自启动日志
  `rlsPolicyFingerprint`，合法迁移改策略后须同步更新，否则
  持续违规（exit 模式将失败关闭）。

诚实边界：指纹只证明「与基线/钉扎一致」，不证明策略本身正确；
首轮基线若在策略已被篡改后建立，漂移检测无从发现——生产应
在可信状态下取指纹钉扎。表达式规范化依赖 PostgreSQL 版本的
`pg_get_expr` 输出，跨大版本升级后指纹可能变化，须重新钉扎。

实测中发现并修复一处快照 SQL 健壮性问题：计划器可能在
relkind 过滤前求值 `has_sequence_privilege`，对非序列对象
报错（隔离 PG19 实测复现）；序列权限检查改为 CASE 守卫
保证求值顺序。

## 5. 测试证据

- 单测：新增 `apps/api/test/worker-monitor-reliability.test.ts`
  （监控角色判定、指纹钉扎/漂移/单目标判定、SQL 白名单）+
  `apps/worker/test/reliability.test.ts`（限流/冷却/终局/退避/
  积压阈值）；更新 `db-role-monitor.test.ts` 夹具新字段。
  全量 `npm test` 41 文件 / 285 + Worker 5 全部通过；
  `check:rls`、`verify:migrations`（42 迁移）通过。
- 隔离 PostgreSQL 20/20（embedded PostgreSQL 19.0 一次性集群
  127.0.0.1:55498，合成最小表集；db-init 原脚本执行，psql
  元命令由 harness 等价替换为 set_config 注入——psql 变量
  管道本身未实测）：db-init 两次幂等；llx_monitor 查
  llx_app/llx_platform/自身均通过且指纹稳定；监控角色
  SELECT 业务表/User 被拒；钉扎通过/不一致拒绝；策略改
  `USING (true)` 后漂移 + true 写策略双检出并告警，恢复后
  指纹回基线；给监控角色授权被检出、重跑 db-init 收敛撤销；
  成员放大被检出；关 RLS 被检出且指纹变化。
  版本差声明：隔离为 PG19，生产/CI 为 PG16，快照 SQL 只用
  长期存在的目录与函数，正式启用前须在 PG16 隔离库复演。
- 隔离 Valkey 19/19（Valkey 8.1.13 临时实例 127.0.0.1:16399，
  mock 内部 API，已构建 Worker）：生产 legacy 凭据注入/缺
  MONITOR/监控用户名错误/配置非法均 exit 1 且结构化日志；
  系统任务失败 2 次后重试成功且非终局零 JobAlert；未知任务
  终局单条死信告警 + DLQ 镜像；Outbox 死信镜像；死信积压
  日志+告警；Redis kill 后 5 秒窗口日志 7 行（此前约 260 行）
  且结构化 `redis.error`，重启后自动恢复消费；stalled 配置
  lock 10s/interval 5s 下 kill -9 后约 10.4s 重投完成并
  日志/告警；SIGTERM 优雅 exit 0。mock 只模拟内部 API 契约，
  真实 API 落库与通知幂等不在本次范围。

## 6. 生产启用顺序（须另行审批，本轮未执行）

1. 备份后以管理员执行新版 `scripts/db-init.sql`（传
   `llx_monitor_password`），核对 `llx_monitor` 零业务授权、
   无成员关系。
2. Worker 环境：新增 `MONITOR_DATABASE_URL`，**移除**
   `APP_DATABASE_URL`/`PLATFORM_DATABASE_URL`；确认内部鉴权
   秘密与 API 一致（密钥拆分口径）。
3. 在可信状态启动 Worker，从 `worker.db_role_gate_passed`
   日志取 `rlsPolicyFingerprint`，钉扎到 API 与 Worker 的
   `DB_ROLE_MONITOR_RLS_FINGERPRINT` 后重启确认无违规。
4. 确认监控告警值班路径（默认 alert）；评估
   `DB_ROLE_MONITOR_ON_VIOLATION=exit` 与 stalled/DLQ 阈值
   是否符合生产任务时长与积压容忍。
5. PG16 隔离库复演 §5 矩阵后再上线。

## 7. 变更文件清单

- 修改：`packages/db-role-gate/src/index.ts`、
  `apps/worker/src/index.ts`、`apps/worker/src/worker-db-gate.ts`、
  `apps/worker/package.json`、`apps/api/src/config.ts`、
  `apps/api/src/server.ts`、`apps/api/src/db-role-gate.ts`、
  `apps/api/test/db-role-monitor.test.ts`、`scripts/db-init.sql`、
  `scripts/db-fresh-install.sh`、`scripts/README.md`、
  `package.json`、`.env.example`、`apps/worker/.env.example`。
- 新增：`apps/worker/src/reliability.ts`、
  `apps/worker/test/reliability.test.ts`、
  `apps/api/test/worker-monitor-reliability.test.ts`、本报告。
- 清理：隔离 PG/Valkey 实例、数据目录与测试 harness 已删除；
  `node_modules` 保留，构建产物仅保留 pretest 生成的前置包
  dist（api/worker dist 已清理）。
