-- LLX Store 数据库初始化：预建 API 运行时角色 llx_app 与平台角色
-- llx_platform 并授予最小权限（授权与平台策略的收敛口径）。
--
-- 使用时机（全新安装必须按此顺序）：
--   1. 先由数据库管理员在本脚本中预建 llx_app 与 llx_platform；
--   2. 再执行 Prisma 迁移（npm run db:migrate:deploy）。
-- 历史迁移中存在无条件 GRANT ... TO llx_app，角色不存在时全新安装会在
-- 历史迁移处失败，后续前向迁移无法补救，因此不能跳过第 1 步。
-- 迁移完成后必须再执行一次本脚本：权限才会收敛到本脚本定义的集合
-- （见下）。默认权限无法排除单表，迁移新建的特殊表与
-- _prisma_migrations 在重跑前可能暂时带有多余权限。
--
-- 密码：本文件不包含、也不得硬编码任何真实密码。必须通过 psql 变量传入：
--   psql "<管理员连接串>" -v llx_app_password="$LLX_APP_PASSWORD" \
--        -v llx_platform_password="$LLX_PLATFORM_PASSWORD" \
--        -v llx_monitor_password="$LLX_MONITOR_PASSWORD" \
--        -v llx_migration_role=llx -f scripts/db-init.sql
-- llx_monitor 为 Worker 专用受限监控角色：零业务表/序列授权、无成员
-- 关系，只做目录查询查 llx_app/llx_platform/自身状态。Worker 生产
-- 环境只持 MONITOR_DATABASE_URL（llx_monitor），不再持双运行时凭据。
-- llx_monitor_password 未传且角色不存在时警告跳过（兼容旧命令），
-- Worker 门禁将因被查/连接角色缺失失败关闭；补传后重跑即可。
-- llx_platform_password 全新安装必须传入（平台路径独立 client 使用）；
-- 旧命令未传时：llx_platform 已存在则照常收敛，不存在则警告跳过，
-- 平台路径将被 RLS 拒绝（失败关闭），补传密码重跑本脚本即可补齐。
-- 文档与命令示例中的 <请替换为强密码> 只是占位说明，不是可用密码；
-- 传入空值、过短值或占位值时本脚本会直接报错退出，不会建角色。
-- 密码应来自密钥管理或临时环境变量，不要写进仓库、脚本或命令历史。
--
-- 可选变量 llx_migration_role：执行 Prisma 迁移、创建业务表的角色，
-- 用于设置默认权限（ALTER DEFAULT PRIVILEGES FOR ROLE ...）。
-- 未传入时默认取当前连接用户。若初始化连接用户与迁移角色不同，
-- 必须显式传入，否则默认权限不会作用于迁移角色之后创建的表与序列。
-- 执行者建议为超级用户；非超级用户还需同时具备 CREATEROLE、
-- 是迁移角色的成员，并对现有业务表具备转授权限。
--
-- 幂等语义：
--   - llx_app 不存在时创建（LOGIN，密码取自 psql 变量）；
--   - llx_app 已存在时不修改其密码，只收紧角色属性并收敛直接授权，
--     因此重复执行不会使正在运行的 API 因密码变化而断开；
--     如需轮换密码，应单独执行 ALTER ROLE 并同步更新 APP_DATABASE_URL；
--   - public 模式下普通业务表只授予 SELECT/INSERT/UPDATE/DELETE，
--     序列只授予 USAGE/SELECT，并撤销 llx_app 在 _prisma_migrations
--     及其序列上的全部直接权限（含列级直接授权）；
--   - 迁移中明确限权的特殊表按例外清单收敛，不套用普通表四权：
--     MfaTotpUse 只授 SELECT/INSERT/DELETE（核销记录不可改写，
--     防改 counter 重放 TOTP；清理需 DELETE）；
--     AuthAuditArchive、DomainPolicy、StoreApplication、
--     PlatformSubscriptionOrder、JobDeadLetter、JobAlert
--     只授 SELECT/INSERT/UPDATE（不可删）；
--     DomainEvent 只授 SELECT/INSERT/DELETE（追加式审计不可改；DELETE
--     仅供域名硬删除连带清除，迁移 20261227090000）；
--     StorePlan 只授 SELECT/INSERT（套餐更新走 llx_platform）；
--     SubscriptionReminder 只授 SELECT（平台生成，租户只读）；
--     StoreSubscription 只授表级 SELECT + pendingPlanCode/pendingCycle/
--     effectiveAt/autoRenew/updatedAt 列级 UPDATE（生命周期列不可改）；
--     RLS A 类 34 表按代码路径收窄（追加式 FinanceLedgerEntry/
--     ApiUsageLog/SupplierPayment/AutomationLog/SecurityEvent 与
--     无更新路径的 OrganizationUnit/SupplierReview/CustomerFollowUp/
--     SupplierQuote 只授 SELECT/INSERT；StoreFavorite 授
--     SELECT/INSERT/DELETE；其余 A 类授 SELECT/INSERT/UPDATE）。
--     与迁移 20261226040000_tenant_rls_completion 的授权表一致；
--     StoreApplication 为 B-U（迁移 20261226050000）：llx_app 上方
--     SELECT/INSERT/UPDATE 由本人 RLS 策略收窄到本人行与待付→取消状态；
--     扫码支付三表（迁移 20261226060000）：QrListenerDevice/
--     QrCallbackEvent 只授 SELECT/INSERT/UPDATE（不可删，保留审计），
--     QrCallbackNonce 只授 SELECT/INSERT/DELETE（过期清理需 DELETE，
--     已消费 nonce 不可改写防重放）；
--     UserAvatarAsset（迁移 20261226090000_profile_avatar_notifications）
--     只授 SELECT/INSERT/UPDATE（不可删，资产行保留作审计）；
--     商家中心四表 Merchant/MerchantSettlement/MerchantWithdrawal/
--     MerchantOrderNote（迁移 20261227010000）只授 SELECT/INSERT/UPDATE
--     （商家与账务记录不可删，冻结/审核状态流转代替删除）；
--     支付宝通知事件 AlipayNotifyEvent（迁移 20261228120000）只授
--     SELECT/INSERT/UPDATE（不可删，保留通知审计与幂等记录）；
--   - llx_platform 只授平台路径实际需要的表与权限（B 类 5 表、
--     Tenant/TenantDomain/StorePlan/PlatformAuditLog、
--     StoreApplication 表级 SELECT + status/hostname/createdTenantId/
--     reviewedByUserId/updatedAt 列级 UPDATE、
--     TenantMember/TenantBrand/AuditLog 窄授权、User 的 id/email 列），
--     不设默认权限、不授 DELETE；表已存在时同时补齐 TO llx_platform
--     策略（迁移时角色缺失的恢复路径）；
--     本脚本是授权收敛的统一口径：今后迁移新增限权表时，必须同步
--     把例外加进下方 CASE 清单，且该迁移自身应 REVOKE 多余权限
--     （仅 GRANT 子集无法撤销默认权限已给的四权）；
--   - 不处理角色成员关系与 PUBLIC 的授权，执行后应按 scripts/README.md
--     的验证查询人工核对。
--
-- 注意：PostgreSQL 默认权限无法排除单个表。迁移新建
-- _prisma_migrations 与上述特殊表时，默认权限会先给 llx_app 普通表
-- 四权，迁移内的子集 GRANT 不会撤销多余权限。因此每次迁移后都必须
-- 重跑本脚本收敛，重跑前不得以 llx_app 对外提供服务；前向迁移
-- 20261226010000_conditional_role_grants 只撤销 _prisma_migrations，
-- 不能替代本脚本对特殊表的收敛。

