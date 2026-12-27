# scripts 说明

| 文件 | 用途 |
| --- | --- |
| `db-init.sql` | 全新安装时在迁移前预建运行时角色 `llx_app` 与平台角色 `llx_platform` 并授予最小权限；可重复执行，授权与平台策略的收敛口径 |
| `db-fresh-install.sh` | 全新安装一键脚本：前置检查（变量/密码/生产主机拒绝/角色预检）→ db-init 预建双角色 → Prisma 迁移 → 重跑 db-init 收敛 → RLS 验证（`npm run db:fresh-install`） |
| `db-rls-rollback.sql` | RLS 前向迁移的逆操作（回滚演练用，执行后跨租户隔离回到应用层过滤，须经批准） |
| `check-rls-access.mjs` | RLS 静态扫描：A/B 类裸访问、平台 client 登记清单、tenantId 模型分类完整性（`npm run check:rls`） |
| `verify-migration-checksums.mjs` + `migration-sha256-manifest.txt` | 迁移文件 SHA-256 清单校验（`npm run verify:migrations`；`--list` 逐条枚举编号/迁移名/哈希供验收引用）：Prisma 不检出已应用迁移篡改，发布/CI 须跑此校验；新增前向迁移后经评审 `--write` 更新清单，历史迁移禁止改写 |
| `db-backup.sh` | 数据库备份：pg_dump 自定义格式、SHA-256、可选 openssl 加密、保留天数清理、生产主机名拒绝（`npm run db:backup`） |
| `db-restore.sh` | 数据库恢复：校验 SHA-256、解密 .enc、生产主机名一律拒绝，须 `CONFIRM_RESTORE=yes`（`npm run db:restore`） |
| `db-backup-restore-drill.sh` | 隔离演练：标记数据写入→加密备份→恢复→校验→清理（`npm run db:drill`） |
| `backup-ops.mjs` | 备份运维：`run` 自动化入口（加锁→备份→历史→保留→提醒）、`history` 历史、`check` 新鲜度提醒（过期 exit=2+告警文件）、`retention` 保留清理（保底份数/孤儿清理/标记保护）、`bundle-manifest` 备份包全覆盖 SHA256SUMS 生成与校验（未覆盖/篡改/权限过宽检出，目录 700 文件 600）、`pre-restore` 手动恢复前只读检查（校验/清单/解密/归档预检/生产拒绝/可选目标库角色预建检查）、`offsite-sim` 异地 S3 本地模拟（上传/回读/保留清理/负测，不证明真实异地联调）。调度模板见 `infrastructure/backup/`（systemd service/timer、cron、env 示例，均未安装启用） |
| `backup-ops-selftest.mjs` | backup-ops 隔离自测 14 组（`npm run test:backup-ops`，CI 同口径） |
| `phase3-pg16-validation.sh` | 迁移一致性隔离 PG16 验证：默认全量迁移（文件数须等于清单登记数，清单漂移直接失败）/ 43 升级 / 44 升级 / 43 加密备份恢复后升级 / 全量状态备份+S3 模拟恢复，每条终态校验 RLS 与三运行时角色权限（`npm run validate:phase3-pg16`，需 PG16 客户端在 PATH 与仓库依赖；`PHASE3_MIGRATION_COUNT=<n>` 仅供历史子集复演并明确提示非全量；临时集群结束自动删除，禁止生产） |
| `lib/pg-env.sh` | 备份/恢复/演练共用：主机解析、生产拒绝名单、连接串转 libpq 环境变量（密码不进进程参数） |
| `smtp-local-test.mjs` + `lib/mock-smtp.mjs` | 本地模拟 SMTP 测试（回环、AUTH 校验、捕获邮件），不证明真实送达 |
| `s3-local-test.mjs` + `lib/mock-s3.mjs` | 本地模拟 S3 测试（真实校验 SigV4、预签名上传/下载/删除），不证明真实对象存储联调 |
| `security-audit.sh` | 本地安全审计：npm audit、硬编码秘密、.env、生产防护代码（`npm run security:audit`） |
| `backup-postgres.sh` / `restore-postgres.sh` | 旧版备份/恢复脚本，保留兼容；新部署请用 `db-backup.sh` / `db-restore.sh` |
| `health-check.sh` | 检查 API、店铺前台与管理后台的 HTTP 健康状态 |

