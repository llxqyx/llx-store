# Redis Worker 全链路报告

日期：2026-12-26（Asia/Shanghai）
范围：独立副本 `~/workspace/llx-store-next` 已构建 Worker
（`node apps/worker/dist/index.js`）+ 临时隔离 Valkey 实例。
**未连接、未修改生产**；未连接真实 PostgreSQL；Worker 业务经内部
API，本次以本地 mock 内部 API 替代（见 §2 边界）。未修改任何源码。

结论：38/38 项通过（最终轮 13:41:51–13:44:08）。启动门禁拒绝
发生在连接 Redis 之前（有连接计数证据）；队列创建/消费/完成、
失败重试、重复投递幂等、周期调度、优雅关闭、Redis 中断恢复、
Worker/Redis 重启、stalled 重投均实测成立。发现 7 项问题/风险
（§6），其中日志风暴、系统任务无 attempts、stalled 恢复约 60 秒
三项建议在上线前处理。不得据此宣称生产就绪（见 §7 未覆盖面）。

## 1. 测试环境

| 项 | 值 |
| --- | --- |
| Worker | `apps/worker/dist/index.js`（已构建产物，未重构建）；dist SHA-256 `18d8f93a…65750d2e`，src SHA-256 `248af0be…f22f82` |
| 依赖 | bullmq 6.9.2、ioredis 5.11.1、Node v24.22.1 |
| Redis 兼容实例 | Valkey 8.1.13（`~/workspace/.llx-redis-test/valkey-8.1.13-noble-x86_64/bin/valkey-server`），临时实例 127.0.0.1:16379，独立数据目录 `/tmp/llx-redis-worker-test/data`（测后删除） |
| Valkey 配置 | `bind 127.0.0.1`、`protected-mode yes`、合成密码（requirepass）、`appendonly yes`、`appendfsync always`、`save ""`、`maxmemory-policy noeviction` |
| mock 内部 API | 本地 HTTP 127.0.0.1:14099，实现 `/internal/maintenance/run`、`/internal/outbox/claim`、`/internal/outbox/:id/process`、`/internal/outbox/:id/fail`、`/internal/jobs/fail`，校验 `x-llx-internal-secret`，可编程失败/延迟/返回状态 |
| Worker 配置 | `NODE_ENV=test`（门禁跳过路径）、`WORKER_CONCURRENCY=5`、合成 `APP_SECRET`；调度间隔先 maintenance 10s/outbox 2s，后改 60s/60s |
| 队列 | `llx-system`（health.ping/maintenance.run/outbox.publish）、`llx-events`（Outbox 事件）、`llx-dead-letter`（死信镜像，无消费者） |

共跑三轮：首轮 harness 自身读取未刷新字段报错（16/17，已修）；
次轮 37/38，唯一失败为 harness 断言口径错误（见 J05 说明，已改
为校验 Redis 内存储数据）；最终轮 38/38，下表为最终轮证据。

## 2. 方法与边界

- 无效角色/配置案例把 `REDIS_URL` 指向一个只计数连接尝试的
  dummy TCP 监听器（127.0.0.1:16380）：拒绝后连接增量为 0，
  且真实 Valkey 内 key 数为 0，双重证明拒绝发生在 Redis 之前。
- 任务投递/状态核查由 harness 以 BullMQ Queue/QueueEvents 完成，
  JobID 均为可辨识的 `probe-*`/`evt-*`；完成以 job 状态与返回值、
  mock 调用记录、Worker 结构化日志三方对照。
- mock 只模拟内部 API 的 HTTP 契约与状态返回（FAILED/DEAD_LETTER
  按真实 `outbox-service.ts` 语义：attempts≥5 进死信）；真实 API
  与数据库的 claim/complete/fail 落库、通知幂等不在本次范围。
- 合规双角色门禁放行需真实 PostgreSQL，本次未复测；既有证据见
  `docs/Worker门禁与迁移完整性报告.md`（隔离 PG 12/12）。本次
  只测拒绝路径与非生产跳过路径。
