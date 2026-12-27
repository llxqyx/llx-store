# Worker 凭据三方案比较与运行时权限监控报告

日期：2026-12-26（Asia/Shanghai）
范围：独立副本 `~/workspace/llx-store-next`。**未连接、未修改生产**。
本轮已实现运行时权限周期监控（代码+单测+隔离 PostgreSQL 实测）；
Worker 凭据三方案为评估与推荐，未做凭据形态切换（切换须另行批准）。

## 1. 现状：Worker 持有什么凭据

| 凭据 | 用途 | 泄露后果 |
|---|---|---|
| APP_DATABASE_URL（llx_app） | 启动门禁实查 + 本轮新增周期监控；业务不直连 | 以 llx_app 直连读写全部租户授权表（GUC 可自设，见 GUC 报告） |
| PLATFORM_DATABASE_URL（llx_platform） | 同上 | 平台表读写（无 DELETE、User 仅 id/email 列） |
| APP_SECRET | 内部 API 鉴权头 x-llx-internal-secret | **最严重**：同一秘密同时是加密主密钥派生源（支付/供应商/卡密/插件/MFA 密文）、存储签名、登录挑战/恢复码哈希。Worker 只需内部鉴权，却持有可解密全站密文的主秘密 |
| REDIS_URL | BullMQ 队列 | 伪造/消费任务、读队列 payload |

即：当前 Worker 环境被攻陷 ≈ API 环境被攻陷（双库凭据 + 主秘密
齐全），Worker 与 API 之间没有实际的凭据隔离。业务路径不直连库
只是代码形态，不是安全边界。

## 2. 三方案比较

### 方案 A：维持现状（Worker 持双运行时凭据直连实查）

- 形态：启动门禁与周期监控均由 Worker 以 llx_app/llx_platform
  短连接实查（本轮实现即此形态，查完即断、不留连接池）。
- 优点：判定口径与 API 完全一致；不依赖 API 可用性，API 宕机/
  被攻陷时 Worker 仍能独立发现权限漂移；无新增角色与协议。
- 缺点：Worker 凭据面最大；轮换须 API/Worker 同步；Worker 本
  不需要业务库权限，却持有可读写全租户的凭据。
- 适用：短期维持，前提是 Worker 与 API 同等密钥管理、同等主机
  加固，且接受「攻陷任一即攻陷全部」的事实。

### 方案 B：专用只读监控角色 llx_monitor（Worker 只持监控凭据）

- 形态：新建 LOGIN 角色 llx_monitor，NOSUPERUSER/NOBYPASSRLS/
  无任何业务表授权/无成员关系。快照查询改为「以监控角色连接、
  查目标角色 llx_app/llx_platform 的目录状态」：
  pg_roles/pg_auth_members/aclexplode/has_*_privilege(目标角色,…)
  均可由任意登录角色只读查询，无需成为目标角色。
  Worker 启动门禁与周期监控改用 llx_monitor 连接串；
  API 侧仍可用自身双 client 自查（或同样改监控角色）。
- 优点：Worker 库凭据泄露后**读不到任何业务数据**，只能看
  权限目录；轮换独立；监控口径可扩展为查全部运行时角色。
- 缺点：需改快照 SQL 为参数化目标角色（current_user 语义变化：
  需区分「连接角色=llx_monitor」与「被查角色」，session/current
  一致性检查改为监控角色自身）；db-init 新增角色收敛与门禁
  期望角色扩展；「连接串配错成迁移账号」类检查需为监控连接
  单独设计。工作量中等，须隔离全量回归。
- 注意：llx_monitor 本身若被授予成员/放大，监控结论可被伪造；
  监控角色自身属性须纳入快照自查，且其凭据仍按密钥管理。

### 方案 C：Worker 不持库凭据，经 API 内部接口代查

- 形态：Worker 删除双库连接串；启动时调用 API 内部接口
  （如 POST /internal/db-role-gate）由 API 以自身双 client
  实查并返回判定，Worker 据此决定是否消费；周期监控只在
  API 侧运行，Worker 不再独立监控。
- 优点：Worker 库凭据面为零；判定实现单点；轮换只动 API。
- 缺点：启动耦合（API 未就绪时 Worker 无法启动/须重试退避）；
  API 被攻陷时可对 Worker 谎报「门禁通过」；内部接口成为新的
  高价值面（须强鉴权、限流、只返回判定不回显连接信息）；
  API 宕机期间权限漂移无人发现（但此时业务路径本身已断）。