## 数据库初始化（db-init.sql）

### 为什么必须先初始化、再迁移

历史迁移中存在无条件 `GRANT ... TO llx_app`。全新数据库尚无该角色时，
`prisma migrate deploy` 会在历史迁移处因角色不存在而失败，排在最后的
前向迁移无法补救。因此全新安装的固定顺序是：

1. 创建目标数据库与迁移角色（迁移角色负责执行 Prisma 迁移、拥有业务表）；
2. 以数据库管理员连接目标数据库，执行 `scripts/db-init.sql` 预建 `llx_app` 与 `llx_platform`（推荐直接用一键脚本 `scripts/db-fresh-install.sh` 完成全流程）；
3. 执行 `npm run db:migrate:deploy`；
4. 迁移完成后必须再执行一次 `db-init.sql` 收敛权限（见“幂等语义”），
   并按“执行后验证”核对；重跑前默认权限可能已给特殊表多余权限，
   不得以 `llx_app` 对外提供服务；
5. API 运行时通过 `APP_DATABASE_URL` 使用 `llx_app` 连接，
   迁移与种子仍使用迁移角色的 `DATABASE_URL`，两者不得混用。

已有数据库升级时，`llx_app` 通常已经存在，可直接迁移；前向迁移
`20261226010000_conditional_role_grants` 会在角色存在时补齐业务表与
业务序列授权、排除 `_prisma_migrations` 及其序列，角色不存在时跳过。

### 密码占位说明

`db-init.sql` 不包含任何真实密码，也不得把真实密码写进该文件或仓库。
密码必须通过 psql 变量 `llx_app_password` 传入。本文命令中的
`<请替换为至少16位的强密码>` 只是占位说明，不是可用密码：原样传入、
传空值或不足 16 位时脚本会报错退出，不会创建角色。

推荐从密钥管理或临时环境变量注入，并用 psql 的 `\getenv`
（psql 15 及以上）读入变量，避免密码进入命令历史与进程参数：

```bash
# LLX_APP_PASSWORD 由密钥管理注入到当前 shell，不要把真实值写进脚本或仓库。
psql "$ADMIN_DATABASE_URL" \
  -c '\getenv llx_app_password LLX_APP_PASSWORD' \
  -v llx_migration_role=llx \
  -f scripts/db-init.sql
unset LLX_APP_PASSWORD
```

psql 版本较旧时可用 `-v llx_app_password="$LLX_APP_PASSWORD"` 代替
`\getenv` 一行；该写法展开后的密码会短暂出现在本机进程参数中，
只应在受控主机上执行。

- `ADMIN_DATABASE_URL`：数据库管理员连接串，指向目标数据库；
  执行者建议为超级用户；非超级用户还需同时具备 `CREATEROLE`、是迁移角色的成员，并对现有业务表具备转授权限。
- `llx_migration_role`：执行 Prisma 迁移、创建业务表的角色，
  用于设置默认权限。未传入时默认取当前连接用户；初始化连接用户
  与迁移角色不同时必须显式传入，否则默认权限不会作用于迁移角色
  之后创建的表与序列。示例中的 `llx` 按实际迁移角色名替换。
- 密码经 psql 变量进入 SQL 语句，执行前应确认数据库未开启记录
  全部语句的日志（如 `log_statement = 'all'`），避免密码落入日志。
- `APP_DATABASE_URL` 中的 `llx_app` 密码须与此处一致，
  密码含特殊字符时按 URL 规则编码。

### 授予的最小权限

- 角色属性：`LOGIN`、`NOSUPERUSER`、`NOCREATEDB`、`NOCREATEROLE`、
  `NOREPLICATION`、`NOBYPASSRLS`，因此受行级安全策略（RLS）约束。