- 持久化结论建立在 `appendfsync always` 之上；生产若用
  `everysec`，kill -9/断电窗口内仍可能丢最近约 1 秒写入。

## 3. 启动、门禁与连接（R01–R03、G01–G07、S01–S06）

| # | 场景 | 结果（最终轮时间） |
| --- | --- | --- |
| R01 | Valkey 临时实例启动，带密码 PING | 13:41:52 PONG，数据目录独立、AOF 开启 |
| R02 | 错误密码连接 | 被拒绝（WRONGPASS/NOAUTH） |
| R03 | 服务端版本/初始状态 | valkey_version=8.1.13，dbsize=0 |
| G01 | `NODE_ENV=production` 缺双 DB 连接串 | exit=1，`worker.start_failed`「生产环境 Worker 必须同时配置…」，dummy Redis 连接增量 0 |
| G02 | APP 连接串用户名冒充 `postgres` | exit=1，连接 PG 前静态校验拒绝（期望 llx_app），Redis 连接增量 0 |
| G03 | 连接串 `options` 夹带 `role=llx_platform` | exit=1，静态校验拒绝 SET ROLE 伪装，Redis 连接增量 0 |
| G04 | 非生产只配一个连接串 | exit=1「必须同时配置」，Redis 连接增量 0 |
| G05 | 合规用户名但 PG 不可达（127.0.0.1:15499） | exit=1，门禁连接失败关闭，不回显连接串，Redis 连接增量 0 |
| G06 | `APP_SECRET` 过短 | exit=1（ZodError 裸堆栈，见 §6-4），Redis 连接增量 0 |
| G07 | 全部拒绝案例后核查 Redis | keys=0、dummy 连接总数=0，未触碰 Redis |
| S01 | Redis 缺席时启动 Worker（门禁跳过路径） | 进程存活、打 `worker.db_role_gate_skipped`、不误报 `worker.started`（调度注册等待连接） |
| S02 | 随后启动 Valkey | 约 512ms 内自动完成调度注册并打 `worker.started`，无需重启 Worker |
| S03 | 周期调度注册 | 2 条：`outbox-publish-repeat`（outbox.publish，every=2000，下次 13:42:00）、`maintenance-repeat`（maintenance.run，every=10000，下次 13:42:08） |
| S04 | 调度实跑 22 秒观察窗（13:41:58–13:42:20） | maintenance 实际执行 2 次（13:42:08、13:42:18），outbox claim 调用 11 次，与间隔一致 |
| S05 | 内部 API 密钥头 | 观察窗内 15 次调用全部带正确 `x-llx-internal-secret`，authBad=0 |
| S06 | 连接面 | connectedClients=8（Worker 队列/阻塞连接 + harness），db0 keys=29；llx-system 计数 completed=15、delayed=2（两条调度的下次任务） |

## 4. 任务创建、消费、完成、延迟、幂等、并发（J01–J07）

| # | 场景 | JobID / 队列 | 结果 |
| --- | --- | --- | --- |
| J01 | health.ping 创建-消费-完成 | `probe-ping-1` / llx-system | 13:42:21 completed，返回 `{ok:true}`，processedOn=finishedOn=13:42:21 |
| J02 | maintenance.run 经内部 API | `probe-maint-1` / llx-system | completed，mock 返回 run=4 |
| J03 | outbox.publish 领取→投递→事件消费 | `probe-publish-1` / llx-system；`evt-ok-1-1` / llx-events | publish 返回 `{claimed:1,enqueued:1}`；事件 order.paid 完成，mock process 收到 tenantId=tenant-test-1 |
| J04 | 延迟任务 delay=4000ms | `probe-delay-1` / llx-system | 1.5s 时状态 delayed，总耗时 4067ms 后完成 |
| J05 | 同 jobId 重复投递（延迟中） | `probe-dup-1` / llx-system | Redis 内存储 data 未被第二次投递改写（v=1），Worker 日志仅 1 次 job.completed。注：BullMQ 第二次 `add` 返回的 Job 对象回显新 data（v=2），易误导调用方（§6-5） |
| J06 | 已完成 jobId 保留期内重复投递 | `probe-dup-1` | 不重跑，completions 仍为 1，状态 completed |
| J07 | 并发上限 | `probe-conc-1..8` / llx-system | 8 个 maintenance（mock 各延迟 900ms）最大在途=5（=WORKER_CONCURRENCY），总耗时 1815ms，真实并行且受限 |

