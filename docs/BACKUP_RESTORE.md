# 示例商城 备份与恢复指南

## 1. 备份范围

至少备份：

- PostgreSQL 数据库
- 环境变量和密钥的安全副本
- 对象存储中的商品图片和数字文件
- Nginx/systemd/容器部署配置
- 审计日志和关键运营记录

数据库备份包含客户、订单、支付、卡密密文和结算数据，必须加密并限制访问。

## 2. 数据库备份

确保已安装 PostgreSQL 客户端工具 `pg_dump`：

```bash
DATABASE_URL='postgresql://user:password@host:5432/llx_store' \
BACKUP_DIR=./backups \
npm run db:backup
```

脚本（`scripts/db-backup.sh`）会生成：

- `llx-store-YYYYMMDD-HHMMSS-<pid>.dump`，设置
  `BACKUP_ENCRYPTION_PASSPHRASE`（或 `_FILE`）时为 AES-256-CBC
  （PBKDF2）加密的 `.dump.enc`，明文随即删除
- 对应的 `.sha256` 校验文件与 `.manifest` 清单（大小/哈希/加密
  状态/归档条目数，不含主机与凭据；应与备份分离保存，恢复时核对）

默认拒绝生产主机名（`example.com`、`*.example.com`、`*.example.com`、
`llx-server`，可用 `BACKUP_DENY_HOSTS` 追加）与
`NODE_ENV=production`；已批准的生产备份窗口须显式设置
`ALLOW_PRODUCTION_BACKUP=yes`。`BACKUP_RETENTION_DAYS` 控制保留
天数（默认 14，0 为不清理；目录无 `.llx-backup-dir` 标记且非空时
跳过清理防误删）。连接串密码不进入进程参数。
`BACKUP_REQUIRE_ENCRYPTION=yes`（或生产备份窗口）强制加密且口令
至少 32 字符，未设口令拒绝生成明文备份。

## 3. 备份策略建议

- 每日全量备份，关键业务可增加 WAL 归档或托管数据库时间点恢复。
- 备份保留周期按合规和业务要求确定。
- 至少一份异地或离线副本。
- 定期校验 SHA-256。
- 每季度至少做一次隔离恢复演练。

## 3.1 自动化、保留、提醒与历史（backup-ops）

调度模板在 `infrastructure/backup/`（systemd service/timer、cron、
`backup.env.example`），均为示例，未安装未启用；启用须单独批准。
自动化入口统一走运维工具，不要直接在调度里裸跑备份脚本：

```bash
npm run backup:run        # 加锁 -> 加密备份 -> 写历史 -> 保留清理 -> 新鲜度检查
npm run backup:history    # 查看 backup-history.jsonl 最近记录（成功/失败/异地模拟）
npm run backup:check      # 最近成功超过 BACKUP_MAX_AGE_HOURS（默认 26）则 exit=2
                          # 并写 backup-alert.txt 供监控采集提醒；正常则清除告警
node scripts/backup-ops.mjs retention --days 14 --keep-min 3 --dry-run
```

保留清理保底保留最新 `BACKUP_KEEP_MIN`（默认 3）份不删，只清理
带 `.llx-backup-dir` 标记的目录，并一并清理孤儿 `.sha256/.manifest`。
备份失败同样写历史与告警文件，不会静默。

异地副本目前只有本地模拟证据：`npm run backup:offsite-sim`
把备份+校验+清单上传到 127.0.0.1 模拟 S3（真实校验 SigV4），
回读比对 SHA-256，并模拟按日期前缀的过期清理与错误密钥拒绝。
这不证明真实异地对象存储、桶策略、生命周期/跨地域复制已联调；
真实异地上传须另行配置 endpoint/桶/密钥并授权后验证。

整包备份（含源码/存储/systemd/计数文件等）的校验清单必须全覆盖：

```bash
node scripts/backup-ops.mjs bundle-manifest <备份包目录> --write --fix-permissions
npm run backup:verify-bundle -- <备份包目录>
```

生成时递归登记除 `SHA256SUMS.txt` 外全部文件并收紧权限
（目录 700、文件 600）；校验时未覆盖、缺失、篡改、权限过宽
（如 tar 包 644）任一出现即失败。

## 4. 恢复前准备

1. 确认目标是隔离恢复环境或已批准的生产恢复窗口。
2. 停止 API 与 Worker，避免恢复期间写入。
3. 备份当前数据库状态。
4. 校验备份文件和 SHA-256。
5. 确认 PostgreSQL 版本和扩展兼容。
6. 先跑手动恢复前检查（只读，不改目标库），全部 PASS 才恢复：

```bash
DATABASE_URL=<redacted>
npm run backup:pre-restore -- ./backups/llx-store-YYYYMMDD-HHMMSS-<pid>.dump.enc --check-target
```

检查项：文件权限 600、`.sha256` 一致、`.manifest` 的
sha256/bytes/file/encrypted 一致、加密备份可解密、归档为
PGDMP 且 `pg_restore --list` 预检通过、条目数与清单一致、
目标主机不在生产拒绝名单、`NODE_ENV` 非 production；
`--check-target` 另只读查询目标库版本、运行时角色
（`llx_app`/`llx_platform`/`llx_monitor`）是否已预建与当前
迁移数。角色未预建时必须先跑 `scripts/db-init.sql` 再恢复，
否则引用角色的 RLS 策略会中断恢复并留下不完整状态。

## 5. 执行恢复

恢复脚本默认拒绝执行，必须显式确认：

```bash
CONFIRM_RESTORE=yes \
DATABASE_URL='postgresql://user:password@host:5432/llx_store_restore' \
npm run db:restore -- ./backups/llx-store-YYYYMMDD-HHMMSS.dump
```

脚本（`scripts/db-restore.sh`）使用 `pg_restore --clean --if-exists`，会覆盖目标数据库中的同名对象。不得把未确认的目标数据库连接串用于恢复。恢复对生产主机名一律拒绝且无覆盖开关；无 `.sha256` 时默认拒绝恢复；`.enc` 备份须提供加密口令。清单存在时核对其中哈希（`BACKUP_REQUIRE_MANIFEST=yes` 时清单必填）；恢复前以 `pg_restore --list` 预检归档，预检失败目标库保持未动。恢复后须重跑 `scripts/db-init.sql` 收敛运行时账号授权（备份为 `--no-acl`）。

## 6. 恢复后验证

```bash
npm run db:validate
DATABASE_URL='postgresql://...' npx --workspace @llx/api prisma migrate status
npm run health:check
```

还应抽查：

- 店铺、用户、商品和订单数量
- 支付与退款状态
- 卡密、会员和权益
- 分销结算与提现
- 审计日志连续性
- API 登录和关键业务流程

## 7. 隔离演练

`scripts/db-backup-restore-drill.sh` 可在两个隔离数据库之间重复演练
（标记/哨兵数据→强制加密备份→SHA-256/清单校验→负测：无确认/
错误口令/篡改校验/生产主机名均拒绝且哨兵完好→恢复→数据校验→
清理，并输出备份/恢复耗时）。CI 另有 backup-drill job 同口径实跑。
2026-12-26 已在隔离 PostgreSQL 16 上实测通过，含迁移后 121 张表
的加密备份恢复，证据见 `docs/真实服务集成准备报告.md`。

隔离演练不等于生产备份复演：生产备份仍须单独授权后在隔离环境
复演迁移、校验与回滚。正式部署前必须在目标环境安装与数据库大版本
匹配的 PostgreSQL 客户端工具。
