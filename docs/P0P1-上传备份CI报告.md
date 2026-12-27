# P0/P1 上传扫描、图片重编码、备份恢复与 CI 报告

日期：2026-12-26（Asia/Shanghai）
范围：独立副本 `~/workspace/llx-store-next`。未连接、未修改任何生产
环境（生产站点、DNS、Nginx、证书、数据库、支付均未触碰）；未改动
密钥、Webhook 与 Worker 核心逻辑。结论先行：上传扫描接口与图片
重编码已在代码层 fail-closed 落地、备份脚本与隔离演练已完善并
实跑、CI 已锁定；但真实 ClamAV、异地备份、GitHub Actions 实跑等
外部联调未完成（见 §5 清单），不得据此宣称已杀毒、可恢复生产或
CI 已通过。

## 1. 上传扫描接口 fail-closed

新增 `apps/api/src/upload-scan.ts`（ClamAV clamd INSTREAM 客户端，
流式分块发送，内存占用与文件大小无关）：

- 判定：生产环境默认必需扫描；非生产由 `UPLOAD_SCAN_REQUIRED=true`
  启用。配置 `CLAMAV_HOST` / `CLAMAV_PORT`（默认 3310）/
  `CLAMAV_TIMEOUT_MS`（默认 30000），见 `.env.example`。
- 失败关闭：必需但未配置、连接失败、超时、扫描器报错、响应无法
  识别，一律 503（`UPLOAD_SCAN_NOT_CONFIGURED` /
  `UPLOAD_SCAN_UNAVAILABLE`），资产停留在 `PENDING_SCAN` 隔离状态
  （对象保留待重试、不公开、不可下载、不可被数字商品引用），
  绝不进入 `READY`。不存在“扫描器挂了就放行”的路径。
- 命中病毒：400 `UPLOAD_INFECTED`（不回显签名名），资产标记
  `REJECTED` 并删除对象，资产行保留作审计。
- 只有扫描器明确返回 OK 才放行；未启用扫描的环境明确返回
  “未扫描”，不冒充已扫描——非生产未启用时 `READY` 不表示无毒。
- 完成接口顺序：魔数/结构复核 → 扫描原始文件（先于解码）→
  图片重编码 → 扫描重编码产物 → 原子替换对象 → 落库 `READY`。
  任一步失败都不动原对象（命中/内容不合格时按上条删除）。
  已 `READY` 的资产重复完成直接返回，不重复处理。

限制：本次只实现客户端接口与本地 INSTREAM 协议模拟测试；真实
clamd 部署、签名库自动更新、EICAR 验收、大文件（200 MB）扫描
超时与 clamd `StreamMaxLength` 配置均属外部联调（§5）。

## 2. 图片重编码与像素限制

- `sharp@0.35.6` 已作为 `@llx/api` 直接依赖声明（此前仅为
  Next.js 传递依赖，禁止幽灵引用）；`package-lock.json` 同步更新。
- 新增 `apps/api/src/upload-image.ts`：完成阶段对图片解码重编码
  为同格式（JPEG/PNG/WebP/GIF/AVIF），自动按 EXIF 方向旋转，
  不保留 EXIF/GPS/ICC/注释等元数据；产物大小与 SHA-256 回写
  资产记录，公开 URL 不变。
- 像素限制双重执行：文件头判定单边 ≤12000 px、总像素（含动画
  帧）≤4000 万；sharp 解码时以 `limitInputPixels=4000 万` 强制
  同一上限，防解压炸弹在解码期吃满内存。AVIF 此前无法解析尺寸，
  现由 sharp metadata 判定，补齐该缺口。
- 失败关闭：解码失败、真实格式与声明不一致、产物超 10 MB 一律
  拒绝（资产 `REJECTED` 并删对象）；sharp 原生模块不可用返回
  503、资产 `PENDING_SCAN` 隔离，不绕过重编码放行。
- `UPLOAD_IMAGE_REENCODE` 默认开启；生产关闭会被 `loadConfig`
  拒绝启动，仅本地隔离调试可关。

已知取舍：重编码改变文件字节，数字图片类商品交付的是重编码
产物而非原图；动画 GIF/WebP 保留帧（像素上限按帧累计）；JPEG
质量 90（mozjpeg）、WebP 90、AVIF 60，为体积与画质的固定口径，
未做后台可配置。