## 5. 失败、重试、死信与中断恢复（F01–F06、L01–L05、R04–R07）

| # | 场景 | JobID / 队列 | 结果 |
| --- | --- | --- | --- |
| F01 | BullMQ 层重试 attempts=3、backoff fixed 400ms（未知任务 bogus.job） | `probe-retry-1` / llx-system | attemptsMade=3 后终局 failed；`/internal/jobs/fail` 告警回写 3 次（attempts=1,2,3，每次尝试一条，见 §6-2） |
| F02 | Outbox 业务重试：process 先 500，fail 回 FAILED，再领取 attempts=2 | `evt-retry-1-1`→`evt-retry-1-2` / llx-events | 第一次 failed，fail 回调含 queueName=llx-events、jobId；第二次 completed；process 共调用 2 次。真实环境重试间隔由 API 的 availableAt 控制（attempts×60s 起），mock 为立即再领取 |
| F03 | Outbox 终局失败进死信（attempts=5，test.fail，fail 回 DEAD_LETTER） | `evt-dlq-1-5` / llx-events；`dlq-evt-dlq-1` / llx-dead-letter | 死信 job 已投递（waiting，无消费者），data 含原事件与 error「测试死信事件处理失败」 |
| F04 | 未知事件类型 bogus.type | `evt-unknown-1-1` / llx-events | failed，fail 回调 error「未知 Outbox 事件类型：bogus.type」，不进死信 |
| F05 | 内部 API 中断时 maintenance.run | `probe-apidown-1` / llx-system | 任务 failed；告警回写失败打 `alert.record_failed`；Worker 存活 |
| F06 | 内部 API 恢复后 | `probe-apiup-1` / llx-system | completed（mock run=14） |
| L01 | SIGTERM 空闲优雅关闭 | — | exit=0，24ms，`worker.shutdown`，无 shutdown_timeout |
| L02 | Worker 重启：延迟任务存续 + 调度 upsert | `probe-restart-survive` / llx-system | 重启后完成；调度仍 2 条，间隔已更新为 60000/60000（upsert 幂等、不重复） |
| L03 | SIGTERM 在途任务（mock 延迟 4s） | `probe-graceful-1` / llx-system | 在途任务先 completed，进程 3774ms 后 exit=0 |
| L04 | kill -9 在途 Worker 后重启（stalled 重投） | `probe-stalled-1` / llx-system | kill 后 60520ms 任务经 stalled 检测重投并完成；maintenance 共启动 3 次（含 1 次调度触发），即 at-least-once、业务须幂等（§6-3） |
| R04 | Redis kill -9 中断约 5.3s 后同目录重启 | `probe-after-outage` / llx-system | 中断期间 Worker 存活；恢复后无需重启 Worker 即继续消费；期间 Worker 打出 260 行 ECONNREFUSED 原始堆栈（§6-1） |
| R05 | 中断前延迟任务经 AOF 持久化 | `probe-redis-survive` / llx-system | Redis 重启后完成；aof_enabled=1，appendonlydir 存在 |
| R06 | 中断期间投递 | `probe-offline-add` / llx-system | 投递进入 ioredis 离线队列挂起，恢复后落盘并 completed（注意：离线队列在生产者进程内，生产者若同时崩溃则丢失） |
| R07 | 三队列终局计数 | — | llx-system completed=51/failed=2/delayed=2；llx-events completed=2/failed=3；llx-dead-letter waiting=1；bull:* keys=82，used_memory=1.63M |
| L05 | SIGINT 优雅关闭 | — | exit=0，19ms |

## 6. 发现的问题与建议（未改源码，待评审）