\set ON_ERROR_STOP on

\if :{?llx_app_password}
\else
  DO $$ BEGIN RAISE EXCEPTION '缺少 psql 变量 llx_app_password：请用 -v llx_app_password="$LLX_APP_PASSWORD" 传入强密码（占位说明见 scripts/README.md），不要把真实密码写进本文件'; END $$;
\endif

BEGIN;

-- 密码与迁移角色经会话级配置传入 DO 块，避免在美元引用内拼接变量。
-- 事务结束即失效；仍应确保数据库未开启记录全部语句的日志。
-- \gset 吞掉返回值，避免密码被 psql 打印到终端/日志。
SELECT set_config('llx.app_password', :'llx_app_password', true) AS _llx_cfg \gset
\if :{?llx_platform_password}
SELECT set_config('llx.platform_password', :'llx_platform_password', true) AS _llx_cfg \gset
\else
SELECT set_config('llx.platform_password', '', true) AS _llx_cfg \gset
\endif
\if :{?llx_monitor_password}
SELECT set_config('llx.monitor_password', :'llx_monitor_password', true) AS _llx_cfg \gset
\else
SELECT set_config('llx.monitor_password', '', true) AS _llx_cfg \gset
\endif
\if :{?llx_migration_role}
SELECT set_config('llx.migration_role', :'llx_migration_role', true) AS _llx_cfg \gset
\else
SELECT set_config('llx.migration_role', current_user, true) AS _llx_cfg \gset
\endif

