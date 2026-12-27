# 第三阶段备份 / 迁移 / EXE 报告

日期：2026-12-26（Asia/Shanghai）
范围：独立副本 `~/workspace/llx-store-next` 与
`~/workspace/llx-payment-monitor`，本机隔离 PostgreSQL 16.16。

> **边界**：禁止生产——未连接、未修改、未部署任何生产服务/数据库/
> DNS/Nginx/证书/支付配置，未安装或启用任何调度，未使用真实凭据。
> 隔离集群与合成口令在验证后已删除；调度与签名均为模板/说明。

## 1. 备份自动化、保留、提醒、历史、恢复前检查、异地模拟、全覆盖校验

新增 `scripts/backup-ops.mjs`（`npm run backup:*`），备份/恢复本体
仍由既有 `db-backup.sh` / `db-restore.sh` 执行，生产主机名拒绝
规则不变：

| 能力 | 实现 |
|---|---|
| 自动化入口 | `backup:run`：排他锁 → 强制加密备份 → 写历史 → 保留清理 → 可选异地模拟 → 新鲜度检查；失败写历史+告警文件并非零退出。首跑自动认领 `.llx-backup-dir` 标记（目录已有其他文件时不认领，防误删） |
| 调度模板 | `infrastructure/backup/`：备份 service/timer（每日 03:30）、新鲜度检查 service/timer（每 6 小时）、cron 示例、`backup.env.example`（600、无真实凭据）。**均未安装未启用**，启用须单独批准 |
| 保留 | `retention --days 14 --keep-min 3 [--dry-run]`：保底保留最新 N 份、过期连同 `.sha256/.manifest` 删除、孤儿校验文件清理、无标记目录拒绝 |
| 历史 | `backup-history.jsonl`（600）逐条记录成功/失败/异地模拟（时间、文件名、字节、SHA-256、耗时）；`backup:history` 查看 |
| 提醒 | `backup:check`：最近成功超过 `BACKUP_MAX_AGE_HOURS`（默认 26）或文件/校验缺失 → exit=2 并写 `backup-alert.txt` 供监控采集；正常自动清除告警。通知渠道本身未接（监控侧采集后通知） |
| 手动恢复前检查 | `backup:pre-restore <文件> --check-target`（只读）：权限 600、`.sha256` 一致、`.manifest` 四字段一致、可解密、PGDMP 魔数、`pg_restore --list` 预检与条目数一致、生产拒绝名单、`NODE_ENV` 非 production；目标库版本/三运行时角色预建/当前迁移数只读查询。任一 FAIL 明确提示不要恢复 |
| 异地 S3 模拟 | `backup:offsite-sim`：备份+校验+清单上传 127.0.0.1 模拟 S3（真实校验 SigV4，`mock-s3` 新增 ListObjectsV2）、Head 大小一致、下载回读 SHA-256 一致、按日期前缀过期清理、错误密钥拒绝。**不证明真实异地联调**（endpoint/桶/密钥/桶策略/生命周期/跨地域复制仍待配置授权） |
| 校验清单全覆盖+权限 | `bundle-manifest <目录> --write --fix-permissions` 递归登记除清单自身外全部文件（含 systemd/计数类此前未覆盖文件）并收紧目录 700/文件 600；校验模式检出未覆盖、缺失、篡改、权限过宽（如 tar 644）、符号链接 |

证据：`node scripts/backup-ops-selftest.mjs` **14 组全过**
（未覆盖/篡改/644/无标记拒绝/dry-run/保底/孤儿/提醒 exit=2 与
告警清除/恢复前检查/生产主机 FAIL/异地模拟），已加入 CI verify
job（本地等价运行，不等于 CI 已实跑成功）；既有
`s3-local-test.mjs` 复跑通过。指南同步更新 `docs/BACKUP_RESTORE.md`
§3.1/§4 与 `scripts/README.md`。

验证中发现并修复 2 个真实缺陷：①自动化首跑锁文件使目录“非空
无标记”，保留清理被拒——改为首跑认领标记；②恢复前检查目标查询
在空库（无 `_prisma_migrations`）报错——改为先查表存在再计数。

## 2. EXE 验收包自动化、手册模板、签名说明、交叉编译

`~/workspace/llx-payment-monitor` 新增：

- `scripts/acceptance-package.sh`（Linux 交叉编译）/
  `acceptance-package.ps1`（Windows 同口径）：go vet/test →
  构建双 EXE → PE 结构与签名状态静态校验 → 组装验收包 →
  全覆盖 `SHA256SUMS.txt` → zip + `zip.sha256`。
- `scripts/verify-package.ps1`：验收机验真（清单全覆盖+哈希、
  PE32+ x64、GUI/控制台子系统、签名状态如实报告）。
- `docs/验收手册.md`（14 项必测：安装/SmartScreen/注册/重启/
  单实例/托盘/自启/心跳上报/断网重试/撤销/死信/升级/卸载/异常，
  含判定标准）与 `docs/验收记录模板.md`。