1. **[中] Redis 中断日志风暴**：Worker 未给 Redis 连接/Queue/
   Worker 注册 `error` 处理，ioredis 默认逐连接打印原始堆栈。
   约 5.3 秒中断产生 260 行 ECONNREFUSED 日志（多条阻塞连接
   各自重连）。建议：统一结构化、限频的错误日志，并评估
   `retryStrategy` 上限；同时把连接状态纳入健康信号，避免
   「进程活着但队列已断」只能靠翻日志发现。
2. **[中] 系统任务与事件投递未设 attempts/backoff**：
   `scheduleMaintenance` 的两个调度任务与 `publishOutbox` 的
   事件 `add` 均未设 `attempts`，单次失败即终局 failed，
   maintenance 靠下个周期（默认 5 分钟）重试、Outbox 靠 API
   的 availableAt 回退重试（设计上成立，但须知悉）。F01 同时
   证明 `worker.on("failed")` 每次尝试都触发并回写一条
   JobAlert：将来若给任务加 attempts，告警会按尝试数放大，
   应改为仅终局告警或带去重键。
3. **[中] stalled 恢复约 60 秒且不可配**：kill -9 后重投耗时
   60.5 秒（BullMQ 默认 lockDuration 30s + stalled 检测
   30s），Worker 未暴露配置。maintenance/outbox.process 均为
   at-least-once，内部 API 侧必须保持幂等（本次 mock 未验证
   数据库层幂等）。如业务要求更快恢复，需显式配置并评估
   误判 stalled 导致并发重复执行的风险。
4. **[低] 配置校验失败为裸堆栈**：G06 中 ZodError 以未捕获
   堆栈输出（exit=1 正确），与其它结构化 `worker.start_failed`
   日志不一致，日志采集/告警规则需额外适配。
5. **[低] 重复 add 返回值回显新 data**：J05 中第二次投递返回
   的 Job 对象 data 为新值而 Redis 内未改，调用方若以返回值
   判断投递内容会被误导；以 jobId 幂等为约定时应回读或忽略
   返回 data。
6. **[部署核对] Redis 生产配置未在仓库内闭环**：本次显式使用
   密码 + AOF + `maxmemory-policy noeviction`；仓库
   `docker-compose.yml` 的 redis 仅 `appendonly yes`（无密码、
   未显式 noeviction），systemd 示例依赖系统 redis-server
   配置。BullMQ 要求 noeviction，淘汰策略若为 volatile-* 可能
   静默丢任务。上线清单须逐项核对生产 Redis 的密码、持久化
   模式/刷盘策略、淘汰策略、内存上限与备份。
7. **[低] llx-dead-letter 无消费者、无清理**：死信镜像 job 以
   `removeOnComplete/removeOnFail=false` 永久 waiting（R07），
   权威处理面是数据库 JobDeadLetter；Redis 侧镜像长期堆积
   需治理（保留期/清理任务/监控 waiting 数），避免与 DB 状态
   不一致时误判。

## 7. 未覆盖面

- 真实 API + PostgreSQL 的 claim/complete/fail 落库、通知发送
  幂等、JobAlert/JobDeadLetter 落库与后台处理（mock 替代）。
- 合规双角色门禁放行与运行时权限监控（需真实 PG，见既有报告）。
- 生产 Redis 本体（版本/配置/拓扑未知）：Sentinel/Cluster、
  TLS、主从切换、内存淘汰与大 key、长时负载与背压均未测；
  本次为 Valkey 单实例、小规模任务（终局 51 completed）。
- 多 Worker 实例并发消费同一队列、调度在多实例下不重复执行
  （本次单 Worker；BullMQ Job Scheduler 理论上单次触发，
  仍建议上线前双实例实测）。
- `appendfsync everysec` 等较弱持久化下的丢失窗口。

## 8. 清理

测试后已停止 Worker 与 Valkey 临时实例，删除
`/tmp/llx-redis-worker-test`（含数据目录、harness、日志），
并复核 16379/16380/14099 端口无监听、无残留进程。合成密码与
密钥仅存在于已删除的临时脚本，未写入本报告与仓库。