- 当前数据库：仅 `CONNECT`，撤销直接授予的 `CREATE`、`TEMPORARY`。
- `public` 模式：仅 `USAGE`，撤销 `CREATE`。
- 现有普通业务表（`public` 下普通表与分区表，排除 `_prisma_migrations`
  与下述特殊表）：`SELECT`、`INSERT`、`UPDATE`、`DELETE`。
- 特殊表例外（与各迁移限权一致，`db-init.sql` 的 CASE 清单为统一
  收敛口径，下为代表项，完整清单以脚本为准）：
  `MfaTotpUse`、`QrCallbackNonce`、`StoreFavorite` 仅
  `SELECT/INSERT/DELETE`（不可改写）；
  `AuthAuditArchive`、`TenantDomain`、`DomainPolicy`、
  `StoreApplication`、`PlatformSubscriptionOrder`、`JobDeadLetter`、
  `JobAlert`、`QrListenerDevice`、`QrCallbackEvent`、
  `UserAvatarAsset` 及 A 类无删除路径表仅 `SELECT/INSERT/UPDATE`
  （不可删，资产/审计行保留）；
  `DomainEvent` 与追加式 A 类表仅 `SELECT/INSERT`；
  `StorePlan` 仅 `SELECT/INSERT`，`SubscriptionReminder` 仅
  `SELECT`，`StoreSubscription` 表级 `SELECT` + 指定列 `UPDATE`。
  列级直接授权也会被重跑撤销，不能绕过例外清单。
- 现有业务序列（排除归属于 `_prisma_migrations` 列的序列）：
  `USAGE`、`SELECT`。
- 默认权限：迁移角色今后在 `public` 创建的表与序列，自动按上述
  最小集合授权给 `llx_app`，新增业务表无需再逐表补授。

不授予 `TRUNCATE`、`REFERENCES`、`TRIGGER`、建表/建模式等权限，
也不授予 `_prisma_migrations` 的任何权限。

注意：PostgreSQL 默认权限无法排除单个表。迁移新建
`_prisma_migrations` 与特殊表时，默认权限会先给普通表四权，迁移内
子集 `GRANT` 不撤销多余权限。因此每次迁移后必须重跑本脚本收敛；
前向迁移 `20261226010000_conditional_role_grants` 只撤销
`_prisma_migrations`，不能替代特殊表收敛。收敛后按下节查询确认。
今后迁移新增限权表时，须同步更新 `db-init.sql` 例外清单，且迁移
自身应 `REVOKE` 多余权限。

### 幂等语义

- `llx_app` 不存在：按 psql 变量中的密码创建。
- `llx_app` 已存在：不修改密码，只收紧角色属性并把 `public` 下
  表（含视图）与序列的直接授权收敛到上节集合。重复执行不会使
  正在运行的 API 因密码变化而断开；但若此前人工给 `llx_app`
  多授了权限（如视图授权、`TRUNCATE`），重跑会将其撤销。
- 脚本不处理角色成员关系与 `PUBLIC` 的授权；若 `llx_app` 是其他
  角色的成员，脚本会给出警告，需人工核对并按最小权限处理。
- 轮换密码不属于本脚本：单独执行 `ALTER ROLE llx_app PASSWORD ...`
  （密码同样不要硬编码），并同步更新 `APP_DATABASE_URL` 后重启 API。

### 执行后验证

以管理员连接目标数据库执行，应全部符合预期：