## 3. 备份恢复完善与隔离演练

脚本改动（`scripts/db-backup.sh`、`db-restore.sh`、
`db-backup-restore-drill.sh`，指南同步 `docs/BACKUP_RESTORE.md`）：

- 强制加密口径：`BACKUP_REQUIRE_ENCRYPTION=yes` 或生产备份窗口
  （`ALLOW_PRODUCTION_BACKUP=yes`）时必须加密且口令 ≥32 字符，
  未设口令拒绝生成明文备份（此前加密为纯可选）。
- 备份清单：每次备份生成同名 `.manifest`（创建时间、大小、
  SHA-256、加密状态、归档条目数、pg_dump 版本；不含主机/用户/
  凭据），建议与备份分离保存；恢复时清单存在即核对哈希，
  `BACKUP_REQUIRE_MANIFEST=yes` 时清单必填。
- 归档预检：备份加密前、恢复执行前均以 `pg_restore --list`
  验证归档可读；恢复预检失败时目标库保持未动，避免 `--clean`
  已删对象后才发现归档损坏（此前伪造校验和场景可部分执行）。
- 保留清理防误删：备份目录以 `.llx-backup-dir` 标记认领；
  目录预先非空且无标记时跳过保留清理并警告。
- 恢复后提示固化：明确下一步重跑 `scripts/db-init.sql` 收敛
  运行时账号授权（备份为 `--no-acl`），再做迁移/健康/抽查。
- 演练脚本升级为 6 步：标记+哨兵数据 → 强制加密备份 →
  SHA-256/清单校验 → 负测组（无 `CONFIRM_RESTORE`、错误口令、
  篡改校验、生产主机名均须拒绝且目标哨兵数据完好）→ 恢复 →
  数据校验，并输出备份/恢复耗时。

隔离演练实跑（2026-12-26，本机临时 PostgreSQL 16 集群，
127.0.0.1 隔离端口，演练后已停机并删除临时目录）：6 步全过，
负测 4 项均拒绝且哨兵完好，标记数据恢复、行数 2；另实测强制
加密无口令 exit=2、短口令 exit=2、无标记目录跳过清理且旧文件
保留。隔离小数据耗时约 0s，不代表生产 RTO；生产备份隔离复演、
异地副本、自动调度、RPO/RTO 仍未建立（§5），运营层就绪判定
维持 `docs/备份恢复就绪报告.md` 结论不变。

## 4. CI workflow 锁定

`.github/workflows/ci.yml`：

- actions 固定完整 commit SHA（经 `git ls-remote` 核验标签对应
  关系）：`actions/checkout@11d5960a…`（v4.4.0）、
  `actions/setup-node@49933ea5…`（v4.4.0）、
  `actions/cache@0057852b…`（v4.3.0）；checkout 设
  `persist-credentials: false`；权限维持 `contents: read`。
- runner 固定 `ubuntu-24.04`（不再用 `ubuntu-latest`），
  Node 固定 `22.14.0`，PostgreSQL 服务镜像固定
  `postgres:16-alpine@sha256:e7642ac3…`（Docker Hub 清单摘要，
  2026-12-26 查询）。
- 新增 `backup-drill` job：隔离双库实跑
  `db-backup-restore-drill.sh`（含负测组），口令为 CI 专用
  演练值；shell 语法检查补入演练脚本。
- 新增 `.github/dependabot.yml`：github-actions 与 npm 每周
  更新 PR，锁定项经 PR+CI 全绿后更新，禁止改回浮动标签。

未实跑声明：无远程仓库与 GitHub 凭据，Actions 尚未实际运行，
无 Run ID；本地等价验证不等于 CI 成功。首次实跑须确认：
Prisma 引擎缓存命中、npm audit 结果、backup-drill job 中
`postgresql-client-16` 安装与演练通过、镜像 digest 可拉取。

## 5. 外部联调清单（未完成项与关闭条件）