- 前提：必须先拆 APP_SECRET（见 §3），否则 Worker 仍持主秘密，
  去库凭据的收益被抵消大半。

### 比较与推荐

| 维度 | A 现状 | B llx_monitor | C API 代查 |
|---|---|---|---|
| Worker 泄露后业务数据暴露 | 全租户读写 | 无（仅目录） | 无库凭据 |
| 独立发现权限漂移 | 是 | 是 | 否（依赖 API） |
| 启动耦合 | 无 | 无 | 有 |
| 改动量 | 已实现 | 中（SQL 参数化+db-init+回归） | 中（新接口+启动重试） |
| 新增攻击面 | 无 | 监控角色 | 内部代查接口 |

**推荐路径**：先做 §3 的 APP_SECRET 拆分（收益最大、与方案
无关），再选 **B** 作为目标形态（保留独立监控、消除业务数据
暴露）；C 仅在明确接受启动耦合与 API 单点信任时考虑。
在 B 落地前维持 A，并按同等密钥管理对待 Worker 环境。
本轮未实施 B/C，理由：涉及 db-init 角色体系与快照 SQL 语义
变更，须单独批准并做隔离全量回归，不与监控实现同批上线。

## 3. APP_SECRET 拆分（与三方案独立的 P1）

现状 APP_SECRET 一秘多用：内部鉴权、密文加密密钥派生
（secret.ts 以 sha256 派生 AES-256-GCM 密钥）、存储 HMAC、
登录挑战/恢复码/IP 哈希、mock 支付。Worker 只用内部鉴权一项。
建议拆为：
- `WORKER_INTERNAL_SECRET`：仅内部接口鉴权，API/Worker 共享，
  可独立轮换；内部接口校验改为接受该秘密（过渡期双接受后
  收窄）；
- `APP_ENCRYPTION_KEY`（或保留 APP_SECRET 专用于加密/哈希，
  Worker 环境不再注入）；
- 轮换加密密钥须设计密文重加密迁移（v1 前缀已预留版本位，
  但无 AAD 绑定与多密钥读取，见完整安全审计报告）。
在拆分完成前，Worker 环境按「持有主密钥」等级保护。

## 4. 运行时权限周期监控（本轮已实现）

### 4.1 实现位置与口径

- 唯一实现：`packages/db-role-gate` 新增 `DatabaseRoleMonitor`，
  与启动门禁共用快照 SQL（`DATABASE_ROLE_SNAPSHOT_SQL`）与判定
  （`evaluateDatabaseRoleGate`），禁止各进程复制判定逻辑。
- 快照扩展面（启动门禁与监控同查）：SUPERUSER / BYPASSRLS /
  CREATEDB / CREATEROLE / REPLICATION / LOGIN、成员关系
  （双向：本角色是他人成员、他人是本角色成员）、SET ROLE
  （session/current 不一致）、模式/数据库 CREATE（全部非系统
  模式）、TRUNCATE/REFERENCES/TRIGGER 有效权限、_prisma_migrations
  零权限、关键限权表、llx_platform 无 DELETE 与 User 列级、
  **PUBLIC 授权**（业务表写/危险权限 + 含 tenantId 表 SELECT，
  含列级；扩展参考表 PUBLIC SELECT 不误报）、PUBLIC CREATE、
  **属主对象**、序列 UPDATE（setval）、可执行 SECURITY DEFINER
  函数、危险默认权限、含 tenantId 表未启用并强制 RLS
  （TenantDomain 例外）。
- 接入：API 生产监听后启动（双 Prisma client 复查，告警落
  JobAlert + ALERT_WEBHOOK 转发 + 结构化日志）；Worker 门禁
  通过后启动（每轮 pg 单连接查完即断，告警日志 + 经内部 API
  落 JobAlert）。非生产不启动（与门禁口径一致）。
- 配置：`DB_ROLE_MONITOR_INTERVAL_MS`（默认 60000，生产禁止 0，
  API 由 loadConfig 拒绝、Worker 启动拒绝）、
  `DB_ROLE_MONITOR_ON_VIOLATION=alert|exit`（默认 alert；
  exit 时确认违规后失败关闭退出，检查失败不退出，避免数据库
  抖动引发全站重启）。首轮在一个间隔加多实例抖动后执行。

### 4.2 告警、失败记录、检测延迟