```sql
-- 角色属性：rolcanlogin=t，其余五项均为 f
SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole,
       rolreplication, rolbypassrls
FROM pg_roles WHERE rolname = 'llx_app';

-- 迁移记录表：四项均为 f
SELECT has_table_privilege('llx_app', 'public."_prisma_migrations"', 'SELECT'),
       has_table_privilege('llx_app', 'public."_prisma_migrations"', 'INSERT'),
       has_table_privilege('llx_app', 'public."_prisma_migrations"', 'UPDATE'),
       has_table_privilege('llx_app', 'public."_prisma_migrations"', 'DELETE');

-- 特殊表：MfaTotpUse 的 UPDATE=f、其余三项 t；
-- AuthAuditArchive 的 DELETE=f、其余三项 t；DomainEvent 仅 SELECT/INSERT=t
SELECT has_table_privilege('llx_app', 'public."MfaTotpUse"', 'SELECT') AS mfa_select,
       has_table_privilege('llx_app', 'public."MfaTotpUse"', 'INSERT') AS mfa_insert,
       has_table_privilege('llx_app', 'public."MfaTotpUse"', 'UPDATE') AS mfa_update,
       has_table_privilege('llx_app', 'public."MfaTotpUse"', 'DELETE') AS mfa_delete,
       has_table_privilege('llx_app', 'public."AuthAuditArchive"', 'SELECT') AS arc_select,
       has_table_privilege('llx_app', 'public."AuthAuditArchive"', 'INSERT') AS arc_insert,
       has_table_privilege('llx_app', 'public."AuthAuditArchive"', 'UPDATE') AS arc_update,
       has_table_privilege('llx_app', 'public."AuthAuditArchive"', 'DELETE') AS arc_delete,
       has_table_privilege('llx_app', 'public."DomainEvent"', 'UPDATE') AS evt_update,
       has_table_privilege('llx_app', 'public."DomainEvent"', 'DELETE') AS evt_delete;

-- 任一普通业务表（以 Tenant 为例）：四项均为 t，TRUNCATE 为 f
SELECT has_table_privilege('llx_app', 'public."Tenant"', 'SELECT'),
       has_table_privilege('llx_app', 'public."Tenant"', 'INSERT'),
       has_table_privilege('llx_app', 'public."Tenant"', 'UPDATE'),
       has_table_privilege('llx_app', 'public."Tenant"', 'DELETE'),
       has_table_privilege('llx_app', 'public."Tenant"', 'TRUNCATE');

-- 默认权限：应能看到迁移角色在 public 下对表/序列的默认授权
SELECT pg_get_userbyid(defaclrole) AS migration_role, defaclobjtype, defaclacl
FROM pg_default_acl
WHERE defaclnamespace = 'public'::regnamespace;
```

另以 `llx_app` 实际登录一次，确认密码与连接可用，且查询
`_prisma_migrations` 被拒绝、查询业务表正常（RLS 下无租户上下文时
返回空结果属正常）。

### 边界

- 本脚本只处理当前连接的数据库与 `public` 模式，不创建数据库、
  不改 `pg_hba.conf`、不改其他数据库的授权。
- 在正式环境执行前仍须按发布流程备份并取得批准；先在隔离环境
  用全新数据库演练“初始化 → 迁移 → 重复迁移 → 重跑初始化”。
- `infrastructure/postgres/roles.sql` 是早期逐表授权示例，表清单
  已落后于当前迁移；全新安装以本脚本为准，不要叠加执行两套授权。


## Worker 启动门禁与迁移完整性

Worker 与 API 共用 `@llx/db-role-gate` 唯一判定实现。凭据收敛后
生产环境 Worker 只配置 `MONITOR_DATABASE_URL`（llx_monitor 受限
监控角色，零业务表授权），在创建 Redis 连接、队列与周期调度之前
以目录查询实查 llx_app / llx_platform / llx_monitor 自身的真实
角色、权限与 RLS 策略指纹（业务仍只经内部 API，不直连库；门禁
连接查完即断开）。生产若仍注入 `APP_DATABASE_URL` /
`PLATFORM_DATABASE_URL` 直接拒绝启动，须从 Worker 环境移除。
非生产未配置时跳过；配 MONITOR 走监控形态；只配旧双连接串走
legacy 兼容并告警，只配一个拒绝启动。违规、缺配置或连接失败均
非零退出。详见 `docs/P0P1-Worker监控安装报告.md`。