DO $$
DECLARE
  v_password text := current_setting('llx.app_password');
  v_platform_password text := current_setting('llx.platform_password');
  v_platform_ready boolean := false;
  v_monitor_password text := current_setting('llx.monitor_password');
  v_monitor_ready boolean := false;
  v_grant record;
  v_migration_role text := current_setting('llx.migration_role');
  v_table record;
  v_sequence record;
  v_column record;
BEGIN
  IF v_password IS NULL OR length(v_password) < 16
     OR v_password LIKE '%请替换%'
     OR lower(v_password) LIKE '%change_me%'
     OR lower(v_password) LIKE '%replace-with%' THEN
    RAISE EXCEPTION 'llx_app_password 为空、过短或仍是占位值：请传入至少 16 位的真实强密码';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_migration_role) THEN
    RAISE EXCEPTION '迁移角色 % 不存在：请检查 llx_migration_role', v_migration_role;
  END IF;

  -- 预建登录角色：非超级用户、不能建库/建角色/复制、不能绕过 RLS。
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_app') THEN
    EXECUTE format(
      'CREATE ROLE llx_app LOGIN PASSWORD %L '
      'NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
      v_password
    );
    RAISE NOTICE '已创建运行时角色 llx_app';
  ELSE
    -- 已存在时只收紧属性，不改密码，保证重复执行幂等且不断开现有连接配置。
    ALTER ROLE llx_app
      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    RAISE NOTICE 'llx_app 已存在：保留现有密码，仅收紧属性并收敛授权';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_auth_members m
    JOIN pg_roles member_role ON member_role.oid = m.member
    WHERE member_role.rolname = 'llx_app'
  ) THEN
    RAISE WARNING 'llx_app 仍是其他角色的成员，成员权限不在本脚本收敛范围内，请人工核对';
  END IF;

  -- 平台角色：与 llx_app 同等收紧属性。密码变量未传且角色不存在时
  -- 警告跳过（兼容旧命令），平台路径失败关闭；传入时校验强度。
  IF v_platform_password <> '' AND (length(v_platform_password) < 16
     OR v_platform_password LIKE '%请替换%'
     OR lower(v_platform_password) LIKE '%change_me%'
     OR lower(v_platform_password) LIKE '%replace-with%') THEN
    RAISE EXCEPTION 'llx_platform_password 过短或仍是占位值：请传入至少 16 位的真实强密码';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_platform') THEN
    IF v_platform_password = '' THEN
      RAISE WARNING '未传入 llx_platform_password 且 llx_platform 不存在：跳过平台角色创建，平台路径将被 RLS 拒绝；补传后重跑本脚本';
    ELSE
      EXECUTE format(
        'CREATE ROLE llx_platform LOGIN PASSWORD %L '
        'NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
        v_platform_password
      );
      v_platform_ready := true;
      RAISE NOTICE '已创建平台角色 llx_platform';
    END IF;
  ELSE
    ALTER ROLE llx_platform
      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    v_platform_ready := true;
    RAISE NOTICE 'llx_platform 已存在：保留现有密码，仅收紧属性并收敛授权';
  END IF;
  IF v_platform_ready AND EXISTS (
    SELECT 1
    FROM pg_auth_members m
    JOIN pg_roles member_role ON member_role.oid = m.member
    WHERE member_role.rolname = 'llx_platform'
  ) THEN
    RAISE WARNING 'llx_platform 仍是其他角色的成员，成员权限不在本脚本收敛范围内，请人工核对';
  END IF;

  -- 数据库与模式：只允许连接当前数据库并使用 public 模式，不允许建对象。
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO llx_app', current_database());
  EXECUTE format('REVOKE CREATE, TEMPORARY ON DATABASE %I FROM llx_app', current_database());
  GRANT USAGE ON SCHEMA public TO llx_app;
  REVOKE CREATE ON SCHEMA public FROM llx_app;

  -- 现有对象：先撤销 public 下全部表/序列的直接权限再按最小集合重授，
  -- 使重复执行能清除此前多授的 TRUNCATE/REFERENCES/TRIGGER/UPDATE 等权限。
  REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM llx_app;
  REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM llx_app;

  -- 列级直接授权不随表级 REVOKE 撤销，须逐列清除，否则特殊表可经
  -- 列级 UPDATE/DELETE 绕过下方例外清单。只处理确有 llx_app 列授权的列。
  FOR v_column IN
    SELECT c.relname, a.attname
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND a.attacl IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM aclexplode(a.attacl) AS acl
        WHERE acl.grantee = 'llx_app'::regrole::oid
      )
  LOOP
    EXECUTE format(
      'REVOKE ALL PRIVILEGES (%I) ON TABLE public.%I FROM llx_app',
      v_column.attname,
      v_column.relname
    );
  END LOOP;

  -- 业务表：public 下普通表与分区表，排除 Prisma 迁移记录表。
  -- 特殊表例外清单与各迁移的限权 GRANT 保持一致（见文件头）；
  -- privileges 只来自下方硬编码 CASE，不含任何外部输入。
  FOR v_table IN
    SELECT c.relname,
           CASE c.relname
             WHEN 'MfaTotpUse' THEN 'SELECT, INSERT, DELETE'
             WHEN 'DomainEvent' THEN 'SELECT, INSERT, DELETE' -- 域名硬删除连带清除事件（迁移 20261227090000）
             WHEN 'AuthAuditArchive' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'TenantDomain' THEN 'SELECT, INSERT, UPDATE, DELETE'
             WHEN 'DomainPolicy' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'SystemDomainSuffix' THEN 'SELECT, INSERT, UPDATE, DELETE'
             WHEN 'ForbiddenWord' THEN 'SELECT, INSERT, UPDATE, DELETE'
             WHEN 'RegistrationNoticeConfig' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'StorePlan' THEN 'SELECT, INSERT'
             WHEN 'StoreApplication' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'StoreSubscription' THEN 'SELECT'
             WHEN 'PlatformSubscriptionOrder' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'SubscriptionReminder' THEN 'SELECT'
             WHEN 'JobDeadLetter' THEN 'SELECT, INSERT, UPDATE, DELETE'
             WHEN 'JobAlert' THEN 'SELECT, INSERT, UPDATE, DELETE'
             WHEN 'FinanceLedgerEntry' THEN 'SELECT, INSERT'
             WHEN 'OrganizationUnit' THEN 'SELECT, INSERT'
             WHEN 'ApiUsageLog' THEN 'SELECT, INSERT'
             WHEN 'SupplierPayment' THEN 'SELECT, INSERT'
             WHEN 'SupplierReview' THEN 'SELECT, INSERT'
             WHEN 'CustomerFollowUp' THEN 'SELECT, INSERT'
             WHEN 'SupplierQuote' THEN 'SELECT, INSERT'
             WHEN 'AutomationLog' THEN 'SELECT, INSERT'
             WHEN 'SecurityEvent' THEN 'SELECT, INSERT'
             WHEN 'StoreFavorite' THEN 'SELECT, INSERT, DELETE'
             WHEN 'MerchantApplication' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'Merchant' THEN 'SELECT, INSERT, UPDATE, DELETE'
             WHEN 'MerchantSettlement' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'MerchantWithdrawal' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'MerchantOrderNote' THEN 'SELECT, INSERT, UPDATE, DELETE'
             WHEN 'DomainMonitorConfig' THEN 'SELECT, INSERT, UPDATE, DELETE' -- 域名硬删除连带清除监控数据
             WHEN 'DomainMonitorCheck' THEN 'SELECT, INSERT, UPDATE, DELETE' -- 域名硬删除连带清除监控数据
             WHEN 'DomainMonitorAlert' THEN 'SELECT, INSERT, UPDATE, DELETE' -- 域名硬删除连带清除监控数据
             WHEN 'ContentPage' THEN 'SELECT, INSERT, UPDATE, DELETE' -- 内容管理可删除（后台处理）
             WHEN 'Advertisement' THEN 'SELECT, INSERT, UPDATE, DELETE' -- 广告管理可删除（后台处理）
             WHEN 'Warehouse' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'ApiKey' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'WebhookEndpoint' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'UserMessage' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'ProductBrand' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'WarehouseStock' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'InventoryMovement' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'DeveloperApp' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'WebhookDelivery' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'PluginInstallation' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'ReferralProfile' THEN 'SELECT, INSERT, UPDATE, DELETE' -- 推广员无归因订单时可删除
             WHEN 'BrowseHistory' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'FinanceApproval' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'PurchaseOrder' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'AfterSalesCase' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'FundAccount' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'FundSplit' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'WarehouseZone' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'InventoryBatch' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'AutomationRule' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'MerchantSubOrder' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'QrListenerDevice' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'QrCallbackEvent' THEN 'SELECT, INSERT, UPDATE'
             WHEN 'AlipayNotifyEvent' THEN 'SELECT, INSERT, UPDATE' -- 支付宝通知审计不可删（迁移 20261228120000）
             WHEN 'LlxPayNotifyEvent' THEN 'SELECT, INSERT, UPDATE' -- LLX Pay 通知审计不可删（迁移 20261228130000）
             WHEN 'QrCallbackNonce' THEN 'SELECT, INSERT, DELETE'
             WHEN 'UserAvatarAsset' THEN 'SELECT, INSERT, UPDATE'
             ELSE 'SELECT, INSERT, UPDATE, DELETE'
           END AS privileges
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND c.relname <> '_prisma_migrations'
      -- 易支付为总部平台表：llx_app 零授权（商户 key/通道配置店铺不可见）
      AND c.relname NOT LIKE 'Epay%'
  LOOP
    EXECUTE format(
      'GRANT %s ON TABLE public.%I TO llx_app',
      v_table.privileges,
      v_table.relname
    );
  END LOOP;

  -- StoreSubscription 列级 UPDATE：上方列级收敛已清除全部列授权，
  -- 在此按最小集合重授（表存在时；全新安装迁移前表不存在则跳过，
  -- 由迁移授权 + 迁移后重跑本脚本保证最终集合）。
  IF to_regclass('public."StoreSubscription"') IS NOT NULL THEN
    GRANT UPDATE ("pendingPlanCode", "pendingCycle", "effectiveAt", "autoRenew", "updatedAt")
      ON TABLE public."StoreSubscription" TO llx_app;
  END IF;

  -- 业务序列：排除归属于 _prisma_migrations 列的序列（依赖类型 a/i）。
  FOR v_sequence IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'S'
      AND NOT EXISTS (
        SELECT 1
        FROM pg_depend d
        JOIN pg_class owner_table ON owner_table.oid = d.refobjid
        JOIN pg_namespace owner_ns ON owner_ns.oid = owner_table.relnamespace
        WHERE d.objid = c.oid
          AND d.deptype IN ('a', 'i')
          AND owner_ns.nspname = 'public'
          AND owner_table.relname = '_prisma_migrations'
      )
  LOOP
    EXECUTE format(
      'GRANT USAGE, SELECT ON SEQUENCE public.%I TO llx_app',
      v_sequence.relname
    );
  END LOOP;

  -- 默认权限：迁移角色今后在 public 创建的表/序列自动按最小集合授权，
  -- 新增普通业务表无需再逐表补授。先撤销 llx_app 既有默认授权再重授，
  -- 使此前多授的默认 TRUNCATE/UPDATE 等也收敛；特殊表与
  -- _prisma_migrations 无法从默认权限排除，按文件头说明靠迁移后重跑收敛。
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public '
    'REVOKE ALL PRIVILEGES ON TABLES FROM llx_app',
    v_migration_role
  );
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public '
    'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO llx_app',
    v_migration_role
  );
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public '
    'REVOKE ALL PRIVILEGES ON SEQUENCES FROM llx_app',
    v_migration_role
  );
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public '
    'GRANT USAGE, SELECT ON SEQUENCES TO llx_app',
    v_migration_role
  );

  -- llx_platform 收敛：撤销全部表/序列/列直接授权后按平台最小清单重授，
  -- 并在表已存在时补齐 TO llx_platform 策略（与迁移同文，幂等）。
  -- 不设默认权限：今后新增表不会自动授给平台角色，须显式评估后加入清单。
  IF v_platform_ready THEN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO llx_platform', current_database());
    EXECUTE format('REVOKE CREATE, TEMPORARY ON DATABASE %I FROM llx_platform', current_database());
    GRANT USAGE ON SCHEMA public TO llx_platform;
    REVOKE CREATE ON SCHEMA public FROM llx_platform;
    REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM llx_platform;
    REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM llx_platform;
    FOR v_column IN
      SELECT c.relname, a.attname
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND a.attacl IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM aclexplode(a.attacl) AS acl
          WHERE acl.grantee = 'llx_platform'::regrole::oid
        )
    LOOP
      EXECUTE format(
        'REVOKE ALL PRIVILEGES (%I) ON TABLE public.%I FROM llx_platform',
        v_column.attname, v_column.relname
      );
    END LOOP;
    FOR v_grant IN
      SELECT * FROM (VALUES
        ('JobDeadLetter', 'SELECT, INSERT, UPDATE, DELETE'),
        ('JobAlert', 'SELECT, INSERT, UPDATE, DELETE'),
        ('StoreSubscription', 'SELECT, INSERT, UPDATE'),
        ('PlatformSubscriptionOrder', 'SELECT, UPDATE'),
        ('SubscriptionReminder', 'SELECT, INSERT, UPDATE'),
        ('TenantMember', 'SELECT, INSERT'),
        ('TenantBrand', 'SELECT, INSERT'),
        ('AuditLog', 'SELECT, INSERT'),
        ('Tenant', 'SELECT, INSERT, UPDATE'),
        ('TenantDomain', 'SELECT, INSERT, UPDATE'),
        ('StorePlan', 'SELECT, INSERT, UPDATE'),
        ('PlatformAuditLog', 'SELECT, INSERT'),
        -- 易支付平台表（迁移 20261227080000）：财务/审计表不授 DELETE，
        -- 配置类表（分组/黑名单/收款码/邀请码/白名单/公告）可删除，
        -- 与 db-role-gate 的 PLATFORM_DELETE_ALLOWED 一致。
        ('EpayMerchant', 'SELECT, INSERT, UPDATE'),
        ('EpayChannel', 'SELECT, INSERT, UPDATE'),
        ('EpayOrder', 'SELECT, INSERT, UPDATE'),
        ('EpaySettle', 'SELECT, INSERT, UPDATE'),
        ('EpayCallbackLog', 'SELECT, INSERT, UPDATE'),
        ('EpayComplaint', 'SELECT, INSERT, UPDATE'),
        ('EpaySplitRecord', 'SELECT, INSERT, UPDATE'),
        ('EpayTransfer', 'SELECT, INSERT, UPDATE'),
        ('EpayMerchantGroup', 'SELECT, INSERT, UPDATE, DELETE'),
        ('EpayBlacklist', 'SELECT, INSERT, UPDATE, DELETE'),
        ('EpayReceivingCode', 'SELECT, INSERT, UPDATE, DELETE'),
        ('EpayInviteCode', 'SELECT, INSERT, UPDATE, DELETE'),
        ('EpayDomainWhitelist', 'SELECT, INSERT, UPDATE, DELETE'),
        ('EpayAnnouncement', 'SELECT, INSERT, UPDATE, DELETE')
      ) AS g(relname, privileges)
      WHERE to_regclass('public."' || g.relname || '"') IS NOT NULL
    LOOP
      EXECUTE format(
        'GRANT %s ON TABLE public.%I TO llx_platform',
        v_grant.privileges, v_grant.relname
      );
    END LOOP;
    IF to_regclass('public."User"') IS NOT NULL THEN
      GRANT SELECT ("id", "email") ON TABLE public."User" TO llx_platform;
      -- 分站开通时按申请填写的管理员邮箱建号（仅 INSERT，无 UPDATE/DELETE，
      -- 不能改现有账号密码）；列清单与开通代码写入字段一致。
      GRANT INSERT ("id", "email", "passwordHash", "displayName", "status", "emailVerifiedAt", "createdAt", "updatedAt")
        ON TABLE public."User" TO llx_platform;
    END IF;
    -- StoreApplication（B-U）：平台表级 SELECT + 五列列级 UPDATE
    -- （与迁移 20261226050000 一致；上方列级收敛已清除旧列授权，
    -- 表级收敛已清除旧表级 UPDATE，此处按最小集合重授）。
    -- 平台策略一并补齐（迁移时 llx_platform 缺失的恢复路径）。
    IF to_regclass('public."StoreApplication"') IS NOT NULL THEN
      GRANT SELECT ON TABLE public."StoreApplication" TO llx_platform;
      GRANT UPDATE ("status", "hostname", "createdTenantId", "reviewedByUserId", "updatedAt", "adminPasswordHash")
        ON TABLE public."StoreApplication" TO llx_platform;
      DROP POLICY IF EXISTS "StoreApplication_platform" ON "StoreApplication";
      CREATE POLICY "StoreApplication_platform" ON "StoreApplication" TO llx_platform
        USING (true) WITH CHECK (true);
    END IF;
    -- 平台策略补齐：仅当 B 类表已存在（迁移后重跑）时执行。
    IF to_regclass('public."JobDeadLetter"') IS NOT NULL THEN
      DROP POLICY IF EXISTS "JobDeadLetter_platform" ON "JobDeadLetter";
      CREATE POLICY "JobDeadLetter_platform" ON "JobDeadLetter" TO llx_platform
        USING (true) WITH CHECK (true);
      DROP POLICY IF EXISTS "JobAlert_platform" ON "JobAlert";
      CREATE POLICY "JobAlert_platform" ON "JobAlert" TO llx_platform
        USING (true) WITH CHECK (true);
      DROP POLICY IF EXISTS "StoreSubscription_platform" ON "StoreSubscription";
      CREATE POLICY "StoreSubscription_platform" ON "StoreSubscription" TO llx_platform
        USING (true) WITH CHECK (true);
      DROP POLICY IF EXISTS "PlatformSubscriptionOrder_platform" ON "PlatformSubscriptionOrder";
      CREATE POLICY "PlatformSubscriptionOrder_platform" ON "PlatformSubscriptionOrder" TO llx_platform
        USING (true) WITH CHECK (true);
      DROP POLICY IF EXISTS "SubscriptionReminder_platform" ON "SubscriptionReminder";
      CREATE POLICY "SubscriptionReminder_platform" ON "SubscriptionReminder" TO llx_platform
        USING (true) WITH CHECK (true);
      DROP POLICY IF EXISTS "TenantMember_platform" ON "TenantMember";
      CREATE POLICY "TenantMember_platform" ON "TenantMember" TO llx_platform
        USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
        WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
      -- 总部用户权限跨店成员只读（迁移 20261227160000）：仅 SELECT，
      -- 写回走租户事务，不给 llx_platform 增加 UPDATE/DELETE。
      DROP POLICY IF EXISTS "TenantMember_platform_select" ON "TenantMember";
      CREATE POLICY "TenantMember_platform_select" ON "TenantMember"
        FOR SELECT TO llx_platform
        USING (true);
      -- 店铺分类判定窄读（迁移 20261231160000）：仅 shopTenantId 一列。
      IF to_regclass('public."Merchant"') IS NOT NULL THEN
        DROP POLICY IF EXISTS "Merchant_platform_select" ON "Merchant";
        CREATE POLICY "Merchant_platform_select" ON "Merchant"
          FOR SELECT TO llx_platform USING (true);
        GRANT SELECT ("shopTenantId") ON TABLE public."Merchant" TO llx_platform;
      END IF;
      DROP POLICY IF EXISTS "TenantBrand_platform" ON "TenantBrand";
      CREATE POLICY "TenantBrand_platform" ON "TenantBrand" TO llx_platform
        USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
        WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
      DROP POLICY IF EXISTS "AuditLog_platform" ON "AuditLog";
      CREATE POLICY "AuditLog_platform" ON "AuditLog" TO llx_platform
        USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
        WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
    END IF;
    RAISE NOTICE 'llx_platform 初始化完成：仅平台最小授权，无默认权限';
  END IF;

  -- llx_monitor 收敛：零业务授权。撤销全部表/序列/列/函数直接授权、
  -- 模式与数据库 CREATE、迁移角色默认权限中对监控角色的授权；
  -- 只保留 CONNECT + public USAGE（目录查询与 to_regclass 需要，
  -- 不授予任何表数据权限）。成员关系不在收敛范围，存在时警告，
  -- Worker 门禁自查会因成员关系失败关闭，须人工移除。
  IF v_monitor_password <> '' AND (length(v_monitor_password) < 16
     OR v_monitor_password LIKE '%请替换%'
     OR lower(v_monitor_password) LIKE '%change_me%'
     OR lower(v_monitor_password) LIKE '%replace-with%') THEN
    RAISE EXCEPTION 'llx_monitor_password 过短或仍是占位值：请传入至少 16 位的真实强密码';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llx_monitor') THEN
    IF v_monitor_password = '' THEN
      RAISE WARNING '未传入 llx_monitor_password 且 llx_monitor 不存在：跳过监控角色创建，Worker 生产门禁将失败关闭；补传后重跑本脚本';
    ELSE
      EXECUTE format(
        'CREATE ROLE llx_monitor LOGIN PASSWORD %L '
        'NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
        v_monitor_password
      );
      v_monitor_ready := true;
      RAISE NOTICE '已创建受限监控角色 llx_monitor';
    END IF;
  ELSE
    ALTER ROLE llx_monitor
      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    v_monitor_ready := true;
    RAISE NOTICE 'llx_monitor 已存在：保留现有密码，仅收紧属性并收敛为零业务授权';
  END IF;
  IF v_monitor_ready THEN
    IF EXISTS (
      SELECT 1 FROM pg_auth_members m
      JOIN pg_roles member_role ON member_role.oid = m.member
      WHERE member_role.rolname = 'llx_monitor'
    ) OR EXISTS (
      SELECT 1 FROM pg_auth_members m
      JOIN pg_roles granted_role ON granted_role.oid = m.roleid
      WHERE granted_role.rolname = 'llx_monitor'
    ) THEN
      RAISE WARNING 'llx_monitor 存在成员关系（双向），不在本脚本收敛范围内，请人工移除；Worker 门禁自查将失败关闭';
    END IF;
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO llx_monitor', current_database());
    EXECUTE format('REVOKE CREATE, TEMPORARY ON DATABASE %I FROM llx_monitor', current_database());
    GRANT USAGE ON SCHEMA public TO llx_monitor;
    REVOKE CREATE ON SCHEMA public FROM llx_monitor;
    REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM llx_monitor;
    REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM llx_monitor;
    REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA public FROM llx_monitor;
    FOR v_column IN
      SELECT c.relname, a.attname
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND a.attacl IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM aclexplode(a.attacl) AS acl
          WHERE acl.grantee = 'llx_monitor'::regrole::oid
        )
    LOOP
      EXECUTE format(
        'REVOKE ALL PRIVILEGES (%I) ON TABLE public.%I FROM llx_monitor',
        v_column.attname, v_column.relname
      );
    END LOOP;
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public '
      'REVOKE ALL PRIVILEGES ON TABLES FROM llx_monitor',
      v_migration_role
    );
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public '
      'REVOKE ALL PRIVILEGES ON SEQUENCES FROM llx_monitor',
      v_migration_role
    );
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public '
      'REVOKE ALL PRIVILEGES ON FUNCTIONS FROM llx_monitor',
      v_migration_role
    );
    RAISE NOTICE 'llx_monitor 初始化完成：零业务表/序列授权，仅目录查询';
  END IF;

  RAISE NOTICE 'llx_app 初始化完成：数据库 %，迁移角色 %', current_database(), v_migration_role;
END
$$;

COMMIT;