- `docs/代码签名说明.md`：当前**未签名**（证书表 0）及后果；
  OV/EV/Azure Trusted Signing 路径；signtool/osslsigncode 流程
  与时间戳要求；先签名后生成清单；禁止自签名冒充。
- `build.sh`/`build.ps1` 分发清单改全覆盖生成，并纳入验收手册、
  签名说明、验真脚本。

实跑（Go 1.22.2，Linux 交叉编译 CGO_ENABLED=0）：go vet 通过、
go test 通过（`internal/app` ok）；双 EXE 均为 PE32+ x64、
6,203,392 字节、GUI/控制台子系统正确、**未签名**，哈希与此前
构建一致（GUI `966a0875…`、console `1ff79f79…`，可复现）；
验收包 `dist/LLX-Payment-Monitor-1.1.0-acceptance.zip`
（13 文件，5,303,318 字节，SHA-256
`835e009589dcf5e9c962e2f594f664ed79b20dfa00da3bb64bd736d769aeef1c`），
包内清单 12/12 校验 OK，zip 完整性 OK。

**Windows 实机验收仍 BLOCKED**（本机无 Windows）：须按验收手册在
干净 Windows 10/11 x64 执行 14 项并填验收记录；交叉编译与静态
校验不替代实机。正式分发前建议补代码签名。

## 3. 45 迁移隔离 PG16 验证（43 升级 / 恢复后升级）

新增可复跑脚本 `scripts/phase3-pg16-validation.sh`
（`npm run validate:phase3-pg16`）。环境：PostgreSQL/psql
**16.16**（Ubuntu 16.16-0ubuntu0.24.04.1，apt 缓存 deb 解包到
/tmp 隔离使用，未系统安装）、Node v24.22.1、临时集群仅
127.0.0.1 随机端口、合成口令、`fsync=off` 仅测试加速、结束删除。

口径说明：验证固定**前 45 个迁移**（最新
`20261226080000_admin_profile_settings`），其 SHA-256 与
`migration-sha256-manifest.txt` 逐一一致。验证期间并行子任务新增
第 46–48 个迁移（未登记清单），未纳入本验证；清单与新增迁移的
登记由该子任务收尾，本报告不代为更新。

| 路径 | 结果 |
|---|---|
| A 全新：db-init 预建三角色 → 45 迁移 → db-init 收敛 → 重复 deploy 幂等 | 45/45；126 表；FORCE RLS 108；三角色最小属性；`llx_app` 无 `_prisma_migrations` 权限 |
| B 43 状态（最新 `20261226060000_qr_payment_state_machine`）+ 哨兵租户 → 升级 44/45 → db-init | 43→45；哨兵保留；126 表；FORCE RLS 108；角色属性正确 |
| C 43 状态 → `backup-ops run` 自动化强制加密备份（含历史/保留/异地模拟/新鲜度）→ 整包全覆盖清单（5 文件，700/600）→ 恢复前检查 18 项全 PASS（含目标角色 3/3、归档 1205 条目与清单一致）→ 预建角色后恢复 → db-init | 恢复后 43 迁移、哨兵在、126 表、FORCE RLS 108 |
| C 续：恢复库升级 44/45 → db-init | 45/45；哨兵保留；角色最小属性；`llx_app` 无迁移表权限 |
| 负测 | 生产主机名恢复被拒绝；加密后无明文残留 |

备份产物（隔离演练值）：512,048 字节 `.dump.enc`，自动化耗时
约 1.1 秒。隔离小数据 + fsync=off，**不代表生产 RTO**；生产
PostgreSQL 版本仍待运维只读确认，本验证只证明 16.16 口径。

## 4. 未完成 / BLOCKED（如实）

1. 真实异地对象存储上传与恢复、真实通知渠道：只有模拟与告警
   文件，待 endpoint/桶/密钥与监控接入授权。
2. 调度未安装启用（模板就绪）；生产备份窗口与口令保管待批准配置。
3. EXE 未签名、Windows 实机验收 BLOCKED（手册/模板/验真脚本就绪）。
4. 第 46–48 个并行新增迁移未纳入本验证，待其登记清单后按
   `PHASE3_MIGRATION_COUNT` 复跑扩展口径。
5. CI 新增自测步骤未在 GitHub Actions 实跑（本地等价通过）。

## 5. 改动清单

llx-store-next：`scripts/backup-ops.mjs`、`backup-ops-selftest.mjs`、
`phase3-pg16-validation.sh`、`scripts/lib/mock-s3.mjs`（ListObjectsV2）、
`infrastructure/backup/*`（6 模板）、`package.json`（backup:* 脚本）、
`scripts/README.md`、`docs/BACKUP_RESTORE.md`、`.github/workflows/ci.yml`、
本报告。未改迁移、业务代码与生产任何文件。

llx-payment-monitor：`scripts/acceptance-package.sh/.ps1`、
`verify-package.ps1`、`build.sh/.ps1`（全覆盖清单）、
`docs/验收手册.md`、`验收记录模板.md`、`代码签名说明.md`、
`README.md`，及重建的 `dist/`（含验收包 zip）。