- 告警：违规 CRITICAL、检查失败（连接/查询/超时/快照字段缺失）
  ERROR、恢复 INFO；同签名 15 分钟冷却内不重复告警（签名变化
  立即再告警）；告警回调失败只计数并保留脱敏摘要，不丢记录、
  不中断监控。错误摘要做连接串脱敏。
- 失败记录：有界环形（默认 100 条），含时间、目标、类型
  （violation/check_failed）、明细、连续失败次数、耗时；
  `getStatus()` 暴露总轮次/检查/失败、每目标连续失败与
  首次/最近失败时间、最近成功时间。记录为进程内状态，
  进程重启后清零——持久化靠 JobAlert 落库与日志采集，
  不得把进程内记录当审计留存。
- 检测延迟：调度为上一轮完成后等 intervalMs 再启动下一轮
  （不重叠、不堆积），单目标以 timeoutMs 为界（API 10s、
  Worker 15s 覆盖连接+查询）。最坏发现延迟 =
  intervalMs + timeoutMs（默认 API 约 70s、Worker 约 75s），
  期望约 intervalMs/2 + 查询耗时。**监控只保证发现不保证
  处置**：alert 模式下无人响应则暴露窗口继续延长；
  exit 模式把处置自动化为失败关闭，代价是权限误配即全站
  退出重启循环，须配合编排器退避与值班。
- 诚实边界：监控与被监控对象同进程，进程被攻陷时监控不可信；
  它防权限漂移（运维误操作、迁移后未收敛、外部 DBA 变更），
  不防应用层攻陷。后者须数据库侧审计（pgaudit/云审计）与
  独立监控（方案 B 的监控角色亦同理，仍须防其凭据泄露后
  谎报——目录查询本身只读，伪造发生在进程侧）。

### 4.3 测试证据

- 单测：新增 `apps/api/test/db-role-monitor.test.ts` 16 项
  （扩展面判定、告警/冷却/签名变化/恢复、脱敏、字段缺失、
  超时、告警失败计数、onViolation 语义、并发合并、周期
  启停、环形上限）+ config 监控配置 1 项；全量
  `npm test` 38 文件 / 237 用例通过；API/Worker/db-role-gate
  typecheck 通过。
- 隔离 PostgreSQL 实测 32/32（一次性集群，embedded
  PostgreSQL 19.0、127.0.0.1:55499、合成最小表集模拟
  db-init 收敛形态）：双角色基线无误报；逐项放大均检出并
  在撤销后恢复——BYPASSRLS、TRUNCATE 授予、PUBLIC SELECT/
  UPDATE、RLS 关闭、序列 UPDATE、llx_platform DELETE 与
  User 表级 SELECT、模式 CREATE、双向成员关系、
  SECURITY DEFINER 函数、PUBLIC 默认权限、表属主转移；
  周期监控（间隔 1s）实测 SUPERUSER 授予后约 0.9–1.0s
  告警（上界 interval+timeout=6s），撤销后恢复告警。
  实测中发现并修复快照 SQL 一处类型错误
  （defaclobjtype 为 char 需显式 ::text 转换）——该错误在
  单测夹具下不可见，证明隔离实测不可替代。
- 版本差声明：隔离二进制为 19.0，生产/CI 为 PostgreSQL 16；
  快照 SQL 只用长期存在的目录与函数（刻意不查 PG17 的
  MAINTAIN），但正式采用前须在 PG16 隔离库复演本矩阵。
- 未做：真实 Redis 下 Worker 全链路、JobAlert/Webhook 真实
  送达、生产部署。监控默认 alert 模式上线前须确认值班
  响应路径，否则建议直接 exit 模式。

## 5. 变更文件清单

- 修改：`packages/db-role-gate/src/index.ts`（快照扩展面 +
  DatabaseRoleMonitor）、`apps/api/src/config.ts`、
  `apps/api/src/server.ts`、`apps/api/src/db-role-gate.ts`
  （适配层再导出）、`apps/worker/src/index.ts`、
  `apps/worker/src/worker-db-gate.ts`（监控目标工厂）、
  `.env.example`、`apps/worker/.env.example`、
  `apps/api/test/config.test.ts`。
- 新增：`apps/api/test/db-role-monitor.test.ts`、本报告及
  同批三份报告。
- 清理：隔离集群/数据目录/测试脚本已删除；构建产物 dist
  为本地验证生成，不作为交付物口径。