| # | 事项 | 需外部提供/批准 | 关闭条件（证据） | 优先级 |
|---|---|---|---|---|
| 1 | 真实 ClamAV 扫描 | 内网 clamd 部署、签名库自动更新机制、资源配额 | 隔离环境以 EICAR 测试文件验证命中拒绝、正常文件放行、扫描器停机时 503 隔离；200 MB 大文件与 `StreamMaxLength`/超时口径实测 | P0 |
| 2 | 扫描运营 | 告警渠道、PENDING_SCAN 积压处置流程 | 扫描不可用告警、隔离资产清理/重试流程演练记录 | P1 |
| 3 | 图片重编码容量 | 目标机器规格 | 大图（接近 4000 万像素）重编码耗时/内存实测，必要时异步化评估 | P1 |
| 4 | 生产备份隔离复演 | 生产备份授权（隔离使用） | 真实数据量恢复→db-init 收敛→迁移状态→健康检查→关键数据抽查→RTO 计时记录 | P0 |
| 5 | 异地备份与调度 | 异地/离线存储、调度与告警、口令托管（与备份分离） | 自动调度运行记录、失败告警实测、异地副本校验、清单分离保存 | P0 |
| 6 | RPO/RTO 决策 | 业务确认 | 书面目标；据此决定全量频率与是否上 WAL/PITR | P0 |
| 7 | 备份范围完整性 | 对象存储/配置/密钥副本方案 | 全量恢复清单逐项演练（文件引用不悬空） | P1 |
| 8 | GitHub Actions 实跑 | 远程仓库与推送批准 | 首次运行全绿记录（含 backup-drill、npm audit、引擎缓存） | P0 |
| 9 | 真实 S3 联调 | S3 兼容存储 endpoint/桶/密钥 | 预签名上传后扫描+重编码+替换全流程、私有桶与 CDN 响应头实测 | P1 |
| 10 | 既有外部依赖 | 见 `docs/真实服务集成执行计划与外部依赖清单.md` 与 `docs/未完成事项清单.md` | 支付沙箱、泛域名证书、SMTP、第三方登录、S+T、供应商、短信物流等逐项联调证据 | P0/P1 |

## 6. 测试与验证记录

- 新增 `apps/api/test/upload-scan-reencode.test.ts`（13 用例）：
  生产默认必需/显式启用、未启用不冒充已扫描、未配置/不可达/
  ERROR/超时/未知响应 fail-closed、FOUND 拒绝、像素闸门（含
  动画帧）、PNG/JPEG 元数据剥离、格式不一致与损坏拒绝、
  WebP/GIF/AVIF 同格式重编码、路由级 503 隔离→配置后重试
  READY（落重编码大小/哈希）、扫描命中 REJECTED 且删对象。
  扫描器为本地 INSTREAM 协议模拟，非真实 ClamAV。
- 相关测试合跑：upload-scan-reencode + upload-security +
  storage + s3-local 共 4 文件 34 用例全部通过；
  `tsc -p apps/api/tsconfig.json --noEmit` 通过。
- 备份隔离演练实跑通过（§3），脚本 `bash -n` 语法检查通过；
  CI/dependabot YAML 解析通过，actions SHA 与镜像 digest
  均经外部源核验后写入，未凭记忆填写。
- 清理：隔离 PG 临时集群与演练临时目录已删除；未留下备份
  文件、扫描样本或测试产物于仓库内。

## 7. 改动文件清单

- 新增：`apps/api/src/upload-scan.ts`、`apps/api/src/upload-image.ts`、
  `apps/api/test/upload-scan-reencode.test.ts`、`.github/dependabot.yml`、
  本报告。
- 修改：`apps/api/src/config.ts`（扫描/重编码配置项）、
  `apps/api/src/routes/storage.ts`（完成接口闸门顺序）、
  `apps/api/src/storage-service.ts`（对象流/读回/原子替换与边界
  说明）、`apps/api/package.json` + `package-lock.json`
  （sharp 直接依赖）、`.env.example`、`scripts/db-backup.sh`、
  `scripts/db-restore.sh`、`scripts/db-backup-restore-drill.sh`、
  `docs/BACKUP_RESTORE.md`、`.github/workflows/ci.yml`。
- 未改动：密钥体系、Webhook、Worker 核心、数据库结构与迁移
  （`PENDING_SCAN` 复用既有字符串状态字段，无需迁移）。
